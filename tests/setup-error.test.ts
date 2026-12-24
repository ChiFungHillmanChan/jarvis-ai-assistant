import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gmailSetupError, googleSignInError, setupError } from '../src/lib/setup.ts';
import { proNoticeLine } from '../src/lib/plan.ts';

const en = (english: string) => english;
const zh = (_english: string, chinese: string) => chinese;
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

// P06, review B I-1: with no saved chain the mail check refuses when it
// cannot tell which AI would read the mail. The setup page says so in a
// sentence of its own, not the generic "did not finish" line.
test('the mail check that cannot tell which AI reads mail has its own sentence', () => {
  const generic = setupError('no_such_code', en);
  for (const code of ['mail_ai_undecided', 'mail_ai_not_allowed', 'google_content_not_sent', 'consent_needed']) {
    assert.notEqual(setupError(code, en), generic, code);
    assert.notEqual(setupError(code, zh), setupError('no_such_code', zh), code);
  }
  assert.equal(setupError('mail_ai_undecided', en), 'JARVIS could not tell which AI would read your mail, so nothing was sent. Choose an AI in Settings, or add its key, then test again.');
  assert.equal(setupError('mail_ai_undecided', zh), 'JARVIS 未能確定由哪個 AI 處理電郵，因此沒有傳送任何內容。請在設定中選擇 AI 或加入其密鑰，然後再測試。');
});

// The mail guide's Gmail step: the backend's reasons are sentences, not setup
// codes, so setupError turned every one of them into the AI test's line.
test('a Gmail failure in the mail guide is said as one, with its reason, not as an AI test failure', () => {
  const reason = 'Google 登入未完成或已取消，請重試。';
  assert.match(setupError(reason, en), /model, credentials, balance/, 'what the guide said before');
  assert.equal(gmailSetupError('connect', reason, en), `Gmail was not connected. Choose Connect Gmail and sync first batch to try again. Reason: ${reason}`);
  assert.equal(gmailSetupError('connect', reason, zh), `未能連接 Gmail。請按「連接 Gmail 並同步首批郵件」重試。原因：${reason}`);
  // Connected, but the first sync failed: the next step is the sync, not another Google sign-in.
  assert.equal(gmailSetupError('first-sync', 'offline', en), 'Gmail is connected, but its first sync did not finish. Choose Sync selected mailbox to try again. Reason: offline');
  assert.equal(gmailSetupError('first-sync', 'offline', zh), 'Gmail 已連接，但首次同步未完成。請按「同步所選信箱」重試。原因：offline');
  // Sync selected mailbox: the reason may be that the mailbox is no longer connected, so the line does not say it is.
  assert.equal(gmailSetupError('sync', 'offline', en), 'The selected mailbox was not synced. Choose Sync selected mailbox to try again. Reason: offline');
  assert.equal(gmailSetupError('sync', 'offline', zh), '所選信箱未能同步。請按「同步所選信箱」重試。原因：offline');
  const steps = ['connect', 'first-sync', 'sync'] as const;
  for (const step of steps) for (const text of [en, zh]) assert.doesNotMatch(gmailSetupError(step, reason, text), /model|credentials|balance|模型|憑證|餘額/);
  // Another mailbox without Pro: the upgrade line, never the raw code.
  for (const step of steps) assert.equal(gmailSetupError(step, 'pro_required', en), proNoticeLine('mailboxes', en));
  // The buttons the two lines name are the guide's own.
  const guide = read('../src/pages/OnboardingWizard.tsx');
  assert.ok(guide.includes("text('Connect Gmail and sync first batch', '連接 Gmail 並同步首批郵件')"));
  assert.ok(guide.includes("text('Sync selected mailbox', '同步所選信箱')"));
});

// First-run screens showed the backend's English sentence in both languages.
test('a failed Google sign-in is worded in the interface language', () => {
  const said = (reason: string) => [googleSignInError(reason, en), googleSignInError(reason, zh)];
  assert.deepEqual(said('OAuth timeout: no response within 10 minutes. Please try again.'), [
    'The Google sign-in was not finished within 10 minutes, so JARVIS stopped waiting. Please try again.',
    'Google 登入未能在 10 分鐘內完成，JARVIS 已停止等候。請重試。']);
  assert.deepEqual(said('Google sign-in did not finish. Please try again.'), ['Google sign-in did not finish. Please try again.', 'Google 登入未完成，請重試。']);
  assert.deepEqual(said('Google OAuth denied: access_denied'), [
    "Google did not allow the sign-in, so nothing was connected. Try again and choose Continue on Google's page. A company account may need its administrator's approval. (access_denied)",
    'Google 未允許此次登入，因此沒有連接任何帳戶。請重試，並在 Google 頁面按「繼續」；公司帳戶可能需要管理員批准。（access_denied）']);
  assert.deepEqual(said('Failed to open browser: no handler'), [
    'JARVIS could not open your browser for the Google sign-in. Check that this Mac has a default browser, then try again.',
    'JARVIS 未能開啟瀏覽器以登入 Google。請確認此 Mac 已設定預設瀏覽器，然後重試。']);
  assert.deepEqual(said('Google sign-in is not configured for this build. Please contact support.'), [
    'Google sign-in is not set up in this build of JARVIS. Please contact support.',
    '此版本的 JARVIS 尚未設定 Google 登入，請聯絡支援。']);
  assert.deepEqual(said('Google did not respond within 30 seconds while exchanging the authorization code. Check your network and try again.'), [
    'Google did not respond within 30 seconds, so the sign-in was not completed. Check your network connection and try again.',
    'Google 在 30 秒內沒有回應，登入未能完成。請檢查網絡連線後重試。']);
  assert.deepEqual(said('Signed in to Google, but the credential could not be saved to your Keychain (denied). You will have to sign in again next launch.'), [
    'You are signed in to Google, but the sign-in could not be saved to your Keychain, so you will have to sign in again the next time JARVIS opens. Check Keychain access, then connect again.',
    '已登入 Google，但未能將登入憑證儲存至鑰匙圈，下次開啟 JARVIS 時需要重新登入。請檢查鑰匙圈存取權限後再次連接。']);
  assert.deepEqual(said('Google sign-in cancelled'), ['Google sign-in cancelled.', '已取消 Google 登入。']);
  // A reason not worded here is still introduced in the interface language, and an Error is read by its message.
  assert.deepEqual(said('Token exchange failed: 500'), ['Google sign-in ran into a problem: Token exchange failed: 500', 'Google 登入出現問題：Token exchange failed: 500']);
  assert.equal(googleSignInError(new Error('Google sign-in did not finish. Please try again.'), zh), 'Google 登入未完成，請重試。');
  for (const reason of ['OAuth timeout: x', 'Google OAuth denied: x', 'Failed to open browser: x', 'anything else']) assert.doesNotMatch(googleSignInError(reason, zh), /[嘅咗唔係冇啲喺嚟]/);
});

// The one sign-in reason the backend words in the interface language itself
// (credential_not_saved in src-tauri/src/commands/google_auth.rs).
test('a Keychain that refused the sign-in is explained, with what to do, in whichever language the backend said it', () => {
  const advice = {
    en: 'You are signed in to Google, but the sign-in could not be saved to your Keychain, so you will have to sign in again the next time JARVIS opens. Check Keychain access, then connect again.',
    zh: '已登入 Google，但未能將登入憑證儲存至鑰匙圈，下次開啟 JARVIS 時需要重新登入。請檢查鑰匙圈存取權限後再次連接。',
  };
  const rust = read('../src-tauri/src/commands/google_auth.rs');
  for (const sentence of [
    'Signed in to Google, but the credential could not be saved to your Keychain ({error}). You will have to sign in again next launch.',
    '已登入 Google，但未能將憑證儲存至鑰匙圈（{error}）。下次啟動時需要重新登入。',
  ]) {
    assert.ok(rust.includes(`format!("${sentence}")`), `the backend still says: ${sentence}`);
    const reason = sentence.replace('{error}', 'denied');
    assert.equal(googleSignInError(reason, en), advice.en);
    assert.equal(googleSignInError(reason, zh), advice.zh);
  }
});

test("the sign-in sentences worded above are still the backend's", () => {
  const rust = read('../src-tauri/src/auth/google.rs');
  for (const sentence of ['"OAuth timeout: no response within 10 minutes. Please try again."', '"Google sign-in did not finish. Please try again."', '"Google OAuth denied: {}"', '"Failed to open browser: {}"',
    '"Google sign-in is not configured for this build. Please contact support."', '"Google did not respond within 30 seconds while exchanging the authorization code. \\', 'pub const SIGN_IN_CANCELLED: &str = "Google sign-in cancelled";']) {
    assert.ok(rust.includes(sentence), sentence);
  }
});
