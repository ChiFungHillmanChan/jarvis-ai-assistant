// JARVIS AI chosen for the user once their account has credit.
//
// An account that was refused in first-run setup (no credit yet) is left
// with no AI chosen. Credit can arrive later: the founder approves the
// request, an automatic trial is given, or a top-up is bought. Without this
// the user had to find Settings > Your AI and choose JARVIS AI again, and
// nothing told them the credit had arrived. Now the app checks on launch,
// when its window is focused and when somebody signs in from the sidebar or
// Settings > Account, and when no AI is chosen and the server reports
// usable credit, it chooses JARVIS AI (the same tested choice Settings makes)
// and says so. An AI the user already chose is never replaced.
import { chooseAi, currentAi, type CurrentAi } from './ai-choice.ts';
import { status as readStatus, type JarvisAiStatus } from './jarvis-ai-service.ts';

/** At most one check this often: each one asks the server for the account (GET /me). */
export const READY_CHECK_INTERVAL_MS = 5 * 60_000;

/** Whether JARVIS AI should be chosen now: no AI is chosen, and the server reports credit this account can use. */
export function shouldChooseJarvisAi(current: CurrentAi | null, status: JarvisAiStatus): boolean {
  if (current) return false;
  const credit = status.credit;
  if (!status.offered || !status.signed_in || !credit) return false;
  if (!credit.entitled || credit.paused || credit.state === 'suspended') return false;
  const allowanceLeft = credit.cap_micros > credit.used_micros;
  const balanceLeft = (credit.balance?.usd_micros ?? 0) > 0;
  return allowanceLeft || balanceLeft;
}

export interface ReadyIo {
  current: () => Promise<CurrentAi | null>;
  status: () => Promise<JarvisAiStatus>;
  choose: () => Promise<CurrentAi>;
}

const liveIo: ReadyIo = {
  current: currentAi,
  // Fresh from the server: the credit may have arrived since the last read.
  status: () => readStatus(true),
  // An AI the user chooses while the test request runs is kept: this then rejects.
  choose: () => chooseAi({ provider: 'jarvis_ai' }, true),
};

/**
 * Chooses JARVIS AI when it should be (shouldChooseJarvisAi) and returns the
 * AI now in use, or null when nothing was chosen. Never rejects: a status
 * that cannot be read or a test request that is refused leaves things as they
 * were, to be tried at the next check. The server is asked only when no AI is
 * chosen.
 */
export async function chooseJarvisAiIfReady(io: ReadyIo = liveIo): Promise<CurrentAi | null> {
  try {
    if (await io.current()) return null;
    if (!shouldChooseJarvisAi(null, await io.status())) return null;
    // Checked again just before choosing: the user may have chosen an AI while the server answered.
    if (await io.current()) return null;
    return await io.choose();
  } catch {
    return null;
  }
}
