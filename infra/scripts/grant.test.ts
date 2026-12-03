import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../test-support/load-ts.cjs';
import { PassThrough } from 'node:stream';
import { parseArgs, grantItem, run, askLine, approveCommand } from './grant.ts';

const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');
const { activeGrant, resolvePlan } = loadTs('lambda/ai-proxy/entitlement.ts');

const NOW = new Date('2026-12-02T09:30:00.000Z');
const SUB = '1b4e28ba-2fa1-4d2b-a5e7-2c0d6f8b9a01';
const EMAIL = 'tester@example.com';
const args = (line: string) => parseArgs(line.split(' ').filter(Boolean));

// ---- arguments ----

test('list, create and revoke parse with the sandbox env and the jarvis-deploy profile by default', () => {
  assert.deepEqual(args(`list ${EMAIL}`), { command: 'list', target: EMAIL, env: 'sandbox', profile: 'jarvis-deploy' });
  assert.deepEqual(args(`create ${EMAIL} --type trial --usd 1 --days 30`),
    { command: 'create', target: EMAIL, env: 'sandbox', profile: 'jarvis-deploy', type: 'trial', creditMicros: 1_000_000, days: 30 });
  assert.deepEqual(args(`revoke ${SUB} g-20261202T093000Z-ab12`),
    { command: 'revoke', target: SUB, env: 'sandbox', profile: 'jarvis-deploy', grantId: 'g-20261202T093000Z-ab12' });
});

test('--env and --profile are honoured, before or after the positionals', () => {
  assert.deepEqual(args(`--env prod --profile other create ${SUB} --days 7 --usd 20 --type complimentary_pro`),
    { command: 'create', target: SUB, env: 'prod', profile: 'other', type: 'complimentary_pro', creditMicros: 20_000_000, days: 7 });
  assert.equal((args(`list ${EMAIL} --env dev`) as any).env, 'dev');
});

test('billed dollars become whole micros', () => {
  const micros = (usd: string) => (args(`create ${EMAIL} --type trial --usd ${usd} --days 30`) as any).creditMicros;
  assert.equal(micros('0.25'), 250_000);
  assert.equal(micros('1.000001'), 1_000_001);
  assert.equal(micros('100'), 100_000_000);
  assert.equal(micros('0.1'), 100_000); // not 99_999 or 100_000.00000000001
});

test('anything outside the contract is an error and never a guess', () => {
  const bad = [
    '', 'help', `list`, `list ${EMAIL} extra`, `list not-an-id`, `list "${EMAIL}`, `list a"b@example.com`,
    `list ${EMAIL} --env staging`, `list ${EMAIL} --env`, `list ${EMAIL} --profile`, `list ${EMAIL} --yes`, `list ${EMAIL} --usd 1`,
    `create ${EMAIL}`, `create ${EMAIL} --type trial --usd 1`, `create ${EMAIL} --type trial --days 30`, `create ${EMAIL} --usd 1 --days 30`,
    `create ${EMAIL} --type pro --usd 1 --days 30`,
    ...['0', '-1', 'abc', '1.0000001', '100.000001', '1e3', '', '1,5'].map(usd => `create ${EMAIL} --type trial --usd ${usd} --days 30`),
    ...['0', '-1', '1.5', '367', 'abc'].map(days => `create ${EMAIL} --type trial --usd 1 --days ${days}`),
    `create ${EMAIL} --type trial --usd 1 --days 30 g1`,
    `revoke ${EMAIL}`, `revoke ${EMAIL} g1 g2`, `revoke ${EMAIL} g1 --days 3`, `revoke ${EMAIL} bad"id`,
  ];
  for (const line of bad) assert.equal(typeof (args(line) as any).error, 'string', line);
});

// ---- the item ----

test('a created grant is exactly the row the proxy reads, marked as made by the founder CLI', () => {
  const item = grantItem(SUB, { type: 'trial', creditMicros: 1_000_000, days: 30 }, NOW, 'ab12');
  assert.deepEqual(item, {
    userId: SUB, grantId: 'g-20261202T093000Z-ab12', type: 'trial', creditMicros: 1_000_000,
    validFrom: '2026-12-02T09:30:00.000Z', validUntil: '2027-01-01T09:30:00.000Z', createdAt: '2026-12-02T09:30:00.000Z', createdBy: 'founder-cli',
  });
  assert.equal(activeGrant([item], NOW).grantId, item.grantId);
  assert.deepEqual(resolvePlan(undefined, [item], DEFAULT_CONFIG, NOW), {
    entitled: true, source: 'grant', state: 'grant_trial', periodKey: `g${item.grantId}`, periodEndsAt: '2027-01-01T09:30:00.000Z',
    includedMicros: 1_000_000, capMicros: 1_000_000, hardStop: true, meterToStripe: false,
  });
  const pro = grantItem(SUB, { type: 'complimentary_pro', creditMicros: 20_000_000, days: 90 }, NOW, 'cd34');
  assert.deepEqual([resolvePlan(undefined, [pro], DEFAULT_CONFIG, NOW).state, resolvePlan(undefined, [pro], DEFAULT_CONFIG, NOW).periodKey], ['complimentary', 'm2026-12']);
  // It can be told apart from the server's automatic trial.
  assert.notEqual(item.createdBy, 'auto-trial');
  assert.notEqual(item.grantId, 'auto-trial');
});

// ---- the commands, against a fake client ----

const USER = { userId: SUB, email: EMAIL, username: SUB, status: 'CONFIRMED', enabled: true, providers: [] as string[] };

function fake(over: Record<string, any> = {}) {
  const calls: any = { users: [], query: [], get: [], put: [], update: [], asked: [], out: [] };
  const rows: any[] = over.rows ?? [];
  const io: any = {
    users: async (filter: string) => { calls.users.push(filter); return over.users ?? [USER]; },
    query: async (input: any) => { calls.query.push(input); return rows.filter(r => r.userId === input.ExpressionAttributeValues[':u']); },
    accessRequests: async (table: string) => { calls.scanned = table; return over.requests ?? []; },
    get: async (input: any) => { calls.get.push(input); return rows.find(r => r.userId === input.Key.userId && r.grantId === input.Key.grantId); },
    put: async (input: any) => { calls.put.push(input); },
    update: async (input: any) => { calls.update.push(input); },
    // What the person types at the question; null means stdin was closed before an answer.
    ask: async (question: string) => { calls.asked.push(question); return 'answer' in over ? over.answer : 'yes'; },
    print: (line: string) => { calls.out.push(line); },
    now: () => NOW,
    id: () => 'ab12',
  };
  return { io, calls, text: () => calls.out.join('\n') };
}
const writes = (calls: any) => calls.put.length + calls.update.length;

test('create resolves the email to the Cognito user id, shows the row, and writes it only after a yes', async () => {
  const { io, calls, text } = fake();
  const code = await run(args(`create ${EMAIL} --type trial --usd 1 --days 30`), io);
  assert.equal(code, 0);
  assert.deepEqual(calls.users, [`email = "${EMAIL}"`]);
  const item = grantItem(SUB, { type: 'trial', creditMicros: 1_000_000, days: 30 }, NOW, 'ab12');
  assert.deepEqual(calls.put, [{ TableName: 'jarvis-sandbox-ai-grants', Item: item, ConditionExpression: 'attribute_not_exists(userId)' }]);
  assert.equal(calls.asked.length, 1);
  // What will be written was printed before the question was asked.
  assert.ok(text().includes(JSON.stringify(item, null, 2)));
  assert.ok(text().includes('jarvis-sandbox-ai-grants'));
  assert.ok(text().includes('US$1.00'));
  // The row carries the user id only: the email is never stored.
  assert.ok(!JSON.stringify(calls.put).includes(EMAIL));
});

test('anything but the exact word yes writes nothing, exits non-zero and says so', async () => {
  for (const line of [`create ${EMAIL} --type trial --usd 1 --days 30`, `revoke ${EMAIL} g1`]) {
    // null is a closed stdin: no answer was ever given.
    for (const answer of [null, '', 'y', 'Y', 'YES', 'Yes', 'no', 'yes please', 'prod', 'sandbox']) {
      const { io, calls, text } = fake({ answer, rows: [{ userId: SUB, grantId: 'g1', type: 'trial', creditMicros: 1, validFrom: 'a', validUntil: 'b', createdAt: 'a' }] });
      assert.equal(await run(args(line), io), 1, `${line} / ${answer}`);
      assert.equal(calls.asked.length, 1, line);
      assert.match(calls.asked[0], /Type yes to continue/);
      assert.equal(writes(calls), 0, `${line} / ${answer}`);
      assert.ok(text().includes('Nothing was written'), `${line} / ${answer}`);
    }
    const typed = fake({ answer: ' yes ', rows: [{ userId: SUB, grantId: 'g1', type: 'trial', creditMicros: 1, validFrom: 'a', validUntil: 'b', createdAt: 'a' }] });
    assert.equal(await run(args(line), typed.io), 0, 'spaces around the word are ignored');
    assert.equal(writes(typed.calls), 1);
  }
});

test('a write to prod needs the word prod typed, not yes', async () => {
  const row = { userId: SUB, grantId: 'g1', type: 'trial', creditMicros: 1, validFrom: 'a', validUntil: 'b', createdAt: 'a' };
  for (const line of [`create ${EMAIL} --type trial --usd 1 --days 30 --env prod`, `revoke ${EMAIL} g1 --env prod`]) {
    for (const answer of ['yes', 'y', 'PROD', 'Prod', '', null]) {
      const { io, calls, text } = fake({ answer, rows: [row] });
      assert.equal(await run(args(line), io), 1, `${line} / ${answer}`);
      assert.equal(writes(calls), 0, `${line} / ${answer}`);
      assert.match(calls.asked[0], /jarvis-prod-ai-grants.*Type prod to continue/);
      assert.ok(text().includes('Nothing was written'));
    }
    const { io, calls } = fake({ answer: 'prod', rows: [row] });
    assert.equal(await run(args(line), io), 0, line);
    assert.equal(writes(calls), 1, line);
  }
  // dev and sandbox keep the word yes.
  const dev = fake();
  assert.equal(await run(args(`create ${EMAIL} --type trial --usd 1 --days 30 --env dev`), dev.io), 0);
  assert.match(dev.calls.asked[0], /Type yes to continue/);
});

test('the real prompt returns the typed line, and null when stdin closes without an answer', async () => {
  const typed = new PassThrough(); const shown = new PassThrough();
  const answer = askLine(typed, shown, 'Write? Type yes to continue: ');
  typed.write('yes\n');
  assert.equal(await answer, 'yes');
  assert.equal(shown.read().toString(), 'Write? Type yes to continue: ');

  // Piped from an empty file or run with stdin closed: the answer is null, never an implied yes and never a hang.
  const closed = new PassThrough();
  const none = askLine(closed, new PassThrough(), 'Write? ');
  closed.end();
  assert.equal(await none, null);
  const partial = new PassThrough();
  const cut = askLine(partial, new PassThrough(), 'Write? ');
  partial.end('ye');
  assert.notEqual(await cut, 'yes');
});

test('the Cognito account is shown before the question: status, enabled, and whether it is an external-provider identity', async () => {
  const native = fake();
  await run(args(`create ${EMAIL} --type trial --usd 1 --days 30`), native.io);
  assert.ok(native.text().includes('Cognito account: status CONFIRMED, enabled yes, external-provider identity no'), native.text());

  const google = fake({ users: [{ ...USER, username: 'Google_1234', status: 'EXTERNAL_PROVIDER', providers: ['Google'] }] });
  await run(args(`create ${EMAIL} --type trial --usd 1 --days 30`), google.io);
  assert.ok(google.text().includes('Cognito account: status EXTERNAL_PROVIDER, enabled yes, external-provider identity yes (Google)'), google.text());
  // A password account with a linked provider is not itself an external identity, but the link is shown.
  const linked = fake({ users: [{ ...USER, providers: ['Google'] }] });
  await run(args(`list ${EMAIL}`), linked.io);
  assert.ok(linked.text().includes('external-provider identity no (linked sign-in: Google)'), linked.text());
  // It is printed before anything is asked.
  const out = native.calls.out;
  assert.ok(out.findIndex((l: string) => l.includes('Cognito account:')) < out.findIndex((l: string) => l.includes('This row will be written')));

  // When an email matches two accounts, each is listed with the same facts so the right user id can be chosen.
  const two = fake({ users: [USER, { ...USER, userId: '2b4e28ba-2fa1-4d2b-a5e7-2c0d6f8b9a02', username: 'Google_1234', status: 'EXTERNAL_PROVIDER', providers: ['Google'] }] });
  assert.equal(await run(args(`create ${EMAIL} --type trial --usd 1 --days 30`), two.io), 1);
  assert.ok(two.text().includes('2b4e28ba-2fa1-4d2b-a5e7-2c0d6f8b9a02  Google_1234  status EXTERNAL_PROVIDER, enabled yes, external-provider identity yes (Google)'), two.text());
});

test('a disabled account is never given a grant: create refuses without asking, while list and revoke still work', async () => {
  const row = { userId: SUB, grantId: 'g1', type: 'trial', creditMicros: 1_000_000, validFrom: '2026-12-01T00:00:00.000Z', validUntil: '2026-12-31T00:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z' };
  const disabled = [{ ...USER, enabled: false }];
  const create = fake({ users: disabled });
  assert.equal(await run(args(`create ${EMAIL} --type trial --usd 1 --days 30`), create.io), 1);
  assert.equal(create.calls.asked.length + writes(create.calls), 0);
  assert.ok(create.text().includes('enabled NO'));
  assert.ok(create.text().includes('disabled') && create.text().includes('Nothing was written'), create.text());

  const list = fake({ users: disabled, rows: [row] });
  assert.equal(await run(args(`list ${EMAIL}`), list.io), 0);
  const revoke = fake({ users: disabled, rows: [row] });
  assert.equal(await run(args(`revoke ${EMAIL} g1`), revoke.io), 0);
  assert.equal(revoke.calls.update.length, 1);
});

test('--env picks the table of that env', async () => {
  const { io, calls } = fake({ answer: 'prod' });
  await run(args(`create ${EMAIL} --type trial --usd 1 --days 30 --env prod`), io);
  assert.equal(calls.put[0].TableName, 'jarvis-prod-ai-grants');
  const dev = fake();
  await run(args(`create ${EMAIL} --type trial --usd 1 --days 30 --env dev`), dev.io);
  assert.equal(dev.calls.put[0].TableName, 'jarvis-dev-ai-grants');
});

test('a user id is checked against Cognito too, so a typo cannot create a grant for nobody', async () => {
  const found = fake();
  await run(args(`list ${SUB}`), found.io);
  assert.deepEqual(found.calls.users, [`sub = "${SUB}"`]);

  for (const users of [[], [USER, { ...USER, userId: '2b4e28ba-2fa1-4d2b-a5e7-2c0d6f8b9a02' }]]) {
    const { io, calls, text } = fake({ users });
    assert.equal(await run(args(`create ${EMAIL} --type trial --usd 1 --days 30`), io), 1);
    assert.equal(calls.asked.length, 0, 'no question is asked');
    assert.equal(writes(calls), 0);
    assert.ok(/No user|More than one user/.test(text()));
  }
});

test('create warns when the user already has an active grant, because the newest grant wins', async () => {
  const existing = { userId: SUB, grantId: 'auto-trial', type: 'trial', creditMicros: 1_000_000, validFrom: '2026-12-01T00:00:00.000Z', validUntil: '2026-12-31T00:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'auto-trial' };
  const { io, text } = fake({ rows: [existing] });
  await run(args(`create ${EMAIL} --type complimentary_pro --usd 20 --days 30`), io);
  assert.ok(text().includes('auto-trial'));
  assert.ok(/replace|take over/.test(text()));
});

test('list reads with strong consistency, shows each grant with its state, and never writes or asks', async () => {
  const base = { userId: SUB, type: 'trial', creditMicros: 1_000_000, createdAt: '2026-11-01T00:00:00.000Z' };
  const rows = [
    { ...base, grantId: 'auto-trial', validFrom: '2026-12-01T00:00:00.000Z', validUntil: '2026-12-31T00:00:00.000Z', createdBy: 'auto-trial' },
    { ...base, grantId: 'g-old', validFrom: '2026-10-01T00:00:00.000Z', validUntil: '2026-11-01T00:00:00.000Z' },
    { ...base, grantId: 'g-revoked', validFrom: '2026-12-01T00:00:00.000Z', validUntil: '2026-12-31T00:00:00.000Z', revokedAt: '2026-12-01T12:00:00.000Z' },
    { ...base, grantId: 'g-future', type: 'complimentary_pro', creditMicros: 20_000_000, validFrom: '2027-01-01T00:00:00.000Z', validUntil: '2027-02-01T00:00:00.000Z' },
  ];
  const { io, calls, text } = fake({ rows });
  assert.equal(await run(args(`list ${EMAIL}`), io), 0);
  assert.deepEqual(calls.query, [{ TableName: 'jarvis-sandbox-ai-grants', KeyConditionExpression: 'userId = :u', ExpressionAttributeValues: { ':u': SUB }, ConsistentRead: true }]);
  const lines = text().split('\n');
  const line = (id: string) => lines.find(l => l.includes(id)) ?? '';
  assert.match(line('auto-trial'), /active.*US\$1\.00.*auto-trial/);
  assert.match(line('g-old'), /expired/);
  assert.match(line('g-revoked'), /revoked/);
  assert.match(line('g-future'), /not yet valid.*US\$20\.00/);
  assert.equal(writes(calls) + calls.asked.length, 0);

  const none = fake();
  await run(args(`list ${EMAIL}`), none.io);
  assert.ok(none.text().includes('No grants'));
});

test('revoke shows the grant and marks it revoked with a conditional update; the row is kept', async () => {
  const row = { userId: SUB, grantId: 'g1', type: 'trial', creditMicros: 1_000_000, validFrom: '2026-12-01T00:00:00.000Z', validUntil: '2026-12-31T00:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z' };
  const { io, calls, text } = fake({ rows: [row] });
  assert.equal(await run(args(`revoke ${EMAIL} g1`), io), 0);
  assert.deepEqual(calls.get, [{ TableName: 'jarvis-sandbox-ai-grants', Key: { userId: SUB, grantId: 'g1' }, ConsistentRead: true }]);
  assert.deepEqual(calls.update, [{
    TableName: 'jarvis-sandbox-ai-grants',
    Key: { userId: SUB, grantId: 'g1' },
    UpdateExpression: 'SET revokedAt = :now, revokedBy = :by',
    ConditionExpression: 'attribute_exists(userId) AND attribute_not_exists(revokedAt)',
    ExpressionAttributeValues: { ':now': '2026-12-02T09:30:00.000Z', ':by': 'founder-cli' },
  }]);
  assert.equal(calls.put.length, 0);
  assert.ok(text().includes('g1'));
});

test('revoke refuses a grant that does not exist or is already revoked, without asking', async () => {
  const revoked = { userId: SUB, grantId: 'g1', type: 'trial', creditMicros: 1, validFrom: 'a', validUntil: 'b', createdAt: 'a', revokedAt: '2026-12-01T00:00:00.000Z' };
  for (const rows of [[], [revoked]]) {
    const { io, calls } = fake({ rows });
    assert.equal(await run(args(`revoke ${EMAIL} g1`), io), 1);
    assert.equal(calls.asked.length + writes(calls), 0);
  }
});

test('a usage error prints the usage and touches nothing', async () => {
  const { io, calls, text } = fake();
  assert.equal(await run(args('create'), io), 2);
  assert.ok(text().includes('Usage'));
  assert.equal(calls.users.length + calls.query.length + writes(calls), 0);
});

test('create can never overwrite an existing grant, and revoke keeps the row, so an id is never reused', async () => {
  // Every create is a put that succeeds only when no row has that id.
  const { io, calls } = fake();
  await run(args(`create ${EMAIL} --type trial --usd 1 --days 30`), io);
  assert.equal(calls.put[0].ConditionExpression, 'attribute_not_exists(userId)');
  // Ids differ by creation second and by the random suffix, and never collide with the server's fixed id.
  const a = grantItem(SUB, { type: 'trial', creditMicros: 1, days: 1 }, NOW, 'ab12').grantId;
  assert.notEqual(a, grantItem(SUB, { type: 'trial', creditMicros: 1, days: 1 }, NOW, 'cd34').grantId);
  assert.notEqual(a, grantItem(SUB, { type: 'trial', creditMicros: 1, days: 1 }, new Date(NOW.getTime() + 1000), 'ab12').grantId);
  assert.equal(args(`create ${EMAIL} --type trial --usd 1 --days 30 --grant-id auto-trial`).error, 'Unknown option --grant-id');
  // Revoke is an update of the existing row: no delete, no put.
  const row = { userId: SUB, grantId: 'g1', type: 'trial', creditMicros: 1_000_000, validFrom: '2026-12-01T00:00:00.000Z', validUntil: '2026-12-31T00:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z' };
  const r = fake({ rows: [row] });
  await run(args(`revoke ${EMAIL} g1`), r.io);
  assert.deepEqual([r.calls.update.length, r.calls.put.length], [1, 0]);
  assert.deepEqual(Object.keys(r.io).sort(), ['accessRequests', 'ask', 'get', 'id', 'now', 'print', 'put', 'query', 'update', 'users']);
});

// ---- pending access requests ----

const OTHER = '2b4e28ba-2fa1-4d2b-a5e7-2c0d6f8b9a02';
const THIRD = '3b4e28ba-2fa1-4d2b-a5e7-2c0d6f8b9a03';

test('pending parses with no user, and takes only --env and --profile', () => {
  assert.deepEqual(args('pending'), { command: 'pending', env: 'sandbox', profile: 'jarvis-deploy' });
  assert.deepEqual(args('pending --env prod'), { command: 'pending', env: 'prod', profile: 'jarvis-deploy' });
  for (const line of [`pending ${EMAIL}`, 'pending --usd 20', 'pending --env staging', 'pending --days 30']) assert.equal(typeof (args(line) as any).error, 'string', line);
});

test('pending lists requests from users with no active grant, oldest first, each with the US$20 / 30-day approve command, and writes nothing', async () => {
  const active = grantItem(OTHER, { type: 'trial', creditMicros: 20_000_000, days: 30 }, new Date(NOW.getTime() - 86_400_000), 'aa11');
  const expired = grantItem(THIRD, { type: 'trial', creditMicros: 1_000_000, days: 1 }, new Date(NOW.getTime() - 5 * 86_400_000), 'bb22');
  const { io, calls, text } = fake({
    rows: [active, expired],
    requests: [
      { userId: THIRD, aiAccessRequestedAt: '2026-12-02T08:00:00.000Z' },
      { userId: OTHER, aiAccessRequestedAt: '2026-12-01T08:00:00.000Z' },
      { userId: SUB, aiAccessRequestedAt: '2026-12-01T09:00:00.000Z' },
    ],
  });
  assert.equal(await run(args('pending --env prod'), io), 0);
  assert.equal(calls.scanned, 'jarvis-prod-user-meta');
  assert.ok(calls.query.every((q: any) => q.TableName === 'jarvis-prod-ai-grants' && q.ConsistentRead === true));
  // OTHER has an active grant, so is not pending; THIRD's grant has expired, so is.
  assert.equal(text(), [
    `2026-12-01T09:00:00.000Z  ${SUB}  ${EMAIL}`,
    `  node infra/scripts/grant.ts create ${SUB} --type trial --usd 20 --days 30 --env prod`,
    `2026-12-02T08:00:00.000Z  ${THIRD}  ${EMAIL}`,
    `  node infra/scripts/grant.ts create ${THIRD} --type trial --usd 20 --days 30 --env prod`,
    '2 pending access request(s) in prod. Nothing was written.',
  ].join('\n'));
  assert.equal(writes(calls), 0);
  assert.equal(calls.asked.length, 0);
});

test('pending lists a user who asked again after their in-date grant was made, with a note, and not one who asked before it', async () => {
  // The grant was made a day before NOW; OTHER asked an hour before NOW, so after it.
  const active = grantItem(OTHER, { type: 'trial', creditMicros: 20_000_000, days: 30 }, new Date(NOW.getTime() - 86_400_000), 'aa11');
  const { io, text } = fake({ rows: [active], requests: [{ userId: OTHER, aiAccessRequestedAt: '2026-12-02T08:30:00.000Z' }] });
  assert.equal(await run(args('pending --env prod'), io), 0);
  assert.equal(text(), [
    `2026-12-02T08:30:00.000Z  ${OTHER}  ${EMAIL}`,
    `  asked again while holding an in-date trial grant (until ${active.validUntil}); it may be used up`,
    `  node infra/scripts/grant.ts create ${OTHER} --type trial --usd 20 --days 30 --env prod`,
    '1 pending access request(s) in prod. Nothing was written.',
  ].join('\n'));
});

test('pending with no requests says so', async () => {
  const { io, text } = fake();
  assert.equal(await run(args('pending'), io), 0);
  assert.equal(text(), 'No pending access requests in sandbox.');
});

test('the approve command is the same in the CLI and in the access-request email, and it parses to US$20 for 30 days', () => {
  const { approveCommand: emailed } = loadTs('lambda/me/access.ts');
  for (const env of ['sandbox', 'dev', 'prod']) {
    assert.equal(approveCommand(env, SUB), emailed(env, SUB));
    const [, , ...argv] = approveCommand(env, SUB).split(' ');
    assert.deepEqual(parseArgs(argv), { command: 'create', target: SUB, env, profile: 'jarvis-deploy', type: 'trial', creditMicros: 20_000_000, days: 30 });
  }
});
