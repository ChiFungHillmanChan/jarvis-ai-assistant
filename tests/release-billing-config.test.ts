import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { validateAccountsReleaseConfig, validateBillingReleaseConfig } from '../scripts/release-billing-config.mjs';

const configured = {
  JARVIS_PAYMENT_API: 'https://payments.example.test',
  JARVIS_COGNITO_DOMAIN: 'https://auth.example.test',
  JARVIS_COGNITO_CLIENT_ID: 'publicclient123',
};

test('a payment endpoint alone cannot ship a release with a hidden account entry', () => {
  assert.deepEqual(validateBillingReleaseConfig({ JARVIS_PAYMENT_API: configured.JARVIS_PAYMENT_API }), [
    'JARVIS_COGNITO_DOMAIN', 'JARVIS_COGNITO_CLIENT_ID',
  ]);
});

test('all three public billing settings are required for a downloadable release', () => {
  assert.deepEqual(validateBillingReleaseConfig(configured), []);
  for (const key of Object.keys(configured)) {
    for (const value of ['', ' ', 'None', 'null', 'undefined']) {
      assert.ok(validateBillingReleaseConfig({ ...configured, [key]: value }).includes(key));
    }
  }
});

test('billing release endpoints must be HTTPS bases without credentials or return parameters', () => {
  for (const key of ['JARVIS_PAYMENT_API', 'JARVIS_COGNITO_DOMAIN']) {
    for (const value of ['http://example.test', 'https://user:secret@example.test', 'https://example.test?token=secret', 'https://example.test/#return', 'not a url']) {
      assert.ok(validateBillingReleaseConfig({ ...configured, [key]: value }).includes(key));
    }
  }
  assert.deepEqual(validateBillingReleaseConfig({ ...configured, JARVIS_PAYMENT_API: 'https://example.test/v1/', JARVIS_COGNITO_DOMAIN: 'auth.example.test' }), []);
});

test('invalid configuration reports variable names without leaking their values', () => {
  const invalid = { ...configured, JARVIS_PAYMENT_API: 'sensitive-invalid-value' };
  assert.deepEqual(validateBillingReleaseConfig(invalid), ['JARVIS_PAYMENT_API']);
});

test('raw endpoint syntax must survive the desktop URL concatenation', () => {
  for (const key of ['JARVIS_PAYMENT_API', 'JARVIS_COGNITO_DOMAIN']) {
    for (const value of ['https://example.test/?', 'https://example.test/#', 'https://example.test/\n', 'https://exam\nple.test']) {
      assert.ok(validateBillingReleaseConfig({ ...configured, [key]: value }).includes(key), `${key}: ${JSON.stringify(value)}`);
    }
  }
  assert.deepEqual(validateBillingReleaseConfig({ ...configured, JARVIS_COGNITO_DOMAIN: 'HTTPS://auth.example.test' }), ['JARVIS_COGNITO_DOMAIN']);
});

const accounts = { ...configured, JARVIS_AI_PROXY_URL: 'https://ai.example.test' };

test('an accounts build needs the three account settings and the JARVIS AI address', () => {
  assert.deepEqual(validateAccountsReleaseConfig(accounts), []);
  assert.deepEqual(validateAccountsReleaseConfig(configured), ['JARVIS_AI_PROXY_URL'], 'sign-in with nothing to use it for is not shipped');
  assert.deepEqual(validateAccountsReleaseConfig({ JARVIS_AI_PROXY_URL: accounts.JARVIS_AI_PROXY_URL }), ['JARVIS_PAYMENT_API', 'JARVIS_COGNITO_DOMAIN', 'JARVIS_COGNITO_CLIENT_ID']);
  for (const value of ['', ' ', 'null', 'http://ai.example.test', 'https://user:secret@ai.example.test', 'https://ai.example.test?token=secret', 'https://ai.example.test/#x', 'https://ai.example.test/\n', 'not a url']) {
    assert.deepEqual(validateAccountsReleaseConfig({ ...accounts, JARVIS_AI_PROXY_URL: value }), ['JARVIS_AI_PROXY_URL'], JSON.stringify(value));
  }
  assert.deepEqual(validateBillingReleaseConfig(accounts), [], 'the billing check does not ask for it');
});

/**
 * The mode block of release.sh, run as the script runs it: what each mode
 * leaves in the environment for the build, and which mode it announced. The
 * dev .env can hold every value, so each run starts with all of them set.
 */
function releaseMode(flags: Record<string, string>, held: Record<string, string> = { ...accounts, JARVIS_ACCOUNTS_ONLY: '1' }) {
  const script = readFileSync(new URL('../scripts/release.sh', import.meta.url), 'utf8');
  const block = script.slice(script.indexOf('RELEASE_MODES=0'), script.indexOf('echo "==> 0/10'));
  assert.ok(block.includes('JARVIS_RELEASE_ACCOUNTS'), 'the mode block was found');
  const run = spawnSync('bash', ['-c', `set -euo pipefail\n${block}\nenv | { grep '^JARVIS_' || true; } | sort`], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', ...held, ...flags },
  });
  const build = Object.fromEntries(run.stdout.split('\n').filter(line => line.startsWith('JARVIS_') && !line.startsWith('JARVIS_RELEASE_')).map(line => line.split('=', 2)));
  return { status: run.status, build, said: run.stdout.split('\n').find(line => line.startsWith('==>')) ?? '', err: run.stderr, out: run.stdout };
}

test('the default release is the free build, whatever the .env holds', () => {
  for (const flags of [{}, { JARVIS_RELEASE_FREE: '1' }, { JARVIS_RELEASE_ACCOUNTS: '0' }, { JARVIS_RELEASE_ACCOUNTS: 'true' }]) {
    const { status, build, said } = releaseMode(flags);
    assert.equal(status, 0);
    assert.deepEqual(build, {}, 'no account setting, no JARVIS AI address, no accounts-only flag');
    assert.match(said, /Free build/);
  }
});

test('a billing release is what it was: accounts, paywall and checkout, and no JARVIS AI', () => {
  const { status, build, said } = releaseMode({ JARVIS_RELEASE_BILLING: '1' });
  assert.equal(status, 0);
  assert.deepEqual(build, configured, 'the JARVIS AI address and the accounts-only flag are cleared');
  assert.match(said, /Billing build/);
});

/**
 * The mode block at a terminal, with `typed` entered at its prompt. macOS's
 * `script` gives the block a terminal; the pauses let the prompt be read
 * before the line arrives and before the input closes.
 */
function releaseModeAtTerminal(flags: Record<string, string>, held: Record<string, string>, typed: string) {
  const script = readFileSync(new URL('../scripts/release.sh', import.meta.url), 'utf8');
  const block = script.slice(script.indexOf('RELEASE_MODES=0'), script.indexOf('echo "==> 0/10'));
  const run = spawnSync('bash', ['-c', `(sleep 0.5; printf '%s\\n' "$TYPED"; sleep 0.5) | script -q /dev/null bash -c "$BLOCK"`], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', ...held, ...flags, TYPED: typed, BLOCK: `set -euo pipefail\n${block}\nenv | { grep '^JARVIS_' || true; } | sort\necho BLOCK-DONE` },
  });
  const lines = run.stdout.replaceAll('\r', '').split('\n');
  const build = Object.fromEntries(lines.filter(line => line.startsWith('JARVIS_') && !line.startsWith('JARVIS_RELEASE_')).map(line => line.split('=', 2)));
  return { done: lines.includes('BLOCK-DONE'), build, said: lines.find(line => line.startsWith('==>')) ?? '', out: run.stdout };
}

const terminal = { skip: process.platform === 'darwin' ? false : 'needs macOS script(1) for a terminal' };

test('JARVIS_RELEASE_ACCOUNTS=1 builds accounts and JARVIS AI without the paywall, once the operator confirms', terminal, () => {
  const { done, build, said, out } = releaseModeAtTerminal({ JARVIS_RELEASE_ACCOUNTS: '1' }, accounts, 'all users');
  assert.ok(done, out);
  assert.deepEqual(build, { ...accounts, JARVIS_ACCOUNTS_ONLY: '1' }, 'the script itself sets the accounts-only flag');
  assert.match(said, /Accounts build/);
  assert.match(out, /ALL existing users will receive it through auto-update/);
});

test('an accounts release is not built on any other answer', terminal, () => {
  for (const typed of ['', 'yes', 'ALL USERS']) {
    const { done, said, out } = releaseModeAtTerminal({ JARVIS_RELEASE_ACCOUNTS: '1' }, accounts, typed);
    assert.ok(!done, `${JSON.stringify(typed)}: ${out}`);
    assert.equal(said, '');
    assert.match(out, /Not confirmed\. Nothing was built\./);
  }
});

test('an accounts release cannot run unattended: it says who gets it and which hosts, then stops', () => {
  const held = { JARVIS_PAYMENT_API: 'https://api.example.com/prod-stage', JARVIS_COGNITO_DOMAIN: 'auth.example.com', JARVIS_COGNITO_CLIENT_ID: 'client123secret', JARVIS_AI_PROXY_URL: 'https://ai.example.com/private-path/' };
  const run = releaseMode({ JARVIS_RELEASE_ACCOUNTS: '1' }, held);
  assert.equal(run.status, 1);
  assert.equal(run.said, '', 'no build was announced');
  assert.match(run.out, /ALL existing users will receive it through auto-update/);
  assert.match(run.out, /account sign-in {2}auth\.example\.com\n/);
  assert.match(run.out, /account API {6}api\.example\.com\n/);
  assert.match(run.out, /JARVIS AI {8}ai\.example\.com\n/);
  assert.match(run.out, /No terminal is attached, so this cannot be confirmed\. Nothing was built\./);
  // Host names only: no path, no client id.
  assert.doesNotMatch(run.out + run.err, /prod-stage|private-path|client123secret/);
});

test('the free and billing releases ask for no confirmation', () => {
  for (const flags of [{}, { JARVIS_RELEASE_BILLING: '1' }]) {
    const run = releaseMode(flags);
    assert.equal(run.status, 0);
    assert.doesNotMatch(run.out, /WARNING|all users/i);
  }
});

test('an accounts release stops before anything is built when a setting is missing, naming it without its value', () => {
  const { status, said, err } = releaseMode({ JARVIS_RELEASE_ACCOUNTS: '1' }, { ...configured, JARVIS_AI_PROXY_URL: 'http://sensitive-invalid-value' });
  assert.notEqual(status, 0);
  assert.equal(said, '');
  assert.match(err, /JARVIS_AI_PROXY_URL/);
  assert.doesNotMatch(err, /sensitive-invalid-value/);
});

test('two release modes at once are refused', () => {
  for (const flags of [
    { JARVIS_RELEASE_BILLING: '1', JARVIS_RELEASE_FREE: '1' },
    { JARVIS_RELEASE_BILLING: '1', JARVIS_RELEASE_ACCOUNTS: '1' },
    { JARVIS_RELEASE_FREE: '1', JARVIS_RELEASE_ACCOUNTS: '1' },
  ]) {
    const { status, build, said } = releaseMode(flags);
    assert.equal(status, 1, JSON.stringify(flags));
    assert.deepEqual([build, said], [{}, '']);
  }
});
