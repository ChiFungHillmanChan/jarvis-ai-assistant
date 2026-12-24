import type { VoiceState, WakeWordStatus } from './types';

export interface ListeningApi {
  status: () => Promise<WakeWordStatus>;
  download: () => Promise<unknown>;
  enable: () => Promise<void>;
  disable: () => Promise<void>;
}

/**
 * Switch "Hey Jarvis" listening on or off. The wake phrase is heard by a speech
 * model on this Mac, so the first switch-on downloads it (about 148 MB). The
 * choice is saved by the backend and restored at every launch.
 */
export async function setAlwaysListening(on: boolean, api: ListeningApi): Promise<WakeWordStatus> {
  if (on) {
    if (!(await api.status()).model_downloaded) await api.download();
    await api.enable();
  } else {
    await api.disable();
  }
  return api.status();
}

/**
 * The switch stays still while the model downloads (a second download would
 * write the same file) and while push-to-talk owns the microphone.
 */
export function canSwitchListening(status: WakeWordStatus | null, busy: boolean, state: VoiceState): boolean {
  if (!status || busy) return false;
  if (typeof state === 'object') return !('ModelDownloading' in state);
  return state !== 'Listening' && state !== 'Processing' && state !== 'Speaking';
}

/** The voice state without its payload, so a download's progress is one kind. */
export function voiceStateKind(state: VoiceState): string {
  return typeof state === 'object' ? Object.keys(state)[0] : state;
}

/** How long a voice error is held after its last report. Longer than a key repeat, shorter than the window keeps it on screen. */
export const VOICE_ERROR_REPEAT_MS = 1500;

/**
 * Reports voice errors to `set`, which the window shows each time the error
 * changes. The error is cleared a moment after its last report, so the same
 * reason is shown again for a later failure. Until then a repeat of it
 * changes nothing: holding the shortcut repeats the press several times a
 * second, and clearing before each attempt showed the same message once for
 * every repeat.
 */
export function voiceErrorReporter(
  set: (error: string | null) => void,
  later: (run: () => void) => void = run => { setTimeout(run, VOICE_ERROR_REPEAT_MS); },
): (message: string) => void {
  let reports = 0;
  return message => {
    const latest = ++reports;
    set(message);
    later(() => { if (reports === latest) set(null); });
  };
}

/** Equal states, payload included. Each event arrives as a new object, so an
 * unchanged state would otherwise re-render everything that reads it. */
export function sameVoiceState(a: VoiceState, b: VoiceState): boolean {
  if (typeof a !== 'object' || typeof b !== 'object') return a === b;
  const kind = voiceStateKind(a);
  return kind === voiceStateKind(b) && (a as Record<string, unknown>)[kind] === (b as Record<string, unknown>)[kind];
}
