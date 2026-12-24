import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { VOICE_ERROR_REPEAT_MS, voiceErrorReporter } from '../src/lib/always-listening.ts';

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

// The window shows a voice error as a toast each time the error changes to a
// message. Holding the shortcut repeats the press several times a second, and
// every repeat fails the same way (no speech model yet, or a recording too
// short to hear). The error used to be cleared before each attempt, so every
// repeat put the same toast up again.

/** What the window does with the error: one toast for each change to a message. */
function toasts(errors: Array<string | null>): number {
  return errors.filter((error, at) => error !== null && error !== (at ? errors[at - 1] : null)).length;
}

test('the same voice error is shown once while the presses keep repeating, and again for a later failure', () => {
  const errors: Array<string | null> = [];
  const due: Array<() => void> = [];
  const report = voiceErrorReporter(error => errors.push(error), run => { due.push(run); });

  report('no speech model');
  for (let repeat = 0; repeat < 5; repeat++) report('no speech model');
  // The clears of all but the last report come due while the key is still held.
  due.splice(0, 5).forEach(run => run());
  assert.ok(!errors.includes(null), 'not cleared between repeats');
  assert.equal(toasts(errors), 1, 'one toast for the press and its repeats');

  due.splice(0).forEach(run => run());
  assert.equal(errors.at(-1), null, 'cleared a moment after the last repeat');
  report('no speech model');
  assert.equal(toasts(errors), 2, 'so a later failure shows the same reason again');

  report('recording too short');
  assert.equal(toasts(errors), 3, 'a different reason is shown at once');
  assert.ok(VOICE_ERROR_REPEAT_MS >= 1000 && VOICE_ERROR_REPEAT_MS <= 4000, 'longer than a key repeat, no longer than the toast stays up');

  const hook = source('../src/hooks/useVoiceState.ts');
  assert.match(hook, /const report = useMemo\(\(\) => voiceErrorReporter\(setError\), \[\]\);/);
  assert.equal(hook.match(/setError\(/g), null, 'the hook sets the error only through report');
  assert.equal(hook.match(/report\(/g)?.length, 4, 'a failed start, a failed stop, a failed subscription and the backend event');
});

// A recording nobody finishes is ended by the backend when it reaches its
// time limit. No press waits for that result, so a failure (nothing heard, no
// microphone access, another task running) cannot come back as the command's
// error: the backend sends it as a `voice-error` event. The hook needs Tauri
// and React, so its wiring is checked in the source.

test('a failure of a recording the app ended by itself is shown like a failed press', () => {
  const hook = source('../src/hooks/useVoiceState.ts');
  assert.match(hook, /listen<\{ error: string \}>\("voice-error", \(event\) => \{\s+if \(mounted\) \{\s+report\(event\.payload\.error\);/, 'it becomes the error a failed press sets');
  assert.match(hook, /unlistenError\?\.\(\);/, 'and the listener goes when the hook does');
  const backend = source('../src-tauri/src/voice/commands.rs');
  assert.match(backend, /app_handle\.emit\("voice-error", json!\(\{"error": error\}\)\)/, 'the event carries the field the hook reads');
});
