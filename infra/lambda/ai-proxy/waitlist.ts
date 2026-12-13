/**
 * Automatic trials go only to accounts whose email is on the website's waitlist (founder decision 2026-12-13).
 * The waitlist is the website's own table: one row per email, written trimmed and lowercased
 * (jarvis-official-website lib/validation/waitlistSchema.ts). Where no table is configured (sandbox, dev),
 * every account stays eligible, as before.
 */

/** The waitlist table's key for an account email, normalised the way the website writes it. */
export const waitlistKey = (email: string): string => email.trim().toLowerCase();

export interface WaitlistIo {
  /** The account's email (from Cognito), or null when it has none. */
  email(): Promise<string | null>;
  /** True when the waitlist table holds this key. */
  has(key: string): Promise<boolean>;
}

/**
 * True when the account may get an automatic trial: no waitlist table is configured, or its email is on the
 * waitlist. Never throws: a failed lookup answers false (no trial this time; the next request asks again) and
 * logs the step only, never the email.
 */
export async function onWaitlist(table: string | undefined, io: WaitlistIo): Promise<boolean> {
  if (!table) return true;
  try {
    const email = await io.email();
    if (!email || !email.trim()) return false;
    return await io.has(waitlistKey(email));
  } catch (error) {
    const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
    console.log(JSON.stringify({ event: 'waitlist_check_failed', error: typeof name === 'string' ? name : 'unknown' }));
    return false;
  }
}
