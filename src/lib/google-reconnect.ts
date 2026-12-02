import type { Text } from './mail-presentation';

// Mirror WRONG_ACCOUNT and REVOKED in src-tauri/src/auth/google.rs;
// tests/google-reconnect.test.ts checks they still match.
export const GOOGLE_WRONG_ACCOUNT = 'Another Google account was chosen';
export const GOOGLE_REVOKED = 'Google authorization expired or was revoked. Reconnect Google in Settings.';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Whether a command failed because Google no longer accepts the main account's grant. */
export function isGoogleRevoked(error: unknown): boolean {
  return message(error) === GOOGLE_REVOKED;
}

/**
 * What to say when a reconnect of `email` ended on another Google account
 * (nothing was stored), or null to show the backend's text.
 */
export function reconnectErrorText(error: unknown, email: string, text: Text): string | null {
  if (message(error) !== GOOGLE_WRONG_ACCOUNT) return null;
  return text(
    `Another Google account was chosen, so ${email} was not reconnected and nothing was changed. Try again and choose ${email} on Google's page.`,
    `所選的並非 ${email}，因此未有重新連接，亦沒有作出任何變更。請重試，並在 Google 頁面選擇 ${email}。`,
  );
}
