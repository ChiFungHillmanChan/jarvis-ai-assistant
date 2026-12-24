import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadTs } from '../../test-support/load-ts.cjs';

const { acquireLease, cachedConfig, usageItem, readGlobalDaily, addGlobalDailyTotal, queryGrants, putTrial, reserveTrialSlot, createDeps, METER_ATTEMPTS } = loadTs('lambda/ai-proxy/store.ts');
const require = createRequire(import.meta.url);

const ccf = () => Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });
const NOW = new Date(1_800_000_000_000);

test('acquire takes a slot when under the limit', async () => {
  const sent: any[] = [];
  assert.equal(await acquireLease(async (c: any) => { sent.push(c.input); return {}; }, 'lim', 'u1', NOW), true);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].ExpressionAttributeValues, { ':one': 1, ':max': 8, ':now': 1_800_000_000, ':exp': 1_800_000_360 });
  assert.deepEqual(sent[0].Key, { pk: 'inflight#u1' });
});

test('acquire resets a stale lease', async () => {
  const sent: any[] = [];
  let n = 0;
  assert.equal(await acquireLease(async (c: any) => { sent.push(c.input); if (n++ === 0) throw ccf(); return {}; }, 'lim', 'u1', NOW), true);
  assert.equal(sent[1].ConditionExpression, 'expiresAt < :now');
  assert.deepEqual(sent[1].ExpressionAttributeValues, { ':one': 1, ':now': 1_800_000_000, ':exp': 1_800_000_360 });
});

test('acquire refuses when both attempts fail and rethrows other errors', async () => {
  assert.equal(await acquireLease(async () => { throw ccf(); }, 'lim', 'u1', NOW), false);
  await assert.rejects(acquireLease(async () => { throw new Error('boom'); }, 'lim', 'u1', NOW), /boom/);
  let n = 0;
  await assert.rejects(acquireLease(async () => { if (n++ === 0) throw ccf(); throw new Error('boom2'); }, 'lim', 'u1', NOW), /boom2/);
});

/** One in-flight row that evaluates only the two conditional updates acquireLease sends, atomically per call like DynamoDB. */
function inflightTable(row: { n?: number; expiresAt?: number } | undefined) {
  const state = { row: row ? { ...row } : undefined };
  const send = async (c: any) => {
    const { UpdateExpression: update, ConditionExpression: condition, ExpressionAttributeValues: v } = c.input;
    const r = state.row;
    if (update === 'ADD n :one SET expiresAt = :exp' && condition === 'attribute_not_exists(n) OR (n < :max AND expiresAt >= :now)') {
      if (!(r?.n === undefined || (r.n < v[':max'] && r.expiresAt !== undefined && r.expiresAt >= v[':now']))) throw ccf();
      state.row = { n: (r?.n ?? 0) + v[':one'], expiresAt: v[':exp'] };
      return {};
    }
    if (update === 'SET n = :one, expiresAt = :exp' && condition === 'expiresAt < :now') {
      if (!(r?.expiresAt !== undefined && r.expiresAt < v[':now'])) throw ccf();
      state.row = { n: v[':one'], expiresAt: v[':exp'] };
      return {};
    }
    throw new Error(`unexpected command: ${update} / ${condition}`);
  };
  return { state, send };
}

// After a normal release the row is n = 0 with an expiresAt from the last acquire.
const IDLE = { n: 0, expiresAt: 1_800_000_000 - 10 };

test('parallel requests after an idle period all get a slot', async () => {
  const { state, send } = inflightTable(IDLE);
  const granted = await Promise.all(Array.from({ length: 6 }, () => acquireLease(send, 'lim', 'u1', NOW)));
  assert.deepEqual(granted, [true, true, true, true, true, true]);
  assert.equal(state.row!.n, 6);
  assert.equal(state.row!.expiresAt, 1_800_000_360);
});

test('after an idle period a caller past the in-flight max is still refused', async () => {
  const { state, send } = inflightTable(IDLE);
  const granted = await Promise.all(Array.from({ length: 9 }, () => acquireLease(send, 'lim', 'u1', NOW)));
  assert.equal(granted.filter(Boolean).length, 8);
  assert.equal(granted.filter(g => !g).length, 1);
  assert.equal(state.row!.n, 8);
});

test('a lost reset retries the normal acquire once and rethrows its other errors', async () => {
  const sent: any[] = [];
  let n = 0;
  assert.equal(await acquireLease(async (c: any) => { sent.push(c.input); if (n++ < 2) throw ccf(); return {}; }, 'lim', 'u1', NOW), true);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2], sent[0]);
  let m = 0;
  await assert.rejects(acquireLease(async () => { if (m++ < 2) throw ccf(); throw new Error('boom3'); }, 'lim', 'u1', NOW), /boom3/);
});

test('config is cached for 30 seconds', async () => {
  let reads = 0;
  let t = 0;
  const get = cachedConfig(async () => { reads++; return undefined; }, () => t);
  await get();
  assert.equal(reads, 1);
  t = 29_999;
  await get();
  assert.equal(reads, 1);
  t = 30_001;
  await get();
  assert.equal(reads, 2);
});

test('a usage item holds metadata only', () => {
  const item = usageItem({ userId: 'u1', requestId: 'r1', ts: '2026-11-15T04:00:00.000Z', periodKey: 'm2026-11', workload: 'chat', modelId: 'qwen.qwen3-32b-v1:0', region: 'ap-northeast-1', inputTokens: 1, outputTokens: 2, costMicros: 3, billedMicros: 5, status: 'ok', latencyMs: 9, appVersion: null });
  assert.deepEqual(Object.keys(item).sort(), ['appVersion', 'billedMicros', 'costMicros', 'expiresAt', 'inputTokens', 'latencyMs', 'modelId', 'outputTokens', 'periodKey', 'region', 'requestId', 'sk', 'status', 'ts', 'userId', 'workload']);
  assert.equal(item.sk, '2026-11-15T04:00:00.000Z#r1');
  assert.equal(item.expiresAt, 1794715200 + 400 * 86400);
});

test('the global daily total is one strongly consistent read of the Hong Kong day counter, 0 when absent', async () => {
  const sent: any[] = [];
  const at = new Date('2026-11-15T16:30:00Z'); // 00:30 on 16 Nov in Hong Kong
  assert.equal(await readGlobalDaily(async (c: any) => { sent.push(c); return { Item: { pk: 'day#global#2026-11-16', billedMicros: 4_200 } }; }, 'lim', at), 4_200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].constructor.name, 'GetCommand');
  assert.deepEqual(sent[0].input, { TableName: 'lim', Key: { pk: 'day#global#2026-11-16' }, ConsistentRead: true });
  assert.equal(await readGlobalDaily(async () => ({}), 'lim', at), 0);
  const before = new Date('2026-11-15T15:59:59Z'); // 23:59:59 on 15 Nov in Hong Kong
  await readGlobalDaily(async (c: any) => { sent.push(c); return {}; }, 'lim', before);
  assert.deepEqual(sent[1].input.Key, { pk: 'day#global#2026-11-15' });
});

test('adding to the global daily total is one atomic ADD on the Hong Kong day counter that expires after two days', async () => {
  const sent: any[] = [];
  const at = new Date('2026-11-15T16:30:00Z');
  const total = await addGlobalDailyTotal(async (c: any) => { sent.push(c); return { Attributes: { billedMicros: 9_818 } }; }, 'lim', 818, at);
  assert.equal(total, 9_818);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].constructor.name, 'UpdateCommand');
  assert.deepEqual(sent[0].input, {
    TableName: 'lim',
    Key: { pk: 'day#global#2026-11-16' },
    UpdateExpression: 'ADD billedMicros :b SET expiresAt = :exp',
    ExpressionAttributeValues: { ':b': 818, ':exp': Math.floor(at.getTime() / 1000) + 2 * 86_400 },
    ReturnValues: 'UPDATED_NEW',
  });
  await assert.rejects(addGlobalDailyTotal(async () => { throw new Error('boom'); }, 'lim', 1, at), /boom/);
});

test('grants are read page by page, strongly consistent only when asked', async () => {
  const sent: any[] = [];
  const send = async (c: any) => { sent.push(c.input); return sent.length === 1 ? { Items: [{ grantId: 'a' }], LastEvaluatedKey: { userId: 'u1', grantId: 'a' } } : { Items: [{ grantId: 'b' }] }; };
  assert.deepEqual(await queryGrants(send, 'grants', 'u1', true), [{ grantId: 'a' }, { grantId: 'b' }]);
  assert.deepEqual(sent, [
    { TableName: 'grants', KeyConditionExpression: 'userId = :u', ExpressionAttributeValues: { ':u': 'u1' }, ExclusiveStartKey: undefined, ConsistentRead: true },
    { TableName: 'grants', KeyConditionExpression: 'userId = :u', ExpressionAttributeValues: { ':u': 'u1' }, ExclusiveStartKey: { userId: 'u1', grantId: 'a' }, ConsistentRead: true },
  ]);
  sent.length = 0;
  await queryGrants(async (c: any) => { sent.push(c.input); return {}; }, 'grants', 'u1', false);
  assert.equal(sent[0].ConsistentRead, false);
});

test('the trial is one conditional put: true when written, false when the row exists, other errors rethrown', async () => {
  const item = { userId: 'u1', grantId: 'auto-trial', type: 'trial', creditMicros: 1_000_000, validFrom: 'a', validUntil: 'b', createdAt: 'a', createdBy: 'auto-trial' };
  const sent: any[] = [];
  assert.equal(await putTrial(async (c: any) => { sent.push([c.constructor.name, c.input]); return {}; }, 'grants', item), true);
  assert.deepEqual(sent, [['PutCommand', { TableName: 'grants', Item: item, ConditionExpression: 'attribute_not_exists(userId)' }]]);
  assert.equal(await putTrial(async () => { throw ccf(); }, 'grants', item), false);
  await assert.rejects(putTrial(async () => { throw new Error('boom'); }, 'grants', item), /boom/);
});

test('a day\'s trial place is one conditional update on the counter row: true when taken, false when the day is full, other errors rethrown', async () => {
  const sent: any[] = [];
  assert.equal(await reserveTrialSlot(async (c: any) => { sent.push([c.constructor.name, c.input]); return {}; }, 'grants', 'u1', '2026-11-15', 5), true);
  assert.deepEqual(sent, [['UpdateCommand', {
    TableName: 'grants',
    Key: { userId: '#auto-trial-day', grantId: '2026-11-15' },
    UpdateExpression: 'ADD #u :user',
    ConditionExpression: 'attribute_not_exists(#u) OR contains(#u, :id) OR size(#u) < :max',
    ExpressionAttributeNames: { '#u': 'userIds' },
    ExpressionAttributeValues: { ':user': new Set(['u1']), ':id': 'u1', ':max': 5 },
  }]]);
  assert.equal(await reserveTrialSlot(async () => { throw ccf(); }, 'grants', 'u1', '2026-11-15', 5), false);
  await assert.rejects(reserveTrialSlot(async () => { throw new Error('boom'); }, 'grants', 'u1', '2026-11-15', 5), /boom/);
  // The SDK sends the one-user set as a DynamoDB string set, which is what ADD and contains() need.
  const { marshall } = require('@aws-sdk/util-dynamodb');
  assert.deepEqual(marshall(sent[0][1].ExpressionAttributeValues), { ':user': { SS: ['u1'] }, ':id': { S: 'u1' }, ':max': { N: '5' } });
});

test('the proxy reads grants eventually consistent on every request and strongly consistent only before a trial is written', async (t) => {
  const sent: any[] = [];
  const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
  t.mock.method(DynamoDBDocumentClient, 'from', () => ({ send: async (c: any) => { sent.push([c.constructor.name, c.input]); return {}; } }));
  const deps = createDeps({ AI_LIMITS_TABLE: 'lim', AI_USAGE_TABLE: 'usage', AI_PERIOD_TABLE: 'period', AI_GRANTS_TABLE: 'grants', AI_CONFIG_TABLE: 'config', USER_META_TABLE: 'meta', ENV: 'test' });
  const grantReads = () => sent.filter(([name, input]) => name === 'QueryCommand' && input.TableName === 'grants').map(([, input]) => input.ConsistentRead);

  await deps.loadUser('u1');
  assert.deepEqual(grantReads(), [false]);
  sent.length = 0;
  // A stale read here could miss a grant written a moment ago and hand out a trial the user must not get.
  await deps.loadGrants('u1');
  assert.deepEqual(grantReads(), [true]);

  sent.length = 0;
  assert.equal(await deps.reserveTrial('u1', '2026-11-15', 5), true);
  assert.equal(await deps.createTrial({ userId: 'u1', grantId: 'auto-trial' }), true);
  assert.deepEqual(sent.map(([name, input]) => [name, input.TableName, input.Key ?? input.Item]), [
    ['UpdateCommand', 'grants', { userId: '#auto-trial-day', grantId: '2026-11-15' }],
    ['PutCommand', 'grants', { userId: 'u1', grantId: 'auto-trial' }],
  ]);
});

// ---- The proxy's own wiring of top-up credit (review I6, M-e) ----

const { createFakeDynamo } = require('../../test-support/fake-dynamo.cjs');
const ROUTES: Record<string, string> = { GetCommand: 'get', QueryCommand: 'query', PutCommand: 'put', DeleteCommand: 'delete', UpdateCommand: 'update', TransactWriteCommand: 'transact' };
const ENV = { AI_LIMITS_TABLE: 'lim', AI_USAGE_TABLE: 'usage', AI_PERIOD_TABLE: 'period', AI_GRANTS_TABLE: 'grants', AI_CONFIG_TABLE: 'config', USER_META_TABLE: 'meta', AI_CREDITS_TABLE: 'credits', ENV: 'test' };
const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');

/** createDeps as the Lambda builds it, with the DynamoDB client replaced by in-memory tables. `sleep` replaces the meter's wait between attempts. */
function wired(t: any, db = createFakeDynamo({
  credits: { key: ['pk', 'sk'], indexes: { 'due-index': ['due', 'dueAt'] } }, usage: { key: ['userId', 'sk'] }, period: { key: ['userId', 'periodKey'] }, config: { key: ['config'] },
}), sleep?: (ms: number) => Promise<void>) {
  const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
  t.mock.method(DynamoDBDocumentClient, 'from', () => ({ send: (command: any) => db[ROUTES[command.constructor.name]](command.input) }));
  const deps = createDeps(ENV, sleep);
  t.mock.restoreAll();
  return { db, deps };
}

const AT = new Date('2026-11-15T04:00:00.000Z');
const lotRow = (lotId: string, remainingMicros: number) => ({
  pk: 'user#u1', sk: `a#lot#${lotId}`, userId: 'u1', lotId, paymentIntentId: `pi_${lotId}`, hkdPaidCents: 5_000, rateE4: 78_000, usdMicros: 6_410_256, remainingMicros,
  refundedCents: 0, refundedMicros: 0, expiredMicros: 0, expiredReturnedMicros: 0, debtPaidMicros: 0, purchasedAt: '2026-11-01T00:00:00.000Z', expiresAt: '2027-11-01T00:00:00.000Z', due: 'lot', dueAt: '2027-11-01T00:00:00.000Z',
});
const hold = (requestId: string, over: Record<string, unknown> = {}) => ({ requestId, periodKey: 'm2026-11', allowanceMicros: 0, lotMicros: 100_000, exact: true, workload: 'chat', modelId: 'qwen.qwen3-32b-v1:0', requestBytes: 900, maxTokens: 2048, appVersion: '0.6.0', ...over });
const record = (requestId: string, billedMicros: number, over: Record<string, unknown> = {}) => ({
  userId: 'u1', requestId, ts: AT.toISOString(), periodKey: 'm2026-11', workload: 'chat', modelId: 'qwen.qwen3-32b-v1:0', region: 'ap-northeast-1',
  inputTokens: 1000, outputTokens: 500, costMicros: Math.ceil(billedMicros / 2), billedMicros, status: 'ok', latencyMs: 12, appVersion: '0.6.0', ...over,
});

test('the proxy as wired charges a request its real cost: the lot falls by what was billed, the rest of the hold is freed, and the usage row and the period say the same', async (t) => {
  const { db, deps } = wired(t);
  db.seed('credits', { pk: 'user#u1', sk: 'a#acct', userId: 'u1', version: 1, debtMicros: 0, disputes: [] });
  db.seed('credits', lotRow('cs_a', 6_410_256));
  assert.equal((await deps.credits.load('u1')).lots[0].remainingMicros, 6_410_256);
  const reserved = await deps.credits.reserve('u1', hold('r1'), AT);
  assert.deepEqual([reserved.ok, reserved.reservation.totalMicros], [true, 100_000]);
  assert.equal(db.all('credits').filter((row: any) => row.sk === 'a#res#r1').length, 1);

  const split = await deps.credits.settle(record('r1', 1_090), 78_000, AT);
  assert.deepEqual(split, { allowanceMicros: 0, topupMicros: 1_090, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_a', micros: 1_090 }] });
  const state = await deps.credits.load('u1');
  assert.deepEqual([state.lots[0].remainingMicros, state.reservations], [6_410_256 - 1_090, []]);
  const { expiresAt, ...row } = db.item('usage', { userId: 'u1', sk: `${AT.toISOString()}#r1` });
  assert.deepEqual(row, {
    userId: 'u1', sk: `${AT.toISOString()}#r1`, requestId: 'r1', ts: AT.toISOString(), periodKey: 'm2026-11', workload: 'chat', modelId: 'qwen.qwen3-32b-v1:0', region: 'ap-northeast-1',
    inputTokens: 1000, outputTokens: 500, costMicros: 545, billedMicros: 1_090, status: 'ok', latencyMs: 12, appVersion: '0.6.0',
    // The credit part's HK$ value at the lot's own 7.80, kept exact (cents times 100,000,000).
    allowanceMicros: 0, topupMicros: 1_090, unfundedMicros: 0, debtMicros: 0, creditCentsE8: 1_090 * 78_000, estimated: false,
  });
  assert.ok(Number.isSafeInteger(expiresAt));
  assert.deepEqual(db.item('period', { userId: 'u1', periodKey: 'm2026-11' }), {
    userId: 'u1', periodKey: 'm2026-11', billedMicros: 0, topupMicros: 1_090, unfundedMicros: 0, debtMicros: 0, costMicros: 545, requests: 1, billed_chat: 1_090, requests_chat: 1,
    credit_chat: 1_090, creditCentsE8_chat: 1_090 * 78_000, updatedAt: AT.toISOString(), hkdRateE4: 78_000,
  });
  // The same settlement again finds no hold and writes nothing.
  assert.equal(await deps.credits.settle(record('r1', 1_090), 78_000, AT), null);
  assert.equal((await deps.credits.load('u1')).lots[0].remainingMicros, 6_410_256 - 1_090);
  assert.equal(db.all('usage').length, 1);

  // A dearer request, part of it on the allowance: each amount lands where it belongs.
  await deps.credits.reserve('u1', hold('r2', { allowanceMicros: 300, exact: false }), AT);
  assert.deepEqual(await deps.credits.settle(record('r2', 50_300), 77_500, AT), { allowanceMicros: 300, topupMicros: 50_000, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_a', micros: 50_000 }] });
  assert.equal((await deps.credits.load('u1')).lots[0].remainingMicros, 6_410_256 - 1_090 - 50_000);
  const period = db.item('period', { userId: 'u1', periodKey: 'm2026-11' });
  assert.deepEqual([period.billedMicros, period.topupMicros, period.requests, period.billed_chat], [300, 51_090, 2, 51_390]);
  // The feature's credit part and its HK$ value add up beside the total; the 300 on the allowance is not in them.
  assert.deepEqual([period.credit_chat, period.creditCentsE8_chat], [51_090, 51_090 * 78_000]);
  // The period keeps the HK$ rate of its first request, though this one was settled at another.
  assert.equal(period.hkdRateE4, 78_000);

  // A hold given back unused costs nothing.
  await deps.credits.reserve('u1', hold('r3'), AT);
  await deps.credits.release('u1', 'r3', AT);
  const after = await deps.credits.load('u1');
  assert.deepEqual([after.lots[0].remainingMicros, after.reservations], [6_410_256 - 1_090 - 50_000, []]);
  assert.equal(db.all('usage').length, 2);
});

test('the proxy as wired records a debt for cost whose held credit was refunded meanwhile, on the usage row and the period', async (t) => {
  const { db, deps } = wired(t);
  db.seed('credits', { pk: 'user#u1', sk: 'a#acct', userId: 'u1', version: 1, debtMicros: 0, disputes: [] });
  db.seed('credits', lotRow('cs_a', 6_410_256));
  await deps.credits.reserve('u1', hold('r1'), AT);
  const creditStore = loadTs('lambda/ai-proxy/credit-store.ts');
  await creditStore.applyRefund({ db, table: 'credits', sleep: async () => {} }, 'u1', { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000 }, AT);
  assert.deepEqual(await deps.credits.settle(record('r1', 5_000), 78_000, AT), { allowanceMicros: 0, topupMicros: 0, unfundedMicros: 0, debtMicros: 5_000, lots: [] });
  const state = await deps.credits.load('u1');
  assert.deepEqual([state.lots[0].remainingMicros, state.debtMicros, state.reservations], [0, 5_000, []]);
  const row = db.item('usage', { userId: 'u1', sk: `${AT.toISOString()}#r1` });
  assert.deepEqual([row.billedMicros, row.allowanceMicros, row.topupMicros, row.unfundedMicros, row.debtMicros], [5_000, 0, 0, 0, 5_000]);
  const period = db.item('period', { userId: 'u1', periodKey: 'm2026-11' });
  assert.deepEqual([period.billedMicros, period.topupMicros, period.debtMicros, period.billed_chat], [0, 0, 5_000, 5_000]);
  // What is owed is the user's own cost too: it is valued at the rate of the lot it is recorded against.
  assert.deepEqual([period.credit_chat, period.creditCentsE8_chat], [5_000, 5_000 * 78_000]);
  assert.deepEqual(db.all('credits').filter((r: any) => r.pk === 'user#u1' && /^[hn]#/.test(r.sk) && r.ref === 'r1').map((r: any) => [r.sk[0], r.kind, r.usdMicros ?? r.debtMicros]), [['h', 'debt', 5_000], ['n', 'debt', 5_000]]);
});

test('the allowance meter as wired fixes a period\'s HK$ rate at its first request: a later change of the setting does not move it', async (t) => {
  const { db, deps } = wired(t);
  await deps.meter(record('r1', 1_090));
  assert.equal(db.item('period', { userId: 'u1', periodKey: 'm2026-11' }).hkdRateE4, DEFAULT_CONFIG.hkdPerUsdE4);
  // The setting changes. A new instance reads it at once.
  db.seed('config', { config: 'current', body: JSON.stringify({ ...DEFAULT_CONFIG, hkdPerUsdE4: 77_500 }) });
  const later = wired(t, db).deps;
  assert.equal((await later.loadConfig()).hkdPerUsdE4, 77_500, 'the new rate is in force');
  await later.meter(record('r2', 1_090));
  await later.meter(record('r3', 1_090, { periodKey: 'm2026-12' }));
  const period = db.item('period', { userId: 'u1', periodKey: 'm2026-11' });
  assert.deepEqual([period.requests, period.billedMicros, period.hkdRateE4], [2, 2_180, 78_000]);
  assert.equal(db.item('period', { userId: 'u1', periodKey: 'm2026-12' }).hkdRateE4, 77_500, 'a period first used after the change takes the new rate');
  // The same record again writes nothing: the period is not counted twice.
  await later.meter(record('r2', 1_090));
  assert.equal(db.item('period', { userId: 'u1', periodKey: 'm2026-11' }).requests, 2);
});

test('the allowance used so far is read with strong consistency, so a request cannot be admitted on a figure from before the last meter write', async (t) => {
  const { db, deps } = wired(t);
  assert.equal(await deps.periodUsed('u1', 'm2026-11'), 0);
  await deps.meter(record('r1', 1_090));
  assert.equal(await deps.periodUsed('u1', 'm2026-11'), 1_090);
  const reads = db.log.filter((entry: any) => entry.kind === 'Get' && entry.input.TableName === 'period').map((entry: any) => entry.input);
  assert.deepEqual(reads, Array(2).fill({ TableName: 'period', Key: { userId: 'u1', periodKey: 'm2026-11' }, ConsistentRead: true }));
});

// ---- The allowance meter when two of a user's requests finish together (audit meter-conflict-drops-charge) ----

/** What DynamoDB answers while another transaction is still writing the user's period row. */
const conflict = () => Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'TransactionConflict' }] });

/** The proxy as wired, where the first `conflicts` meter transactions are cancelled for a conflict. The waits are recorded, not slept. */
function contended(t: any, conflicts: number) {
  const waits: number[] = [];
  const { db, deps } = wired(t, undefined, async (ms: number) => { waits.push(ms); });
  const state = { sent: 0 };
  db.hooks.beforeWrite = async (kind: string) => { if (kind === 'Transact' && state.sent++ < conflicts) throw conflict(); };
  return { db, deps, waits, state };
}

test('a meter write cancelled for a conflict with another of the user\'s requests is sent again after a short random wait, and the charge is recorded', async (t) => {
  assert.equal(METER_ATTEMPTS, 7);
  for (const conflicts of [1, 2, METER_ATTEMPTS - 1]) {
    const { db, deps, waits, state } = contended(t, conflicts);
    await deps.meter(record('r1', 1_090));
    assert.equal(state.sent, conflicts + 1, `${conflicts} conflicts`);
    assert.equal(db.all('usage').length, 1, `${conflicts} conflicts: the usage row is written`);
    const period = db.item('period', { userId: 'u1', periodKey: 'm2026-11' });
    assert.deepEqual([period.requests, period.billedMicros, period.billed_chat], [1, 1_090, 1_090], `${conflicts} conflicts: the period is counted once`);
    // One wait before each further attempt, as mutate() waits in the credit code: at most 400 ms in all.
    assert.equal(waits.length, conflicts);
    waits.forEach((ms, i) => assert.ok(Number.isInteger(ms) && ms >= 0 && ms < 20 * Math.min(i + 1, 5), `wait ${i + 1} was ${ms} ms`));
  }
});

test('the meter gives up only after every attempt met a conflict: nothing is written and the caller is told', async (t) => {
  const { db, deps, waits, state } = contended(t, Infinity);
  await assert.rejects(deps.meter(record('r1', 1_090)), { name: 'TransactionCanceledException' });
  assert.equal(state.sent, METER_ATTEMPTS);
  assert.equal(waits.length, METER_ATTEMPTS - 1);
  assert.deepEqual([db.all('usage'), db.all('period')], [[], []]);
});

test('a usage row that is already there means the request is recorded: the meter succeeds without waiting, after a conflict too', async (t) => {
  // The first write was applied and its answer lost: the request is sent again with the same record.
  const again = contended(t, 0);
  await again.deps.meter(record('r1', 1_090));
  await again.deps.meter(record('r1', 1_090));
  assert.equal(again.db.all('usage').length, 1);
  assert.equal(again.db.item('period', { userId: 'u1', periodKey: 'm2026-11' }).requests, 1);
  assert.deepEqual(again.waits, []);

  // A conflict, and by the next attempt the row is there.
  const raced = contended(t, 1);
  raced.db.seed('usage', { userId: 'u1', sk: `${AT.toISOString()}#r1` });
  await raced.deps.meter(record('r1', 1_090));
  assert.equal(raced.state.sent, 2);
  assert.equal(raced.db.item('period', { userId: 'u1', periodKey: 'm2026-11' }), undefined, 'the period was counted by the write that made the row');
});

test('any other failure of the meter write is thrown at once: only a conflict is a lost race', async (t) => {
  const failures = [
    new Error('socket hang up'),
    Object.assign(new Error('x'), { name: 'ProvisionedThroughputExceededException' }),
    // Cancelled, but for a reason that sending again would not cure.
    Object.assign(new Error('x'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: 'ValidationError' }] }),
    Object.assign(new Error('x'), { name: 'TransactionCanceledException' }),
  ];
  for (const failure of failures) {
    const { db, deps, waits, state } = contended(t, 0);
    db.hooks.beforeWrite = async (kind: string) => { if (kind === 'Transact') { state.sent++; throw failure; } };
    await assert.rejects(deps.meter(record('r1', 1_090)), (error: unknown) => error === failure);
    assert.deepEqual([state.sent, waits], [1, []]);
  }
});

test('a ledger write the database refuses is logged by the proxy as wired with kinds and reason codes only: no user, request, lot or amount', async (t) => {
  const { db, deps } = wired(t);
  db.seed('credits', { pk: 'user#u1', sk: 'a#acct', userId: 'u1', version: 1, debtMicros: 0, disputes: [] });
  db.seed('credits', lotRow('cs_a', 6_410_256));
  await deps.credits.reserve('u1', hold('r1'), AT);
  // The usage row of this request exists already, so the settlement cannot be written.
  db.seed('usage', { userId: 'u1', sk: `${AT.toISOString()}#r1` });
  const log = t.mock.method(console, 'log', () => {});
  await assert.rejects(deps.credits.settle(record('r1', 1_090), 78_000, AT), { name: 'CreditWriteRejectedError', message: 'credit_write_rejected' });
  const lines = log.mock.calls.map(call => call.arguments[0] as string);
  log.mock.restore();
  assert.deepEqual(lines.map(line => JSON.parse(line)), [{ event: 'credit_write_rejected', items: [{ index: 3, op: 'Put', table: 'usage', code: 'ConditionalCheckFailed' }] }]);
  assert.ok(!/u1|r1|cs_a|1090|6410256|2026/.test(lines.join()));
  // Nothing was debited and the hold is still there for the sweep.
  const state = await deps.credits.load('u1');
  assert.deepEqual([state.lots[0].remainingMicros, state.reservations.length], [6_410_256, 1]);
});

// ---- Direct providers must fail in time for the Bedrock models (audit direct-open-timeout-exceeds-lambda) ----

test('a direct provider that sends no answer is given up after 25 seconds and is not asked again', async (t) => {
  const { CATALOG } = loadTs('lambda/ai-proxy/config.ts');
  const { SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');
  t.mock.method(SecretsManagerClient.prototype, 'send', async () => ({ SecretString: 'test-key' }));
  // The provider accepts the request and never answers; it honours the abort the client sends at its timeout. No network is used.
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', (url: any, init: any) => {
    requests.push(String(url));
    return new Promise((_resolve, reject) => { init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))); });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const turn = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  const deps = createDeps({ ...ENV, ANTHROPIC_SECRET_NAME: 'anthropic', OPENAI_SECRET_NAME: 'openai' });
  for (const model of ['claude-haiku-5-5', 'gpt-6-luna']) {
    requests.length = 0;
    let outcome = 'waiting';
    deps.openStream(CATALOG[model], { modelId: model, messages: [{ role: 'user', content: [{ text: 'hi' }] }], inferenceConfig: { maxTokens: 16 } })
      .then(() => { outcome = 'opened'; }, () => { outcome = 'failed'; });
    await turn();
    assert.deepEqual([requests.length, outcome], [1, 'waiting'], model);
    t.mock.timers.tick(24_999);
    await turn();
    assert.equal(outcome, 'waiting', `${model}: still inside the 25 seconds`);
    t.mock.timers.tick(1);
    await turn();
    assert.equal(outcome, 'failed', `${model}: the open throws, so converse moves on to the next model`);
    // The candidate loop in converse is the retry: the client itself sends nothing more.
    for (let i = 0; i < 10; i++) { t.mock.timers.tick(30_000); await turn(); }
    assert.equal(requests.length, 1, `${model}: one request only`);
  }
});

test('a stored config row that fails validation pauses the service and is logged as config_invalid at every read of it, not once per container', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: AT.getTime() });
  const db = createFakeDynamo({ config: { key: ['config'] } });
  // A multiplier below 100% would sell below cost: parseConfig refuses the row.
  db.seed('config', { config: 'current', body: JSON.stringify({ ...DEFAULT_CONFIG, multiplierBps: 5_000 }) });
  const { deps } = wired(t, db);
  const log = t.mock.method(console, 'log', () => {});
  const lines = () => log.mock.calls.map(call => call.arguments[0]);

  assert.equal((await deps.loadConfig()).globalPause, true);
  assert.deepEqual(lines(), ['{"event":"config_invalid"}']);
  // Inside the 30 seconds the row is not read again, so nothing more is logged.
  await deps.loadConfig();
  assert.equal(lines().length, 1);
  // Each later read that still finds the row invalid says so: the metric keeps counting while the fault lasts.
  for (const count of [2, 3]) {
    t.mock.timers.tick(30_001);
    assert.equal((await deps.loadConfig()).globalPause, true);
    assert.deepEqual(lines(), Array(count).fill('{"event":"config_invalid"}'));
  }
  // The row is repaired: the pause ends and no further line is written.
  db.seed('config', { config: 'current', body: JSON.stringify(DEFAULT_CONFIG) });
  t.mock.timers.tick(30_001);
  assert.equal((await deps.loadConfig()).globalPause, false);
  assert.equal(lines().length, 3);
});

test('the spend alarms as wired write the four metrics of namespace Jarvis/AiProxy for this env, one line each', (t) => {
  const { deps } = wired(t);
  const log = t.mock.method(console, 'log', () => {});
  deps.dailyAlarm('abc123');
  deps.globalLevelAlarm('GlobalDailyHalfReached');
  deps.globalLevelAlarm('GlobalDaily80Reached');
  deps.globalCeilingAlarm();
  const lines = log.mock.calls.map(call => JSON.parse(call.arguments[0]));
  assert.deepEqual(lines.map(line => line._aws.CloudWatchMetrics), ['UserDailyHighSpend', 'GlobalDailyHalfReached', 'GlobalDaily80Reached', 'GlobalDailyCeilingReached'].map(
    Name => [{ Namespace: 'Jarvis/AiProxy', Dimensions: [['Env']], Metrics: [{ Name, Unit: 'Count' }] }]));
  assert.deepEqual(lines.map(line => line.Env), ['test', 'test', 'test', 'test']);
  assert.deepEqual(lines.map(line => [line.UserDailyHighSpend, line.GlobalDailyHalfReached, line.GlobalDaily80Reached, line.GlobalDailyCeilingReached]), [
    [1, undefined, undefined, undefined], [undefined, 1, undefined, undefined], [undefined, undefined, 1, undefined], [undefined, undefined, undefined, 1],
  ]);
});

test('the proxy reads its own env ceiling when no config row is stored', async (t) => {
  for (const [env, cap] of [['prod', 20_000_000], ['dev', 5_000_000], ['sandbox', 10_000_000]] as [string, number][]) {
    const db = createFakeDynamo({ config: { key: ['config'] } });
    const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
    t.mock.method(DynamoDBDocumentClient, 'from', () => ({ send: (command: any) => db[ROUTES[command.constructor.name]](command.input) }));
    const deps = createDeps({ ...ENV, ENV: env });
    t.mock.restoreAll();
    assert.equal((await deps.loadConfig()).globalDailyCapMicros, cap, env);
  }
});
