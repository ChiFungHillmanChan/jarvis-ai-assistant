// How JARVIS updates itself, and when the update toast is on screen.
//
// An update downloads as soon as a check finds one, and the toast shows its
// progress from the start; once it is ready, the toast's one action restarts
// into the new version. A finished download is kept on disk (see
// src-tauri/src/commands/update.rs), so a relaunch offers it again at once
// instead of downloading it a second time. The toast is the only update
// affordance in the app, so these rules decide whether a user can update at all.

/** How often a long-running session checks again when no update was found. */
export const RECHECK_MS = 6 * 60 * 60 * 1000;
/** A failed check or download tries again after this long. */
export const RETRY_MS = 15 * 60 * 1000;
/**
 * Downloads tried RETRY_MS apart before backing off to one every RECHECK_MS.
 * Each try fetches the whole update, so without a cap a release that can never
 * pass (a bad signature, a broken upload) is downloaded every RETRY_MS forever.
 * The tries do not stop: JARVIS can stay open for days, and a session that met
 * a bad network a few times would otherwise never get the update.
 */
export const MAX_DOWNLOAD_ATTEMPTS = 3;
/** Restart reports failure if JARVIS is still running this long after relaunch. */
export const RESTART_GRACE_MS = 15 * 1000;

/** The updater handle for one found version. */
export interface PendingUpdate {
  version: string;
  /** `progress` gets the fraction done, 0 to 1, or null while the size is unknown. */
  download(progress: (fraction: number | null) => void): Promise<void>;
  install(): Promise<void>;
  close(): Promise<void>;
}

// idle: nothing to show (no update found, or a failed download waiting to retry).
// downloading: an update was found and is downloading; `progress` says how far.
// download-failed: the last few downloads all failed; the next try is hours away.
// ready: downloaded; Restart installs and relaunches.
// restarting: installing and relaunching.
// install-failed: the install was refused; Restart tries again.
// restart-failed: installed, but JARVIS did not restart; reopening finishes it.
export type UpdatePhase = 'idle' | 'downloading' | 'download-failed' | 'ready' | 'restarting' | 'install-failed' | 'restart-failed';

export interface UpdateState {
  version: string | null;
  phase: UpdatePhase;
  /** While downloading: the fraction done, 0 to 1, in whole percent; null while the size is unknown. */
  progress: number | null;
  dismissed: boolean;
  message: string | null;
}

export function isToastVisible(state: UpdateState): boolean {
  if (state.phase === 'idle') return false;
  // Hiding a restart in progress would leave the user with no sign it is happening.
  if (state.phase === 'restarting') return true;
  return !state.dismissed;
}

/** One per app session: a second runner would download and install again. */
export function createUpdateRunner(options: {
  check: () => Promise<PendingUpdate | null>;
  relaunch: () => Promise<void>;
  schedule?: (run: () => void, delay: number) => () => void;
}) {
  const schedule = options.schedule ?? ((run, delay) => {
    const timer = setTimeout(run, delay);
    return () => clearTimeout(timer);
  });
  let state: UpdateState = { version: null, phase: 'idle', progress: null, dismissed: false, message: null };
  let pending: PendingUpdate | null = null;
  let started = false;
  let failedDownloads = 0;
  const listeners = new Set<() => void>();

  function set(next: Partial<UpdateState>) {
    state = { ...state, ...next };
    listeners.forEach(listener => listener());
  }

  async function run() {
    let found: PendingUpdate | null;
    try {
      found = await options.check();
    } catch (error) {
      // Updater errors (S3 down, offline, no manifest) must never disrupt the app.
      console.warn('update check failed', error);
      schedule(() => void run(), RETRY_MS);
      return;
    }
    if (!found) {
      // The update whose downloads failed is no longer offered: take the notice down.
      if (state.phase === 'download-failed') set({ phase: 'idle' });
      schedule(() => void run(), RECHECK_MS);
      return;
    }
    set({ version: found.version, phase: 'downloading', progress: null });
    try {
      await found.download(fraction => {
        // Whole percent only: a 16 MB download reports hundreds of chunks.
        const progress = fraction === null ? null : Math.floor(Math.min(Math.max(fraction, 0), 1) * 100) / 100;
        if (progress !== state.progress) set({ progress });
      });
    } catch (error) {
      console.warn('update download failed', error);
      void found.close().catch(() => {});
      failedDownloads += 1;
      if (failedDownloads >= MAX_DOWNLOAD_ATTEMPTS) {
        set({ phase: 'download-failed', progress: null });
        schedule(() => void run(), RECHECK_MS);
        return;
      }
      set({ phase: 'idle', progress: null });
      schedule(() => void run(), RETRY_MS);
      return;
    }
    pending = found;
    set({ phase: 'ready', progress: null });
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    start() {
      if (started) return;
      started = true;
      void run();
    },
    async restart() {
      if (!pending || state.phase === 'restarting') return;
      set({ phase: 'restarting', message: null });
      try {
        await pending.install();
      } catch (error) {
        console.error('update install failed', error);
        set({ phase: 'install-failed', message: String(error), dismissed: false });
        return;
      }
      try {
        await options.relaunch();
      } catch (error) {
        console.error('relaunch after update failed', error);
        set({ phase: 'restart-failed', dismissed: false });
        return;
      }
      // A successful relaunch ends this process before the timer fires.
      schedule(() => set({ phase: 'restart-failed', dismissed: false }), RESTART_GRACE_MS);
    },
    dismiss() {
      if (state.phase !== 'restarting') set({ dismissed: true });
    },
  };
}

export type UpdateRunner = ReturnType<typeof createUpdateRunner>;
