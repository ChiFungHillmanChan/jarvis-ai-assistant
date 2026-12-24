import { invoke } from '@tauri-apps/api/core';
import type { MailSettings } from './mail';
import type { ConsentRequest } from './ai-error';
import { isProRequired, proNoticeLine } from './plan.ts';

export interface CapabilityStatus {
  scope: 'mail';
  state: 'not_configured' | 'saved_unverified' | 'ready' | 'action_required';
  provider: string | null;
  model: string | null;
  checkedAt: string | null;
  errorCode: string | null;
  credentialAvailable: boolean;
  /** The consent card the chosen AI needs before mail goes to it (errorCode consent_needed). */
  consent: ConsentRequest | null;
}
export interface SetupStatus {
  mail: CapabilityStatus;
  gmail: { connectedAccounts: number; totalAccounts: number; messageCount: number };
}
export interface LocalSetupProbe {
  os: string; arch: string; macosVersion: string | null; totalRamGb: number;
  availableDiskGb: number | null; ollamaInstalled: boolean; ollamaRunning: boolean;
  recommendedTag: string | null; downloadUrl: string; installedModels: string[];
}
export interface LocalSetupProgress {
  jobId: string; stage: 'checking' | 'starting' | 'server_ready' | 'needs_install' | 'failed' | 'cancelled';
  model: string; completedBytes: number | null; totalBytes: number | null; errorCode: string | null;
}
export const getSetupStatus = () => invoke<SetupStatus>('get_setup_status');
export const testMailAiConnection = (input?: MailSettings) => invoke<CapabilityStatus>('test_mail_ai_connection', { input });
export const applyTestedMailSettings = (input: MailSettings, expected: MailSettings) => invoke<void>('apply_tested_mail_settings', { input, expected });
export const probeLocalSetup = () => invoke<LocalSetupProbe>('probe_local_setup');
export const prepareLocalAi = (model: string, jobId: string) => invoke<string>('prepare_local_ai', { scope: 'mail', model, jobId });
export const cancelLocalSetup = (jobId: string) => invoke<void>('cancel_local_setup', { jobId });

export function setupError(code: string | null, text: (en: string, zh: string) => string): string {
  switch (code) {
    case 'settings_changed': return text('Mail settings changed in another view. Reload this page before applying the model.', '電郵設定已在另一個畫面變更。請重新載入後再套用模型。');
    case 'probe_required': return text('Settings or credentials changed after testing. Test this selection again.', '設定或憑證已在測試後變更，請重新測試目前的選項。');
    case 'model_query_failed': return text('Could not check installed Ollama models. Open Ollama and retry; nothing will be downloaded until the check succeeds.', '未能核對已安裝的 Ollama 模型。請開啟 Ollama 後重試；核對成功前不會下載模型。');
    case 'cancelled': return text('Cancelled. Downloaded files are kept for a retry.', '已取消；已下載的檔案會保留，以便重試。');
    case 'ollama_not_installed': return text('Install Ollama from its official site, then return and retry.', '請先從官方網站安裝 Ollama，然後返回此頁重試。');
    case 'insufficient_disk_or_unknown': return text('There is not enough free disk space, or it could not be checked. Free some space and retry.', '磁碟空間不足或未能完成檢查。請騰出空間後重試。');
    case 'insufficient_ram': return text('This model needs more memory. Choose a smaller model.', '此模型需要更多記憶體，請選擇較小的模型。');
    case 'unsupported_os': case 'unsupported_os_version': return text('Local AI needs macOS 14 or newer, because Ollama does. JARVIS itself runs on macOS 12 and later -- add a provider API key in Settings to keep using it.', '本機 AI 需要 macOS 14 或更新版本，因為 Ollama 有此要求。JARVIS 本身支援 macOS 12 或以上；請在設定中加入供應商 API 密鑰繼續使用。');
    case 'setup_busy': case 'pull_busy': return text('Another setup or download is running. Wait for it to finish.', '另一項設定或下載仍在進行中，請等待完成。');
    case 'credential_unavailable': return text('Saved credentials could not be read. Check Keychain access and retry; do not replace the key just because of this error.', '未能讀取已儲存的憑證。請檢查鑰匙圈存取權限後重試；無須因此重新申請密鑰。');
    case 'credential_missing': case 'missing_credentials': case 'missing_key': return text('Save the credentials for the selected provider, then test again.', '請先儲存所選供應商的憑證，再進行測試。');
    case 'incorrect_facts': case 'synthetic_check_failed': return text('The model did not pass the sample check. Try another model.', '模型未通過示範資料核對，請嘗試其他模型。');
    case 'mail_ai_not_allowed': return text('Email is not sent to this AI: this version of JARVIS does not recognise the service. Choose another AI, or use AWS Bedrock for mail below.', '電郵內容不會傳送至這個 AI：這個版本的 JARVIS 不認識這個 AI 服務。請改選其他 AI，或在下方改用 AWS Bedrock 處理電郵。');
    case 'google_content_not_sent': return text('Gmail and Calendar content is not sent to this AI: JARVIS cannot confirm how this service uses data. Chat still works with it. For mail, choose an AI whose terms JARVIS can confirm, or use AWS Bedrock for mail below.', 'Gmail 及日曆內容不會傳送至這個 AI：JARVIS 無法確認這個服務如何使用資料。你仍可用它對話。如要處理電郵，請改選 JARVIS 能確認其條款的 AI，或在下方改用 AWS Bedrock 處理電郵。');
    case 'mail_ai_undecided': return text('JARVIS could not tell which AI would read your mail, so nothing was sent. Choose an AI in Settings, or add its key, then test again.', 'JARVIS 未能確定由哪個 AI 處理電郵，因此沒有傳送任何內容。請在設定中選擇 AI 或加入其密鑰，然後再測試。');
    case 'consent_needed': return text('Email is sent to this AI only after you agree to its data terms. Agree on the card above, and JARVIS will check mail again.', '電郵內容只會在你同意這個 AI 的資料條款後才傳送。請在上方的卡片按同意，JARVIS 會再次檢查電郵。');
    case 'server_not_ready': return text('Ollama did not start in time. Open Ollama and retry.', 'Ollama 未能及時啟動。請開啟 Ollama 後重試。');
    default: return text('The test or setup did not finish. Check the selected model, credentials, balance and connection, then retry. Your mail settings have not been switched.', '測試或設定未完成。請檢查模型、憑證、餘額及連線後重試；電郵處理方式尚未切換。');
  }
}

/**
 * The mail guide's Gmail step: Gmail did not connect ('connect'), it connected
 * and its first sync failed ('first-sync'), or the selected mailbox did not
 * sync ('sync'). The backend gives its reason as a sentence, not as a setup
 * code, so setupError's line about the model, credentials and balance is
 * never the right one here.
 */
export function gmailSetupError(step: 'connect' | 'first-sync' | 'sync', reason: string, text: (en: string, zh: string) => string): string {
  // Another mailbox without Pro: the upgrade line, never the raw code.
  if (isProRequired(reason)) return proNoticeLine('mailboxes', text);
  if (step === 'connect') return text(`Gmail was not connected. Choose Connect Gmail and sync first batch to try again. Reason: ${reason}`, `未能連接 Gmail。請按「連接 Gmail 並同步首批郵件」重試。原因：${reason}`);
  return step === 'first-sync'
    ? text(`Gmail is connected, but its first sync did not finish. Choose Sync selected mailbox to try again. Reason: ${reason}`, `Gmail 已連接，但首次同步未完成。請按「同步所選信箱」重試。原因：${reason}`)
    : text(`The selected mailbox was not synced. Choose Sync selected mailbox to try again. Reason: ${reason}`, `所選信箱未能同步。請按「同步所選信箱」重試。原因：${reason}`);
}

/**
 * Why a Google sign-in started from a first-run screen failed, in the
 * interface language. The backend's reasons are English sentences
 * (src-tauri/src/auth/google.rs; tests/setup-error.test.ts checks they still
 * match). The ones a first connect meets are worded here; any other is shown
 * as it came, after a line the user can read.
 */
export function googleSignInError(error: unknown, text: (en: string, zh: string) => string): string {
  const reason = error instanceof Error ? error.message : String(error);
  if (reason === 'Google sign-in cancelled') return text('Google sign-in cancelled.', '已取消 Google 登入。');
  if (reason.startsWith('OAuth timeout')) return text('The Google sign-in was not finished within 10 minutes, so JARVIS stopped waiting. Please try again.', 'Google 登入未能在 10 分鐘內完成，JARVIS 已停止等候。請重試。');
  if (reason.startsWith('Google sign-in did not finish')) return text('Google sign-in did not finish. Please try again.', 'Google 登入未完成，請重試。');
  // What follows the colon is Google's own error code, such as access_denied.
  const denied = /^Google OAuth denied: (.*)$/s.exec(reason);
  if (denied) return text(`Google did not allow the sign-in, so nothing was connected. Try again and choose Continue on Google's page. A company account may need its administrator's approval. (${denied[1]})`, `Google 未允許此次登入，因此沒有連接任何帳戶。請重試，並在 Google 頁面按「繼續」；公司帳戶可能需要管理員批准。（${denied[1]}）`);
  if (reason.startsWith('Failed to open browser')) return text('JARVIS could not open your browser for the Google sign-in. Check that this Mac has a default browser, then try again.', 'JARVIS 未能開啟瀏覽器以登入 Google。請確認此 Mac 已設定預設瀏覽器，然後重試。');
  if (reason.startsWith('Google sign-in is not configured')) return text('Google sign-in is not set up in this build of JARVIS. Please contact support.', '此版本的 JARVIS 尚未設定 Google 登入，請聯絡支援。');
  if (reason.startsWith('Google did not respond within 30 seconds')) return text('Google did not respond within 30 seconds, so the sign-in was not completed. Check your network connection and try again.', 'Google 在 30 秒內沒有回應，登入未能完成。請檢查網絡連線後重試。');
  // The backend words this one in the interface language (credential_not_saved in commands/google_auth.rs).
  if (reason.startsWith('Signed in to Google, but the credential could not be saved') || reason.startsWith('已登入 Google，但未能將憑證儲存至鑰匙圈')) return text('You are signed in to Google, but the sign-in could not be saved to your Keychain, so you will have to sign in again the next time JARVIS opens. Check Keychain access, then connect again.', '已登入 Google，但未能將登入憑證儲存至鑰匙圈，下次開啟 JARVIS 時需要重新登入。請檢查鑰匙圈存取權限後再次連接。');
  return text(`Google sign-in ran into a problem: ${reason}`, `Google 登入出現問題：${reason}`);
}
