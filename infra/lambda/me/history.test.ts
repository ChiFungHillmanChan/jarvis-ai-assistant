import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadTs } from '../../test-support/load-ts.cjs';
import { createFakeDynamo } from '../../test-support/fake-dynamo.cjs';

// The handler builds its client when it loads, so the client is replaced first. No AWS call is made.
const require = createRequire(import.meta.url);
const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
const tables = () => createFakeDynamo({
  credits: { key: ['pk', 'sk'], indexes: { 'due-index': ['due', 'dueAt'] } }, usage: { key: ['userId', 'sk'] },
  period: { key: ['userId', 'periodKey'] }, config: { key: ['config'] },
});
let db = tables();
let failing = false;
const ROUTES: Record<string, string> = { GetCommand: 'get', QueryCommand: 'query', PutCommand: 'put', DeleteCommand: 'delete', TransactWriteCommand: 'transact' };
DynamoDBDocumentClient.from = () => ({ send: async (command: any) => { if (failing) throw new Error('SECRET-FAILURE for a@example.com'); return (db as any)[ROUTES[command.constructor.name]](command.input); } });
Object.assign(process.env, { AI_CREDITS_TABLE: 'credits', AI_USAGE_TABLE: 'usage', AI_PERIOD_TABLE: 'period', AI_CONFIG_TABLE: 'config' });

const { handler, DEFAULT_PAGE, MAX_PAGE } = loadTs('lambda/me/history.ts');
const store = loadTs('lambda/ai-proxy/credit-store.ts');
const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');
const { HISTORY_KINDS } = loadTs('lambda/ai-proxy/credits.ts');
const { documented, paths } = require('../../test-support/readme-contract.cjs');

const event = (routeKey: string, query: Record<string, string> = {}, sub: unknown = 'u1'): any => ({ routeKey, queryStringParameters: query, requestContext: { authorizer: { jwt: { claims: { sub } } } } });
const call = async (routeKey: string, query: Record<string, string> = {}, sub: unknown = 'u1') => {
  const response = await handler(event(routeKey, query, sub));
  return { status: response.statusCode, body: JSON.parse(response.body) };
};
const time = (i: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString();
const requestId = (i: number) => `1b4e28ba-2fa1-4d2b-a5e7-${String(i).padStart(12, '0')}`;
function usageRow(userId: string, i: number, over: Record<string, unknown> = {}) {
  return {
    userId, sk: `${time(i)}#${requestId(i)}`, requestId: requestId(i), ts: time(i), periodKey: 'm2026-12', workload: 'chat', modelId: 'qwen.qwen3-32b-v1:0', region: 'ap-northeast-1',
    inputTokens: 10 + i, outputTokens: 5, costMicros: 3, billedMicros: 6, status: 'ok', latencyMs: 9, appVersion: '0.6.0', expiresAt: 1, ...over,
  };
}
const ledger = () => ({ db, table: 'credits', sleep: async () => {} });
const buy = (userId: string, lotId: string, i: number) => store.recordPurchase(ledger(), userId, { lotId, paymentIntentId: `pi_${lotId}`, hkdPaidCents: 5_000, rateE4: 78_000, purchasedAt: time(i), expiryMonths: 12 }, new Date(time(i)));

test('GET /usage returns the caller’s requests newest first, in pages, against the contract shape', async () => {
  db = tables(); failing = false;
  for (let i = 0; i < 5; i++) db.seed('usage', usageRow('u1', i));
  db.seed('usage', usageRow('u1', 5, { billedMicros: 6_000_000, allowanceMicros: 2_000_000, topupMicros: 4_000_000, unfundedMicros: 0, creditCentsE8: 4_000_000 * 77_500, estimated: false }));
  db.seed('usage', usageRow('u2', 9));
  db.seed('period', { userId: 'u1', periodKey: 'm2026-12', hkdRateE4: 78_000 });
  const first = await call('GET /usage', { limit: '4' });
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.body), ['items', 'next_cursor']);
  assert.deepEqual(first.body.items.map((item: any) => item.time), [time(5), time(4), time(3), time(2)]);
  assert.deepEqual(first.body.items[0], {
    // US$2 of allowance at the period's 7.80 and US$4 from a lot bought at 7.75: HK$15.60 + HK$31.00.
    request_id: requestId(5), time: time(5), feature: 'chat', model: 'qwen.qwen3-32b-v1:0', input_tokens: 15, output_tokens: 5, billed_usd_micros: 6_000_000, billed_hkd: '46.60', status: 'ok',
    funding_source: 'mixed', allowance_usd_micros: 2_000_000, topup_usd_micros: 4_000_000, debt_usd_micros: 0, estimated: false,
  });
  assert.deepEqual([first.body.items[1].funding_source, first.body.items[1].billed_hkd], ['allowance', '0.00']);
  assert.match(first.body.next_cursor, /^[A-Za-z0-9_-]+$/);
  const second = await call('GET /usage', { limit: '4', cursor: first.body.next_cursor });
  assert.deepEqual([second.body.items.map((item: any) => item.time), second.body.next_cursor], [[time(1), time(0)], null]);
  // Another user's token sees only that user's rows, with the same cursor.
  const other = await call('GET /usage', { cursor: first.body.next_cursor }, 'u2');
  assert.deepEqual(other.body.items.map((item: any) => item.time), []);
  assert.deepEqual((await call('GET /usage', {}, 'u2')).body.items.map((item: any) => item.request_id), [requestId(9)]);
});

test('GET /usage returns 50 rows by default and never more than 100', async () => {
  db = tables(); failing = false;
  for (let i = 0; i < 130; i++) db.seed('usage', usageRow('u1', i));
  assert.deepEqual([DEFAULT_PAGE, MAX_PAGE], [50, 100]);
  assert.equal((await call('GET /usage')).body.items.length, 50);
  assert.equal((await call('GET /usage', { limit: '100' })).body.items.length, 100);
  for (const limit of ['101', '0', '-1', '1.5', 'ten', '1000']) {
    const response = await call('GET /usage', { limit });
    assert.deepEqual([response.status, response.body], [400, { error: 'invalid_limit' }], limit);
  }
});

test('a cursor this API did not issue is refused, and can never name another user’s partition', async () => {
  db = tables(); failing = false;
  db.seed('usage', usageRow('u1', 1));
  const encode = (text: string) => Buffer.from(text).toString('base64url');
  for (const cursor of ['not base64!', encode('h#2026-12-01T00:00:00.000Z#purchase#cs_a'), encode('{"userId":"u2","sk":"x"}'), encode('u2'), 'a'.repeat(600)]) {
    const response = await call('GET /usage', { cursor });
    assert.deepEqual([response.status, response.body], [400, { error: 'invalid_cursor' }], cursor);
  }
  for (const cursor of ['not base64!', encode(`${time(1)}#${requestId(1)}`), encode('a#acct'), encode('n#2026-12-01T00:00:00.000Z#refund#re_1')]) {
    const response = await call('GET /billing/history', { cursor });
    assert.deepEqual([response.status, response.body], [400, { error: 'invalid_cursor' }], cursor);
  }
  // A well-formed cursor is only ever a position inside the caller's own rows.
  db.log.length = 0;
  await call('GET /usage', { cursor: encode(`${time(1)}#${requestId(1)}`) });
  const [query] = db.log.filter((entry: any) => entry.kind === 'Query');
  assert.deepEqual(query.input.ExclusiveStartKey, { userId: 'u1', sk: `${time(1)}#${requestId(1)}` });
  assert.deepEqual(query.input.ExpressionAttributeValues, { ':u': 'u1' });
});

test('GET /usage shows each request in HK$: the allowance part at its period’s own rate, each lot’s part at that lot’s rate, added exactly and rounded once', async () => {
  db = tables(); failing = false;
  // December was first used at 7.82; November at 7.80; October's row carries no rate (it was last used before rates were recorded).
  db.seed('period', { userId: 'u1', periodKey: 'm2026-12', hkdRateE4: 78_200 });
  db.seed('period', { userId: 'u1', periodKey: 'm2026-11', hkdRateE4: 78_000 });
  db.seed('period', { userId: 'u1', periodKey: 'm2026-10', billedMicros: 5 });
  db.seed('period', { userId: 'u2', periodKey: 'm2026-12', hkdRateE4: 90_000 });
  // The settings now say 7.75.
  db.seed('config', { config: 'current', body: JSON.stringify({ ...DEFAULT_CONFIG, hkdPerUsdE4: 77_500 }) });
  // Paid by the allowance and by two lots, bought at 7.80 and at 7.75:
  //   3,333,333 x 7.82 = 2606.666406 cents, 1,234,567 x 7.80 = 962.96226, 2,346,458 x 7.75 = 1818.50495; together 5388.133616.
  // Rounding each part first would give 2607 + 963 + 1819 = 5389.
  const lots = 1_234_567 * 78_000 + 2_346_458 * 77_500;
  db.seed('usage', usageRow('u1', 4, { billedMicros: 6_914_358, allowanceMicros: 3_333_333, topupMicros: 3_581_025, unfundedMicros: 0, debtMicros: 0, creditCentsE8: lots }));
  // The same request in November: only the allowance part moves, to 7.80 (2600.00 cents; together 5381.47).
  db.seed('usage', usageRow('u1', 3, { periodKey: 'm2026-11', billedMicros: 6_914_358, allowanceMicros: 3_333_333, topupMicros: 3_581_025, creditCentsE8: lots }));
  // Allowance only, in each of the three periods, and in one that has no row at all.
  db.seed('usage', usageRow('u1', 2, { billedMicros: 1_000_000 }));
  db.seed('usage', usageRow('u1', 1, { periodKey: 'm2026-10', billedMicros: 1_000_000 }));
  db.seed('usage', usageRow('u1', 0, { periodKey: 'm2026-09', billedMicros: 1_000_000 }));
  db.log.length = 0;
  const { body } = await call('GET /usage');
  assert.deepEqual(body.items.map((item: any) => [item.billed_usd_micros, item.billed_hkd]), [
    [6_914_358, '53.88'], [6_914_358, '53.81'], [1_000_000, '7.82'], [1_000_000, '7.75'], [1_000_000, '7.75'],
  ]);
  // One read per period on the page, always of the caller's own rows, and the settings once.
  const reads = db.log.filter((entry: any) => entry.kind === 'Get').map((entry: any) => [entry.input.TableName, entry.input.Key]);
  assert.deepEqual(reads.filter(([table]: any) => table === 'period').map(([, key]: any) => key).sort((a: any, b: any) => (a.periodKey < b.periodKey ? -1 : 1)), [
    { userId: 'u1', periodKey: 'm2026-09' }, { userId: 'u1', periodKey: 'm2026-10' }, { userId: 'u1', periodKey: 'm2026-11' }, { userId: 'u1', periodKey: 'm2026-12' },
  ]);
  assert.deepEqual(reads.filter(([table]: any) => table === 'config'), [['config', { config: 'current' }]]);
  // When every period on the page has its rate, the settings are not read.
  db.log.length = 0;
  await call('GET /usage', { limit: '3' });
  assert.deepEqual(db.log.filter((entry: any) => entry.kind === 'Get').map((entry: any) => entry.input.TableName).sort(), ['period', 'period']);
});

test('GET /billing/history returns purchases, refunds, expiries and debt settlements newest first, in pages of 50', async () => {
  db = tables(); failing = false;
  await buy('u1', 'cs_a', 1);
  await store.applyRefund(ledger(), 'u1', { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000 }, new Date(time(2)));
  await buy('u2', 'cs_theirs', 3);
  const page = await call('GET /billing/history');
  assert.equal(page.status, 200);
  assert.deepEqual(page.body, {
    items: [
      { type: 'refund', at: time(2), lot_id: 'cs_a', hkd: '20.00', usd_micros: 2_564_102, reference: 're_1' },
      { type: 'purchase', at: time(1), lot_id: 'cs_a', hkd: '50.00', usd_micros: 6_410_256, reference: 'cs_a' },
    ],
    next_cursor: null,
  });
  for (let i = 0; i < 60; i++) await buy('u3', `cs_${i}`, 10 + i);
  const first = await call('GET /billing/history', {}, 'u3');
  assert.equal(first.body.items.length, 50);
  const second = await call('GET /billing/history', { cursor: first.body.next_cursor }, 'u3');
  assert.deepEqual([second.body.items.length, second.body.next_cursor, second.body.items.at(-1).reference], [10, null, 'cs_0']);
});

test('the README lists every field GET /usage and GET /billing/history return, and no other', async () => {
  db = tables(); failing = false;
  // Rows of every shape the routes read: paid by the allowance, by credit, owed, estimated, and one from before top-ups.
  db.seed('usage', usageRow('u1', 0));
  db.seed('usage', usageRow('u1', 1, { allowanceMicros: 1, topupMicros: 2, debtMicros: 3, unfundedMicros: 0, creditCentsE8: 5 * 78_000, estimated: true, absorbedMaxMicros: 9 }));
  const usage = await call('GET /usage');
  assert.equal(usage.status, 200);
  assert.deepEqual(paths(usage.body), documented('usage'));
  // Every row has every field, whatever was stored for it.
  for (const item of usage.body.items) assert.deepEqual(paths({ items: [item], next_cursor: null }), documented('usage'));
  // The next page's cursor is the same field, as a string.
  for (let i = 2; i < 6; i++) db.seed('usage', usageRow('u1', i));
  assert.deepEqual(paths((await call('GET /usage', { limit: '2' })).body), documented('usage'));

  // A ledger with a purchase, a refund that takes from another lot and leaves a debt, and a top-up that pays it.
  await buy('u1', 'cs_a', 1);
  await buy('u1', 'cs_b', 2);
  await store.reserveCredit(ledger(), 'u1', { requestId: 'r1', periodKey: 'm', allowanceMicros: 0, lotMicros: 12_820_512, exact: true, workload: 'chat', modelId: 'm', requestBytes: 1, maxTokens: 1, appVersion: null }, new Date(time(3)));
  await store.settleCredit(ledger(), 'u1', 'r1', 12_820_512, new Date(time(4)), () => []);
  await store.applyRefund(ledger(), 'u1', { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000 }, new Date(time(5)));
  await buy('u1', 'cs_c', 6);
  const history = await call('GET /billing/history');
  assert.equal(history.status, 200);
  assert.deepEqual(paths(history.body), documented('history'));
  for (const item of history.body.items) assert.deepEqual(paths({ items: [item], next_cursor: null }), documented('history'));
  // Every type shown is one the README lists.
  const types = history.body.items.map((item: any) => item.type);
  assert.deepEqual([...new Set(types)].sort(), ['debt', 'debt_settlement', 'purchase', 'refund']);
  for (const type of types) assert.ok(documented('history-types').includes(type) && HISTORY_KINDS.includes(type));
});

test('both routes need a verified identity, and a failure answers without detail', async (t) => {
  db = tables(); failing = false;
  for (const route of ['GET /usage', 'GET /billing/history']) {
    for (const sub of [null, '', 42]) assert.deepEqual(await call(route, {}, sub), { status: 401, body: { error: 'missing_identity' } });
  }
  assert.deepEqual(await call('GET /somewhere'), { status: 404, body: { error: 'not_found' } });
  const log = t.mock.method(console, 'log', () => {});
  failing = true;
  for (const route of ['GET /usage', 'GET /billing/history']) assert.deepEqual(await call(route), { status: 500, body: { error: 'history_unavailable' } });
  assert.deepEqual(log.mock.calls.map(c => c.arguments), [['{"event":"ai_history_unavailable"}'], ['{"event":"ai_history_unavailable"}']]);
});
