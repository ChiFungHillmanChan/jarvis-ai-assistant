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

// The user-meta row of u1: the conditional update is refused while a request younger than 24 h is stored.
let stored: string | undefined;
let published: any[] = [];
let emailLookups: any[] = [];
let failPublish = false;
let failEmail = false;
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
    if (command.constructor.name === 'GetCommand') return { Item: stored === undefined ? undefined : { userId: 'u1', aiAccessRequestedAt: stored } };
    throw new Error(`unexpected ${command.constructor.name}`);
  },
});
CognitoIdentityProviderClient.prototype.send = async (command: any) => {
  emailLookups.push(command.input);
  if (failEmail) throw Object.assign(new Error('lookup failed for a@example.com'), { name: 'TooManyRequestsException' });
  return { UserAttributes: [{ Name: 'sub', Value: 'u1' }, { Name: 'email', Value: 'a@example.com' }] };
};
SNSClient.prototype.send = async (command: any) => {
  if (failPublish) throw Object.assign(new Error('publish failed for a@example.com'), { name: 'AuthorizationErrorException' });
  published.push({ name: command.constructor.name, input: command.input });
  return { MessageId: 'm1' };
};

const { handler } = loadTs('lambda/me/access-request.ts');
const event: any = { requestContext: { authorizer: { jwt: { claims: { sub: 'u1', username: 'google_123' } } } } };

function reset() {
  stored = undefined; published = []; emailLookups = []; failPublish = false; failEmail = false;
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
  assert.deepEqual(JSON.parse(lines[0]), { event: 'access_request_alert_failed', env: 'prod', userHash: loadTs('lambda/ai-proxy/log.ts').userHash('u1'), step: 'publish', error: 'AuthorizationErrorException' });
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
  assert.deepEqual(log.mock.calls.map(c => JSON.parse(c.arguments[0]).step), ['email']);
  assert.ok(!log.mock.calls[0].arguments[0].includes('example.com'));
});

test('without an identity nothing is written or sent', async () => {
  reset();
  const res = await handler({ requestContext: { authorizer: { jwt: { claims: {} } } } });
  assert.equal(res.statusCode, 401);
  assert.deepEqual([stored, published.length], [undefined, 0]);
});
