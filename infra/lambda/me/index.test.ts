import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadTs } from '../../test-support/load-ts.cjs';

// The handler builds its AWS clients when it loads, so fake both before loading it. No AWS call is made.
const require = createRequire(import.meta.url);
const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
const { CognitoIdentityProviderClient } = require('@aws-sdk/client-cognito-identity-provider');

process.env.USER_META_TABLE = 'user-meta';
process.env.AI_GRANTS_TABLE = 'grants';
process.env.AI_CONFIG_TABLE = 'config';
process.env.AI_PERIOD_TABLE = 'period';
process.env.USER_POOL_ID = 'ap-southeast-1_fixture';

const failing = new Set<string>();
const G1 = { userId: 'u1', grantId: 'g1', type: 'trial', creditMicros: 5_000_000, validFrom: '2000-01-01T00:00:00.000Z', validUntil: '2999-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' };
// The grants table: a Query returns the user's rows, and a conditional Put of an existing key is refused as DynamoDB does.
let grantRows: any[] = [G1];
let grantReads: any[] = [];
let grantPuts: any[] = [];
let failGrantPut = false;
const fakeDdb = {
  async send(command: any) {
    const table: string = command.input.TableName;
    if (failing.has(table)) throw new Error('ddb unavailable');
    if (table === 'user-meta' && command.constructor.name === 'GetCommand') return { Item: { userId: 'u1', tier: 'free' } };
    if (table === 'grants' && command.constructor.name === 'PutCommand') {
      grantPuts.push(command.input);
      await null;
      if (failGrantPut) throw new Error('put refused for a@example.com');
      const { Item } = command.input;
      if (grantRows.some(r => r.userId === Item.userId && r.grantId === Item.grantId)) throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
      grantRows.push(Item);
      return {};
    }
    if (table === 'grants') {
      grantReads.push(command.input);
      return { Items: grantRows.map(r => ({ ...r })) };
    }
    if (table === 'period') return { Item: { billedMicros: 1234 } };
    return {};
  },
};
function reset(rows: any[] = [G1], autoTrial = false) {
  failing.clear();
  grantRows = rows; grantReads = []; grantPuts = []; failGrantPut = false;
  if (autoTrial) process.env.AI_AUTO_TRIAL = 'on'; else delete process.env.AI_AUTO_TRIAL;
}
DynamoDBDocumentClient.from = () => fakeDdb;
CognitoIdentityProviderClient.prototype.send = async () => ({ UserAttributes: [{ Name: 'email', Value: 'a@example.com' }] });

const { handler } = loadTs('lambda/me/index.ts');
const event: any = { requestContext: { authorizer: { jwt: { claims: { sub: 'u1', username: 'u1' } } } }, headers: {} };

async function me(): Promise<any> {
  const res = await handler(event);
  assert.equal(res.statusCode, 200);
  return JSON.parse(res.body);
}

test('with every read working, /me reports the AI status', async () => {
  reset([G1], true);
  const body = await me();
  assert.equal(body.jarvisAi.entitled, true);
  assert.equal(body.jarvisAi.usedMicros, 1234);
  assert.equal(grantPuts.length, 0, 'a user with a grant is never given a trial');
});

test('a signed-in user with no grant gets the automatic trial when they read their status', async () => {
  reset([], true);
  const before = Date.now();
  const body = await me();
  const { periodEndsAt, ...status } = body.jarvisAi;
  assert.deepEqual(status, { entitled: true, source: 'grant', state: 'grant_trial', periodKey: 'gauto-trial', usedMicros: 1234, includedMicros: 1_000_000, capMicros: 1_000_000, hardStop: true, paused: false, accessRequestedAt: null });
  const thirtyDays = 30 * 86_400_000;
  assert.ok(Date.parse(periodEndsAt) >= before + thirtyDays && Date.parse(periodEndsAt) <= Date.now() + thirtyDays);

  assert.equal(grantRows.length, 1);
  const [row] = grantRows;
  assert.deepEqual(Object.keys(row).sort(), ['createdAt', 'createdBy', 'creditMicros', 'grantId', 'type', 'userId', 'validFrom', 'validUntil']);
  assert.deepEqual([row.userId, row.grantId, row.type, row.creditMicros, row.createdBy, row.validUntil], ['u1', 'auto-trial', 'trial', 1_000_000, 'auto-trial', periodEndsAt]);
  assert.deepEqual(grantPuts, [{ TableName: 'grants', Item: row, ConditionExpression: 'attribute_not_exists(userId)' }]);
  assert.equal(grantReads.at(-1).ConsistentRead, true, 'the read just before the write is strongly consistent');

  // Reading the status again reports the same trial and writes nothing.
  const again = await me();
  assert.deepEqual(again.jarvisAi, body.jarvisAi);
  assert.equal(grantPuts.length, 1);
});

test('two status reads at the same moment create one trial', async () => {
  reset([], true);
  const [a, b] = await Promise.all([me(), me()]);
  assert.equal(grantRows.length, 1);
  assert.equal(grantPuts.length, 2, 'both tried, one conditional write won');
  assert.deepEqual(a.jarvisAi, b.jarvisAi);
  assert.equal(a.jarvisAi.state, 'grant_trial');
});

test('an expired or revoked trial is reported as no access and is never replaced', async () => {
  const old = { userId: 'u1', grantId: 'auto-trial', type: 'trial', creditMicros: 1_000_000, validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2026-01-31T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', createdBy: 'auto-trial' };
  for (const row of [old, { ...old, validUntil: '2999-01-01T00:00:00.000Z', revokedAt: '2026-01-02T00:00:00.000Z' }]) {
    reset([row], true);
    const body = await me();
    assert.deepEqual([body.jarvisAi.entitled, body.jarvisAi.state], [false, 'none']);
    assert.equal(grantPuts.length, 0);
  }
});

test('where the stack has not switched automatic trials on, /me never writes a grant', async () => {
  reset([], false);
  const body = await me();
  assert.deepEqual([body.jarvisAi.entitled, body.jarvisAi.state], [false, 'none']);
  assert.equal(grantPuts.length, 0);
});

test('a failing trial write leaves /me at 200 with jarvisAi null, and nothing about the user is logged', async (t) => {
  reset([], true);
  const { jarvisAi: _ok, ...rest } = await me();
  reset([], true);
  failGrantPut = true;
  const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map(m => t.mock.method(console, m, () => {}));
  const body = await me();
  assert.equal(body.jarvisAi, null);
  const { jarvisAi: _null, ...others } = body;
  assert.deepEqual(others, rest);
  const logged = JSON.stringify(spies.flatMap(s => s.mock.calls.map(c => c.arguments)));
  assert.ok(!logged.includes('a@example.com') && !logged.includes('u1'), logged);
});

test('creating a trial logs nothing', async (t) => {
  reset([], true);
  const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map(m => t.mock.method(console, m, () => {}));
  await me();
  assert.equal(grantRows.length, 1);
  assert.equal(spies.reduce((n, s) => n + s.mock.calls.length, 0), 0);
});

test('if the config, grants or period read fails, /me is still 200 with jarvisAi null and the rest unchanged', async () => {
  reset();
  const { jarvisAi: _ok, ...rest } = await me();
  for (const table of ['config', 'grants', 'period']) {
    failing.clear();
    failing.add(table);
    const body = await me();
    assert.equal(body.jarvisAi, null, table);
    const { jarvisAi: _null, ...others } = body;
    assert.deepEqual(others, rest, table);
  }
  failing.clear();
});

test('a failing user-meta read still fails /me', async () => {
  reset();
  failing.add('user-meta');
  await assert.rejects(handler(event));
  failing.clear();
});
