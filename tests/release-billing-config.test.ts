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
function releaseMode(flags: Record<string, string>, held: Record<string, string> = { ...accounts, JARVIS_ACCOUNTS_ONLY: '1' }, version = '1.0.0') {
  const script = readFileSync(new URL('../scripts/release.sh', import.meta.url), 'utf8');
  const block = script.slice(script.indexOf('RELEASE_MODES=0'), script.indexOf('echo "==> 0/10'));
  assert.ok(block.includes('JARVIS_RELEASE_ACCOUNTS'), 'the mode block was found');
  const run = spawnSync('bash', ['-c', `set -euo pipefail\nVERSION="$RELEASE_VERSION"\n${block}\nenv | { grep '^JARVIS_' || true; } | sort`], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', ...held, ...flags, RELEASE_VERSION: version },
  });
  const build = Object.fromEntries(run.stdout.split('\n').filter(line => line.startsWith('JARVIS_') && !line.startsWith('JARVIS_RELEASE_')).map(line => line.split('=', 2)));
  return { status: run.status, build, said: run.stdout.split('\n').find(line => line.startsWith('==>')) ?? '', err: run.stderr, out: run.stdout };
}

test('before v1.0.1 the default release is the free build, whatever the .env holds', () => {
  for (const flags of [{}, { JARVIS_RELEASE_FREE: '1' }, { JARVIS_RELEASE_ACCOUNTS: '0' }, { JARVIS_RELEASE_ACCOUNTS: 'true' }]) {
    const { status, build, said } = releaseMode(flags);
    assert.equal(status, 0);
    assert.deepEqual(build, {}, 'no account setting, no JARVIS AI address, no accounts-only flag');
    assert.match(said, /Free build/);
  }
});

test('from v1.0.1 a free build is refused unless the operator overrides it on purpose', () => {
  for (const version of ['1.0.1', '1.0.2', '1.1.0', '2.0.0', '1.0.1-beta.1']) {
    for (const flags of [{}, { JARVIS_RELEASE_FREE: '1' }]) {
      const { status, build, said, out } = releaseMode(flags, undefined, version);
      assert.equal(status, 1, `${version} ${JSON.stringify(flags)}`);
      assert.equal(said, '', 'no build was announced');
      assert.deepEqual(build, {}, 'the block stopped before the build settings were printed');
      assert.match(out, /from v1\.0\.1 JARVIS sells Pro/);
      assert.match(out, /JARVIS_RELEASE_ACCOUNTS=1/);
      assert.match(out, /JARVIS_RELEASE_ALLOW_FREE=1/);
    }
    const allowed = releaseMode({ JARVIS_RELEASE_ALLOW_FREE: '1' }, undefined, version);
    assert.equal(allowed.status, 0, version);
    assert.deepEqual(allowed.build, {});
    assert.match(allowed.said, /Free build/);
  }
  for (const version of ['0.5.17', '1.0.0']) {
    assert.equal(releaseMode({}, undefined, version).status, 0, version);
  }
  // The billing build is unchanged from v1.0.1.
  assert.equal(releaseMode({ JARVIS_RELEASE_BILLING: '1' }, undefined, '1.0.1').status, 0);
});

test('a version that is not MAJOR.MINOR.PATCH is refused before any mode, override or not', () => {
  for (const version of ['v1.0.1', '1.0', '1.0.1.2', '', 'latest', '1.0.x', '1.0.1 ']) {
    for (const flags of [{}, { JARVIS_RELEASE_ALLOW_FREE: '1' }, { JARVIS_RELEASE_BILLING: '1' }]) {
      const { status, build, said, out } = releaseMode(flags, undefined, version);
      assert.equal(status, 1, `${JSON.stringify(version)} ${JSON.stringify(flags)}`);
      assert.deepEqual([build, said], [{}, '']);
      assert.match(out, /is not a version like 1\.0\.1\. Nothing was built\./);
    }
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
 * `script` gives the block a terminal; the pauses are for the prompt to be
 * printed before the line arrives and before the input closes. On a slow
 * machine neither holds, so nothing read from the output depends on what
 * shares a line with what: see `plain` and `announced`.
 */
function releaseModeAtTerminal(flags: Record<string, string>, held: Record<string, string>, typed: string) {
  const script = readFileSync(new URL('../scripts/release.sh', import.meta.url), 'utf8');
  const block = script.slice(script.indexOf('RELEASE_MODES=0'), script.indexOf('echo "==> 0/10'));
  const run = spawnSync('bash', ['-c', `(sleep 0.5; printf '%s\\n' "$TYPED"; sleep 0.5) | script -q /dev/null bash -c "$BLOCK"`], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', ...held, ...flags, TYPED: typed, BLOCK: `set -euo pipefail\nVERSION=1.0.1\n${block}\nenv | { grep '^JARVIS_' || true; } | sort\necho BLOCK-DONE` },
  });
  return { ...readTerminal(run.stdout), out: run.stdout };
}

/**
 * A terminal's output as text: no carriage returns, and without the mark the
 * terminal echoes when its input closes ("^D" and two backspaces), which
 * lands wherever the output is at that moment, a line's start included.
 */
function plain(out: string): string {
  return out.replaceAll('\r', '').replaceAll('^D\b\b', '');
}

/**
 * The mode the block announced, wherever it is in a terminal's output. On a
 * slow machine the typed line arrives before the prompt is printed: the
 * terminal echoes it at once, and the prompt, which ends without a newline,
 * then shares a line with the announcement.
 */
function announced(out: string): string {
  return plain(out).match(/==> [^\n]*/)?.[0] ?? '';
}

/** What the block left for the build, whether it ran to its end, and what it announced, from a terminal's output. */
function readTerminal(out: string) {
  const settings = [...plain(out).matchAll(/\b(JARVIS_[A-Z_]+)=([^\n]*)/g)].filter(([, name]) => !name.startsWith('JARVIS_RELEASE_'));
  return { done: /\bBLOCK-DONE\b/.test(plain(out)), build: Object.fromEntries(settings.map(([, name, value]) => [name, value])), said: announced(out) };
}

test('the announcement is found whether the answer was typed after the prompt or before it', () => {
  const prompt = "Type 'all users' to publish this build to all users: ";
  const said = '==> Accounts build: account sign-in, JARVIS AI and the Pro upgrade are included; the full-app paywall is left out';
  assert.equal(announced(`${prompt}all users\r\n${said}\r\nBLOCK-DONE\r\n`), said);
  assert.equal(announced(`all users\r\n${prompt}${said}\r\nBLOCK-DONE\r\n`), said);
  for (const refused of [`${prompt}yes\r\nNot confirmed. Nothing was built.\r\n`, `yes\r\n${prompt}Not confirmed. Nothing was built.\r\n`]) {
    assert.deepEqual(readTerminal(refused), { done: false, build: {}, said: '' });
  }
});

test('the input closing early does not hide a setting or the end of the block', () => {
  const env = 'JARVIS_ACCOUNTS_ONLY=1\r\nJARVIS_AI_PROXY_URL=https://ai.example.test\r\nJARVIS_RELEASE_ACCOUNTS=1\r\n';
  const expected = { done: true, build: { JARVIS_ACCOUNTS_ONLY: '1', JARVIS_AI_PROXY_URL: 'https://ai.example.test' }, said: '==> Accounts build' };
  const closed = '^D\b\b';
  for (const out of [
    `==> Accounts build\r\n${env}BLOCK-DONE\r\n`,
    `==> Accounts build\r\n${closed}${env}BLOCK-DONE\r\n`,
    `==> Accounts build\r\n${env}${closed}BLOCK-DONE\r\n`,
    `${closed}==> Accounts build\r\n${env}BLOCK-DONE\r\n${closed}`,
  ]) assert.deepEqual(readTerminal(out), expected, JSON.stringify(out));
});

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
    // Nowhere in the output, whatever shares a line with what: no mode was
    // announced and the block did not run to its end.
    assert.doesNotMatch(out, /==> |BLOCK-DONE/, JSON.stringify(typed));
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
