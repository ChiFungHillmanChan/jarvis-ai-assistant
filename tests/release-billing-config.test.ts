import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { PRODUCTION_ACCOUNT_SETTINGS, accountsProductionCheck, validateAccountsReleaseConfig, validateBillingReleaseConfig } from '../scripts/release-billing-config.mjs';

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

// What an accounts release must carry, and nothing else: the pinned
// production values.
const production: Record<string, string> = { ...PRODUCTION_ACCOUNT_SETTINGS };
// The sandbox stack (infra/README.md). The dev .env holds its account API.
const sandbox = {
  JARVIS_PAYMENT_API: 'https://k2jn2wsgee.execute-api.ap-southeast-1.amazonaws.com',
  JARVIS_COGNITO_DOMAIN: 'https://jarvis-automation-sandbox.auth.ap-southeast-1.amazoncognito.com',
  JARVIS_COGNITO_CLIENT_ID: '2j4trnm470spp8a4sjbm5h5q3e',
};
const notProduction = (env: Record<string, string>) => accountsProductionCheck(env).filter(row => !row.production).map(row => row.name);

test('the pinned production settings are well-formed and are the hosts the released app carries', () => {
  assert.deepEqual(validateAccountsReleaseConfig(production), []);
  assert.deepEqual(accountsProductionCheck(production), [
    { name: 'JARVIS_COGNITO_DOMAIN', host: 'jarvis-automation-prod.auth.ap-southeast-1.amazoncognito.com', production: true },
    { name: 'JARVIS_COGNITO_CLIENT_ID', host: null, production: true },
    { name: 'JARVIS_PAYMENT_API', host: 'gx4fhoppmc.execute-api.ap-southeast-1.amazonaws.com', production: true },
    { name: 'JARVIS_AI_PROXY_URL', host: 'hozjowagkjiibt3lmnzqpsnq2e0sukjo.lambda-url.ap-southeast-1.on.aws', production: true },
  ]);
});

test('one wrong line is enough: a sandbox, dev or mistyped value is named and the rest pass', () => {
  // The dev .env holds the sandbox account API. With the other three settings
  // on production, that one line sent every user to the wrong account server.
  assert.deepEqual(notProduction({ ...production, JARVIS_PAYMENT_API: sandbox.JARVIS_PAYMENT_API }), ['JARVIS_PAYMENT_API']);
  assert.deepEqual(notProduction({ ...production, ...sandbox }), ['JARVIS_COGNITO_DOMAIN', 'JARVIS_COGNITO_CLIENT_ID', 'JARVIS_PAYMENT_API']);
  assert.deepEqual(notProduction(accounts), Object.keys(production), 'well-formed is not production');
  assert.deepEqual(notProduction({}), Object.keys(production));
  // The production host with anything else is not the production value either.
  for (const [name, value] of [
    ['JARVIS_PAYMENT_API', `${production.JARVIS_PAYMENT_API}/v1`],
    ['JARVIS_PAYMENT_API', `${production.JARVIS_PAYMENT_API}:8443`],
    ['JARVIS_PAYMENT_API', production.JARVIS_PAYMENT_API.replace('https://', 'http://')],
    ['JARVIS_COGNITO_DOMAIN', `${production.JARVIS_COGNITO_DOMAIN}/login`],
    ['JARVIS_COGNITO_CLIENT_ID', `${production.JARVIS_COGNITO_CLIENT_ID} `],
    ['JARVIS_AI_PROXY_URL', production.JARVIS_AI_PROXY_URL.replace('.lambda-url.', '.lambda-url-dev.')],
    ['JARVIS_AI_PROXY_URL', production.JARVIS_AI_PROXY_URL.toUpperCase()],
  ]) assert.deepEqual(notProduction({ ...production, [name]: value }), [name], `${name}: ${value}`);
});

test('production values are accepted in the forms the app reads them', () => {
  // The stack output for the JARVIS AI address ends with a slash, and the
  // sign-in domain may be given as a bare host.
  assert.deepEqual(notProduction({
    ...production,
    JARVIS_AI_PROXY_URL: `${production.JARVIS_AI_PROXY_URL}/`,
    JARVIS_PAYMENT_API: `${production.JARVIS_PAYMENT_API}/`,
    JARVIS_COGNITO_DOMAIN: production.JARVIS_COGNITO_DOMAIN.replace('https://', ''),
  }), []);
});

test('a model registry address is checked only when the build would carry one', () => {
  for (const unset of [{}, { JARVIS_REGISTRY_URL: '' }, { JARVIS_REGISTRY_URL: '  ' }]) {
    assert.equal(accountsProductionCheck({ ...production, ...unset }).length, 4);
  }
  const registry = `${production.JARVIS_PAYMENT_API}/v1/registry`;
  assert.deepEqual(accountsProductionCheck({ ...production, JARVIS_REGISTRY_URL: registry }).at(-1), {
    name: 'JARVIS_REGISTRY_URL', host: 'gx4fhoppmc.execute-api.ap-southeast-1.amazonaws.com', production: true,
  });
  for (const other of [`${sandbox.JARVIS_PAYMENT_API}/v1/registry`, `${registry}/`, `${registry}?v=1`, 'not a url']) {
    assert.deepEqual(notProduction({ ...production, JARVIS_REGISTRY_URL: other }), ['JARVIS_REGISTRY_URL'], other);
  }
});

test('the production check gives host names only: no path, query, credential or id', () => {
  const rows = accountsProductionCheck({
    JARVIS_PAYMENT_API: 'https://user:secret-password@api.example.com/prod-stage?token=secret-query#secret-fragment',
    JARVIS_COGNITO_DOMAIN: 'auth.example.com/private-path',
    JARVIS_COGNITO_CLIENT_ID: 'client123secret',
    JARVIS_AI_PROXY_URL: 'https://ai.example.com/private-path/',
    JARVIS_REGISTRY_URL: 'https://registry.example.com/v1/registry?key=secret-query',
  });
  assert.deepEqual(rows.map(row => row.host), ['auth.example.com', null, 'api.example.com', 'ai.example.com', 'registry.example.com']);
  assert.ok(rows.every(row => !row.production));
  assert.doesNotMatch(JSON.stringify(rows), /secret|private-path|prod-stage|client123/);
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
  const run = spawnSync('bash', ['--norc', '-c', `set -euo pipefail\nVERSION="$RELEASE_VERSION"\n${block}\nenv | { grep '^JARVIS_' || true; } | sort`], {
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
  const run = spawnSync('bash', ['--norc', '-c', `(sleep 0.5; printf '%s\\n' "$TYPED"; sleep 0.5) | script -q /dev/null bash -c "$BLOCK"`], {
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
  const { done, build, said, out } = releaseModeAtTerminal({ JARVIS_RELEASE_ACCOUNTS: '1' }, production, 'all users');
  assert.ok(done, out);
  assert.deepEqual(build, { ...production, JARVIS_ACCOUNTS_ONLY: '1' }, 'the script itself sets the accounts-only flag');
  assert.match(said, /Accounts build/);
  assert.match(out, /ALL existing users will receive it through auto-update/);
});

test('an accounts release is not built on any other answer', terminal, () => {
  for (const typed of ['', 'yes', 'ALL USERS']) {
    const { done, said, out } = releaseModeAtTerminal({ JARVIS_RELEASE_ACCOUNTS: '1' }, production, typed);
    assert.ok(!done, `${JSON.stringify(typed)}: ${out}`);
    assert.equal(said, '');
    // Nowhere in the output, whatever shares a line with what: no mode was
    // announced and the block did not run to its end.
    assert.doesNotMatch(out, /==> |BLOCK-DONE/, JSON.stringify(typed));
    assert.match(out, /Not confirmed\. Nothing was built\./);
  }
});

test('an accounts release cannot run unattended: it says which hosts it checked and who gets it, then stops', () => {
  const run = releaseMode({ JARVIS_RELEASE_ACCOUNTS: '1' }, production);
  assert.equal(run.status, 1);
  assert.equal(run.said, '', 'no build was announced');
  assert.match(run.out, /JARVIS_COGNITO_DOMAIN +jarvis-automation-prod\.auth\.ap-southeast-1\.amazoncognito\.com {2}正式環境\n/);
  assert.match(run.out, /JARVIS_PAYMENT_API +gx4fhoppmc\.execute-api\.ap-southeast-1\.amazonaws\.com {2}正式環境\n/);
  assert.match(run.out, /JARVIS_AI_PROXY_URL +hozjowagkjiibt3lmnzqpsnq2e0sukjo\.lambda-url\.ap-southeast-1\.on\.aws {2}正式環境\n/);
  assert.match(run.out, /ALL existing users will receive it through auto-update/);
  assert.match(run.out, /No terminal is attached, so this cannot be confirmed\. Nothing was built\./);
  // Host names only: the client id is checked and never shown.
  assert.match(run.out, /JARVIS_COGNITO_CLIENT_ID +（識別碼，不顯示） {2}正式環境\n/);
  assert.ok(!(run.out + run.err).includes(production.JARVIS_COGNITO_CLIENT_ID));
});

test('an accounts release pointed anywhere but production is refused before anything is asked or built', () => {
  // The case that went unnoticed: the dev .env keeps the sandbox account API
  // while the other three settings are production.
  const oneLine = releaseMode({ JARVIS_RELEASE_ACCOUNTS: '1' }, { ...production, JARVIS_PAYMENT_API: sandbox.JARVIS_PAYMENT_API });
  assert.equal(oneLine.status, 1);
  assert.equal(oneLine.said, '', 'no build was announced');
  assert.match(oneLine.out, /JARVIS_PAYMENT_API +k2jn2wsgee\.execute-api\.ap-southeast-1\.amazonaws\.com {2}不是正式環境\n/);
  assert.match(oneLine.out, /JARVIS_COGNITO_DOMAIN +jarvis-automation-prod\.auth\.ap-southeast-1\.amazoncognito\.com {2}正式環境\n/);
  assert.match(oneLine.err, /不是正式環境的值：JARVIS_PAYMENT_API。/);
  assert.doesNotMatch(oneLine.out, /all users|No terminal/, 'it stops before the confirmation');

  // Hosts only, also when refusing: no path, no query, no client id.
  const held = { JARVIS_PAYMENT_API: 'https://api.example.com/prod-stage', JARVIS_COGNITO_DOMAIN: 'auth.example.com', JARVIS_COGNITO_CLIENT_ID: 'client123secret', JARVIS_AI_PROXY_URL: 'https://ai.example.com/private-path/' };
  const elsewhere = releaseMode({ JARVIS_RELEASE_ACCOUNTS: '1' }, held);
  assert.equal(elsewhere.status, 1);
  assert.equal(elsewhere.said, '');
  for (const host of ['auth.example.com', 'api.example.com', 'ai.example.com']) assert.ok(elsewhere.out.includes(`${host}  不是正式環境\n`), host);
  assert.match(elsewhere.err, /JARVIS_COGNITO_DOMAIN, JARVIS_COGNITO_CLIENT_ID, JARVIS_PAYMENT_API, JARVIS_AI_PROXY_URL/);
  assert.doesNotMatch(elsewhere.out + elsewhere.err, /prod-stage|private-path|client123secret/);

  // A registry address is compiled in as well, so it is held to the same rule.
  const registry = releaseMode({ JARVIS_RELEASE_ACCOUNTS: '1' }, { ...production, JARVIS_REGISTRY_URL: 'https://dev.example.com/v1/registry?key=secret-query' });
  assert.equal(registry.status, 1);
  assert.match(registry.out, /JARVIS_REGISTRY_URL +dev\.example\.com {2}不是正式環境\n/);
  assert.doesNotMatch(registry.out + registry.err, /secret-query/);
});

test('typing the confirmation does not get a non-production accounts build past the check', terminal, () => {
  const { done, said, out } = releaseModeAtTerminal({ JARVIS_RELEASE_ACCOUNTS: '1' }, { ...production, JARVIS_PAYMENT_API: sandbox.JARVIS_PAYMENT_API }, 'all users');
  assert.ok(!done, out);
  assert.equal(said, '');
  assert.doesNotMatch(out, /==> |BLOCK-DONE/);
  assert.match(out, /不是正式環境的值：JARVIS_PAYMENT_API。/);
});

test('a non-interactive accounts release asks nothing: the confirmation is given with the command, in the same words', () => {
  const flags = { JARVIS_RELEASE_ACCOUNTS: '1', JARVIS_RELEASE_NONINTERACTIVE: '1' };
  const confirmed = releaseMode({ ...flags, JARVIS_RELEASE_CONFIRM: 'all users' }, production);
  assert.equal(confirmed.status, 0, confirmed.out + confirmed.err);
  assert.deepEqual(confirmed.build, { ...production, JARVIS_ACCOUNTS_ONLY: '1' });
  assert.match(confirmed.said, /Accounts build/);
  assert.match(confirmed.out, /ALL existing users will receive it through auto-update/);
  assert.doesNotMatch(confirmed.out, /Type 'all users'|No terminal/, 'nothing is asked, and no terminal is needed');

  for (const given of [undefined, '', 'yes', 'ALL USERS', '1']) {
    const run = releaseMode(given === undefined ? flags : { ...flags, JARVIS_RELEASE_CONFIRM: given }, production);
    assert.equal(run.status, 1, JSON.stringify(given));
    assert.equal(run.said, '', 'no build was announced');
    assert.match(run.out, /Not confirmed: a non-interactive accounts release needs JARVIS_RELEASE_CONFIRM='all users'\. Nothing was built\./);
  }
});

test('a non-interactive accounts release does not wait at a terminal either', terminal, () => {
  const { done, said, out } = releaseModeAtTerminal({ JARVIS_RELEASE_ACCOUNTS: '1', JARVIS_RELEASE_NONINTERACTIVE: '1', JARVIS_RELEASE_CONFIRM: 'all users' }, production, '');
  assert.ok(done, out);
  assert.match(said, /Accounts build/);
  assert.doesNotMatch(plain(out), /Type 'all users'/);
});

test('the confirmation given with the command counts only in a non-interactive release', () => {
  // Without the mode the words still have to be typed at a terminal.
  const run = releaseMode({ JARVIS_RELEASE_ACCOUNTS: '1', JARVIS_RELEASE_CONFIRM: 'all users' }, production);
  assert.equal(run.status, 1);
  assert.equal(run.said, '');
  assert.match(run.out, /No terminal is attached, so this cannot be confirmed\. Nothing was built\./);
});

test('a non-interactive accounts release is held to the production check like any other', () => {
  const run = releaseMode({ JARVIS_RELEASE_ACCOUNTS: '1', JARVIS_RELEASE_NONINTERACTIVE: '1', JARVIS_RELEASE_CONFIRM: 'all users' }, { ...production, JARVIS_PAYMENT_API: sandbox.JARVIS_PAYMENT_API });
  assert.equal(run.status, 1);
  assert.equal(run.said, '', 'no build was announced');
  assert.match(run.err, /不是正式環境的值：JARVIS_PAYMENT_API。/);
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
