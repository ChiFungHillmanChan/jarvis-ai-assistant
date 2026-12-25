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
  const run = spawnSync('bash', ['--norc', '-c', `set -euo pipefail\n${block}\necho GATE-PASSED`], { cwd: work, encoding: 'utf8', env: gitEnv });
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
  const run = spawnSync('bash', ['--norc', '-c', `set -euo pipefail\n${block}\nenv\necho ENV-READ`], {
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

// macOS's bash takes a `bash -c` whose stdin is a socket, as Node's is by
// default, for a remote shell, and reads ~/.bashrc before anything else. The
// CI runner has one: it puts its own tools in front of PATH and exports
// dozens of variables, so the stand-ins for npm and cargo below were not the
// ones called, and the first run of these tests on CI failed. --norc keeps
// every shell these tests start to the environment they give it.
test('a ~/.bashrc is not read by the shells these tests start', t => {
  const home = scratch(t);
  writeFileSync(join(home, '.bashrc'), 'export FROM_BASHRC=1\nexport PATH="/nowhere:$PATH"\n');
  const { read, exported, out } = buildEnvironment(t, null, { HOME: home });
  assert.ok(read, out);
  assert.deepEqual(exported, { HOME: home });
  // Every shell, in both files that cut release.sh into parts.
  const started = ['spawnSync(', "'bash', ["].join('');
  for (const file of ['release-script.test.ts', 'release-billing-config.test.ts']) {
    const shells = readFileSync(new URL(file, import.meta.url), 'utf8').split(started).slice(1);
    assert.ok(shells.length > 0, file);
    for (const shell of shells) assert.ok(shell.startsWith("'--norc', '-c', "), `${file} starts bash with --norc: ${shell.slice(0, 40)}`);
  }
});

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
  assert.deepEqual([...listed, 'JARVIS_ACCOUNTS_ONLY', 'JARVIS_REGISTRY_URL'].sort(), [...compiled].sort(), 'BUILD_SETTINGS in scripts/release.sh lists every option_env! name the build reads from .env, and nothing else');
});

/** The question release.sh has when no Google client id is set, with `typed` waiting on its input. */
function googleSignInQuestion(env: Record<string, string>, typed = '') {
  const block = part('if [ -z "${GOOGLE_CLIENT_ID:-}" ]; then', '# Billing is opt-in.');
  const run = spawnSync('bash', ['--norc', '-c', `set -euo pipefail\n${block}\necho WENT-ON`], { encoding: 'utf8', input: typed, env: { PATH: '/usr/bin:/bin', ...env } });
  return { wentOn: run.status === 0 && run.stdout.includes('WENT-ON'), status: run.status, out: run.stdout + run.stderr };
}

test('a non-interactive release is not asked whether to ship without Google sign-in: it stops', () => {
  // "y" is waiting on the input, and is not read.
  const run = googleSignInQuestion({ JARVIS_RELEASE_NONINTERACTIVE: '1' }, 'y\n');
  assert.deepEqual([run.wentOn, run.status], [false, 1], run.out);
  assert.match(run.out, /GOOGLE_CLIENT_ID not set/);
  assert.match(run.out, /Refused: a non-interactive release asks nothing, so it does not go on without it\. Nothing was built\./);
  assert.ok(googleSignInQuestion({ JARVIS_RELEASE_NONINTERACTIVE: '1', GOOGLE_CLIENT_ID: 'id.apps.googleusercontent.com' }).wentOn);
});

test('without the mode the question about Google sign-in is asked as before', () => {
  assert.ok(googleSignInQuestion({}, 'y\n').wentOn);
  assert.ok(googleSignInQuestion({}, 'Y\n').wentOn);
  for (const typed of ['n\n', '\n', '']) {
    const run = googleSignInQuestion({}, typed);
    assert.deepEqual([run.wentOn, run.status], [false, 1], JSON.stringify(typed));
  }
  assert.ok(googleSignInQuestion({ GOOGLE_CLIENT_ID: 'id.apps.googleusercontent.com' }).wentOn, 'nothing is asked when it is set');
});

/** The first-line check on the Chinese notes, for `version`, with `notes` as RELEASE_NOTES.md (null: no file). */
function notesCheck(t: TestContext, version: string, notes: string | null) {
  const root = scratch(t);
  if (notes !== null) writeFileSync(join(root, 'RELEASE_NOTES.md'), notes);
  const block = part('require_release_notes() {', '\nrequire_release_notes\n', true);
  const run = spawnSync('bash', ['--norc', '-c', `set -euo pipefail\n${block}\necho NOTES-PASSED`], {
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

/** The notary profile check, with a stand-in xcrun that records how it was called and ends with `status`. */
function notaryProfileCheck(t: TestContext, status: number, profile = 'jarvis-notarytool') {
  const root = scratch(t);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const calls = join(root, 'calls');
  writeFileSync(join(bin, 'xcrun'), `#!/bin/bash\necho "xcrun $*" >> "$CALLS"\necho "Error: No Keychain password item found for profile: secret-looking-detail" >&2\nexit ${status}\n`);
  chmodSync(join(bin, 'xcrun'), 0o755);
  const block = part('require_notary_profile() {', '\nrequire_notary_profile\n', true);
  const run = spawnSync('bash', ['--norc', '-c', `set -euo pipefail\n${block}\necho PROFILE-READABLE`], {
    cwd: root, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, CALLS: calls, NOTARYTOOL_PROFILE: profile },
  });
  return { passed: run.status === 0 && run.stdout.includes('PROFILE-READABLE'), status: run.status, out: run.stdout + run.stderr,
    called: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
}

test('a release whose notary profile cannot be read stops before anything is built', t => {
  // The profile is readable only while the Mac is unlocked. Behind a locked
  // screen the v1.0.3 release would have run its checks and its build, and
  // failed at notarization.
  const readable = notaryProfileCheck(t, 0);
  assert.ok(readable.passed, readable.out);
  // It asks for the history of the profile the release will use, and submits nothing.
  assert.deepEqual(readable.called, ['xcrun notarytool history --keychain-profile jarvis-notarytool']);
  assert.deepEqual(notaryProfileCheck(t, 0, 'another-profile').called, ['xcrun notarytool history --keychain-profile another-profile']);

  const locked = notaryProfileCheck(t, 1);
  assert.deepEqual([locked.passed, locked.status], [false, 1]);
  assert.match(locked.out, /the notary keychain profile 'jarvis-notarytool' could not be read/);
  assert.match(locked.out, /unlock it and keep it awake until step 4 has started/);
  assert.match(locked.out, /Nothing was built\./);
  // What notarytool itself printed is not repeated.
  assert.doesNotMatch(locked.out, /secret-looking-detail/);
});

test('the notary profile is checked before the checks and the build, not only at notarization', () => {
  const at = (text: string) => { const found = script.indexOf(text); assert.ok(found >= 0, text); return found; };
  assert.ok(at('\nrequire_notary_profile\n') < at('release_check "frontend build"'));
  assert.ok(at('\nrequire_notary_profile\n') < at('echo "==> 1/10'));
  assert.ok(at('echo "==> 1/10') < at('xcrun notarytool submit'));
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
  const run = spawnSync('bash', ['--norc', '-c', `set -euo pipefail\n${block}\necho CHECKS-PASSED`], {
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

/** A checkout holding the files a release rewrites, committed at version 1.0.2. */
function versionedCheckout(t: TestContext): string {
  const work = join(scratch(t), 'work');
  mkdirSync(join(work, 'src-tauri'), { recursive: true });
  git(work, 'init', '-q', '-b', 'main');
  writeFileSync(join(work, 'package.json'), `${JSON.stringify({ name: 'jarvis', version: '1.0.2' }, null, 2)}\n`);
  writeFileSync(join(work, 'src-tauri/tauri.conf.json'), `${JSON.stringify({ productName: 'JARVIS', version: '1.0.2' }, null, 2)}\n`);
  writeFileSync(join(work, 'src-tauri/Cargo.toml'), '[package]\nname = "jarvis"\nversion = "1.0.2"\n\n[dependencies]\nserde = { version = "1.0.2" }\n');
  writeFileSync(join(work, 'src-tauri/Cargo.lock'), '[[package]]\nname = "jarvis"\nversion = "1.0.2"\n');
  writeFileSync(join(work, 'RELEASE_NOTES.md'), 'JARVIS v9.9.9\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'release: v1.0.2');
  return work;
}

/** Step 1 of release.sh for version 9.9.9 in such a checkout, followed by `ending`: what the rest of the script did. */
function bumpThen(t: TestContext, ending: string, env: Record<string, string> = {}) {
  const work = versionedCheckout(t);
  const block = part('echo "==> 1/10', 'echo "==> 2/10');
  const run = spawnSync('bash', ['--norc', '-c', `set -euo pipefail\nVERSION=9.9.9\n${block}\n${ending}`], { cwd: work, encoding: 'utf8', env: { ...gitEnv, ...env } });
  return { work, status: run.status, out: run.stdout + run.stderr, dirty: git(work, 'status', '--porcelain'), version: JSON.parse(readFileSync(join(work, 'package.json'), 'utf8')).version };
}

// The bump reached all three files it writes.
const bumped = `grep -q '"version": "9.9.9"' package.json && grep -q '"version": "9.9.9"' src-tauri/tauri.conf.json && grep -q '^version = "9.9.9"$' src-tauri/Cargo.toml && echo BUMPED`;

test('a release that stops after the version bump puts the version files back, so it can be run again', t => {
  for (const [stopped, status] of [
    ['false', 1],                                                         // a failed build or a rejected notarization
    ['exit 7', 7],                                                        // "N" at step 7, an unreachable download
    ['echo \'version = "9.9.9"\' >> src-tauri/Cargo.lock; false', 1],     // the build had rewritten Cargo.lock
    ['git add package.json src-tauri/Cargo.toml; false', 1],              // the release commit itself failed
  ] as const) {
    const run = bumpThen(t, `${bumped}\n${stopped}\necho NOT-REACHED`);
    assert.match(run.out, /BUMPED/, `${stopped}: the version was bumped first: ${run.out}`);
    assert.doesNotMatch(run.out, /NOT-REACHED/);
    assert.equal(run.status, status, `${stopped}: the script still ends with the status it stopped with`);
    assert.equal(run.dirty, '', `${stopped}: the tree is clean again, so the next run is not refused`);
    assert.equal(run.version, '1.0.2');
    assert.match(run.out, /The release stopped before its release commit\. Restoring the version files, so that it can be run again:/);
  }
});

test('a release that completes keeps its version: it is committed and tagged, and nothing is put back', t => {
  const commit = part('echo "==> Committing release artifacts', 'git tag "v${VERSION}"\n', true);
  const run = bumpThen(t, `${commit}\necho REACHED-THE-END`);
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /REACHED-THE-END/);
  assert.doesNotMatch(run.out, /Restoring the version files/);
  assert.equal(run.dirty, '');
  assert.equal(git(run.work, 'log', '-1', '--format=%s'), 'release: v9.9.9');
  assert.equal(git(run.work, 'tag', '--points-at', 'HEAD'), 'v9.9.9');
  assert.equal(JSON.parse(git(run.work, 'show', 'HEAD:package.json')).version, '9.9.9');
  assert.match(git(run.work, 'show', 'HEAD:src-tauri/Cargo.toml'), /^version = "9\.9\.9"$/m);
  assert.match(git(run.work, 'show', 'HEAD:src-tauri/Cargo.toml'), /serde = \{ version = "1\.0\.2" \}/, 'a dependency that happens to share the old version is left alone');
});

/** The tag check of release.sh for `version`, run in `work`. */
function tagCheck(work: string, version: string) {
  const block = part('require_untagged_version() {', '\nrequire_untagged_version\n', true);
  const run = spawnSync('bash', ['--norc', '-c', `set -euo pipefail\nVERSION=${version}\n${block}\necho TAG-CHECK-PASSED`], { cwd: work, encoding: 'utf8', env: gitEnv });
  return { passed: run.status === 0 && run.stdout.includes('TAG-CHECK-PASSED'), status: run.status, out: run.stdout + run.stderr };
}

test('a version that is already tagged is refused before anything is built: the tag after the release commit cannot fail', t => {
  const { work } = checkout(t);
  git(work, 'tag', 'v1.0.2');
  assert.ok(tagCheck(work, '1.0.3').passed);
  const run = tagCheck(work, '1.0.2');
  assert.deepEqual([run.passed, run.status], [false, 1], run.out);
  assert.match(run.out, /Refused: v1\.0\.2 is already tagged, so that release was completed\. Choose the next version\. Nothing was built\./);
});

test('everything that can refuse a release comes before the version bump, and the bump is undone until the release commit', () => {
  const order = [
    '\nrequire_origin_main\n',
    '\nexport_build_settings "${REPO_ROOT}/.env"\n',
    'RELEASE_MODES=0',
    '\nrequire_untagged_version\n',
    '\nrequire_release_notes\n',
    '\nrelease_check "large futures guard"',
    'echo "==> 1/10',
    '\ntrap undo_version_bump EXIT\n',
    '\nnode -e ',
    '\nnpm run tauri build',
    'echo "==> 7/10',
    'echo "==> 8/10',
    '\ngit commit -m "release: v${VERSION}"\n',
    '\ntrap - EXIT\n',
    '\ngit tag "v${VERSION}"\n',
  ];
  const at = order.map(marker => script.indexOf(marker));
  assert.deepEqual(order.filter((_, index) => at[index] < 0), [], 'each of these is in release.sh');
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'in this order');
  assert.equal(script.split('\ntrap ').length - 1, 2, 'the restore is armed once and removed once');
});

/**
 * Step 10 of release.sh where it hands the manifest to the website checkout,
 * which `prepare` has put into the state under test (null: there is none).
 * `cp` is a stand-in that records its call: the manifest itself lives in /tmp.
 */
function manifestHandover(t: TestContext, prepare: ((website: string) => void) | null) {
  const root = scratch(t);
  const website = join(root, 'jarvis-official-website');
  const bin = join(root, 'bin');
  mkdirSync(join(root, 'jarvis-ai-assistant'));
  mkdirSync(bin);
  writeFileSync(join(bin, 'cp'), '#!/bin/bash\necho "cp $*" >> "$CALLS"\n');
  chmodSync(join(bin, 'cp'), 0o755);
  if (prepare) {
    mkdirSync(join(website, 'public'), { recursive: true });
    prepare(website);
  }
  const block = part('WEBSITE_REPO="${REPO_ROOT}/../jarvis-official-website"', '# Optional S3 mirror');
  const calls = join(root, 'calls');
  const run = spawnSync('bash', ['--norc', '-c', `set -euo pipefail\n${block}\necho "MANIFEST_IN_WEBSITE=\${MANIFEST_IN_WEBSITE}"`], {
    cwd: root, encoding: 'utf8', env: { ...gitEnv, PATH: `${bin}:${gitEnv.PATH}`, CALLS: calls, REPO_ROOT: join(root, 'jarvis-ai-assistant') },
  });
  const copied = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [];
  return { status: run.status, out: run.stdout + run.stderr, copied, destination: `${join(root, 'jarvis-ai-assistant')}/../jarvis-official-website/public/latest.json` };
}

/** A website checkout on main with the last release's manifest committed. */
function websiteOnMain(website: string) {
  git(website, 'init', '-q', '-b', 'main');
  writeFileSync(join(website, 'public/latest.json'), '{"version":"1.0.2"}\n');
  writeFileSync(join(website, 'page.tsx'), 'export default function Page() {}\n');
  git(website, 'add', '.');
  git(website, 'commit', '-q', '-m', 'release: JARVIS v1.0.2');
}

test('the manifest is written into the website checkout when it is on main with nothing else changed', t => {
  for (const [state, prepare] of [
    ['a clean main', websiteOnMain],
    ['main with the manifest of a run that stopped', (website: string) => { websiteOnMain(website); writeFileSync(join(website, 'public/latest.json'), '{"version":"9.9.8"}\n'); }],
    ['main with a file git does not track', (website: string) => { websiteOnMain(website); writeFileSync(join(website, 'notes.txt'), 'scratch\n'); }],
  ] as const) {
    const run = manifestHandover(t, prepare);
    assert.equal(run.status, 0, `${state}: ${run.out}`);
    assert.deepEqual(run.copied, [`cp /tmp/latest.json ${run.destination}`], state);
    assert.match(run.out, /MANIFEST_IN_WEBSITE=1/, state);
    assert.ok(run.out.includes(`Wrote ${run.destination}`), state);
  }
});

test('the manifest is not written into a website checkout where it would be committed in the wrong place', t => {
  // Each of these went unnoticed before: the file was written wherever the
  // checkout happened to be, and the release never reached a user.
  for (const [state, prepare, reason] of [
    ['a feature branch', (website: string) => { websiteOnMain(website); git(website, 'checkout', '-q', '-b', 'content/new-page'); }, /the website checkout is on branch content\/new-page, not main/],
    ['a commit that is not on a branch', (website: string) => { websiteOnMain(website); git(website, 'checkout', '-q', '--detach'); }, /the website checkout is on branch HEAD, not main/],
    ['main with another file changed', (website: string) => { websiteOnMain(website); writeFileSync(join(website, 'page.tsx'), 'export default function Page() { return null }\n'); }, /the website checkout has uncommitted changes besides public\/latest\.json/],
    ['main with another change staged', (website: string) => { websiteOnMain(website); writeFileSync(join(website, 'page.tsx'), 'export default function Page() { return null }\n'); git(website, 'add', 'page.tsx'); }, /the website checkout has uncommitted changes besides public\/latest\.json/],
    ['a folder that is not a git checkout', () => {}, /is not a git checkout/],
    ['no website folder', null, /the website repository was not found at/],
  ] as const) {
    const run = manifestHandover(t, prepare);
    assert.equal(run.status, 0, `${state}: the release goes on, and the step is left to the operator: ${run.out}`);
    assert.deepEqual(run.copied, [], state);
    assert.match(run.out, /MANIFEST_IN_WEBSITE=0/, state);
    assert.match(run.out, /WARNING: latest\.json was NOT written into the website repository: /, state);
    assert.match(run.out, reason, state);
    assert.match(run.out, /It is at \/tmp\/latest\.json; publishing it is among the manual steps listed at the end\./, state);
  }
});

/** The download check of release.sh, with `curl` answering `reachable` and the manifest written into the website checkout or not. */
function downloadCheck(t: TestContext, reachable: boolean, manifestInWebsite: boolean) {
  const root = scratch(t);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'curl'), `#!/bin/bash\nexit ${reachable ? 0 : 22}\n`);
  // The signature check reads the manifest in /tmp; here it is taken as well-formed.
  writeFileSync(join(bin, 'jq'), '#!/bin/bash\necho ok\n');
  for (const name of ['curl', 'jq']) chmodSync(join(bin, name), 0o755);
  const block = part('echo "==> Verifying the published artifacts', 'echo "==> Committing release artifacts');
  const run = spawnSync('bash', ['--norc', '-c', `set -euo pipefail\n${block}\necho DOWNLOADS-REACHABLE`], {
    cwd: root, encoding: 'utf8',
    env: {
      PATH: `${bin}:/usr/bin:/bin`, BUCKET: 'releases', PROFILE: 'release-bot',
      DMG_PUBLIC_URL: 'https://releases.example.test/JARVIS_9.9.9_aarch64.dmg',
      UPDATER_URL: 'https://releases.example.test/JARVIS_9.9.9_aarch64.app.tar.gz',
      WEBSITE_MANIFEST: '/work/jarvis-official-website/public/latest.json',
      MANIFEST_IN_WEBSITE: manifestInWebsite ? '1' : '0',
    },
  });
  return { status: run.status, out: run.stdout + run.stderr };
}

test('when the uploaded files cannot be downloaded the release stops, and says not to publish the manifest it wrote', t => {
  const written = downloadCheck(t, false, true);
  assert.equal(written.status, 1, written.out);
  assert.match(written.out, /RELEASE NOT SHIPPED\. Users cannot download or update from this build\./);
  assert.match(written.out, /Do NOT commit \/work\/jarvis-official-website\/public\/latest\.json: it describes this build\. The next run writes it again\./);
  assert.doesNotMatch(written.out, /DOWNLOADS-REACHABLE/);

  const notWritten = downloadCheck(t, false, false);
  assert.equal(notWritten.status, 1, notWritten.out);
  assert.doesNotMatch(notWritten.out, /Do NOT commit/);

  const reachable = downloadCheck(t, true, true);
  assert.equal(reachable.status, 0, reachable.out);
  assert.match(reachable.out, /DOWNLOADS-REACHABLE/);
  assert.doesNotMatch(reachable.out, /RELEASE NOT SHIPPED|Do NOT commit/);
});

/** The end of release.sh, from the release commit on, after a run in which `settings` held. */
function ending(t: TestContext, settings: Record<string, string>) {
  const tail = script.slice(script.indexOf('echo "==> Committing release artifacts'));
  return bumpThen(t, tail, {
    DMG_PUBLIC_URL: 'https://releases.example.test/JARVIS_9.9.9_aarch64.dmg',
    UPDATER_URL: 'https://releases.example.test/JARVIS_9.9.9_aarch64.app.tar.gz',
    WEBSITE_REPO: '/work/jarvis-official-website',
    WEBSITE_MANIFEST: '/work/jarvis-official-website/public/latest.json',
    MANIFEST_IN_WEBSITE: '1',
    WEBSITE_REFUSAL: '',
    ...settings,
  });
}

/** `lines` appear in `out` in this order. */
function inOrder(out: string, lines: string[]) {
  const at = lines.map(line => out.indexOf(line));
  assert.deepEqual(lines.filter((_, index) => at[index] < 0), [], 'each of these is printed');
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'in this order');
}

test('the script does not say "Released": it says what it checked and what is still to do by hand before any user gets the update', t => {
  const run = ending(t, {});
  assert.equal(run.status, 0, run.out);
  assert.doesNotMatch(run.out, /^Released\b/m);
  inOrder(run.out, [
    'v9.9.9 is built, notarized, uploaded, committed and tagged here. It is NOT released yet:',
    'Checked by this run:',
    'you confirmed that the local install started cleanly',
    'https://releases.example.test/JARVIS_9.9.9_aarch64.dmg',
    'https://releases.example.test/JARVIS_9.9.9_aarch64.app.tar.gz',
    'NOT checked, and still to do by hand, in this order:',
    'git push origin main',
    'git push origin v9.9.9',
    'git -C "/work/jarvis-official-website" add public/latest.json',
    'git -C "/work/jarvis-official-website" commit -m "release: JARVIS v9.9.9"',
    'git -C "/work/jarvis-official-website" push origin main',
    "Wait for the website's GitHub Actions run for that push (verify, then deploy-production) to finish.",
    'curl -fsS https://jarvis-automation.com/latest.json | jq -r .version',
  ]);
  assert.doesNotMatch(run.out, /cp \/tmp\/latest\.json/, 'the manifest is already in the website checkout');
  // The website is deployed by its GitHub Actions run, not by Vercel on push.
  assert.ok(!script.includes('Vercel auto-deploys'));
});

test('when the manifest was not written into the website checkout, copying it is the first part of that manual step', t => {
  const run = ending(t, { MANIFEST_IN_WEBSITE: '0', WEBSITE_REFUSAL: 'the website checkout is on branch content/new-page, not main' });
  assert.equal(run.status, 0, run.out);
  inOrder(run.out, [
    'It was NOT written into the website repository (the website checkout is on branch content/new-page, not main).',
    'cp /tmp/latest.json "/work/jarvis-official-website/public/latest.json"',
    'git -C "/work/jarvis-official-website" add public/latest.json',
  ]);
});

test('a non-interactive release says that the app was never started', t => {
  const run = ending(t, { JARVIS_RELEASE_NONINTERACTIVE: '1' });
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /the app was NOT started by this run/);
  assert.doesNotMatch(run.out, /you confirmed that the local install started cleanly/);
});

test('release.sh is the only script that publishes a build', () => {
  // A second script that notarizes or uploads would go round every check
  // above. The one there was, for finishing a failed release by hand, has
  // gone: a release that stops is now simply run again.
  const scripts = new URL('../scripts/', import.meta.url);
  for (const name of readdirSync(scripts)) {
    if (name === 'release.sh' || !/\.(sh|mjs)$/.test(name)) continue;
    assert.doesNotMatch(readFileSync(new URL(name, scripts), 'utf8'), /notarytool submit|aws s3 cp/, `scripts/${name} publishes a build without the checks of release.sh`);
  }
});

const builtApp = 'bundle/macos/JARVIS.app';
const builtDmg = 'bundle/dmg/JARVIS_9.9.9_aarch64.dmg';
// What spctl prints for the released app and DMG (on stderr).
const notarized = 'accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: Example (TEAMID)';

/**
 * Step 7 of release.sh with stand-ins for every command it could call, which
 * record how they were called. `failing` is the call that fails, `assessment`
 * is what Gatekeeper answers, `typed` is what waits on the input.
 */
function step7(t: TestContext, flags: Record<string, string>, { failing = '', assessment = notarized, typed = '' } = {}) {
  const root = scratch(t);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const name of ['codesign', 'spctl', 'xcrun', 'open', 'hdiutil']) {
    writeFileSync(join(bin, name), `#!/bin/bash\necho "${name} $*" >> "$CALLS"\n[ "${name} $*" != "$FAILING" ] || { echo "${name}: failed" >&2; exit 1; }\n[ "${name}" != spctl ] || printf '%s\\n' "$ASSESSMENT" >&2\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const block = part('echo "==> 7/10', 'echo "==> 8/10');
  const calls = join(root, 'calls');
  const run = spawnSync('bash', ['--norc', '-c', `set -euo pipefail\n${block}\necho STEP-7-PASSED`], {
    cwd: root, encoding: 'utf8', input: typed,
    env: { PATH: `${bin}:/usr/bin:/bin`, CALLS: calls, FAILING: failing, ASSESSMENT: assessment, APP_PATH: builtApp, DMG_PATH: builtDmg, ...flags },
  });
  return { passed: run.status === 0 && run.stdout.includes('STEP-7-PASSED'), status: run.status, out: run.stdout + run.stderr, called: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
}

const productChecks = [
  `codesign --verify --deep --strict ${builtApp}`,
  `spctl -a -vv -t exec ${builtApp}`,
  `codesign --verify --strict ${builtDmg}`,
  `spctl -a -vv -t open --context context:primary-signature ${builtDmg}`,
  `xcrun stapler validate ${builtDmg}`,
];

test('a non-interactive release opens nothing and asks nothing: it checks the signature, Gatekeeper and the notarization ticket instead', t => {
  // "n" is waiting on the input, and is not read.
  const run = step7(t, { JARVIS_RELEASE_NONINTERACTIVE: '1' }, { typed: 'n\n' });
  assert.ok(run.passed, run.out);
  assert.deepEqual(run.called, productChecks, 'the app and the DMG are checked, and nothing is opened or mounted');
  assert.doesNotMatch(run.out, /Did the local install start cleanly/);
});

test('a failed check stops a non-interactive release before anything is uploaded', t => {
  for (const [index, failing] of productChecks.entries()) {
    const run = step7(t, { JARVIS_RELEASE_NONINTERACTIVE: '1' }, { failing });
    assert.deepEqual([run.passed, run.status], [false, 1], `${failing}: ${run.out}`);
    assert.deepEqual(run.called, productChecks.slice(0, index + 1), 'no later check runs, and nothing is opened');
    assert.match(run.out, /Aborting before S3 upload: the check above failed\. Local DMG remains at bundle\/dmg\/JARVIS_9\.9\.9_aarch64\.dmg\./);
  }
});

test('Gatekeeper has to name a notarized Developer ID: accepting for another reason is not enough', t => {
  for (const assessment of [
    'accepted\noverride=security disabled',
    'accepted\nsource=Developer ID\norigin=Developer ID Application: Example (TEAMID)',
    'rejected\nsource=Unnotarized Developer ID',
  ]) {
    const run = step7(t, { JARVIS_RELEASE_NONINTERACTIVE: '1' }, { assessment });
    assert.deepEqual([run.passed, run.status], [false, 1], `${JSON.stringify(assessment)}: ${run.out}`);
    assert.deepEqual(run.called, productChecks.slice(0, 2), 'it stops at the first assessment');
    assert.ok(run.out.includes(assessment), 'what Gatekeeper said is shown');
  }
});

test('without the mode step 7 is what it was: the DMG is opened and the operator is asked', t => {
  for (const typed of ['y\n', 'Y\n']) {
    const run = step7(t, {}, { typed });
    assert.ok(run.passed, run.out);
    assert.deepEqual(run.called, [`open ${builtDmg}`]);
  }
  for (const flags of [{}, { JARVIS_RELEASE_NONINTERACTIVE: '0' }, { JARVIS_RELEASE_NONINTERACTIVE: 'true' }]) {
    for (const typed of ['n\n', '\n']) {
      const run = step7(t, flags, { typed });
      assert.deepEqual([run.passed, run.status], [false, 1], JSON.stringify([flags, typed]));
      assert.deepEqual(run.called, [`open ${builtDmg}`]);
      assert.match(run.out, /Aborting before S3 upload\. Local DMG remains at bundle\/dmg\/JARVIS_9\.9\.9_aarch64\.dmg\./);
    }
  }
  // No answer at all (the input is closed) is not a yes either.
  const unanswered = step7(t, {}, { typed: '' });
  assert.deepEqual([unanswered.passed, unanswered.status], [false, 1], unanswered.out);
});
