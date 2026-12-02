import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

// Runs the real resume.sh against stand-ins for aws, npx and stripe. Nothing here reaches AWS or Stripe.
const LIVE_ENV = { STRIPE_SECRET_NAME: 'jarvis/sandbox/stripe', ENV: 'sandbox', STRIPE_PRO_PRICE_ID: 'price_live_pro', STRIPE_TEAM_PRICE_ID: 'price_live_team', STRIPE_PORTAL_CONFIGURATION_ID: 'bpc_live', TRIAL_DAYS: '28' };

function runResume(npxExit: number, functionEnv: string = JSON.stringify(LIVE_ENV)) {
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
  stub('aws', `case "$*" in
  *get-function-configuration*) printf '%s\\n' "$FUNCTION_ENV" ;;
  *describe-stacks*) echo "https://example.invalid/hook" ;;
  *) echo "ok" ;;
esac`);
  stub('stripe', `case "$*" in
  *"webhook_endpoints list"*) echo '{"data":[]}' ;;
  *"webhook_endpoints create"*) echo '{"secret":"whsec_fixture","id":"we_fixture"}' ;;
  *"config --list"*) printf "[default]\\ntest_mode_api_key = 'rk_test_fixture'\\n" ;;
esac`);
  const calls = path.join(root, 'calls.log');
  const result = spawnSync('bash', [path.join(scripts, 'resume.sh')], {
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, CALLS: calls, NPX_EXIT: String(npxExit), FUNCTION_ENV: functionEnv },
  });
  const lines = existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : [];
  rmSync(root, { recursive: true, force: true });
  return { status: result.status, lines, output: result.stdout + result.stderr };
}

test('when the deploy step fails (as it does at synth without the Stripe ids), resume.sh stops before touching Stripe, the secret or any function', () => {
  const { status, lines } = runResume(1);
  assert.notEqual(status, 0);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /^npx cdk deploy --all /);
});

test('the cold-start step keeps every variable the functions already have and only adds SECRET_VERSION', () => {
  const { status, lines, output } = runResume(0);
  assert.equal(status, 0, output);
  const updates = lines.filter(line => line.startsWith('aws lambda update-function-configuration'));
  assert.deepEqual(updates.map(line => /--function-name (\S+)/.exec(line)?.[1]), ['jarvis-sandbox-stripe-webhook', 'jarvis-sandbox-stripe-checkout']);
  for (const line of updates) {
    const sent = JSON.parse(/--environment (\{.*\}) --profile/.exec(line)![1]);
    const { SECRET_VERSION, ...kept } = sent.Variables;
    assert.deepEqual(kept, LIVE_ENV, 'nothing is dropped or blanked');
    assert.match(SECRET_VERSION, /^\d+$/);
    assert.deepEqual(Object.keys(sent), ['Variables']);
  }
  // Each function's current variables are read just before they are written back.
  const reads = lines.filter(line => line.startsWith('aws lambda get-function-configuration'));
  assert.equal(reads.length, 2);
});

test('if a function\'s current variables cannot be read, the cold-start step writes nothing', () => {
  for (const unreadable of ['null', '', 'not json']) {
    const { status, lines } = runResume(0, unreadable);
    assert.notEqual(status, 0, unreadable);
    assert.equal(lines.filter(line => line.startsWith('aws lambda update-function-configuration')).length, 0, unreadable);
  }
});
