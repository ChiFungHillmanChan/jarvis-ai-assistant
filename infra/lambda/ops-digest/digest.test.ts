import test from 'node:test';
import assert from 'node:assert/strict';
import { digest, hkDayBefore, usd } from './digest.ts';

const windowAt = (iso: string) => {
  const { day, start, end } = hkDayBefore(new Date(iso));
  return [day, start.toISOString(), end.toISOString()];
};

test('the scheduled run, five minutes after Hong Kong midnight, reports the day that has just ended', () => {
  // 16:05 UTC on the 24th is 00:05 on the 25th in Hong Kong.
  assert.deepEqual(windowAt('2026-12-24T16:05:00.000Z'), ['2026-12-24', '2026-12-23T16:00:00.000Z', '2026-12-24T16:00:00.000Z']);
});

test('the day changes exactly at Hong Kong midnight, not at UTC midnight', () => {
  assert.deepEqual(windowAt('2026-12-24T15:59:59.999Z'), ['2026-12-23', '2026-12-22T16:00:00.000Z', '2026-12-23T16:00:00.000Z']);
  assert.deepEqual(windowAt('2026-12-24T16:00:00.000Z'), ['2026-12-24', '2026-12-23T16:00:00.000Z', '2026-12-24T16:00:00.000Z']);
  // Just after UTC midnight it is 08:00 in Hong Kong: still the same finished day.
  assert.deepEqual(windowAt('2026-12-25T00:00:01.000Z'), ['2026-12-24', '2026-12-23T16:00:00.000Z', '2026-12-24T16:00:00.000Z']);
  assert.deepEqual(windowAt('2026-12-25T15:59:59.000Z'), ['2026-12-24', '2026-12-23T16:00:00.000Z', '2026-12-24T16:00:00.000Z']);
});

test('the window is always 24 hours at UTC+8: across a year end, a leap day and a northern summer', () => {
  assert.deepEqual(windowAt('2026-12-31T16:05:00.000Z'), ['2026-12-31', '2026-12-30T16:00:00.000Z', '2026-12-31T16:00:00.000Z']);
  assert.deepEqual(windowAt('2027-01-01T16:05:00.000Z'), ['2027-01-01', '2026-12-31T16:00:00.000Z', '2027-01-01T16:00:00.000Z']);
  assert.deepEqual(windowAt('2028-02-29T16:05:00.000Z'), ['2028-02-29', '2028-02-28T16:00:00.000Z', '2028-02-29T16:00:00.000Z']);
  assert.deepEqual(windowAt('2027-07-01T16:05:00.000Z'), ['2027-07-01', '2027-06-30T16:00:00.000Z', '2027-07-01T16:00:00.000Z']);
});

test('money is US$ with four decimals, from whole micro-dollars', () => {
  assert.deepEqual([0, 49, 50, 1_234_567, 20_000_000].map(usd), ['US$0.0000', 'US$0.0000', 'US$0.0001', 'US$1.2346', 'US$20.0000']);
});

// Rows as Logs Insights returns them: every value is a string, and a key a log line left out is absent.
const NORMAL = {
  requestsByStatus: [{ status: 'ok', n: '250' }, { status: 'denied', n: '8' }, { status: 'error', n: '2' }],
  refusalsByCode: [{ code: 'not_entitled', detail: 'trial_ended', n: '5' }, { code: 'not_entitled', detail: 'trial_daily_limit', n: '2' }, { code: 'rate_limited', n: '1' }],
  usageByWorkload: [{ workload: 'chat', requests: '200', billed: '1000000' }, { workload: 'mail_sort', requests: '60', billed: '234500' }],
  accountsServed: [{ n: '7' }],
  billedTotal: [{ billed: '1234500' }],
  topAccountsByBilled: [{ userHash: '0123456789abcdef', billed: '900000' }, { userHash: 'fedcba9876543210', billed: '334500' }],
  fallbacks: [{ fallbackFrom: 'qwen.qwen3-32b-v1:0', fallbackReason: 'ThrottlingException', n: '4' }],
  edgeRejections: [{ code: 'unauthenticated', n: '3' }],
  latencyOk: [{ p50: '1200', p95: '5400.5' }],
  trialsCreated: [{ n: '3' }],
  trialsRefused: [{ reason: 'daily_limit', n: '2' }],
  accountsSeen: [{ n: '12' }],
  meFailed: [{ code: 'user_row', n: '1' }],
  billingFailed: [{ fn: 'checkout', code: 'stripe_error', n: '1' }],
  webhookInvalidSignatures: [{ n: '2' }],
};
const NAMES = Object.keys(NORMAL);
const EMPTY = Object.fromEntries(NAMES.map(name => [name, []]));

test('a normal day: the date in the subject, the headline numbers first, then one block per area', () => {
  const { Subject, Message } = digest({ env: 'prod', day: '2026-12-24', results: NORMAL, dailyCapMicros: 20_000_000 });
  assert.equal(Subject, 'JARVIS prod daily digest 2026-12-24');
  assert.equal(Message, [
    'JARVIS prod, Hong Kong day 2026-12-24',
    '',
    'New trials: 3',
    'Active accounts: 12',
    'Requests: 250 served, 8 refused, 2 failed',
    "Billed: US$1.2345 (6.2% of the day's US$20.0000 ceiling)",
    '',
    'JARVIS AI',
    'Accounts served: 7',
    'Served in: 1200 ms (p50), 5401 ms (p95)',
    'By workload (requests, billed):',
    '  chat: 200, US$1.0000',
    '  mail_sort: 60, US$0.2345',
    'Highest billed accounts:',
    '  0123456789abcdef: US$0.9000',
    '  fedcba9876543210: US$0.3345',
    'Refused:',
    '  not_entitled (trial_ended): 5',
    '  not_entitled (trial_daily_limit): 2',
    '  rate_limited: 1',
    'Served by a fallback model:',
    '  qwen.qwen3-32b-v1:0 failed (ThrottlingException): 4',
    'Rejected before the request ran:',
    '  unauthenticated: 3',
    '',
    'ACCOUNTS',
    'Trials refused:',
    '  daily_limit: 2',
    'GET /me failed:',
    '  user_row: 1',
    '',
    'BILLING',
    'Failed calls:',
    '  checkout (stripe_error): 1',
    'Webhooks with an invalid signature: 2',
  ].join('\n'));
  assert.ok(Message.split('\n').every(line => line.length <= 72), 'short lines');
  // SNS subjects are ASCII, under 100 characters.
  assert.match(Subject, /^[\x20-\x7e]{1,99}$/);
});

test('the share of the ceiling is shown only when the ceiling is given', () => {
  const { Message } = digest({ env: 'prod', day: '2026-12-24', results: NORMAL });
  assert.match(Message, /^Billed: US\$1\.2345$/m);
  assert.doesNotMatch(Message, /ceiling/);
});

test('an empty day is the headline numbers alone: a block with nothing to report is left out', () => {
  const { Subject, Message } = digest({ env: 'sandbox', day: '2026-12-24', results: EMPTY, dailyCapMicros: 10_000_000 });
  assert.equal(Subject, 'JARVIS sandbox daily digest 2026-12-24');
  assert.equal(Message, [
    'JARVIS sandbox, Hong Kong day 2026-12-24',
    '',
    'New trials: 0',
    'Active accounts: 0',
    'Requests: 0 served, 0 refused, 0 failed',
    "Billed: US$0.0000 (0.0% of the day's US$10.0000 ceiling)",
  ].join('\n'));
});

test('a quiet area is left out while the others stay', () => {
  const { Message } = digest({ env: 'prod', day: '2026-12-24', results: { ...EMPTY, requestsByStatus: [{ status: 'ok', n: '4' }], billingFailed: NORMAL.billingFailed } });
  assert.equal(Message, [
    'JARVIS prod, Hong Kong day 2026-12-24',
    '',
    'New trials: 0',
    'Active accounts: 0',
    'Requests: 4 served, 0 refused, 0 failed',
    'Billed: US$0.0000',
    '',
    'BILLING',
    'Failed calls:',
    '  checkout (stripe_error): 1',
  ].join('\n'));
});

test('a day when every query failed says "not available" everywhere and shows no zero', () => {
  const allFailed = Object.fromEntries(NAMES.map(name => [name, null]));
  // A query that was never run (its key is missing) reads the same as one that failed.
  for (const results of [allFailed, {}]) {
    const { Message } = digest({ env: 'prod', day: '2026-12-24', results, dailyCapMicros: 20_000_000 });
    assert.equal(Message, [
      'JARVIS prod, Hong Kong day 2026-12-24',
      '',
      'New trials: not available',
      'Active accounts: not available',
      'Requests: not available',
      'Billed: not available',
      '',
      'JARVIS AI',
      'Accounts served: not available',
      'Served in: not available',
      'By workload (requests, billed): not available',
      'Highest billed accounts: not available',
      'Refused: not available',
      'Served by a fallback model: not available',
      'Rejected before the request ran: not available',
      '',
      'ACCOUNTS',
      'Trials refused: not available',
      'GET /me failed: not available',
      '',
      'BILLING',
      'Failed calls: not available',
      'Webhooks with an invalid signature: not available',
    ].join('\n'));
    assert.ok(!Message.includes('@'));
    // After the first line (the date), no digit at all: nothing that could be read as a count of zero.
    assert.doesNotMatch(Message.split('\n').slice(1).join('\n'), /\d/);
  }
});

test('one failed query hides only its own lines: the rest of the day is reported', () => {
  const { Message } = digest({ env: 'prod', day: '2026-12-24', results: { ...NORMAL, trialsCreated: null, billedTotal: null, refusalsByCode: null, webhookInvalidSignatures: null }, dailyCapMicros: 20_000_000 });
  const lines = Message.split('\n');
  assert.ok(lines.includes('New trials: not available'));
  assert.ok(lines.includes('Billed: not available'));
  assert.ok(lines.includes('Refused: not available'));
  assert.ok(lines.includes('Webhooks with an invalid signature: not available'));
  assert.ok(lines.includes('Active accounts: 12'));
  assert.ok(lines.includes('Requests: 250 served, 8 refused, 2 failed'));
  assert.ok(lines.includes('  checkout (stripe_error): 1'));
  assert.ok(!lines.some(line => /^(New trials|Billed|Refused|Webhooks with an invalid signature): .*\d/.test(line)), 'no number for a failed query');
});

test('a value that cannot be read as a number is "not available", never zero', () => {
  const { Message } = digest({ env: 'prod', day: '2026-12-24', results: { ...EMPTY, trialsCreated: [{ n: '' }], accountsSeen: [{}], billedTotal: [{ billed: 'NaN' }], requestsByStatus: [{ status: 'ok', n: 'many' }] } });
  assert.deepEqual(Message.split('\n').slice(2), [
    'New trials: not available',
    'Active accounts: not available',
    'Requests: not available served, 0 refused, 0 failed',
    'Billed: not available',
  ]);
});

test('a number in any form Logs Insights may write it is read as that number', () => {
  const { Message } = digest({ env: 'prod', day: '2026-12-24', results: { ...EMPTY, trialsCreated: [{ n: '3.0' }], billedTotal: [{ billed: '1.2345E7' }] } });
  assert.match(Message, /^New trials: 3$/m);
  assert.match(Message, /^Billed: US\$12\.3450$/m);
});

test('the body never carries an email address or a user id, whatever a log line held', () => {
  const sub = '6a1f3c9e-1111-4222-8333-444455556666';
  const hostile = {
    ...NORMAL,
    refusalsByCode: [{ code: 'someone@example.com', detail: 'Jane Doe <jane@example.com>', n: '1' }],
    usageByWorkload: [{ workload: 'chat\nBilled: US$0.0000', requests: '1', billed: '1' }],
    topAccountsByBilled: [{ userHash: 'someone@example.com', billed: '5' }, { userHash: sub, billed: '4' }, { userHash: '0123456789ABCDEF', billed: '3' }, { userHash: '0123456789abcdef', billed: '2' }],
    fallbacks: [{ fallbackFrom: 'a@b.c', fallbackReason: 'x'.repeat(200), n: '1' }],
    edgeRejections: [{ code: 'a@b.c', n: '1' }],
    trialsRefused: [{ reason: 'a@b.c', n: '1' }],
    meFailed: [{ code: 'a@b.c', n: '1' }],
    billingFailed: [{ fn: 'a@b.c', code: 'c@d.e', n: '1' }],
  };
  const { Subject, Message } = digest({ env: 'prod', day: '2026-12-24', results: hostile });
  assert.ok(!Message.includes('@') && !Subject.includes('@'));
  assert.ok(!Message.includes(sub) && !Message.includes('Jane Doe'));
  const lines = Message.split('\n');
  // Only a 16-character lower-case hex hash is ever printed as an account.
  assert.deepEqual(lines.slice(lines.indexOf('Highest billed accounts:') + 1, lines.indexOf('Highest billed accounts:') + 5),
    ['  (not a user hash): US$0.0000', '  (not a user hash): US$0.0000', '  (not a user hash): US$0.0000', '  0123456789abcdef: US$0.0000']);
  // A value from a log line cannot start a line of its own, and stays short.
  assert.equal(lines.filter(line => line.startsWith('Billed:')).length, 1);
  assert.ok(lines.every(line => line.length <= 110));
});

test('a grouping key that the log lines left out is shown as (none)', () => {
  const { Message } = digest({ env: 'prod', day: '2026-12-24', results: { ...EMPTY, usageByWorkload: [{ requests: '2', billed: '0' }], edgeRejections: [{ code: '', n: '1' }] } });
  assert.match(Message, /^ {2}\(none\): 2, US\$0\.0000$/m);
  assert.match(Message, /^ {2}\(none\): 1$/m);
});

test('latency is left out when no request was served, even if the query answers with an empty row', () => {
  for (const latencyOk of [[], [{}]]) {
    const { Message } = digest({ env: 'prod', day: '2026-12-24', results: { ...EMPTY, latencyOk, accountsServed: [{ n: '0' }] } });
    assert.doesNotMatch(Message, /Served in|JARVIS AI|Accounts served/);
  }
});
