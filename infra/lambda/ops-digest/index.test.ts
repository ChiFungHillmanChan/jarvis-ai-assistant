import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadTs } from '../../test-support/load-ts.cjs';

// The handler builds its AWS clients when it loads, so fake both before loading it. No AWS call is made.
const require = createRequire(import.meta.url);
const { CloudWatchLogsClient } = require('@aws-sdk/client-cloudwatch-logs');
const { SNSClient } = require('@aws-sdk/client-sns');

const PROXY = '/aws/lambda/jarvis-prod-ai-proxy';
const ME = '/aws/lambda/jarvis-prod-me';
const BILLING = ['checkout', 'topup', 'portal', 'webhook'].map(fn => `/aws/lambda/jarvis-prod-stripe-${fn}`);
const TOPIC = 'arn:aws:sns:ap-southeast-1:111111111111:jarvis-prod-alerts';
Object.assign(process.env, { ENV_NAME: 'prod', PROXY_LOG_GROUP: PROXY, ME_LOG_GROUP: ME, BILLING_LOG_GROUPS: BILLING.join(','), DIGEST_TOPIC_ARN: TOPIC, DAILY_CAP_MICROS: '20000000' });

/** How the fake Logs Insights treats one query, by its query string. With no plan a query completes at once with no rows. */
interface Plan {
  rows?: Record<string, string>[];
  /** StartQuery throws an error of this name. */
  startError?: string;
  /** GetQueryResults throws an error of this name. */
  pollError?: string;
  /** The query ends in this status instead of Complete. */
  status?: string;
  /** How many polls answer Scheduled or Running before it completes; Infinity for a query that never finishes. */
  runningFor?: number;
}
let plans: Record<string, Plan> = {};
let started: any[] = [];
let polls: Record<string, number> = {};
let stopped: string[] = [];
let failStop = false;
// When (on the fake clock) each call was made, by command.
let calledAt: Record<string, number[]> = {};
let published: any[] = [];
let publishAttempts = 0;
let failPublish = false;

CloudWatchLogsClient.prototype.send = async function (command: any) {
  const { input } = command;
  const name = command.constructor.name;
  (calledAt[name] ??= []).push(Date.now());
  if (name === 'StartQueryCommand') {
    const plan = plans[input.queryString] ?? {};
    if (plan.startError) throw Object.assign(new Error('no log group for someone@example.com'), { name: plan.startError });
    const queryId = `q${started.length}`;
    started.push({ queryId, ...input });
    return { queryId };
  }
  if (name === 'GetQueryResultsCommand') {
    const plan = plans[started.find(s => s.queryId === input.queryId).queryString] ?? {};
    const n = polls[input.queryId] = (polls[input.queryId] ?? 0) + 1;
    if (plan.pollError) throw Object.assign(new Error('throttled someone@example.com'), { name: plan.pollError });
    if (plan.status) return { status: plan.status };
    // A query still running may already hold some rows: they are not the answer.
    if (n <= (plan.runningFor ?? 0)) return { status: n === 1 ? 'Scheduled' : 'Running', results: [[{ field: 'n', value: '999' }]] };
    return { status: 'Complete', results: (plan.rows ?? []).map(row => Object.entries(row).map(([field, value]) => ({ field, value }))) };
  }
  if (name === 'StopQueryCommand') {
    if (failStop) throw Object.assign(new Error('cannot stop'), { name: 'InvalidParameterException' });
    stopped.push(input.queryId);
    return { success: true };
  }
  throw new Error(`unexpected ${name}`);
};
SNSClient.prototype.send = async function (command: any) {
  publishAttempts++;
  if (failPublish) throw Object.assign(new Error(`not authorized to publish to ${TOPIC} for someone@example.com`), { name: 'AuthorizationErrorException' });
  published.push({ name: command.constructor.name, input: command.input });
  return { MessageId: 'm1' };
};

const { handler, PACE_MS, WAIT_MS } = loadTs('lambda/ops-digest/index.ts');
const { digest } = loadTs('lambda/ops-digest/digest.ts');
const q = loadTs('lambda/ops-digest/queries.ts');

function reset() {
  plans = {}; started = []; polls = {}; stopped = []; failStop = false; calledAt = {}; published = []; publishAttempts = 0; failPublish = false;
  process.env.DAILY_CAP_MICROS = '20000000';
}

// 00:05 in Hong Kong on 25 December: the scheduled time of the run that reports the 24th.
const NOW = Date.parse('2026-12-24T16:05:00.000Z');

/**
 * Runs the handler on a fake clock that starts at NOW: its waits pass at once and Date follows them. Answers what
 * the handler logged, how long it took on that clock, and the error it threw (if any).
 */
async function run(t: any, event: unknown = {}): Promise<{ error?: any; logs: any[]; elapsedMs: number }> {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const log = t.mock.method(console, 'log', () => {});
  let outcome: { error?: any } | undefined;
  handler(event).then(() => { outcome = {}; }, (error: unknown) => { outcome = { error }; });
  while (!outcome) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(PACE_MS);
  }
  const elapsedMs = Date.now() - NOW;
  t.mock.timers.reset();
  log.mock.restore();
  return { ...outcome, logs: log.mock.calls.map((c: any) => JSON.parse(c.arguments[0])), elapsedMs };
}

const DAY_START = Date.parse('2026-12-23T16:00:00.000Z') / 1000;
const DAY_END = Date.parse('2026-12-24T16:00:00.000Z') / 1000;

test('every query is run over its log groups for the Hong Kong day that has just ended, and the digest is published once', async (t) => {
  reset();
  const { error, logs } = await run(t);
  assert.equal(error, undefined);
  const groups: Record<string, string[]> = { proxy: [PROXY], me: [ME], billing: BILLING };
  assert.deepEqual(started.map(({ queryId, ...input }) => input), q.QUERIES.map((query: any) => ({
    logGroupNames: query.groups.flatMap((g: string) => groups[g]),
    queryString: query.query,
    startTime: DAY_START,
    endTime: DAY_END,
  })));
  assert.deepEqual(started.find(s => s.queryString === q.TRIALS_CREATED).logGroupNames, [ME, PROXY]);
  assert.deepEqual(started.find(s => s.queryString === q.BILLING_FAILED).logGroupNames, BILLING);
  // Each was polled to completion, and none had to be stopped.
  assert.deepEqual(polls, Object.fromEntries(started.map(s => [s.queryId, 1])));
  assert.deepEqual(stopped, []);
  const empty = Object.fromEntries(q.QUERIES.map((query: any) => [query.name, []]));
  assert.deepEqual(published, [{ name: 'PublishCommand', input: { TopicArn: TOPIC, ...digest({ env: 'prod', day: '2026-12-24', results: empty, dailyCapMicros: 20_000_000 }) } }]);
  assert.equal(published[0].input.Subject, 'JARVIS prod daily digest 2026-12-24');
  assert.deepEqual(logs, [{ event: 'ops_digest', day: '2026-12-24', queries: 15, failed: 0, failedBy: {} }]);
});

test('the rows of each query reach the digest; a query that is still running is polled again, and its early rows are not used', async (t) => {
  reset();
  plans = {
    [q.REQUESTS_BY_STATUS]: { rows: [{ status: 'ok', n: '250' }, { status: 'denied', n: '8' }] },
    [q.BILLED_TOTAL]: { rows: [{ billed: '1234500' }] },
    [q.TRIALS_CREATED]: { rows: [{ n: '3' }], runningFor: 2 },
    [q.ACCOUNTS_SEEN]: { rows: [{ n: '12' }] },
    [q.TOP_ACCOUNTS_BY_BILLED]: { rows: [{ userHash: '0123456789abcdef', billed: '900000' }] },
    [q.REFUSALS_BY_CODE]: { rows: [{ code: 'not_entitled', detail: 'trial_daily_limit', n: '8' }] },
  };
  const { error, logs } = await run(t);
  assert.equal(error, undefined);
  assert.equal(polls[started.find(s => s.queryString === q.TRIALS_CREATED).queryId], 3);
  assert.equal(published.length, 1);
  assert.deepEqual(published[0].input.Message.split('\n').slice(2), [
    'New trials: 3',
    'Active accounts: 12',
    'Requests: 250 served, 8 refused, 0 failed',
    "Billed: US$1.2345 (6.2% of the day's US$20.0000 ceiling)",
    '',
    'JARVIS AI',
    'Highest billed accounts:',
    '  0123456789abcdef: US$0.9000',
    'Refused:',
    '  not_entitled (trial_daily_limit): 8',
  ]);
  // The log carries counts only: not even the hash that the email shows.
  assert.deepEqual(logs, [{ event: 'ops_digest', day: '2026-12-24', queries: 15, failed: 0, failedBy: {} }]);
});

test('a query that fails, however it fails, does not stop the digest: its lines read "not available" and the rest is reported', async (t) => {
  reset();
  plans = {
    [q.TRIALS_CREATED]: { rows: [{ n: '3' }] },
    [q.BILLING_FAILED]: { startError: 'ResourceNotFoundException' },
    [q.REFUSALS_BY_CODE]: { status: 'Failed' },
    [q.ME_FAILED]: { pollError: 'ThrottlingException' },
    [q.BILLED_TOTAL]: { status: 'Timeout' },
  };
  const { error, logs } = await run(t);
  assert.equal(error, undefined);
  assert.equal(started.length, 14, 'the query that could not start has no id to poll');
  assert.equal(published.length, 1);
  const lines = published[0].input.Message.split('\n');
  for (const line of ['Failed calls: not available', 'Refused: not available', 'GET /me failed: not available', 'Billed: not available', 'New trials: 3', 'Active accounts: 0']) {
    assert.ok(lines.includes(line), line);
  }
  // Why each one failed is counted by error name or final status; the error's message is never logged.
  assert.deepEqual(logs, [{ event: 'ops_digest', day: '2026-12-24', queries: 15, failed: 4, failedBy: { ResourceNotFoundException: 1, Failed: 1, ThrottlingException: 1, Timeout: 1 } }]);
  assert.ok(!JSON.stringify(logs).includes('example.com'));
  assert.ok(!published[0].input.Message.includes('@'));
});

test('a query that never finishes is given up after the bounded wait and stopped; the digest still goes out', async (t) => {
  for (const stopFails of [false, true]) {
    reset();
    failStop = stopFails;
    plans = { [q.LATENCY_OK]: { runningFor: Infinity }, [q.ACCOUNTS_SERVED]: { rows: [{ n: '7' }] } };
    const { error, logs, elapsedMs } = await run(t);
    assert.equal(error, undefined);
    const stuck = started.find(s => s.queryString === q.LATENCY_OK).queryId;
    assert.ok(polls[stuck] > 10, 'it was polled until the wait ran out');
    assert.deepEqual(stopped, stopFails ? [] : [stuck]);
    assert.equal(published.length, 1);
    const lines = published[0].input.Message.split('\n');
    assert.ok(lines.includes('Served in: not available'));
    assert.ok(lines.includes('Accounts served: 7'));
    assert.deepEqual(logs, [{ event: 'ops_digest', day: '2026-12-24', queries: 15, failed: 1, failedBy: { NotFinished: 1 } }]);
    // The whole run stays well inside the function's 2-minute timeout.
    assert.ok(elapsedMs >= WAIT_MS && elapsedMs <= WAIT_MS + 15_000, `took ${elapsedMs} ms`);
  }
});

test('calls to Logs Insights are paced: at most four a second of each kind', async (t) => {
  reset();
  plans = { [q.LATENCY_OK]: { runningFor: 5 }, [q.FALLBACKS]: { runningFor: 3 } };
  await run(t);
  assert.equal(PACE_MS, 250);
  for (const name of ['StartQueryCommand', 'GetQueryResultsCommand']) {
    const at = calledAt[name];
    assert.ok(at.length >= 15, name);
    assert.ok(at.slice(1).every((time, i) => time - at[i] >= PACE_MS), name);
  }
});

test('a failed publish fails the invocation, so a Lambda error alarm sees it; only the error name is logged', async (t) => {
  reset();
  failPublish = true;
  const { error, logs } = await run(t);
  assert.ok(error instanceof Error);
  // A fixed message: the runtime logs what is thrown, and the SDK's own message names the topic.
  assert.equal(error.message, 'ops digest not published');
  assert.equal(publishAttempts, 1);
  assert.deepEqual(logs, [
    { event: 'ops_digest', day: '2026-12-24', queries: 15, failed: 0, failedBy: {} },
    { event: 'ops_digest_publish_failed', error: 'AuthorizationErrorException' },
  ]);
  assert.ok(!JSON.stringify(logs).includes('example.com') && !JSON.stringify(logs).includes(TOPIC));
});

test('the day comes from the scheduled time EventBridge sends; without one, from the clock', async (t) => {
  // A run for an earlier day, by hand or as a late retry.
  reset();
  await run(t, { time: '2026-12-20T16:05:00Z' });
  assert.equal(published[0].input.Subject, 'JARVIS prod daily digest 2026-12-20');
  assert.deepEqual([started[0].startTime, started[0].endTime], [Date.parse('2026-12-19T16:00:00Z') / 1000, Date.parse('2026-12-20T16:00:00Z') / 1000]);
  for (const event of [{ time: 'yesterday' }, { time: 20261224 }, {}, null]) {
    reset();
    await run(t, event);
    assert.equal(published[0].input.Subject, 'JARVIS prod daily digest 2026-12-24', JSON.stringify(event));
    assert.equal(started[0].startTime, DAY_START);
  }
});

test('without a daily ceiling in the environment the digest shows no share of it', async (t) => {
  reset();
  plans = { [q.BILLED_TOTAL]: { rows: [{ billed: '1234500' }] } };
  for (const value of [undefined, '', '0', 'abc']) {
    published = [];
    if (value === undefined) delete process.env.DAILY_CAP_MICROS; else process.env.DAILY_CAP_MICROS = value;
    await run(t);
    assert.ok(published[0].input.Message.split('\n').includes('Billed: US$1.2345'), String(value));
  }
});
