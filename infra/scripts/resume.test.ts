import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

// Runs the real resume.sh against stand-ins for aws, npx and stripe. Nothing here reaches AWS or Stripe.
const LIVE_ENV = { STRIPE_SECRET_NAME: 'jarvis/sandbox/stripe', ENV: 'sandbox', STRIPE_PRO_PRICE_ID: 'price_live_pro', STRIPE_TEAM_PRICE_ID: 'price_live_team', STRIPE_PORTAL_CONFIGURATION_ID: 'bpc_live', TRIAL_DAYS: '28' };
const HOOK_URL = 'https://example.invalid/hook';
// The events lambda/stripe-webhook handles (index.ts and topup-events.ts), as README lists them.
const HANDLED_EVENTS = [
  'checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed',
  'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
  'customer.subscription.paused', 'customer.subscription.resumed', 'invoice.paid', 'invoice.payment_failed',
  'refund.created', 'refund.updated', 'refund.failed', 'charge.dispute.created', 'charge.dispute.closed',
];

interface Options {
  npxExit?: number;
  functionEnv?: string;
  /** The account the caller says the script may act on; null leaves STRIPE_ACCOUNT_ID unset. */
  expectedAccount?: string | null;
  /** The account the Stripe CLI profile is logged into. */
  cliAccount?: string;
  endpoints?: Array<{ id: string; url: string; description?: string }>;
}

function runResume({ npxExit = 0, functionEnv = JSON.stringify(LIVE_ENV), expectedAccount = 'acct_fixture', cliAccount = 'acct_fixture', endpoints = [] }: Options = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'jarvis-resume-test-'));
  const scripts = path.join(root, 'infra/scripts');
  const bin = path.join(root, 'bin');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(bin);
  copyFileSync(path.resolve(import.meta.dirname, 'resume.sh'), path.join(scripts, 'resume.sh'));
  writeFileSync(path.join(scripts, 'sync-cdk-outputs.sh'), 'echo "sync $*" >> "$CALLS"\n');
  const stub = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\nprintf '%s\\n' "${name} $*" >> "$CALLS"\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  stub('npx', 'exit "$NPX_EXIT"');
  // update-secret: what the file named by file:// held is copied aside, and its path and mode are recorded.
  stub('aws', `case "$*" in
  *get-function-configuration*) printf '%s\\n' "$FUNCTION_ENV" ;;
  *describe-stacks*) echo "${HOOK_URL}" ;;
  *update-secret*)
    for arg in "$@"; do case "$arg" in file://*) cp "\${arg#file://}" "$SECRET_SEEN"; printf '%s %s\\n' "\${arg#file://}" "$(stat -f '%Lp' "\${arg#file://}" 2>/dev/null || stat -c '%a' "\${arg#file://}")" > "$SECRET_FILE_INFO" ;; esac; done
    echo "ok" ;;
  *) echo "ok" ;;
esac`);
  stub('stripe', `case "$*" in
  *"webhook_endpoints list"*) printf '%s\\n' "$ENDPOINTS" ;;
  *"webhook_endpoints create"*) echo '{"secret":"whsec_fixture","id":"we_fixture"}' ;;
  *"config --list"*) printf "[default]\\naccount_id = '%s'\\ntest_mode_api_key = 'rk_test_fixture'\\n" "$CLI_ACCOUNT" ;;
esac`);
  const calls = path.join(root, 'calls.log');
  const secretSeen = path.join(root, 'secret-seen.json');
  const secretFileInfo = path.join(root, 'secret-file-info');
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH}`, HOME: root, TMPDIR: root, CALLS: calls, NPX_EXIT: String(npxExit), FUNCTION_ENV: functionEnv,
    CLI_ACCOUNT: cliAccount, ENDPOINTS: JSON.stringify({ data: endpoints }), SECRET_SEEN: secretSeen, SECRET_FILE_INFO: secretFileInfo,
  };
  if (expectedAccount !== null) env.STRIPE_ACCOUNT_ID = expectedAccount;
  const result = spawnSync('bash', [path.join(scripts, 'resume.sh')], { encoding: 'utf8', env });
  const lines = existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : [];
  const secret = existsSync(secretSeen) ? readFileSync(secretSeen, 'utf8') : null;
  const [secretPath, secretMode] = existsSync(secretFileInfo) ? readFileSync(secretFileInfo, 'utf8').trim().split(' ') : [null, null];
  const secretFileLeft = secretPath !== null && existsSync(secretPath);
  rmSync(root, { recursive: true, force: true });
  return { status: result.status, lines, output: result.stdout + result.stderr, secret, secretMode, secretFileLeft };
}

/** Calls that change something: everything except reading the Stripe CLI's own configuration. */
const acting = (lines: string[]) => lines.filter(line => !line.startsWith('stripe config --list'));

test('when the deploy step fails (as it does at synth without the Stripe ids), resume.sh stops before touching Stripe, the secret or any function', () => {
  const { status, lines } = runResume({ npxExit: 1 });
  assert.notEqual(status, 0);
  assert.equal(acting(lines).length, 1, lines.join('\n'));
  assert.match(acting(lines)[0], /^npx cdk deploy --all /);
});

test('when the Stripe CLI is logged into another account, resume.sh stops before deploying or touching anything', () => {
  const { status, lines, output } = runResume({ cliAccount: 'acct_other_business' });
  assert.notEqual(status, 0);
  assert.deepEqual(acting(lines), [], lines.join('\n'));
  assert.match(output, /acct_other_business/, 'the account the CLI holds is named, so the mismatch can be seen');
});

test('without STRIPE_ACCOUNT_ID, resume.sh stops before deploying or touching anything', () => {
  for (const expectedAccount of [null, '']) {
    const { status, lines } = runResume({ expectedAccount });
    assert.notEqual(status, 0);
    assert.deepEqual(acting(lines), [], lines.join('\n'));
  }
});

test('only the endpoint at this environment\'s own webhook URL is deleted', () => {
  const { status, lines, output } = runResume({
    endpoints: [
      { id: 'we_same', url: HOOK_URL, description: 'JARVIS sandbox' },
      { id: 'we_dev', url: 'https://abc123.execute-api.ap-southeast-1.amazonaws.com/webhook', description: 'JARVIS dev' },
      { id: 'we_other', url: 'https://other.example/execute-api/hook', description: 'another product' },
    ],
  });
  assert.equal(status, 0, output);
  const deleted = lines.filter(line => line.startsWith('stripe webhook_endpoints delete')).map(line => line.split(' ')[3]);
  assert.deepEqual(deleted, ['we_same']);
});

test('the new endpoint subscribes to every event the webhook handles', () => {
  const { status, lines, output } = runResume();
  assert.equal(status, 0, output);
  const created = lines.filter(line => line.startsWith('stripe webhook_endpoints create'));
  assert.equal(created.length, 1);
  const events = [...created[0].matchAll(/enabled_events\[\]=(\S+)/g)].map(match => match[1]);
  assert.deepEqual([...events].sort(), [...HANDLED_EVENTS].sort());
});

test('the API key and the signing secret reach Secrets Manager through a private file, never a command line or the terminal', () => {
  const { status, lines, output, secret, secretMode, secretFileLeft } = runResume();
  assert.equal(status, 0, output);
  for (const value of ['whsec_fixture', 'rk_test_fixture']) {
    assert.equal(lines.some(line => line.includes(value)), false, `${value} is on a command line`);
  }
  assert.equal(output.includes('rk_test'), false, 'no part of the key is printed');
  const write = lines.filter(line => line.startsWith('aws secretsmanager update-secret'));
  assert.equal(write.length, 1);
  assert.match(write[0], /--secret-string file:\/\/\S+/);
  assert.equal(secretMode, '600');
  assert.equal(secretFileLeft, false, 'the file is removed afterwards');
  const stored = JSON.parse(secret!);
  assert.equal(stored.webhookSecret, 'whsec_fixture');
  assert.equal(stored.apiKey, 'rk_test_fixture');
  assert.equal(stored.webhookEndpointId, 'we_fixture');
  assert.match(stored.priceProMonthlyHkd, /^price_/);
  assert.match(stored.priceTeamMonthlyHkd, /^price_/);
});

test('the cold-start step restarts all four functions that read the secret, keeps every variable they have and only adds SECRET_VERSION', () => {
  const { status, lines, output } = runResume();
  assert.equal(status, 0, output);
  const updates = lines.filter(line => line.startsWith('aws lambda update-function-configuration'));
  assert.deepEqual(updates.map(line => /--function-name (\S+)/.exec(line)?.[1]),
    ['jarvis-sandbox-stripe-webhook', 'jarvis-sandbox-stripe-checkout', 'jarvis-sandbox-stripe-topup', 'jarvis-sandbox-stripe-portal']);
  for (const line of updates) {
    const sent = JSON.parse(/--environment (\{.*\}) --profile/.exec(line)![1]);
    const { SECRET_VERSION, ...kept } = sent.Variables;
    assert.deepEqual(kept, LIVE_ENV, 'nothing is dropped or blanked');
    assert.match(SECRET_VERSION, /^\d+$/);
    assert.deepEqual(Object.keys(sent), ['Variables']);
  }
  // Each function's current variables are read just before they are written back.
  const reads = lines.filter(line => line.startsWith('aws lambda get-function-configuration'));
  assert.equal(reads.length, 4);
});

test('if a function\'s current variables cannot be read, the cold-start step writes nothing', () => {
  for (const unreadable of ['null', '', 'not json']) {
    const { status, lines } = runResume({ functionEnv: unreadable });
    assert.notEqual(status, 0, unreadable);
    assert.equal(lines.filter(line => line.startsWith('aws lambda update-function-configuration')).length, 0, unreadable);
  }
});
