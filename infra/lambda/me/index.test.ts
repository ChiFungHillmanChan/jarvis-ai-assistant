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
process.env.AI_CREDITS_TABLE = 'credits';
process.env.USER_POOL_ID = 'ap-southeast-1_fixture';

const failing = new Set<string>();
const G1 = { userId: 'u1', grantId: 'g1', type: 'trial', creditMicros: 5_000_000, validFrom: '2000-01-01T00:00:00.000Z', validUntil: '2999-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' };
// The grants table: a Query returns the user's rows, and a conditional Put of an existing key is refused as DynamoDB does.
let grantRows: any[] = [G1];
let grantReads: any[] = [];
let grantPuts: any[] = [];
let failGrantPut = false;
// The reserved counter row of each Hong Kong day: the users counted towards that day's automatic trials.
let dayUsers: Record<string, Set<string>> = {};
let dayUpdates: any[] = [];
// A parallel request's trial row, written just before this request's own put reaches the table.
let racingRow: any = null;
// The config table's row. Automatic trials ship off, so the trial tests store a row that switches them on.
const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');
const TRIALS_ON_ROW = { config: 'current', body: JSON.stringify({ ...DEFAULT_CONFIG, autoTrialCreditMicros: 1_000_000 }) };
let configRow: any = undefined;
// The credit ledger rows of the signed-in user, and every read made of them.
let creditRows: any[] = [];
let creditReads: any[] = [];
let periodReads: any[] = [];
let periodRow: any = { billedMicros: 1234 };
// The user-meta row: free unless a test writes the billing fields as the webhook does.
let metaRow: any = { userId: 'u1', tier: 'free' };
// The website's waitlist table (only read when WAITLIST_TABLE is set), and every read made of it.
let waitlistEmails = new Set<string>();
let waitlistReads: any[] = [];
const conditionFailed = () => Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
const fakeDdb = {
  async send(command: any) {
    const table: string = command.input.TableName;
    if (failing.has(table)) throw new Error('ddb unavailable');
    if (table === 'user-meta' && command.constructor.name === 'GetCommand') return { Item: metaRow };
    if (table === 'grants' && command.constructor.name === 'PutCommand') {
      grantPuts.push(command.input);
      await null;
      if (failGrantPut) throw new Error('put refused for a@example.com');
      const { Item } = command.input;
      if (racingRow) { grantRows.push(racingRow); racingRow = null; }
      if (grantRows.some(r => r.userId === Item.userId && r.grantId === Item.grantId)) throw conditionFailed();
      grantRows.push(Item);
      return {};
    }
    if (table === 'grants' && command.constructor.name === 'UpdateCommand') {
      // The day's counter, as DynamoDB applies it: a user already in the set passes, a new one needs a free place.
      dayUpdates.push(command.input);
      await null;
      const { Key, ExpressionAttributeValues: values } = command.input;
      const users = (dayUsers[Key.grantId] ??= new Set());
      if (!users.has(values[':id']) && users.size >= values[':max']) throw conditionFailed();
      for (const user of values[':user']) users.add(user);
      return {};
    }
    if (table === 'grants') {
      grantReads.push(command.input);
      return { Items: grantRows.map(r => ({ ...r })) };
    }
    if (table === 'waitlist') {
      waitlistReads.push(command.input);
      return { Item: waitlistEmails.has(command.input.Key.email) ? { email: command.input.Key.email } : undefined };
    }
    if (table === 'period') { periodReads.push(command.input); return { Item: periodRow }; }
    if (table === 'config') return { Item: configRow };
    if (table === 'credits') {
      creditReads.push(command.input);
      const prefix = command.input.ExpressionAttributeValues[':prefix'];
      const found = creditRows.filter(r => r.pk === command.input.ExpressionAttributeValues[':pk'] && r.sk.startsWith(prefix));
      return { Items: command.input.ScanIndexForward === false ? found.reverse() : found };
    }
    return {};
  },
};
function reset(rows: any[] = [G1], autoTrial = false) {
  failing.clear();
  grantRows = rows; grantReads = []; grantPuts = []; failGrantPut = false;
  dayUsers = {}; dayUpdates = []; racingRow = null; configRow = autoTrial ? TRIALS_ON_ROW : undefined;
  creditRows = []; creditReads = []; periodReads = []; periodRow = { billedMicros: 1234 };
  metaRow = { userId: 'u1', tier: 'free' };
  waitlistEmails = new Set(); waitlistReads = []; delete process.env.WAITLIST_TABLE;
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

test('an active Pro subscription: /me says pro and shows the HK$50 allowance of the Stripe period, in the shape v1.0.0 reads', async () => {
  reset([]);
  metaRow = {
    userId: 'u1', tier: 'pro', subscriptionStatus: 'active', stripeSubscriptionId: 'sub_1', cancelAtPeriodEnd: false,
    periodStartsAt: '2026-12-04T00:00:00.000Z', periodEndsAt: '2027-01-04T00:00:00.000Z',
  };
  periodRow = { billedMicros: 1_000_000, hkdRateE4: 78_000 };
  const body = await me();
  assert.deepEqual([body.tier, body.subscriptionStatus, body.periodEndsAt, body.cancelAtPeriodEnd, body.trialEndsAt, body.trialDays], ['pro', 'active', '2027-01-04T00:00:00.000Z', false, null, 0]);
  const ai = body.jarvisAi;
  assert.deepEqual(
    [ai.entitled, ai.source, ai.state, ai.periodKey, ai.periodEndsAt, ai.usedMicros, ai.includedMicros, ai.capMicros, ai.hardStop],
    [true, 'subscription', 'pro', 's2026-12-04T00:00:00.000Z', '2027-01-04T00:00:00.000Z', 1_000_000, 6_410_256, 6_410_256, true],
  );
  assert.deepEqual(ai.allowance, {
    included_usd_micros: 6_410_256, used_usd_micros: 1_000_000, resets_at: '2027-01-04T00:00:00.000Z', hkd_rate: '7.8000',
    included_hkd: '50.00', used_hkd: '7.80', remaining_hkd: '42.20',
  });
  assert.deepEqual(periodReads.map(read => read.Key.periodKey), ['s2026-12-04T00:00:00.000Z'], 'usage is read from the Stripe period row');
  // Cancelled at period end: still Pro until Stripe ends it; then the webhook writes free and the allowance is gone.
  metaRow = { ...metaRow, cancelAtPeriodEnd: true };
  assert.deepEqual([(await me()).tier, (await me()).cancelAtPeriodEnd], ['pro', true]);
  metaRow = { ...metaRow, tier: 'free', subscriptionStatus: 'canceled' };
  const after = await me();
  assert.deepEqual([after.tier, after.trialDays, after.jarvisAi.entitled, after.jarvisAi.state], ['free', 0, false, 'none']);
});

test('the paywall is told the Pro offer has no trial, whatever TRIAL_DAYS says', async () => {
  reset([]);
  for (const days of [undefined, '28', '61']) {
    if (days === undefined) delete process.env.TRIAL_DAYS; else process.env.TRIAL_DAYS = days;
    assert.equal((await me()).trialDays, 0, String(days));
  }
  delete process.env.TRIAL_DAYS;
});

test('with the shipped config (no config row) /me gives no automatic trial, even where /me may write one', async () => {
  reset([], true);
  configRow = undefined;
  const body = await me();
  assert.deepEqual([body.jarvisAi.entitled, body.jarvisAi.state], [false, 'none']);
  assert.deepEqual([grantPuts.length, grantRows.length, dayUpdates.length], [0, 0, 0]);
});

test('a signed-in user with no grant gets the automatic trial when they read their status', async () => {
  reset([], true);
  const before = Date.now();
  const body = await me();
  // The fields /me had before top-ups keep their names and meanings; the top-up fields are added beside them.
  const { periodEndsAt, balance, allowance, lots, debt_usd_micros, debt_hkd, usage_by_feature, notices, ...status } = body.jarvisAi;
  assert.deepEqual(status, { entitled: true, source: 'grant', state: 'grant_trial', periodKey: 'gauto-trial', usedMicros: 1234, includedMicros: 1_000_000, capMicros: 1_000_000, hardStop: true, paused: false, accessRequestedAt: null });
  assert.deepEqual({ balance, allowance, lots, debt_usd_micros, debt_hkd, notices }, {
    balance: { usd_micros: 0, hkd: '0.00' },
    // US$1 of trial at 7.80, of which 1,234 micros (0.96 of a cent) is used.
    allowance: { included_usd_micros: 1_000_000, used_usd_micros: 1234, resets_at: periodEndsAt, hkd_rate: '7.8000', included_hkd: '7.80', used_hkd: '0.01', remaining_hkd: '7.79' },
    lots: [], debt_usd_micros: 0, debt_hkd: '0.00', notices: [],
  });
  assert.deepEqual(Object.keys(usage_by_feature), ['chat', 'mail_analysis', 'mail_sort', 'voice']);
  const thirtyDays = 30 * 86_400_000;
  assert.ok(Date.parse(periodEndsAt) >= before + thirtyDays && Date.parse(periodEndsAt) <= Date.now() + thirtyDays);

  assert.equal(grantRows.length, 1);
  const [row] = grantRows;
  assert.deepEqual(Object.keys(row).sort(), ['createdAt', 'createdBy', 'creditMicros', 'grantId', 'type', 'userId', 'validFrom', 'validUntil']);
  assert.deepEqual([row.userId, row.grantId, row.type, row.creditMicros, row.createdBy, row.validUntil], ['u1', 'auto-trial', 'trial', 1_000_000, 'auto-trial', periodEndsAt]);
  assert.deepEqual(grantPuts, [{ TableName: 'grants', Item: row, ConditionExpression: 'attribute_not_exists(userId)' }]);
  assert.equal(grantReads.at(-1).ConsistentRead, true, 'the read just before the write is strongly consistent');
  // One of the Hong Kong day's trials was taken first, with the same conditional update the proxy uses.
  const hkDay = new Date(Date.parse(row.createdAt) + 8 * 3_600_000).toISOString().slice(0, 10);
  assert.deepEqual(dayUpdates, [{
    TableName: 'grants',
    Key: { userId: '#auto-trial-day', grantId: hkDay },
    UpdateExpression: 'ADD #u :user',
    ConditionExpression: 'attribute_not_exists(#u) OR contains(#u, :id) OR size(#u) < :max',
    ExpressionAttributeNames: { '#u': 'userIds' },
    ExpressionAttributeValues: { ':user': new Set(['u1']), ':id': 'u1', ':max': 100 },
  }]);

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
  assert.deepEqual(Object.values(dayUsers).map(users => [...users]), [['u1']], 'and one of the day\'s trials, not two');
});

test('a status read that loses the trial write reports the row that won, not the one it tried to write', async () => {
  reset([], true);
  // Another request's trial lands between this read's re-read and its put. Its dates differ from what this read would write.
  racingRow = { userId: 'u1', grantId: 'auto-trial', type: 'trial', creditMicros: 1_000_000, validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2998-07-07T07:07:07.000Z', createdAt: '2026-01-01T00:01:00.000Z', createdBy: 'auto-trial' };
  const winner = { ...racingRow };
  const body = await me();
  assert.equal(grantPuts.length, 1, 'the write was tried and refused');
  assert.deepEqual(grantRows, [winner]);
  assert.deepEqual([body.jarvisAi.state, body.jarvisAi.periodEndsAt], ['grant_trial', winner.validUntil]);
  assert.equal(grantReads.at(-1).ConsistentRead, true, 'the winner is read back with a strongly consistent read');
});

test('when the day\'s automatic trials are all given, /me reports no access and writes no trial row', async (t) => {
  reset([], true);
  const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 32 * 3_600_000).toISOString().slice(0, 10);
  // The shipped limit: 100 other accounts already hold the day's trials.
  for (const day of [today, tomorrow]) dayUsers[day] = new Set(Array.from({ length: 100 }, (_, n) => `other-${n}`));
  const log = t.mock.method(console, 'log', () => {});
  const body = await me();
  assert.deepEqual([body.jarvisAi.entitled, body.jarvisAi.state], [false, 'none']);
  // The app is told why, so it can say "come back tomorrow" and not "no access".
  assert.deepEqual([body.jarvisAi.detail, 'trialEndedAt' in body.jarvisAi], ['trial_daily_limit', false]);
  assert.equal(dayUpdates.length, 1);
  assert.deepEqual([grantPuts.length, grantRows.length], [0, 0]);
  // Besides the line every successful call writes.
  const lines = log.mock.calls.map(c => JSON.parse(c.arguments[0])).filter(l => l.event !== 'me');
  assert.deepEqual(lines.map(l => Object.keys(l).sort()), [['event', 'hkDay', 'reason', 'userHash']]);
  assert.deepEqual([lines[0].event, lines[0].reason], ['auto_trial_refused', 'daily_limit']);
});

test('a failing counter update leaves /me at 200 with jarvisAi null and writes no trial', async () => {
  reset([], true);
  const realSend = fakeDdb.send;
  fakeDdb.send = async (command: any) => {
    if (command.constructor.name === 'UpdateCommand' && command.input.TableName === 'grants') throw new Error('ddb unavailable');
    return realSend(command);
  };
  try {
    const body = await me();
    assert.equal(body.jarvisAi, null);
    assert.deepEqual([grantPuts.length, grantRows.length], [0, 0]);
  } finally {
    fakeDdb.send = realSend;
  }
});

test('an expired or revoked trial is reported as no access and is never replaced', async () => {
  const old = { userId: 'u1', grantId: 'auto-trial', type: 'trial', creditMicros: 1_000_000, validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2026-01-31T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', createdBy: 'auto-trial' };
  for (const row of [old, { ...old, validUntil: '2999-01-01T00:00:00.000Z', revokedAt: '2026-01-02T00:00:00.000Z' }]) {
    reset([row], true);
    const body = await me();
    assert.deepEqual([body.jarvisAi.entitled, body.jarvisAi.state], [false, 'none']);
    // Told as a trial that ended: at the end the grant row was written with, or when it was revoked (never the year 2999).
    assert.deepEqual([body.jarvisAi.detail, body.jarvisAi.trialEndedAt], ['trial_ended', 'revokedAt' in row ? row.revokedAt : row.validUntil]);
    assert.equal(grantPuts.length, 0);
  }
});

test('`detail` and `trialEndedAt` are in jarvisAi only while its state is none and not entitled: the keys are left out otherwise, never null', async () => {
  const old = { userId: 'u1', grantId: 'auto-trial', type: 'trial', creditMicros: 1_000_000, validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2026-01-31T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', createdBy: 'auto-trial' };
  const without = (jarvisAi: any) => assert.ok(!('detail' in jarvisAi) && !('trialEndedAt' in jarvisAi), JSON.stringify([jarvisAi.state, jarvisAi.detail, jarvisAi.trialEndedAt]));
  // Never had a grant, and no trial was refused for the day's limit: nothing to add.
  reset([], false);
  let { jarvisAi } = await me();
  assert.deepEqual([jarvisAi.entitled, jarvisAi.state], [false, 'none']);
  without(jarvisAi);
  // A valid grant.
  reset([G1], true);
  without((await me()).jarvisAi);
  // The trial ended, but top-up credit, a debt or a dispute decides the state shown.
  const cases: [any[], string, boolean][] = [
    [[account(), lotRow('cs_a', 6_410_256, '2026-11-01T00:00:00.000Z', '2999-11-01T00:00:00.000Z')], 'topup', true],
    [[account({ debtMicros: 5 })], 'debt', false],
    [[account({ disputes: ['dp_1'] })], 'suspended', false],
  ];
  for (const [rows, state, entitled] of cases) {
    reset([old], true);
    creditRows = rows;
    ({ jarvisAi } = await me());
    assert.deepEqual([jarvisAi.state, jarvisAi.entitled], [state, entitled]);
    without(jarvisAi);
  }
  // With none of those, the same account is told its trial ended.
  reset([old], true);
  ({ jarvisAi } = await me());
  assert.deepEqual([jarvisAi.state, jarvisAi.entitled, jarvisAi.detail, jarvisAi.trialEndedAt], ['none', false, 'trial_ended', '2026-01-31T00:00:00.000Z']);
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

test('creating a trial logs one line holding a user hash and a day, and nothing about the user', async (t) => {
  reset([], true);
  const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map(m => t.mock.method(console, m, () => {}));
  await me();
  assert.equal(grantRows.length, 1);
  // Besides the line every successful call writes.
  const lines = spies.flatMap(s => s.mock.calls.map(c => c.arguments[0])).filter(l => JSON.parse(l).event !== 'me');
  assert.equal(lines.length, 1);
  const line = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(line).sort(), ['event', 'hkDay', 'userHash']);
  assert.equal(line.event, 'auto_trial_created');
  assert.match(line.userHash, /^[0-9a-f]{16}$/);
  assert.match(line.hkDay, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(!lines[0].includes('a@example.com') && !lines[0].includes('u1'), lines[0]);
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

test('a failing user-meta read answers 503 and leaves one me_failed line, not an unhandled error', async (t) => {
  reset();
  failing.add('user-meta');
  const log = t.mock.method(console, 'log', () => {});
  const res = await handler(event);
  failing.clear();
  assert.equal(res.statusCode, 503);
  assert.deepEqual(JSON.parse(res.body), { error: 'unavailable' });
  const lines = log.mock.calls.map(c => JSON.parse(c.arguments[0]));
  assert.deepEqual(lines.filter(l => l.event === 'me_failed'), [{ event: 'me_failed', code: 'user_row' }]);
  assert.equal(lines.some(l => l.event === 'me'), false, 'a failed call is not counted as a successful one');
});

test('any other failure answers 500 and logs me_failed with the error name, never its message', async (t) => {
  reset();
  const realSend = CognitoIdentityProviderClient.prototype.send;
  CognitoIdentityProviderClient.prototype.send = async () => { throw Object.assign(new Error('lookup failed for a@example.com'), { name: 'TooManyRequestsException' }); };
  const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map(m => t.mock.method(console, m, () => {}));
  try {
    const res = await handler(event);
    assert.equal(res.statusCode, 500);
    assert.deepEqual(JSON.parse(res.body), { error: 'internal_error' });
  } finally {
    CognitoIdentityProviderClient.prototype.send = realSend;
  }
  const lines = spies.flatMap(s => s.mock.calls.map(c => c.arguments[0]));
  assert.deepEqual(lines.map(l => JSON.parse(l)).filter(l => l.event === 'me_failed'), [{ event: 'me_failed', code: 'internal', errorName: 'TooManyRequestsException' }]);
  assert.ok(!lines.join('\n').includes('a@example.com') && !lines.join('\n').includes('lookup failed'), lines.join('\n'));
});

test('each successful call writes one me line: the coded account and the app version the client sent, nothing else', async (t) => {
  reset();
  const log = t.mock.method(console, 'log', () => {});
  await me();
  const res = await handler({ ...event, headers: { 'x-jarvis-app-version': '1.0.3' } });
  assert.equal(res.statusCode, 200);
  const lines = log.mock.calls.map(c => c.arguments[0]).filter(l => JSON.parse(l).event === 'me');
  assert.equal(lines.length, 2);
  const [without, withVersion] = lines.map(l => JSON.parse(l));
  assert.deepEqual(Object.keys(without).sort(), ['appVersion', 'event', 'userHash']);
  assert.match(without.userHash, /^[0-9a-f]{16}$/);
  assert.equal(without.appVersion, null, 'a client that sends no version header is logged without one');
  assert.equal(withVersion.appVersion, '1.0.3');
  assert.ok(!lines.join('\n').includes('a@example.com') && !lines.join('\n').includes('"u1"'), lines.join('\n'));
});

// ---- top-up credit ----

const hkMonthKey = () => `m${new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 7)}`;
const lotRow = (lotId: string, remainingMicros: number, purchasedAt: string, expiresAt: string, over: Record<string, unknown> = {}) => ({
  pk: 'user#u1', sk: `a#lot#${lotId}`, userId: 'u1', lotId, paymentIntentId: `pi_${lotId}`, hkdPaidCents: 5_000, rateE4: 78_000, usdMicros: 6_410_256, remainingMicros,
  refundedCents: 0, refundedMicros: 0, expiredMicros: 0, expiredReturnedMicros: 0, debtPaidMicros: 0, purchasedAt, expiresAt, ...over,
});
const account = (over: Record<string, unknown> = {}) => ({ pk: 'user#u1', sk: 'a#acct', userId: 'u1', version: 4, debtMicros: 0, disputes: [], ...over });

test('a user with no grant but with top-up credit is entitled through the top-up, and /me shows balance, lots and usage', async () => {
  reset([]);
  creditRows = [
    account(),
    lotRow('cs_full', 6_410_256, '2026-11-01T00:00:00.000Z', '2999-11-01T00:00:00.000Z'),
    lotRow('cs_half', 3_205_128, '2026-10-01T00:00:00.000Z', '2999-10-01T00:00:00.000Z'),
    lotRow('cs_gone', 1_000_000, '2020-01-01T00:00:00.000Z', '2021-01-01T00:00:00.000Z'),
    { pk: 'user#u1', sk: 'n#2026-11-02T00:00:00.000Z#refund#re_1', kind: 'refund', at: '2026-11-02T00:00:00.000Z', ref: 're_1', lotId: 'cs_half', hkdCents: 2_500, takenHkdCents: 0, debtMicros: 0, debtHkdCents: 0 },
  ];
  // The period's own rate is 7.75. Chat was paid from a lot bought at 7.80; the mail sorting has no credit value recorded, so it is valued at the period's rate.
  periodRow = {
    billedMicros: 0, topupMicros: 4_000_000, requests: 3, billed_chat: 3_000_000, requests_chat: 2, credit_chat: 3_000_000, creditCentsE8_chat: 3_000_000 * 78_000,
    billed_mail_sort: 1_000_000, requests_mail_sort: 1, hkdRateE4: 77_500,
  };
  const { jarvisAi } = await me();
  assert.deepEqual(Object.keys(jarvisAi).sort(), [
    'accessRequestedAt', 'allowance', 'balance', 'capMicros', 'debt_hkd', 'debt_usd_micros', 'entitled', 'hardStop', 'includedMicros', 'lots', 'notices', 'paused',
    'periodEndsAt', 'periodKey', 'source', 'state', 'usage_by_feature', 'usedMicros',
  ]);
  assert.deepEqual([jarvisAi.entitled, jarvisAi.source, jarvisAi.state, jarvisAi.periodKey, jarvisAi.usedMicros, jarvisAi.includedMicros, jarvisAi.capMicros], [true, 'topup', 'topup', hkMonthKey(), 0, 0, 0]);
  // HK$50.00 unspent shows HK$50.00; half of a lot shows HK$25.00; the expired lot adds nothing.
  assert.deepEqual(jarvisAi.balance, { usd_micros: 9_615_384, hkd: '75.00' });
  assert.deepEqual(jarvisAi.lots, [
    { id: 'cs_half', hkd_paid: '50.00', remaining_usd_micros: 3_205_128, remaining_hkd: '25.00', purchased_at: '2026-10-01T00:00:00.000Z', expires_at: '2999-10-01T00:00:00.000Z', status: 'active' },
    { id: 'cs_full', hkd_paid: '50.00', remaining_usd_micros: 6_410_256, remaining_hkd: '50.00', purchased_at: '2026-11-01T00:00:00.000Z', expires_at: '2999-11-01T00:00:00.000Z', status: 'active' },
    { id: 'cs_gone', hkd_paid: '50.00', remaining_usd_micros: 0, remaining_hkd: '0.00', purchased_at: '2020-01-01T00:00:00.000Z', expires_at: '2021-01-01T00:00:00.000Z', status: 'expired' },
  ]);
  assert.deepEqual(jarvisAi.allowance, { included_usd_micros: 0, used_usd_micros: 0, resets_at: null, hkd_rate: '7.7500', included_hkd: '0.00', used_hkd: '0.00', remaining_hkd: '0.00' });
  assert.deepEqual([jarvisAi.debt_usd_micros, jarvisAi.debt_hkd], [0, '0.00']);
  assert.deepEqual(jarvisAi.usage_by_feature, {
    chat: { requests: 2, billed_usd_micros: 3_000_000, billed_hkd: '23.40' }, mail_analysis: { requests: 0, billed_usd_micros: 0, billed_hkd: '0.00' },
    mail_sort: { requests: 1, billed_usd_micros: 1_000_000, billed_hkd: '7.75' }, voice: { requests: 0, billed_usd_micros: 0, billed_hkd: '0.00' },
  });
  assert.deepEqual(jarvisAi.notices, [{ kind: 'refund', at: '2026-11-02T00:00:00.000Z', lot_id: 'cs_half', hkd: '25.00', taken_hkd: '0.00', debt_usd_micros: 0, debt_hkd: '0.00' }]);
  // The usage shown is the Hong Kong month's, and the lots are read with strong consistency.
  assert.deepEqual(periodReads.map(read => read.Key), [{ userId: 'u1', periodKey: hkMonthKey() }]);
  assert.equal(creditReads.find(read => read.ExpressionAttributeValues[':prefix'] === 'a#').ConsistentRead, true);
});

test('the README lists every field of jarvisAi that GET /me returns, and no other', async () => {
  const { documented, paths } = require('../../test-support/readme-contract.cjs');
  const { NOTICE_KINDS } = loadTs('lambda/ai-proxy/credits.ts');
  const notice = (kind: string, i: number) => ({ pk: 'user#u1', sk: `n#2026-11-0${i + 1}T00:00:00.000Z#${kind}#x${i}`, kind, at: `2026-11-0${i + 1}T00:00:00.000Z`, ref: `x${i}`, lotId: 'cs_a', hkdCents: 100, takenHkdCents: 0, debtMicros: 0, debtHkdCents: 0 });
  const fields = (jarvisAi: any) => paths(jarvisAi, { usage_by_feature: '<feature>' });
  // `detail` and `trialEndedAt` are returned only while the state is `none` (tested above), which none of the
  // responses below is: the README may list the two, and every other field it lists must be in every response.
  const always = documented('me').filter((name: string) => name !== 'detail' && name !== 'trialEndedAt');
  // A user with only top-up credit, with a lot and one notice of every kind.
  reset([]);
  creditRows = [account(), lotRow('cs_a', 6_410_256, '2026-11-01T00:00:00.000Z', '2999-11-01T00:00:00.000Z'), ...NOTICE_KINDS.map(notice)];
  periodRow = { billedMicros: 0, billed_chat: 5, requests_chat: 1 };
  const topupOnly = (await me()).jarvisAi;
  assert.deepEqual(fields(topupOnly), always);
  assert.deepEqual(topupOnly.notices.map((n: any) => n.kind).sort(), [...NOTICE_KINDS].sort());
  assert.deepEqual(topupOnly.notices.map((n: any) => n.kind).sort(), documented('notice-kinds'));
  assert.deepEqual(Object.keys(topupOnly.usage_by_feature).sort(), ['chat', 'mail_analysis', 'mail_sort', 'voice']);
  // The same fields for a user with a grant, with a debt, and with an open dispute.
  for (const over of [{}, { debtMicros: 5 }, { disputes: ['dp_1'] }]) {
    reset();
    creditRows = [account(over), lotRow('cs_a', 6_410_256, '2026-11-01T00:00:00.000Z', '2999-11-01T00:00:00.000Z'), notice('refund', 0)];
    assert.deepEqual(fields((await me()).jarvisAi), always, JSON.stringify(over));
  }
});

test('a debt or an open dispute is reported as it is enforced: not entitled, with the reason in state', async () => {
  reset([G1]);
  creditRows = [account({ debtMicros: 3_000_000 })];
  let { jarvisAi } = await me();
  assert.deepEqual([jarvisAi.entitled, jarvisAi.source, jarvisAi.state, jarvisAi.debt_usd_micros, jarvisAi.debt_hkd, jarvisAi.usedMicros], [false, 'grant', 'debt', 3_000_000, '23.40', 1234]);
  creditRows = [account({ debtMicros: 3_000_000, disputes: ['dp_1'] })];
  ({ jarvisAi } = await me());
  assert.deepEqual([jarvisAi.entitled, jarvisAi.state], [false, 'suspended']);
});

test('a failing credit read leaves jarvisAi null and the rest of /me as it was', async (t) => {
  reset([G1]);
  failing.add('credits');
  const log = t.mock.method(console, 'log', () => {});
  const body = await me();
  assert.equal(body.jarvisAi, null);
  assert.equal(body.tier, 'free');
  assert.ok(log.mock.calls.some(call => call.arguments[0] === JSON.stringify({ event: 'me_ai_unavailable' })));
});

// ---- prod: automatic trials only for accounts on the website's waitlist (2026-12-13) ----

test('with a waitlist table set, an account whose email is not on it gets no automatic trial and is not counted', async () => {
  reset([], true);
  process.env.WAITLIST_TABLE = 'waitlist';
  const body = await me();
  assert.deepEqual([body.jarvisAi.entitled, body.jarvisAi.state], [false, 'none']);
  assert.deepEqual(grantPuts, []);
  assert.deepEqual(dayUpdates, [], 'not counted towards the day: the day\'s places stay for waitlist accounts');
  assert.deepEqual(waitlistReads, [{ TableName: 'waitlist', Key: { email: 'a@example.com' }, ProjectionExpression: 'email' }]);
});

test('with a waitlist table set, an account on the waitlist gets its automatic trial, the email matched as the website stores it', async () => {
  reset([], true);
  process.env.WAITLIST_TABLE = 'waitlist';
  waitlistEmails.add('a@example.com');
  const send = CognitoIdentityProviderClient.prototype.send;
  // The website stores the email trimmed and lowercased; Cognito may hold it in another case.
  CognitoIdentityProviderClient.prototype.send = async () => ({ UserAttributes: [{ Name: 'email', Value: ' A@Example.COM ' }] });
  try {
    const body = await me();
    assert.deepEqual([body.jarvisAi.entitled, body.jarvisAi.state, body.jarvisAi.capMicros], [true, 'grant_trial', 1_000_000]);
    assert.equal(grantPuts.length, 1);
    assert.equal(grantPuts[0].Item.grantId, 'auto-trial');
  } finally {
    CognitoIdentityProviderClient.prototype.send = send;
  }
});

test('with a waitlist table set, a user who already has a grant is served without any waitlist read', async () => {
  reset([G1], true);
  process.env.WAITLIST_TABLE = 'waitlist';
  assert.equal((await me()).jarvisAi.entitled, true);
  assert.deepEqual(waitlistReads, []);
});

test('a failed waitlist read gives no trial, keeps /me up, and the next /me asks again', async () => {
  reset([], true);
  process.env.WAITLIST_TABLE = 'waitlist';
  waitlistEmails.add('a@example.com');
  failing.add('waitlist');
  const body = await me();
  assert.deepEqual([body.jarvisAi.entitled, grantPuts.length, dayUpdates.length], [false, 0, 0]);
  failing.delete('waitlist');
  assert.equal((await me()).jarvisAi.entitled, true);
});
