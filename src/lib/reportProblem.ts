import { getVersion } from '@tauri-apps/api/app';
import { openUrl } from './commands';

export const SUPPORT_EMAIL = 'contact@jarvis-automation.com';

/**
 * The diagnostic log JARVIS keeps on this Mac (src-tauri/src/diagnostics.rs).
 * JARVIS never reads it back or sends it: the email only says where it is.
 */
export const LOG_FILE = '~/Library/Logs/com.jarvis.app/jarvis.log';

type Text = (english: string, traditionalChinese: string) => string;

/**
 * Opens a pre-filled email to the team in the user's mail app. Nothing is sent
 * from JARVIS: the user reads, edits and sends it, and can attach a screenshot
 * or the diagnostic log. Nothing is attached for them.
 */
export async function reportProblem(text: Text): Promise<void> {
  const version = await getVersion().catch(() => 'unknown');
  const subject = text(`JARVIS problem report (v${version})`, `JARVIS 問題回報（v${version}）`);
  const body = text(
    `What were you trying to do?\n\n\nWhat happened instead?\n\n\nA screenshot helps if you can attach one.\n\nJARVIS keeps a diagnostic log on this Mac and never sends it. To include it, attach the file yourself: in Finder, press Shift-Command-G and paste ${LOG_FILE}\n\n`,
    `你當時想做甚麼？\n\n\n實際出現了甚麼情況？\n\n\n如可以，請附上截圖。\n\nJARVIS 會在此 Mac 上保存診斷紀錄，不會自行傳送。如想提供，請自行附上檔案：在 Finder 按 Shift-Command-G，然後貼上 ${LOG_FILE}\n\n`,
  ) + `---\nJARVIS ${version}`;
  await openUrl(`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`);
}
