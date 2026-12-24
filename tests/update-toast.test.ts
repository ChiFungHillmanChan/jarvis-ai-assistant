import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DOWNLOAD_ATTEMPTS,
  RECHECK_MS,
  RESTART_GRACE_MS,
  RETRY_MS,
  createUpdateRunner,
  isToastVisible,
  type PendingUpdate,
} from '../src/lib/update.ts';
import { translate, type UiLocale } from '../src/i18n/catalog.ts';

// The toast is the only update affordance in the app, so the rules that decide
// when an update downloads, when the toast is on screen and what Restart does
// are the rules that decide whether a user can update at all. They live here
// rather than inside the component.

const settle = () => new Promise(resolve => setImmediate(resolve));

function harness(options: {
  check: () => Promise<PendingUpdate | null>;
  relaunch?: () => Promise<void>;
}) {
  const timers: { run: () => void; delay: number }[] = [];
  const runner = createUpdateRunner({
    check: options.check,
    relaunch: options.relaunch ?? (async () => {}),
    schedule: (run, delay) => {
      const timer = { run, delay };
      timers.push(timer);
      return () => { timers.splice(timers.indexOf(timer), 1); };
    },
  });
  /** Fires the one pending timer, asserting it was scheduled for `delay`. */
  async function fire(delay: number) {
    assert.equal(timers.length, 1, 'exactly one timer is pending');
    assert.equal(timers[0].delay, delay);
    timers.shift()!.run();
    await settle();
  }
  return { runner, timers, fire };
}

function update(version: string, overrides: Partial<PendingUpdate> = {}) {
  const calls: string[] = [];
  const pending: PendingUpdate = {
    version,
    download: async () => { calls.push('download'); },
    install: async () => { calls.push('install'); },
    close: async () => { calls.push('close'); },
    ...overrides,
  };
  return { pending, calls };
}

test('nothing is shown when there is no update, and the next check is hours away', async () => {
  const { runner, fire } = harness({ check: async () => null });
  runner.start();
  await settle();
  assert.equal(isToastVisible(runner.getState()), false);
  await fire(RECHECK_MS);
});

test('the toast shows the download from the start, then offers the restart once it is ready', async () => {
  // Before, nothing showed until the whole update had downloaded, so the
  // toast seemed to pop up 5 to 10 seconds after every launch for no reason.
  let finishDownload!: () => void;
  let report!: (fraction: number | null) => void;
  const { pending, calls } = update('0.5.7', {
    download: progress => {
      report = progress;
      return new Promise<void>(resolve => { finishDownload = resolve; });
    },
  });
  const { runner, timers } = harness({ check: async () => pending });
  runner.start();
  await settle();
  let state = runner.getState();
  assert.equal(state.phase, 'downloading');
  assert.equal(state.version, '0.5.7');
  assert.equal(state.progress, null, 'the size is not known yet');
  assert.equal(isToastVisible(state), true);
  report(0.4263);
  assert.equal(runner.getState().progress, 0.42, 'whole percent');
  report(1.5);
  assert.equal(runner.getState().progress, 1, 'never past 100%');
  finishDownload();
  await settle();
  state = runner.getState();
  assert.equal(isToastVisible(state), true);
  assert.equal(state.phase, 'ready');
  assert.equal(state.version, '0.5.7');
  assert.equal(state.progress, null);
  assert.deepEqual(calls, [], 'nothing is installed until the user restarts');
  // A downloaded update is kept until restart; checking again would only
  // download the same version a second time.
  assert.equal(timers.length, 0);
});

test('progress updates only when the whole percent changes', async () => {
  const { pending } = update('0.5.7', {
    download: async progress => { for (const fraction of [0.101, 0.102, 0.109, 0.2, null]) progress(fraction); },
  });
  const { runner } = harness({ check: async () => pending });
  const seen: (number | null)[] = [];
  runner.subscribe(() => seen.push(runner.getState().progress));
  runner.start();
  await settle();
  assert.deepEqual(seen, [null, 0.1, 0.2, null, null], 'downloading, 10%, 20%, size unknown, ready');
});

test('a saved download makes the toast ready at once on the next launch', async () => {
  // The Rust side returns a saved copy without touching the network; to the
  // runner that is a download that finishes straight away.
  const { pending } = update('0.5.17', { download: async progress => { progress(1); } });
  const { runner } = harness({ check: async () => pending });
  runner.start();
  await settle();
  assert.equal(runner.getState().phase, 'ready');
});

test('a download that fails or stalls retries in minutes, and the toast goes away meanwhile', async () => {
  // A stalled connection never errors on its own. The download timeout turns
  // it into this failure; before, the toast sat at the same percentage forever
  // and the user could neither retry nor dismiss it.
  const failing = update('0.5.7', { download: async () => { throw new Error('operation timed out'); } });
  const working = update('0.5.7');
  const results = [failing.pending, working.pending];
  const { runner, fire } = harness({ check: async () => results.shift()! });
  runner.start();
  await settle();
  assert.equal(runner.getState().phase, 'idle');
  assert.equal(isToastVisible(runner.getState()), false);
  assert.deepEqual(failing.calls, ['close'], 'the failed handle is released');
  await fire(RETRY_MS);
  assert.equal(runner.getState().phase, 'ready');
});

/** A runner whose every download fails until `fixed` is set, after its quick tries have all failed. */
async function afterFailedQuickTries() {
  const attempts: string[][] = [];
  const release: { fixed: boolean; withdrawn: boolean } = { fixed: false, withdrawn: false };
  const { runner, fire } = harness({
    check: async () => {
      if (release.withdrawn) return null;
      if (release.fixed) return update('0.5.17').pending;
      const failing = update('0.5.17', { download: async () => { throw new Error('signature verification failed'); } });
      attempts.push(failing.calls);
      return failing.pending;
    },
  });
  runner.start();
  await settle();
  for (let retry = 1; retry < MAX_DOWNLOAD_ATTEMPTS; retry += 1) {
    assert.equal(isToastVisible(runner.getState()), false, 'an early failure leaves nothing on screen');
    await fire(RETRY_MS);
  }
  return { runner, fire, attempts, release };
}

test('after a few failed downloads the toast says so, and the download is tried again hours apart for as long as JARVIS stays open', async () => {
  // Each try fetches the whole update. A release that can never pass (a bad
  // signature, a broken upload) would otherwise be downloaded every RETRY_MS
  // for as long as JARVIS stays open, with nothing on screen. Stopping for the
  // rest of the session was wrong as well: JARVIS can stay open for days, and
  // a session that met a bad network three times never got the fix.
  const { runner, fire, attempts, release } = await afterFailedQuickTries();
  assert.equal(attempts.length, MAX_DOWNLOAD_ATTEMPTS);
  let state = runner.getState();
  assert.equal(state.phase, 'download-failed');
  assert.equal(state.version, '0.5.17');
  assert.equal(isToastVisible(state), true);
  await runner.restart();
  assert.equal(runner.getState().phase, 'download-failed', 'there is nothing to install');
  // `fire` checks that one timer is pending: tries are hours apart from here
  // on, never minutes, and there is always a next one.
  await fire(RECHECK_MS);
  await fire(RECHECK_MS);
  assert.equal(attempts.length, MAX_DOWNLOAD_ATTEMPTS + 2);
  assert.ok(attempts.every(calls => calls.join() === 'close'), 'every failed handle is released');
  assert.equal(runner.getState().phase, 'download-failed');
  // A download that gets through is offered in the same session.
  release.fixed = true;
  await fire(RECHECK_MS);
  state = runner.getState();
  assert.equal(state.phase, 'ready');
  assert.equal(isToastVisible(state), true);
});

test('the failure notice says what happens next: JARVIS tries again by itself, without being opened again', async () => {
  const { runner, fire, attempts } = await afterFailedQuickTries();
  const state = runner.getState();
  assert.equal(state.phase, 'download-failed');
  // The heading UpdateToast.tsx shows in this phase.
  const said = (locale: UiLocale) => translate(locale, 'updateDownloadFailed', { version: state.version! });
  assert.equal(said('en'), 'Could not download JARVIS 0.5.17. JARVIS will try again later.');
  assert.equal(said('zh-HK'), '未能下載 JARVIS 0.5.17。JARVIS 稍後會自動再試。');
  await fire(RECHECK_MS);
  assert.equal(attempts.length, MAX_DOWNLOAD_ATTEMPTS + 1, 'and it does, in the same session');
});

test('the failure notice goes away when a later check finds the update was withdrawn', async () => {
  const { runner, fire, release } = await afterFailedQuickTries();
  assert.equal(isToastVisible(runner.getState()), true);
  release.withdrawn = true;
  await fire(RECHECK_MS);
  assert.equal(runner.getState().phase, 'idle');
  assert.equal(isToastVisible(runner.getState()), false);
  await fire(RECHECK_MS);
});

test('a failure notice the user closed stays closed while the download is still tried', async () => {
  const { runner, fire, release } = await afterFailedQuickTries();
  runner.dismiss();
  assert.equal(isToastVisible(runner.getState()), false);
  release.fixed = true;
  await fire(RECHECK_MS);
  assert.equal(runner.getState().phase, 'ready', 'the download is kept, so the next launch offers it at once');
  assert.equal(isToastVisible(runner.getState()), false, 'the label promises hidden until JARVIS next opens');
});

test('a check that fails retries in minutes', async () => {
  const { pending } = update('0.5.7');
  const results: (() => Promise<PendingUpdate | null>)[] = [
    async () => { throw new Error('offline'); },
    async () => pending,
  ];
  const { runner, fire } = harness({ check: () => results.shift()!() });
  runner.start();
  await settle();
  await fire(RETRY_MS);
  assert.equal(runner.getState().phase, 'ready');
});

test('start runs once per session however many toasts mount', async () => {
  // PaywallGate and the workspace each render the toast. Two runners would
  // download twice and could install over each other.
  let checks = 0;
  const { runner } = harness({ check: async () => { checks += 1; return null; } });
  runner.start();
  runner.start();
  await settle();
  assert.equal(checks, 1);
});

test('restart installs the downloaded update, then relaunches', async () => {
  const order: string[] = [];
  const { pending } = update('0.5.7', { install: async () => { order.push('install'); } });
  const { runner } = harness({ check: async () => pending, relaunch: async () => { order.push('relaunch'); } });
  runner.start();
  await settle();
  void runner.restart();
  assert.equal(runner.getState().phase, 'restarting');
  await settle();
  assert.deepEqual(order, ['install', 'relaunch']);
});

test('a restarting toast cannot be dismissed and ignores a second click', async () => {
  let installs = 0;
  const { pending } = update('0.5.7', { install: () => { installs += 1; return new Promise<void>(() => {}); } });
  const { runner } = harness({ check: async () => pending });
  runner.start();
  await settle();
  void runner.restart();
  void runner.restart();
  runner.dismiss();
  await settle();
  assert.equal(installs, 1);
  assert.equal(isToastVisible(runner.getState()), true);
});

test('a failed install stays on screen with the reason, and Restart tries again', async () => {
  const attempts: (() => Promise<void>)[] = [
    async () => { throw new Error('Failed to move the new app into place'); },
    async () => {},
  ];
  let relaunched = false;
  const { pending } = update('0.5.7', { install: () => attempts.shift()!() });
  const { runner } = harness({ check: async () => pending, relaunch: async () => { relaunched = true; } });
  runner.start();
  await settle();
  await runner.restart();
  let state = runner.getState();
  assert.equal(state.phase, 'install-failed');
  assert.equal(state.message, 'Error: Failed to move the new app into place');
  assert.equal(relaunched, false);
  await runner.restart();
  state = runner.getState();
  assert.equal(state.phase, 'restarting');
  assert.equal(state.message, null);
  assert.equal(relaunched, true);
});

test('when relaunch fails, the toast asks the user to reopen JARVIS', async () => {
  // The new version is already installed at this point, so quitting and
  // reopening finishes the update.
  const { pending } = update('0.5.7');
  const { runner } = harness({ check: async () => pending, relaunch: async () => { throw new Error('restart refused'); } });
  runner.start();
  await settle();
  await runner.restart();
  assert.equal(runner.getState().phase, 'restart-failed');
  assert.equal(isToastVisible(runner.getState()), true);
});

test('an app still running after relaunch asks the user to reopen JARVIS', async () => {
  const { pending } = update('0.5.7');
  const { runner, fire } = harness({ check: async () => pending });
  runner.start();
  await settle();
  await runner.restart();
  assert.equal(runner.getState().phase, 'restarting');
  await fire(RESTART_GRACE_MS);
  assert.equal(runner.getState().phase, 'restart-failed');
});

test('dismissing the download hides the toast for the rest of the session', async () => {
  let finishDownload!: () => void;
  const { pending } = update('0.5.7', { download: () => new Promise<void>(resolve => { finishDownload = resolve; }) });
  const { runner } = harness({ check: async () => pending });
  runner.start();
  await settle();
  runner.dismiss();
  assert.equal(isToastVisible(runner.getState()), false);
  finishDownload();
  await settle();
  assert.equal(runner.getState().phase, 'ready');
  assert.equal(isToastVisible(runner.getState()), false, 'the label promises hidden until JARVIS next opens');
});

test('dismissing a ready update hides it for the rest of the session', async () => {
  const { pending } = update('0.5.7');
  const { runner, timers } = harness({ check: async () => pending });
  runner.start();
  await settle();
  runner.dismiss();
  assert.equal(isToastVisible(runner.getState()), false);
  assert.equal(timers.length, 0, 'no check brings it back; the next launch offers it again');
});

test('subscribers hear every change and can unsubscribe', async () => {
  const { pending } = update('0.5.7');
  const { runner } = harness({ check: async () => pending });
  const phases: string[] = [];
  const unsubscribe = runner.subscribe(() => phases.push(runner.getState().phase));
  runner.start();
  await settle();
  unsubscribe();
  runner.dismiss();
  assert.deepEqual(phases, ['downloading', 'ready']);
});
