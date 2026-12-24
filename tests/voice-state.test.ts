import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

// A recording nobody finishes is ended by the backend when it reaches its
// time limit. No press waits for that result, so a failure (nothing heard, no
// microphone access, another task running) cannot come back as the command's
// error: the backend sends it as a `voice-error` event. The hook needs Tauri
// and React, so its wiring is checked in the source.

test('a failure of a recording the app ended by itself is shown like a failed press', () => {
  const hook = source('../src/hooks/useVoiceState.ts');
  assert.match(hook, /listen<\{ error: string \}>\("voice-error", \(event\) => \{\s+if \(mounted\) \{\s+setError\(event\.payload\.error\);/, 'it becomes the error a failed press sets');
  assert.match(hook, /unlistenError\?\.\(\);/, 'and the listener goes when the hook does');
  const backend = source('../src-tauri/src/voice/commands.rs');
  assert.match(backend, /app_handle\.emit\("voice-error", json!\(\{"error": error\}\)\)/, 'the event carries the field the hook reads');
});
