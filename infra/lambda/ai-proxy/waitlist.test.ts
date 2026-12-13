import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../../test-support/load-ts.cjs';

const { onWaitlist, waitlistKey } = loadTs('lambda/ai-proxy/waitlist.ts');

function io(email: string | null | (() => never), rows: string[] = []) {
  const calls = { email: 0, has: [] as string[] };
  return {
    calls,
    io: {
      email: async () => { calls.email++; return typeof email === 'function' ? email() : email; },
      has: async (key: string) => { calls.has.push(key); return rows.includes(key); },
    },
  };
}

test('the key is the email trimmed and lowercased, as the website writes it', () => {
  assert.equal(waitlistKey('  Alan.M@Gmail.COM '), 'alan.m@gmail.com');
});

test('with no waitlist table configured every account is eligible and nothing is looked up', async () => {
  const t = io('a@example.com');
  assert.equal(await onWaitlist(undefined, t.io), true);
  assert.equal(await onWaitlist('', t.io), true);
  assert.deepEqual([t.calls.email, t.calls.has], [0, []]);
});

test('with a table, only an email that has a row is eligible', async () => {
  assert.equal(await onWaitlist('waitlist', io('A@Example.com', ['a@example.com']).io), true);
  const other = io('b@example.com', ['a@example.com']);
  assert.equal(await onWaitlist('waitlist', other.io), false);
  assert.deepEqual(other.calls.has, ['b@example.com']);
});

test('an account without an email is not eligible and the table is not read', async () => {
  for (const email of [null, '', '   ']) {
    const t = io(email, ['']);
    assert.equal(await onWaitlist('waitlist', t.io), false, JSON.stringify(email));
    assert.deepEqual(t.calls.has, []);
  }
});

test('a failed lookup answers false and logs the error name only, never the email', async () => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (line: string) => { lines.push(line); };
  try {
    const boom = () => { throw Object.assign(new Error('user a@example.com not found'), { name: 'UserNotFoundException' }); };
    assert.equal(await onWaitlist('waitlist', io(boom).io), false);
    const failingRead = { email: async () => 'a@example.com', has: async () => { throw new Error('a@example.com'); } };
    assert.equal(await onWaitlist('waitlist', failingRead), false);
  } finally {
    console.log = log;
  }
  assert.deepEqual(lines.map(l => JSON.parse(l)), [
    { event: 'waitlist_check_failed', error: 'UserNotFoundException' },
    { event: 'waitlist_check_failed', error: 'Error' },
  ]);
  assert.ok(lines.every(l => !l.includes('example.com')));
});
