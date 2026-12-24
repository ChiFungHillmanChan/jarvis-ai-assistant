import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gmailSetupError, setupError } from '../src/lib/setup.ts';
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
