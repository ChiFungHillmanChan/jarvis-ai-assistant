import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// release.sh signs, notarizes, uploads and publishes, so no test runs it. Its
// gates are tested instead: each part is cut out of the script as it is
// written and run on its own, in throwaway git repositories and with stand-in
// commands. The mode block has its own tests in release-billing-config.test.ts.
const script = readFileSync(new URL('../scripts/release.sh', import.meta.url), 'utf8');

/** release.sh from `from` up to `to`, or through `to` when `inclusive`. */
function part(from: string, to: string, inclusive = false): string {
  const start = script.indexOf(from);
  const end = script.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, `release.sh has ${JSON.stringify(from)} followed by ${JSON.stringify(to)}`);
  return script.slice(start, inclusive ? end + to.length : end);
}

function scratch(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// Nothing from the machine's own git configuration: no signing, no hooks, no
// default branch name.
const gitEnv = {
  PATH: process.env.PATH ?? '',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Release Test',
  GIT_AUTHOR_EMAIL: 'release-test@example.test',
  GIT_COMMITTER_NAME: 'Release Test',
  GIT_COMMITTER_EMAIL: 'release-test@example.test',
};

function git(cwd: string, ...args: string[]): string {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}

function commit(work: string, file: string, content: string, message: string) {
  writeFileSync(join(work, file), content);
  git(work, 'add', file);
  git(work, 'commit', '-q', '-m', message);
}

/** A checkout on main whose HEAD is the tip of origin/main: where a release starts. */
function checkout(t: TestContext) {
  const root = scratch(t);
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'init', '-q', '-b', 'main', work);
  commit(work, 'file.txt', 'one\n', 'first');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-q', 'origin', 'main');
  return { root, origin, work };
}

/** The git gate at the top of release.sh, run in `work`. */
function gate(work: string) {
  const block = part('require_origin_main() {', '\nrequire_origin_main\n', true);
  const run = spawnSync('bash', ['-c', `set -euo pipefail\n${block}\necho GATE-PASSED`], { cwd: work, encoding: 'utf8', env: gitEnv });
  return { passed: run.status === 0 && run.stdout.includes('GATE-PASSED'), status: run.status, out: run.stdout + run.stderr };
}

test('a release starts from a clean main that is exactly origin/main', t => {
  const { work } = checkout(t);
  const run = gate(work);
  assert.ok(run.passed, run.out);
});

test('a dirty tree is refused', t => {
  const { work } = checkout(t);
  writeFileSync(join(work, 'file.txt'), 'changed\n');
  let run = gate(work);
  assert.deepEqual([run.passed, run.status], [false, 1], run.out);
  assert.match(run.out, /commit or stash first/);
  git(work, 'checkout', '--', 'file.txt');
  writeFileSync(join(work, 'untracked.txt'), 'new\n');
  run = gate(work);
  assert.deepEqual([run.passed, run.status], [false, 1], run.out);
});

test('a commit that origin/main does not have is refused', t => {
  // CI runs on origin/main only: a local commit was never tested there.
  const { work } = checkout(t);
  commit(work, 'file.txt', 'two\n', 'local only');
  const run = gate(work);
  assert.deepEqual([run.passed, run.status], [false, 1], run.out);
  assert.match(run.out, /is not the tip of origin\/main/);
  assert.match(run.out, /Nothing was built\./);
});

test('a checkout that is behind origin/main is refused, although its own origin/main looks current', t => {
  const { root, origin, work } = checkout(t);
  const other = join(root, 'other');
  git(root, 'clone', '-q', origin, other);
  commit(other, 'file.txt', 'two\n', 'merged later');
  git(other, 'push', '-q', 'origin', 'main');
  // Nothing was fetched here since: HEAD still equals the local origin/main.
  assert.equal(git(work, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'origin/main'));
  const run = gate(work);
  assert.deepEqual([run.passed, run.status], [false, 1], run.out);
  assert.match(run.out, /is not the tip of origin\/main/);
});

test('another branch is refused, even at the commit origin/main points at', t => {
  // The release commit and tag are made on the current branch.
  const { work } = checkout(t);
  git(work, 'checkout', '-q', '-b', 'fix/something');
  const run = gate(work);
  assert.deepEqual([run.passed, run.status], [false, 1], run.out);
  assert.match(run.out, /from branch main, and this checkout is on fix\/something/);
});

test('when origin cannot be reached the release stops instead of trusting what it last saw', t => {
  const { root, work } = checkout(t);
  git(work, 'remote', 'set-url', 'origin', join(root, 'gone.git'));
  const run = gate(work);
  assert.deepEqual([run.passed, run.status], [false, 1], run.out);
  assert.match(run.out, /origin\/main could not be fetched/);
});

/** What release.sh has in its environment once it has read `dotenv` as .env (null: no file), starting from `inherited`. */
function buildEnvironment(t: TestContext, dotenv: string | null, inherited: Record<string, string> = {}) {
  const root = scratch(t);
  if (dotenv !== null) writeFileSync(join(root, '.env'), dotenv);
  const block = part('BUILD_SETTINGS=(', '\nexport_build_settings "${REPO_ROOT}/.env"\n', true);
  const run = spawnSync('bash', ['-c', `set -euo pipefail\n${block}\nenv\necho ENV-READ`], {
    cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', REPO_ROOT: root, ...inherited },
  });
  const exported = Object.fromEntries(run.stdout.split('\n').filter(line => /^[A-Z_][A-Z0-9_]*=/.test(line)).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  for (const name of ['PATH', 'PWD', 'OLDPWD', 'SHLVL', '_', 'REPO_ROOT']) delete exported[name];
  return { read: run.status === 0 && run.stdout.includes('ENV-READ'), exported, out: run.stdout + run.stderr };
}

// The kinds of line the release machine's .env holds, next to the settings
// the build needs.
const dotenv = [
  '# Local settings. Never committed.',
  'GEMINI_API_KEY=provider-key-not-for-builds',
  'OPENAI_API_KEY=provider-key-not-for-builds',
  'GOOGLE_CLIENT_ID=id.apps.googleusercontent.com',
  'GOOGLE_CLIENT_SECRET=\'a value with spaces, a $dollar and a "quote"\'',
  'JARVIS_PAYMENT_API=https://api.example.test',
  'JARVIS_SPECIFIC_APP_PASSWORD=app-password-not-for-builds',
  'STRIPE_SECRET_KEY=payment-key-not-for-builds',
  'JARVIS_REGISTRY_URL=https://dev-not-for-builds.example.test/v1/registry',
  'JARVIS_ACCOUNTS_ONLY=not-for-builds',
  'VITE_ADDED_LATER=not-for-builds',
  '',
].join('\n');

test('only the settings the build compiles in are exported from .env, never the whole file', t => {
  const { read, exported, out } = buildEnvironment(t, dotenv);
  assert.ok(read, out);
  assert.deepEqual(exported, {
    GOOGLE_CLIENT_ID: 'id.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'a value with spaces, a $dollar and a "quote"',
    JARVIS_PAYMENT_API: 'https://api.example.test',
  });
  assert.doesNotMatch(out, /not-for-builds/, 'no key, password or other line of .env reaches the build or the output');
});

test('for a build setting .env still wins over the command line; everything else is left as it was given', t => {
  const { read, exported, out } = buildEnvironment(t, dotenv, {
    GOOGLE_CLIENT_ID: 'from-the-command-line',
    JARVIS_AI_PROXY_URL: 'https://ai.example.test',
    JARVIS_REGISTRY_URL: 'https://command-line.example.test/v1/registry',
  });
  assert.ok(read, out);
  assert.equal(exported.GOOGLE_CLIENT_ID, 'id.apps.googleusercontent.com', 'as before: the .env value replaces the one given');
  assert.equal(exported.JARVIS_AI_PROXY_URL, 'https://ai.example.test', 'a setting .env does not hold keeps the value given');
  assert.equal(exported.JARVIS_REGISTRY_URL, 'https://command-line.example.test/v1/registry', 'the registry address is taken from the command line only');
});

test('with no .env the environment is left as it is', t => {
  const { read, exported, out } = buildEnvironment(t, null, { GOOGLE_CLIENT_ID: 'from-the-command-line' });
  assert.ok(read, out);
  assert.deepEqual(exported, { GOOGLE_CLIENT_ID: 'from-the-command-line' });
});

test('a .env that cannot be read as shell assignments stops the release', t => {
  const { read, exported, out } = buildEnvironment(t, 'GOOGLE_CLIENT_ID=id\nJARVIS_PAYMENT_API=https://api.example.test with-a-stray-word\n');
  assert.equal(read, false, out);
  assert.deepEqual(exported, {});
});

test('the list of build settings is the list of settings the build reads at compile time', () => {
  // A setting the Rust code compiles in but this list lacks would be missing
  // from every release without any error: option_env! just yields None.
  const listed = part('BUILD_SETTINGS=(', ')').slice('BUILD_SETTINGS=('.length).split(/\s+/).filter(Boolean);
  const compiled = new Set<string>();
  const source = new URL('../src-tauri/src/', import.meta.url);
  for (const file of readdirSync(source, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.rs')) continue;
    for (const [, name] of readFileSync(new URL(file, source), 'utf8').matchAll(/option_env!\(\s*"([A-Z0-9_]+)"/g)) compiled.add(name);
  }
  // Two are never read from .env: release.sh sets JARVIS_ACCOUNTS_ONLY itself,
  // and JARVIS_REGISTRY_URL is given on the command line only (registry/README.md).
  assert.deepEqual([...listed, 'JARVIS_ACCOUNTS_ONLY', 'JARVIS_REGISTRY_URL'].sort(), [...compiled].sort());
});

/** The first-line check on the Chinese notes, for `version`, with `notes` as RELEASE_NOTES.md (null: no file). */
function notesCheck(t: TestContext, version: string, notes: string | null) {
  const root = scratch(t);
  if (notes !== null) writeFileSync(join(root, 'RELEASE_NOTES.md'), notes);
  const block = part('require_release_notes() {', '\nrequire_release_notes\n', true);
  const run = spawnSync('bash', ['-c', `set -euo pipefail\n${block}\necho NOTES-PASSED`], {
    cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', REPO_ROOT: root, VERSION: version },
  });
  return { passed: run.status === 0 && run.stdout.includes('NOTES-PASSED'), status: run.status, out: run.stdout + run.stderr };
}

test('the Chinese release notes must be written for the version being released', t => {
  // RELEASE_NOTES.md is published as latest.json "notes": the update toast and
  // the Chinese download page. Left from the last release, it described v1.0.2
  // to everyone updating to v1.0.3.
  assert.ok(notesCheck(t, '1.0.3', 'JARVIS v1.0.3\n\n本次更新修正首次使用時的問題。\n').passed);
  for (const notes of [
    'JARVIS v1.0.2\n\n本次更新令 JARVIS AI 額度一到即可使用。\n',
    'JARVIS 更新\n\n這是 v1.0.3 的更新資訊，但第一行沒有寫明版本。\n',
    '',
    null,
  ]) {
    const run = notesCheck(t, '1.0.3', notes);
    assert.deepEqual([run.passed, run.status], [false, 1], JSON.stringify(notes));
    assert.match(run.out, /the first line of RELEASE_NOTES\.md does not name v1\.0\.3/);
    assert.match(run.out, /Nothing was built\./);
  }
});

/**
 * The checks release.sh runs before it builds, with stand-ins for npm and
 * cargo that record how they were called; `failing` is the one that fails.
 */
function checks(t: TestContext, failing = '') {
  const root = scratch(t);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const name of ['npm', 'cargo']) {
    writeFileSync(join(bin, name), `#!/bin/bash\necho "${name} $*" >> "$CALLS"\n[ "${name} $*" != "$FAILING" ]\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const block = part('release_check() {', 'echo "==> 1/10');
  const calls = join(root, 'calls');
  const run = spawnSync('bash', ['-c', `set -euo pipefail\n${block}\necho CHECKS-PASSED`], {
    cwd: root, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, CALLS: calls, FAILING: failing },
  });
  return { status: run.status, out: run.stdout + run.stderr, called: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
}

const ciChecks = [
  'npm run build',
  'npm run test:frontend',
  'npm test',
  'cargo clippy --manifest-path src-tauri/Cargo.toml -- -D unknown-lints -A clippy::all -D clippy::large_futures',
];

test('before it builds, the release runs the checks CI blocks on, in CI order', t => {
  const run = checks(t);
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /CHECKS-PASSED/);
  assert.deepEqual(run.called, ciChecks);
  // The same commands as the workflow, so the two cannot drift apart unnoticed.
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  for (const command of ciChecks) assert.ok(workflow.includes(`run: ${command}\n`), `ci.yml runs: ${command}`);
});

test('a failing check stops the release before anything is built, and says which one', t => {
  for (const [index, failing] of ciChecks.entries()) {
    const run = checks(t, failing);
    assert.equal(run.status, 1, `${failing}: ${run.out}`);
    assert.deepEqual(run.called, ciChecks.slice(0, index + 1), 'no later check runs, and nothing after them');
    assert.doesNotMatch(run.out, /CHECKS-PASSED/);
    assert.match(run.out, /CHECK FAILED \([a-zA-Z ]+\) — release aborted\. Nothing was built, signed, uploaded or published\./);
    assert.ok(run.out.includes(`run: ${failing}`), 'the failed command is named');
  }
});
