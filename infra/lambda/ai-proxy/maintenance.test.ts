import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadTs } from '../../test-support/load-ts.cjs';
import { createFakeDynamo } from '../../test-support/fake-dynamo.cjs';

const require = createRequire(import.meta.url);
const tables = () => createFakeDynamo({
  credits: { key: ['pk', 'sk'], indexes: { 'due-index': ['due', 'dueAt'] } }, usage: { key: ['userId', 'sk'] }, period: { key: ['userId', 'periodKey'] }, config: { key: ['config'] },
});
// The handler builds its client when the module loads, so the client is replaced first. Each test sets `db`.
let db = tables();
const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
const ROUTES: Record<string, string> = { GetCommand: 'get', QueryCommand: 'query', PutCommand: 'put', DeleteCommand: 'delete', TransactWriteCommand: 'transact' };
DynamoDBDocumentClient.from = () => ({ send: (command: any) => (db as any)[ROUTES[command.constructor.name]](command.input) });
Object.assign(process.env, { AI_CREDITS_TABLE: 'credits', AI_USAGE_TABLE: 'usage', AI_PERIOD_TABLE: 'period', AI_CONFIG_TABLE: 'config', ENV: 'test' });

const { MAX_PAGES, PAGE, expireDue, handler, knownCharge, staleAbsorbedMax, staleCharge, sweepStale } = loadTs('lambda/ai-proxy/maintenance.ts');
const { fundedWrites, knownCost } = loadTs('lambda/ai-proxy/store.ts');
const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');
const { STALE_RESERVATION_MS } = loadTs('lambda/ai-proxy/credits.ts');
const store = loadTs('lambda/ai-proxy/credit-store.ts');

const TABLES = { usage: 'usage', period: 'period' };
const start = new Date('2026-12-02T04:00:00.000Z');
const later = (ms: number) => new Date(start.getTime() + ms);
const ledger = () => ({ db, table: 'credits', sleep: async () => {} });
/** Makes every ledger write for the given users fail, as a database fault would. */
const failWritesFor = (...userIds: string[]) => {
  db.hooks.beforeWrite = (kind: string, input: any) => {
    if (kind === 'Transact' && userIds.includes(input.TransactItems[0].Put.Item.userId)) throw new Error('Synthetic database failure');
  };
};
const flagsOf = () => db.all('credits').filter((r: any) => r.pk === '#flag');
const buy = (userId: string, lotId: string, at = start) => store.recordPurchase(ledger(), userId, { lotId, paymentIntentId: `pi_${lotId}`, hkdPaidCents: 5_000, rateE4: 78_000, purchasedAt: at.toISOString(), expiryMonths: 12 }, at);
const hold = (userId: string, requestId: string, at: Date, over: Record<string, unknown> = {}) => store.reserveCredit(ledger(), userId, {
  requestId, periodKey: 'm2026-12', allowanceMicros: 0, lotMicros: 500_000, exact: true, workload: 'chat', modelId: 'qwen.qwen3-32b-v1:0', requestBytes: 3_000, maxTokens: 2048, appVersion: '0.6.0', ...over,
}, at);

test('a stale hold is charged its input estimate and no output, recorded as estimated, and flagged', async () => {
  db = tables();
  await buy('u1', 'cs_a');
  await hold('u1', 'r-stale', start);
  await hold('u1', 'r-fresh', later(10 * 60_000));
  const at = later(STALE_RESERVATION_MS);
  assert.deepEqual(await sweepStale(ledger(), TABLES, DEFAULT_CONFIG, at), { swept: 1, failed: 0 });
  // 3,000 bytes is 1,000 tokens of input: 180 micros on Qwen, doubled.
  const state = await store.loadState(ledger(), 'u1');
  assert.deepEqual(state.reservations.map((r: any) => r.requestId), ['r-fresh']);
  assert.equal(state.lots[0].remainingMicros, 6_410_256 - 360);
  const [row] = db.all('usage');
  const { expiresAt, ...usage } = row;
  assert.deepEqual(usage, {
    userId: 'u1', sk: `${start.toISOString()}#r-stale`, requestId: 'r-stale', ts: start.toISOString(), periodKey: 'm2026-12', workload: 'chat',
    modelId: 'qwen.qwen3-32b-v1:0', region: 'ap-northeast-1', inputTokens: 1_000, outputTokens: 0, costMicros: 180, billedMicros: 360,
    status: 'error', latencyMs: 0, appVersion: '0.6.0', allowanceMicros: 0, topupMicros: 360, unfundedMicros: 0, debtMicros: 0, creditCentsE8: 360 * 78_000, estimated: true,
    // The most this request could have been billed is 16,566 micros; 360 was charged.
    absorbedMaxMicros: 16_206,
  });
  const period = db.item('period', { userId: 'u1', periodKey: 'm2026-12' });
  assert.deepEqual([period.billedMicros, period.topupMicros, period.requests, period.billed_chat], [0, 360, 1, 360]);
  const flags = db.all('credits').filter((r: any) => r.pk === '#flag');
  assert.deepEqual(flags.map((r: any) => [r.kind, r.ref, r.details.estimatedMicros, r.details.heldMicros, r.details.absorbedMaxMicros]), [['stale_reservation', 'r-stale', 360, 500_000, 16_206]]);
  // A second run finds nothing left to do for it.
  assert.deepEqual(await sweepStale(ledger(), TABLES, DEFAULT_CONFIG, at), { swept: 0, failed: 0 });
  assert.equal(db.all('usage').length, 1);
});

test('the estimate of a stale hold goes to the allowance first, as a settlement would', async () => {
  db = tables();
  await buy('u1', 'cs_a');
  await hold('u1', 'r1', start, { allowanceMicros: 100, exact: false });
  assert.deepEqual(await sweepStale(ledger(), TABLES, DEFAULT_CONFIG, later(STALE_RESERVATION_MS)), { swept: 1, failed: 0 });
  const [row] = db.all('usage');
  assert.deepEqual([row.billedMicros, row.allowanceMicros, row.topupMicros], [360, 100, 260]);
  assert.equal(db.item('period', { userId: 'u1', periodKey: 'm2026-12' }).billedMicros, 100);
});

// ---- A request that finished but could not be settled: its real cost is with the hold (review M-n) ----

/** What the proxy records for a finished request. `ts` is the hold's time, as in the proxy. */
const finished = (userId: string, requestId: string, over: Record<string, unknown> = {}) => ({
  userId, requestId, ts: start.toISOString(), periodKey: 'm2026-12', workload: 'chat', modelId: 'deepseek.v3.2', region: 'ap-northeast-1',
  inputTokens: 1_234, outputTokens: 567, costMicros: 20_500, billedMicros: 41_000, status: 'ok', latencyMs: 812, appVersion: '0.6.0', ...over,
});

test('a stale hold that carries its real cost is charged exactly that, not an estimate: the same rows a settlement would have written, and no flag', async () => {
  db = tables();
  for (const userId of ['u1', 'u2']) { await buy(userId, `cs_${userId}`); await hold(userId, 'r1', start); }
  // u1: the proxy could not settle and kept the real cost on the hold. The model that answered was the fallback, not the one held for.
  const [reservation] = (await store.loadState(ledger(), 'u1')).reservations;
  assert.equal(await store.keepKnownCost(ledger(), 'u1', reservation, knownCost(finished('u1', 'r1'))), true);
  // u2: the same request, settled by the proxy as usual.
  const record = finished('u2', 'r1');
  await store.settleCredit(ledger(), 'u2', 'r1', record.billedMicros, later(2_000), (split: any, e8: number) => fundedWrites(TABLES, record, split, e8, DEFAULT_CONFIG.hkdPerUsdE4, null));

  // Not before the hold is stale.
  assert.deepEqual(await sweepStale(ledger(), TABLES, DEFAULT_CONFIG, later(STALE_RESERVATION_MS - 1)), { swept: 0, failed: 0 });
  assert.equal((await store.loadState(ledger(), 'u1')).lots[0].remainingMicros, 6_410_256);
  assert.deepEqual(await sweepStale(ledger(), TABLES, DEFAULT_CONFIG, later(STALE_RESERVATION_MS)), { swept: 1, failed: 0 });

  const [swept, settled] = [await store.loadState(ledger(), 'u1'), await store.loadState(ledger(), 'u2')];
  assert.deepEqual([swept.reservations, swept.lots[0].remainingMicros, swept.debtMicros], [[], 6_410_256 - 41_000, 0]);
  assert.equal(swept.lots[0].remainingMicros, settled.lots[0].remainingMicros);
  const same = (row: any) => { const { userId, expiresAt, ...rest } = row; return rest; };
  const usageOf = (userId: string) => db.all('usage').filter((row: any) => row.userId === userId);
  assert.deepEqual(usageOf('u1').map(same), usageOf('u2').map(same));
  const [row] = usageOf('u1');
  assert.deepEqual([row.modelId, row.inputTokens, row.outputTokens, row.costMicros, row.billedMicros, row.topupMicros, row.status, row.latencyMs, row.creditCentsE8], ['deepseek.v3.2', 1_234, 567, 20_500, 41_000, 41_000, 'ok', 812, 41_000 * 78_000]);
  assert.equal(row.estimated, false);
  assert.ok(!('absorbedMaxMicros' in row));
  assert.deepEqual(same(db.item('period', { userId: 'u1', periodKey: 'm2026-12' })), same(db.item('period', { userId: 'u2', periodKey: 'm2026-12' })));
  // Nothing was estimated, so there is nothing for the founder to look at.
  assert.deepEqual(flagsOf(), []);
  // A second run finds nothing.
  assert.deepEqual(await sweepStale(ledger(), TABLES, DEFAULT_CONFIG, later(STALE_RESERVATION_MS + 60_000)), { swept: 0, failed: 0 });
  assert.equal(db.all('usage').length, 2);
});

test('the kept real cost is charged as a settlement would charge it: allowance first, then the lot, and never more from the lot than was held', async () => {
  db = tables();
  await buy('u1', 'cs_a');
  await hold('u1', 'r1', start, { allowanceMicros: 30_000, lotMicros: 5_000 });
  const [reservation] = (await store.loadState(ledger(), 'u1')).reservations;
  await store.keepKnownCost(ledger(), 'u1', reservation, knownCost(finished('u1', 'r1')));
  await sweepStale(ledger(), TABLES, DEFAULT_CONFIG, later(STALE_RESERVATION_MS));
  // 41,000 billed: 30,000 from the allowance and 5,000 from the hold. The 6,000 beyond the hold goes where a
  // settlement puts it for a request admitted with allowance left: on the allowance, never on the lot.
  const [row] = db.all('usage');
  assert.deepEqual([row.billedMicros, row.allowanceMicros, row.topupMicros, row.unfundedMicros, row.debtMicros, row.estimated], [41_000, 36_000, 5_000, 0, 0, false]);
  assert.equal(db.item('period', { userId: 'u1', periodKey: 'm2026-12' }).billedMicros, 36_000);
  assert.equal((await store.loadState(ledger(), 'u1')).lots[0].remainingMicros, 6_410_256 - 5_000);
  assert.deepEqual(flagsOf(), []);
});

test('the usage record of a kept real cost takes its usage from what was kept and the rest from the hold', () => {
  const reservation = { requestId: 'r1', createdAt: start.toISOString(), periodKey: 'm2026-12', allowanceMicros: 0, holds: [], totalMicros: 9, workload: 'summarize', modelId: 'qwen.qwen3-32b-v1:0', requestBytes: 1, maxTokens: 1, appVersion: null };
  const kept = knownCost(finished('u9', 'r1', { status: 'error' }));
  assert.deepEqual(kept, { modelId: 'deepseek.v3.2', region: 'ap-northeast-1', inputTokens: 1_234, outputTokens: 567, costMicros: 20_500, billedMicros: 41_000, status: 'error', latencyMs: 812 });
  assert.deepEqual(knownCharge('u9', reservation, kept), {
    userId: 'u9', requestId: 'r1', ts: start.toISOString(), periodKey: 'm2026-12', workload: 'summarize', modelId: 'deepseek.v3.2', region: 'ap-northeast-1',
    inputTokens: 1_234, outputTokens: 567, costMicros: 20_500, billedMicros: 41_000, status: 'error', latencyMs: 812, appVersion: null,
  });
});

test('a hold for a model that is no longer priced is estimated at the dearest input price', () => {
  const reservation = { requestId: 'r1', createdAt: start.toISOString(), periodKey: 'm2026-12', allowanceMicros: 0, holds: [], totalMicros: 0, workload: 'chat', modelId: 'gone.model', requestBytes: 3_000, maxTokens: 1, appVersion: null };
  const record = staleCharge('u1', reservation, DEFAULT_CONFIG);
  assert.deepEqual([record.costMicros, record.billedMicros, record.region, record.outputTokens], [740, 1_480, 'unknown', 0]);
});

test('a hold the sweep cannot resolve is counted as failed and does not stop the others', async () => {
  db = tables();
  await buy('u1', 'cs_a'); await buy('u2', 'cs_b');
  await hold('u1', 'r1', start); await hold('u2', 'r2', start);
  failWritesFor('u1');
  assert.deepEqual(await sweepStale(ledger(), TABLES, DEFAULT_CONFIG, later(STALE_RESERVATION_MS)), { swept: 1, failed: 1 });
  db.hooks.beforeWrite = null;
  assert.equal((await store.loadState(ledger(), 'u1')).reservations.length, 1, 'nothing was charged without its record');
  assert.equal((await store.loadState(ledger(), 'u2')).reservations.length, 0);
  assert.deepEqual(db.all('usage').map((row: any) => row.userId), ['u2']);
});

test('a stale hold whose usage row exists already is released, not charged again, and flagged; the run does not fail for it', async () => {
  db = tables();
  await buy('u1', 'cs_a');
  await hold('u1', 'r1', start);
  const existing = { userId: 'u1', sk: `${start.toISOString()}#r1`, billedMicros: 4_321 };
  db.seed('usage', existing);
  const at = later(STALE_RESERVATION_MS);
  assert.deepEqual(await sweepStale(ledger(), TABLES, DEFAULT_CONFIG, at), { swept: 1, failed: 0 });
  const state = await store.loadState(ledger(), 'u1');
  assert.deepEqual([state.reservations, state.lots[0].remainingMicros], [[], 6_410_256]);
  assert.deepEqual(db.all('usage'), [existing], 'no second usage row, and the first is untouched');
  assert.equal(db.item('period', { userId: 'u1', periodKey: 'm2026-12' }), undefined, 'nothing was counted twice');
  assert.deepEqual(flagsOf().map((r: any) => [r.kind, r.ref, r.details]), [['hold_already_recorded', 'r1', { requestId: 'r1', heldMicros: 500_000, createdAt: start.toISOString() }]]);
  // The hold is gone for good: the next run has nothing to do, and the lot can expire when its time comes.
  assert.deepEqual(await sweepStale(ledger(), TABLES, DEFAULT_CONFIG, at), { swept: 0, failed: 0 });
  assert.deepEqual(await expireDue(ledger(), new Date('2027-12-03T00:00:00.000Z')), { users: 1, failed: 0 });
});

test('holds that keep failing do not keep the holds after them waiting: the sweep reads on past a whole page of them, and still reports the failures', async () => {
  db = tables();
  // A full page of holds that cannot be resolved, then one that can. All are stale.
  const bad = Array.from({ length: PAGE }, (_, i) => `bad${String(i).padStart(3, '0')}`);
  for (const [i, userId] of bad.entries()) { await buy(userId, `cs_${userId}`); await hold(userId, `r_${userId}`, later(i)); }
  await buy('good', 'cs_good');
  await hold('good', 'r_good', later(PAGE));
  failWritesFor(...bad);
  const at = later(STALE_RESERVATION_MS + PAGE);
  assert.deepEqual(await sweepStale(ledger(), TABLES, DEFAULT_CONFIG, at), { swept: 1, failed: PAGE });
  assert.equal((await store.loadState(ledger(), 'good')).reservations.length, 0);
  assert.equal((await store.loadState(ledger(), 'bad000')).reservations.length, 1);
  // The same at the next run, and once the fault is gone every hold is resolved.
  assert.deepEqual(await sweepStale(ledger(), TABLES, DEFAULT_CONFIG, at), { swept: 0, failed: PAGE });
  db.hooks.beforeWrite = null;
  assert.deepEqual(await sweepStale(ledger(), TABLES, DEFAULT_CONFIG, at), { swept: PAGE, failed: 0 });
  assert.ok(MAX_PAGES * PAGE >= 2_000, 'one run reaches at least 2,000 holds');
});

test('the daily job zeroes every expired lot once; a lot held by a request in flight waits for the next run', async () => {
  db = tables();
  await buy('u1', 'cs_a'); await buy('u1', 'cs_b', later(1_000)); await buy('u2', 'cs_c'); await buy('u3', 'cs_new', later(40 * 86_400_000));
  const almost = new Date('2027-12-02T03:59:00.000Z');
  await hold('u2', 'r1', almost);
  const at = new Date('2027-12-02T05:00:00.000Z');
  assert.deepEqual(await expireDue(ledger(), at), { users: 1, failed: 0 });
  const u1 = await store.loadState(ledger(), 'u1');
  assert.deepEqual(u1.lots.map((lot: any) => [lot.remainingMicros, lot.expiredMicros]), [[0, 6_410_256], [0, 6_410_256]]);
  assert.equal(db.all('credits').filter((r: any) => r.pk === 'user#u1' && r.sk.startsWith('h#') && r.kind === 'expiry').length, 2);
  assert.equal((await store.loadState(ledger(), 'u2')).lots[0].remainingMicros, 6_410_256, 'held: left alone');
  assert.equal((await store.loadState(ledger(), 'u3')).lots[0].remainingMicros, 6_410_256, 'not expired');
  assert.deepEqual(await expireDue(ledger(), at), { users: 0, failed: 0 });
  // The request settles, and the next run zeroes what is left.
  await store.settleCredit(ledger(), 'u2', 'r1', 1_000, at, () => []);
  assert.deepEqual(await expireDue(ledger(), at), { users: 1, failed: 0 });
  assert.deepEqual((await store.loadState(ledger(), 'u2')).lots.map((lot: any) => [lot.remainingMicros, lot.expiredMicros]), [[0, 6_410_256 - 1_000]]);
});

test('a user whose lots cannot be expired is counted as failed and does not stop the others', async () => {
  db = tables();
  await buy('u1', 'cs_a'); await buy('u2', 'cs_b', later(1_000)); await buy('u3', 'cs_c', later(2_000));
  const at = new Date('2027-12-03T00:00:00.000Z');
  failWritesFor('u2');
  assert.deepEqual(await expireDue(ledger(), at), { users: 2, failed: 1 });
  db.hooks.beforeWrite = null;
  assert.deepEqual([(await store.loadState(ledger(), 'u1')).lots[0].remainingMicros, (await store.loadState(ledger(), 'u2')).lots[0].remainingMicros, (await store.loadState(ledger(), 'u3')).lots[0].remainingMicros], [0, 6_410_256, 0]);
  assert.deepEqual(await expireDue(ledger(), at), { users: 1, failed: 0 });
});

test('expired lots that stay in the index do not keep the lots after them waiting: a whole page held by requests in flight, or failing, is read past', async () => {
  db = tables();
  const at = new Date('2027-12-03T00:00:00.000Z');
  const almost = new Date('2027-12-02T00:00:00.000Z');
  // A full page of expired lots, each held by a request in flight, then one that is free.
  const held = Array.from({ length: PAGE }, (_, i) => `held${String(i).padStart(3, '0')}`);
  for (const [i, userId] of held.entries()) { await buy(userId, `cs_${userId}`, later(i)); await hold(userId, `r_${userId}`, almost); }
  await buy('free', 'cs_free', later(PAGE));
  assert.deepEqual(await expireDue(ledger(), at), { users: 1, failed: 0 });
  assert.equal((await store.loadState(ledger(), 'free')).lots[0].remainingMicros, 0);
  assert.equal((await store.loadState(ledger(), 'held000')).lots[0].remainingMicros, 6_410_256);

  // A full page of users whose writes fail, then one whose writes work.
  db = tables();
  const bad = Array.from({ length: PAGE }, (_, i) => `bad${String(i).padStart(3, '0')}`);
  for (const [i, userId] of bad.entries()) await buy(userId, `cs_${userId}`, later(i));
  await buy('good', 'cs_good', later(PAGE));
  failWritesFor(...bad);
  assert.deepEqual(await expireDue(ledger(), at), { users: 1, failed: PAGE });
  assert.equal((await store.loadState(ledger(), 'good')).lots[0].remainingMicros, 0);
  db.hooks.beforeWrite = null;
  assert.deepEqual(await expireDue(ledger(), at), { users: PAGE, failed: 0 });
});

test('a user with more expired lots than one page of the index is dealt with once per run', async () => {
  db = tables();
  for (let i = 0; i < PAGE + 5; i++) await buy('u1', `cs_${String(i).padStart(3, '0')}`, later(i));
  await buy('u2', 'cs_other', later(PAGE + 5));
  assert.deepEqual(await expireDue(ledger(), new Date('2027-12-03T00:00:00.000Z')), { users: 2, failed: 0 });
  assert.equal((await store.loadState(ledger(), 'u1')).lots.filter((lot: any) => lot.remainingMicros === 0).length, PAGE + 5);
});

test('the scheduled handler runs the named job, logs counts only, and refuses an unknown job', async (t) => {
  db = tables();
  const log = t.mock.method(console, 'log', () => {});
  const longAgo = new Date(Date.now() - 400 * 86_400_000);
  await buy('u1', 'cs_old', longAgo);
  await buy('u2', 'cs_live', new Date(Date.now() - 86_400_000));
  await hold('u2', 'r-stale', new Date(Date.now() - 2 * STALE_RESERVATION_MS));
  await handler({ job: 'expiry' });
  assert.equal((await store.loadState(ledger(), 'u1')).lots[0].remainingMicros, 0);
  await handler({ job: 'sweep' });
  assert.equal((await store.loadState(ledger(), 'u2')).reservations.length, 0);
  assert.equal(db.all('usage').length, 1);
  const lines = log.mock.calls.map(call => JSON.parse(call.arguments[0] as string));
  assert.deepEqual(lines.filter(line => line.event), [{ event: 'credit_expiry', users: 1, failed: 0 }, { event: 'credit_sweep', swept: 1, failed: 0 }]);
  // The stale hold raised a flag: its metric line names the kind and the request id only.
  assert.deepEqual(lines.filter(line => line.CreditFlag).map(line => [line.kind, line.ref, line.Env, Object.keys(line).sort()]), [['stale_reservation', 'r-stale', 'test', ['CreditFlag', 'Env', '_aws', 'kind', 'ref']]]);
  assert.ok(!JSON.stringify(lines).includes('u2'));
  await assert.rejects(handler({}), /unknown credit maintenance job/);
  await assert.rejects(handler({ job: 'everything' }), /unknown credit maintenance job/);
});

test('a job that could not finish fails the invocation, so its alarm fires: the sweep and the expiry alike, after doing what they could', async (t) => {
  db = tables();
  const log = t.mock.method(console, 'log', () => {});
  const lines = () => log.mock.calls.map(call => JSON.parse(call.arguments[0] as string)).filter(line => line.event);
  await buy('u1', 'cs_a', new Date(Date.now() - 86_400_000));
  await buy('u2', 'cs_b', new Date(Date.now() - 86_400_000));
  const createdAt = new Date(Date.now() - 2 * STALE_RESERVATION_MS);
  await hold('u1', 'r1', createdAt);
  await hold('u2', 'r2', createdAt);
  failWritesFor('u1');
  await assert.rejects(handler({ job: 'sweep' }), /credit sweep incomplete/);
  assert.deepEqual(lines(), [{ event: 'credit_sweep', swept: 1, failed: 1 }]);
  assert.equal((await store.loadState(ledger(), 'u2')).reservations.length, 0, 'the hold that could be resolved was');

  db = tables();
  log.mock.resetCalls();
  const longAgo = new Date(Date.now() - 400 * 86_400_000);
  await buy('u1', 'cs_old', longAgo);
  await buy('u2', 'cs_older', new Date(longAgo.getTime() - 1_000));
  failWritesFor('u1');
  await assert.rejects(handler({ job: 'expiry' }), /credit expiry incomplete/);
  assert.deepEqual(lines(), [{ event: 'credit_expiry', users: 1, failed: 1 }]);
  assert.equal((await store.loadState(ledger(), 'u2')).lots[0].remainingMicros, 0, 'the lot that could be expired was');
  db.hooks.beforeWrite = null;
  assert.equal((await store.loadState(ledger(), 'u1')).lots[0].remainingMicros, 6_410_256);
  await handler({ job: 'expiry' });
  assert.equal((await store.loadState(ledger(), 'u1')).lots[0].remainingMicros, 0);
});

test('what JARVIS may have absorbed on a stale hold is recorded: the request\'s maximum bill less the estimate charged, never below zero', () => {
  const reservation = { requestId: 'r1', createdAt: start.toISOString(), periodKey: 'm2026-12', allowanceMicros: 0, holds: [], totalMicros: 500_000, workload: 'chat', modelId: 'qwen.qwen3-32b-v1:0', requestBytes: 3_000, maxTokens: 2048, appVersion: null };
  // 5,048 input tokens and 2,048 output tokens on the dearest model (DeepSeek) cost 8,283 micros, billed 16,566.
  assert.equal(staleAbsorbedMax(reservation, DEFAULT_CONFIG, 0), 16_566);
  assert.equal(staleAbsorbedMax(reservation, DEFAULT_CONFIG, 360), 16_206);
  assert.equal(staleAbsorbedMax(reservation, DEFAULT_CONFIG, 20_000), 0);
});
