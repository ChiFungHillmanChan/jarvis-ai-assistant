import type { Text } from './mail-presentation';

// Mirror WRONG_ACCOUNT and REVOKED in src-tauri/src/auth/google.rs, and
// ACCOUNT_NOT_CONFIRMED in src-tauri/src/commands/google_auth.rs;
// tests/google-reconnect.test.ts checks they still match.
export const GOOGLE_WRONG_ACCOUNT = 'Another Google account was chosen';
export const GOOGLE_REVOKED = 'Google authorization expired or was revoked. Reconnect Google in Settings.';
export const GOOGLE_ACCOUNT_NOT_CONFIRMED = 'Could not confirm which Google account was chosen. Please try again.';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Whether a command failed because Google no longer accepts the main account's grant. */
export function isGoogleRevoked(error: unknown): boolean {
  return message(error) === GOOGLE_REVOKED;
}

/** Whether a reconnect ended on another Google account than the one it was for. */
export function isWrongGoogleAccount(error: unknown): boolean {
  return message(error) === GOOGLE_WRONG_ACCOUNT;
}

/**
 * What to say when a reconnect of `email` stored nothing: it ended on another
 * Google account, or Google did not say which account it was for. Null to
 * show the backend's text. `email` is empty when the page does not know it.
 */
export function reconnectErrorText(error: unknown, email: string, text: Text): string | null {
  if (message(error) === GOOGLE_ACCOUNT_NOT_CONFIRMED) {
    return text(
      'JARVIS could not confirm which Google account was chosen, so nothing was changed. Check your internet connection and try again.',
      '未能確認所選的 Google 帳戶，因此沒有作出任何變更。請檢查網絡連線後重試。',
    );
  }
  if (!isWrongGoogleAccount(error)) return null;
  if (!email) {
    return text(
      "Another Google account was chosen, so the connection was not restored and nothing was changed. Try again and choose the account JARVIS was connected to on Google's page.",
      '所選的並非原本連接的帳戶，因此未有重新連接，亦沒有作出任何變更。請重試，並在 Google 頁面選擇原本連接的帳戶。',
    );
  }
  return text(
    `Another Google account was chosen, so ${email} was not reconnected and nothing was changed. Try again and choose ${email} on Google's page.`,
    `所選的並非 ${email}，因此未有重新連接，亦沒有作出任何變更。請重試，並在 Google 頁面選擇 ${email}。`,
  );
}
