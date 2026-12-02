import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadTs } from '../../test-support/load-ts.cjs';
import { createFakeDynamo } from '../../test-support/fake-dynamo.cjs';

// The handler builds its client when it loads, so the client is replaced first. No AWS call is made.
const require = createRequire(import.meta.url);
const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
const tables = () => createFakeDynamo({ credits: { key: ['pk', 'sk'], indexes: { 'due-index': ['due', 'dueAt'] } }, usage: { key: ['userId', 'sk'] } });
let db = tables();
let failing = false;
const ROUTES: Record<string, string> = { GetCommand: 'get', QueryCommand: 'query', PutCommand: 'put', DeleteCommand: 'delete', TransactWriteCommand: 'transact' };
DynamoDBDocumentClient.from = () => ({ send: async (command: any) => { if (failing) throw new Error('SECRET-FAILURE for a@example.com'); return (db as any)[ROUTES[command.constructor.name]](command.input); } });
Object.assign(process.env, { AI_CREDITS_TABLE: 'credits', AI_USAGE_TABLE: 'usage' });

const { handler, DEFAULT_PAGE, MAX_PAGE } = loadTs('lambda/me/history.ts');
const store = loadTs('lambda/ai-proxy/credit-store.ts');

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
  db.seed('usage', usageRow('u1', 5, { allowanceMicros: 2, topupMicros: 4, unfundedMicros: 0, estimated: false }));
  db.seed('usage', usageRow('u2', 9));
  const first = await call('GET /usage', { limit: '4' });
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.body), ['items', 'next_cursor']);
  assert.deepEqual(first.body.items.map((item: any) => item.time), [time(5), time(4), time(3), time(2)]);
  assert.deepEqual(first.body.items[0], {
    request_id: requestId(5), time: time(5), feature: 'chat', model: 'qwen.qwen3-32b-v1:0', input_tokens: 15, output_tokens: 5, billed_usd_micros: 6, status: 'ok',
    funding_source: 'mixed', allowance_usd_micros: 2, topup_usd_micros: 4, debt_usd_micros: 0, estimated: false,
  });
  assert.equal(first.body.items[1].funding_source, 'allowance');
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
  await call('GET /usage', { cursor: encode(`${time(1)}#${requestId(1)}`) });
  assert.deepEqual(db.log.at(-1).input.ExclusiveStartKey, { userId: 'u1', sk: `${time(1)}#${requestId(1)}` });
  assert.deepEqual(db.log.at(-1).input.ExpressionAttributeValues, { ':u': 'u1' });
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
