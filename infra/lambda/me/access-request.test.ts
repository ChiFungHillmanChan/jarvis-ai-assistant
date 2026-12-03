import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadTs } from '../../test-support/load-ts.cjs';

// The handler builds its AWS clients when it loads, so fake all three before loading it. No AWS call is made.
const require = createRequire(import.meta.url);
const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
const { CognitoIdentityProviderClient } = require('@aws-sdk/client-cognito-identity-provider');
const { SNSClient } = require('@aws-sdk/client-sns');

process.env.USER_META_TABLE = 'user-meta';
process.env.ENV_NAME = 'prod';
process.env.USER_POOL_ID = 'ap-southeast-1_fixture';
process.env.ACCESS_ALERT_TOPIC_ARN = 'arn:aws:sns:ap-southeast-1:111111111111:jarvis-prod-credit-alerts';
process.env.AI_GRANTS_TABLE = 'grants';

// The user-meta row of u1: the conditional update is refused while a request younger than 24 h is stored.
let stored: string | undefined;
let published: any[] = [];
let emailLookups: any[] = [];
let failPublish = false;
let failEmail = false;
// u1's rows in the grants table, and whether reading them fails.
let grants: any[] = [];
let failGrants = false;
// Each SNS client's resolved settings, read inside send.
let clientSettings: any[] = [];
// Set to make the publish hang until the test ends.
let hangPublish = false;
const conditionFailed = () => Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
DynamoDBDocumentClient.from = () => ({
  async send(command: any) {
    const { input } = command;
    if (command.constructor.name === 'UpdateCommand') {
      const cutoff = input.ExpressionAttributeValues[':cutoff'];
      if (stored !== undefined && stored >= cutoff) throw conditionFailed();
      stored = input.ExpressionAttributeValues[':now'];
      return {};
    }
    if (command.constructor.name === 'QueryCommand') {
      assert.deepEqual([input.TableName, input.ExpressionAttributeValues[':u']], ['grants', 'u1']);
      if (failGrants) throw new Error('ddb unavailable');
      return { Items: grants };
    }
    if (command.constructor.name === 'GetCommand') return { Item: stored === undefined ? undefined : { userId: 'u1', aiAccessRequestedAt: stored } };
    throw new Error(`unexpected ${command.constructor.name}`);
  },
});
// The Cognito client's resolved settings, read inside send.
let cognitoSettings: any[] = [];
CognitoIdentityProviderClient.prototype.send = async function (this: any, command: any) {
  cognitoSettings.push({ maxAttempts: await this.config.maxAttempts(), requestTimeout: (await this.config.requestHandler.configProvider).requestTimeout });
  emailLookups.push(command.input);
  if (failEmail) throw Object.assign(new Error('lookup failed for a@example.com'), { name: 'TooManyRequestsException' });
  return { UserAttributes: [{ Name: 'sub', Value: 'u1' }, { Name: 'email', Value: 'a@example.com' }] };
};
SNSClient.prototype.send = async function (this: any, command: any) {
  const handler = this.config.requestHandler;
  clientSettings.push({ maxAttempts: await this.config.maxAttempts(), requestTimeout: (await handler.configProvider).requestTimeout });
  if (hangPublish) return new Promise(() => {});
  if (failPublish) throw Object.assign(new Error('publish failed for a@example.com'), { name: 'AuthorizationErrorException' });
  published.push({ name: command.constructor.name, input: command.input });
  return { MessageId: 'm1' };
};

const { handler, ALERT_CLIENT_CONFIG, EMAIL_LOOKUP_CONFIG, ALERT_DEADLINE_MS } = loadTs('lambda/me/access-request.ts');
const { userHash } = loadTs('lambda/ai-proxy/log.ts');

/** The failure line: closed fields, plus the EMF envelope that the env's alarm counts. */
const failureLine = (step: string, error: string, line: any) => {
  assert.equal(typeof line._aws.Timestamp, 'number');
  assert.deepEqual({ ...line, _aws: { ...line._aws, Timestamp: 0 } }, {
    event: 'access_request_alert_failed', env: 'prod', userHash: userHash('u1'), step, error,
    _aws: { Timestamp: 0, CloudWatchMetrics: [{ Namespace: 'Jarvis/AccessRequests', Dimensions: [['Env']], Metrics: [{ Name: 'AlertFailed', Unit: 'Count' }] }] },
    Env: 'prod', AlertFailed: 1,
  });
};
const event: any = { requestContext: { authorizer: { jwt: { claims: { sub: 'u1', username: 'google_123' } } } } };

function reset() {
  stored = undefined; published = []; emailLookups = []; failPublish = false; failEmail = false;
  grants = []; failGrants = false; clientSettings = []; cognitoSettings = []; hangPublish = false;
}

test('a new request is recorded and emails the founder exactly the env, time, user id, account email and approve command', async () => {
  reset();
  const res = await handler(event);
  assert.equal(res.statusCode, 200);
  const { requestedAt } = JSON.parse(res.body);
  assert.equal(stored, requestedAt);
  assert.deepEqual(emailLookups, [{ UserPoolId: 'ap-southeast-1_fixture', Username: 'google_123' }]);
  assert.deepEqual(published, [{
    name: 'PublishCommand',
    input: {
      TopicArn: 'arn:aws:sns:ap-southeast-1:111111111111:jarvis-prod-credit-alerts',
      Subject: 'JARVIS prod: JARVIS AI access request',
      Message: [
        '環境：prod',
        `申請時間：${requestedAt}`,
        'Cognito user id：u1',
        '電郵：a@example.com',
        '',
        '批准（US$20 已收費用量、30 日），在 repo 根目錄執行：',
        'node infra/scripts/grant.ts create u1 --type trial --usd 20 --days 30 --env prod',
      ].join('\n'),
    },
  }]);
});

test('a repeat within 24 hours answers with the first time and emails nobody', async () => {
  reset();
  const first = JSON.parse((await handler(event)).body).requestedAt;
  published = []; emailLookups = [];
  const again = await handler(event);
  assert.equal(again.statusCode, 200);
  assert.equal(JSON.parse(again.body).requestedAt, first);
  assert.deepEqual([published, emailLookups], [[], []]);
});

test('a request older than 24 hours is recorded again and announced again', async () => {
  reset();
  const old = new Date(Date.now() - 25 * 3_600_000).toISOString();
  stored = old;
  const res = await handler(event);
  const { requestedAt } = JSON.parse(res.body);
  assert.ok(requestedAt > old);
  assert.equal(stored, requestedAt);
  assert.equal(published.length, 1);
});

test('a failed publish still answers 200 with the request recorded, and logs one line without the email', async (t) => {
  reset();
  failPublish = true;
  const log = t.mock.method(console, 'log', () => {});
  const res = await handler(event);
  assert.equal(res.statusCode, 200);
  assert.equal(stored, JSON.parse(res.body).requestedAt);
  const lines = log.mock.calls.map(c => c.arguments[0]);
  assert.equal(lines.length, 1);
  failureLine('publish', 'AuthorizationErrorException', JSON.parse(lines[0]));
  assert.ok(!lines[0].includes('example.com') && !lines[0].includes('"u1"'), 'no email and no user id in the log');
});

test('a failed email lookup still announces the request, without the email, and answers 200', async (t) => {
  reset();
  failEmail = true;
  const log = t.mock.method(console, 'log', () => {});
  const res = await handler(event);
  assert.equal(res.statusCode, 200);
  assert.equal(published.length, 1);
  assert.match(published[0].input.Message, /^電郵：（未能讀取）$/m);
  assert.equal(log.mock.calls.length, 1);
  failureLine('email', 'TooManyRequestsException', JSON.parse(log.mock.calls[0].arguments[0]));
  assert.ok(!log.mock.calls[0].arguments[0].includes('example.com'));
});

test('without an identity nothing is written or sent', async () => {
  reset();
  const res = await handler({ requestContext: { authorizer: { jwt: { claims: {} } } } });
  assert.equal(res.statusCode, 401);
  assert.deepEqual([stored, published.length], [undefined, 0]);
});

const grantRow = (over: Record<string, unknown> = {}) => ({ userId: 'u1', grantId: 'g1', type: 'trial', creditMicros: 20_000_000, validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2999-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', ...over });

test('a user who already has an in-date grant is still announced (they may have used it up), with one line saying so', async () => {
  reset();
  grants = [grantRow()];
  const res = await handler(event);
  assert.equal(res.statusCode, 200);
  const { requestedAt } = JSON.parse(res.body);
  assert.equal(stored, requestedAt);
  assert.equal(published.length, 1);
  assert.equal(published[0].input.Message, [
    '環境：prod',
    `申請時間：${requestedAt}`,
    'Cognito user id：u1',
    '電郵：a@example.com',
    '注意：此用戶已有有效額度（trial，至 2999-01-01T00:00:00.000Z），可能已用完；新批出的額度會取代它。',
    '',
    '批准（US$20 已收費用量、30 日），在 repo 根目錄執行：',
    'node infra/scripts/grant.ts create u1 --type trial --usd 20 --days 30 --env prod',
  ].join('\n'));
});

test('an expired or revoked grant, or a failed grants read, announces the request without the grant line', async () => {
  for (const setup of [() => { grants = [grantRow({ validUntil: '2026-02-01T00:00:00.000Z' })]; }, () => { grants = [grantRow({ revokedAt: '2026-01-02T00:00:00.000Z' })]; }, () => { failGrants = true; }]) {
    reset();
    setup();
    assert.equal((await handler(event)).statusCode, 200);
    assert.equal(published.length, 1);
    assert.doesNotMatch(published[0].input.Message, /注意：/);
  }
});

test('the publish tries at most twice (1.5 s an attempt); the email lookup tries once (1 s), so a hung lookup leaves time to publish', async () => {
  assert.deepEqual(ALERT_CLIENT_CONFIG, { maxAttempts: 2, requestHandler: { requestTimeout: 1_500 } });
  assert.deepEqual(EMAIL_LOOKUP_CONFIG, { maxAttempts: 1, requestHandler: { requestTimeout: 1_000 } });
  reset();
  await handler(event);
  assert.deepEqual(clientSettings, [{ maxAttempts: 2, requestTimeout: 1_500 }]);
  assert.deepEqual(cognitoSettings, [{ maxAttempts: 1, requestTimeout: 1_000 }]);
});

test('an alert that hangs is given up after 3 s: the request is still answered 200, and the failure is logged and counted', { timeout: 5_000 }, async (t) => {
  assert.equal(ALERT_DEADLINE_MS, 3_000);
  reset();
  hangPublish = true;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = t.mock.method(console, 'log', () => {});
  const pending = handler(event);
  // Let the handler record the request and reach the publish, then pass the deadline.
  for (let i = 0; i < 20 && clientSettings.length === 0; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(clientSettings.length, 1, 'the publish was started');
  t.mock.timers.tick(ALERT_DEADLINE_MS - 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(log.mock.calls.length, 0, 'not before the deadline');
  t.mock.timers.tick(1);
  const res = await pending;
  assert.equal(res.statusCode, 200);
  assert.equal(stored, JSON.parse(res.body).requestedAt);
  assert.equal(log.mock.calls.length, 1);
  failureLine('deadline', 'Timeout', JSON.parse(log.mock.calls[0].arguments[0]));
});
