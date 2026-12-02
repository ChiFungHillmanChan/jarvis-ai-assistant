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

const { expireDue, handler, staleAbsorbedMax, staleCharge, sweepStale } = loadTs('lambda/ai-proxy/maintenance.ts');
const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');
const { STALE_RESERVATION_MS } = loadTs('lambda/ai-proxy/credits.ts');
const store = loadTs('lambda/ai-proxy/credit-store.ts');

const TABLES = { usage: 'usage', period: 'period' };
const start = new Date('2026-12-02T04:00:00.000Z');
const later = (ms: number) => new Date(start.getTime() + ms);
const ledger = () => ({ db, table: 'credits', sleep: async () => {} });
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
    status: 'error', latencyMs: 0, appVersion: '0.6.0', allowanceMicros: 0, topupMicros: 360, unfundedMicros: 0, debtMicros: 0, estimated: true,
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

test('a hold for a model that is no longer priced is estimated at the dearest input price', () => {
  const reservation = { requestId: 'r1', createdAt: start.toISOString(), periodKey: 'm2026-12', allowanceMicros: 0, holds: [], totalMicros: 0, workload: 'chat', modelId: 'gone.model', requestBytes: 3_000, maxTokens: 1, appVersion: null };
  const record = staleCharge('u1', reservation, DEFAULT_CONFIG);
  assert.deepEqual([record.costMicros, record.billedMicros, record.region, record.outputTokens], [740, 1_480, 'unknown', 0]);
});

test('a hold the sweep cannot resolve is counted as failed and does not stop the others', async () => {
  db = tables();
  await buy('u1', 'cs_a'); await buy('u2', 'cs_b');
  await hold('u1', 'r1', start); await hold('u2', 'r2', start);
  // u1's usage row cannot be written.
  db.seed('usage', { userId: 'u1', sk: `${start.toISOString()}#r1` });
  assert.deepEqual(await sweepStale(ledger(), TABLES, DEFAULT_CONFIG, later(STALE_RESERVATION_MS)), { swept: 1, failed: 1 });
  assert.equal((await store.loadState(ledger(), 'u1')).reservations.length, 1, 'nothing was charged without its record');
  assert.equal((await store.loadState(ledger(), 'u2')).reservations.length, 0);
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

test('a job that could not finish fails the invocation, so its alarm fires', async (t) => {
  db = tables();
  t.mock.method(console, 'log', () => {});
  await buy('u1', 'cs_a', new Date(Date.now() - 86_400_000));
  const createdAt = new Date(Date.now() - 2 * STALE_RESERVATION_MS);
  await hold('u1', 'r1', createdAt);
  db.seed('usage', { userId: 'u1', sk: `${createdAt.toISOString()}#r1` });
  await assert.rejects(handler({ job: 'sweep' }), /credit sweep incomplete/);
});

test('what JARVIS may have absorbed on a stale hold is recorded: the request\'s maximum bill less the estimate charged, never below zero', () => {
  const reservation = { requestId: 'r1', createdAt: start.toISOString(), periodKey: 'm2026-12', allowanceMicros: 0, holds: [], totalMicros: 500_000, workload: 'chat', modelId: 'qwen.qwen3-32b-v1:0', requestBytes: 3_000, maxTokens: 2048, appVersion: null };
  // 5,048 input tokens and 2,048 output tokens on the dearest model (DeepSeek) cost 8,283 micros, billed 16,566.
  assert.equal(staleAbsorbedMax(reservation, DEFAULT_CONFIG, 0), 16_566);
  assert.equal(staleAbsorbedMax(reservation, DEFAULT_CONFIG, 360), 16_206);
  assert.equal(staleAbsorbedMax(reservation, DEFAULT_CONFIG, 20_000), 0);
});
