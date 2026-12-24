import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cronRunNote, cronStatusLabel, cronTriggerLabel, schedulerSentences, schedulerText } from '../src/lib/cron-runs.ts';

const en = (english: string) => english;
const zh = (_english: string, chinese: string) => chinese;

test('every status the scheduler writes has a label in both languages', () => {
  for (const status of ['active', 'paused', 'running', 'completed', 'failed', 'interrupted', 'skipped_offline', 'skipped_offline_final', 'collapsed']) {
    assert.notEqual(cronStatusLabel(status, en), status, status);
    assert.notEqual(cronStatusLabel(status, zh), status, status);
  }
  assert.equal(cronStatusLabel('something_new', zh), 'something_new', 'an unknown status is shown as stored');
});

test('every trigger has a label, and a row without one has none', () => {
  for (const trigger of ['scheduled', 'catch_up', 'manual', 'retry_interrupted']) {
    assert.ok(cronTriggerLabel(trigger, en), trigger);
    assert.ok(cronTriggerLabel(trigger, zh), trigger);
  }
  assert.equal(cronTriggerLabel(null, en), null);
});

test('a collapsed row says how many scheduled times were missed', () => {
  const row = (count: number, capped = false) => ({ status: 'collapsed', result: JSON.stringify({ count, capped, from: '2026-11-12T09:00:00+08:00', to: '2026-11-12T10:00:00+08:00' }) });
  assert.match(cronRunNote(row(1), en)!, /^1 earlier scheduled time passed/);
  assert.match(cronRunNote(row(12), en)!, /^12 earlier scheduled times passed/);
  assert.match(cronRunNote(row(12), zh)!, /^有 12 個較早的排程時間/);
  assert.match(cronRunNote(row(5000, true), en)!, /^At least 5000 /);
  assert.match(cronRunNote(row(5000, true), zh)!, /^最少有 5000 個/);
  assert.match(cronRunNote({ status: 'collapsed', result: 'not json' }, en)!, /^Earlier scheduled times passed/);
});

test('an offline wait is not described as a failure, and an ordinary run has no note', () => {
  assert.match(cronRunNote({ status: 'skipped_offline', result: null }, en)!, /runs this when the connection returns/);
  assert.match(cronRunNote({ status: 'skipped_offline_final', result: null }, en)!, /was not run/);
  assert.ok(cronRunNote({ status: 'interrupted', result: null }, zh));
  assert.equal(cronRunNote({ status: 'completed', result: 'Synced 3 emails' }, en), null);
  assert.equal(cronRunNote({ status: 'failed', result: null }, en), null);
});

test('a run started by hand that ended offline does not promise another try', () => {
  const manual = { status: 'skipped_offline_final', result: null, trigger: 'manual' };
  assert.match(cronRunNote(manual, en)!, /not tried again on its own/);
  assert.match(cronRunNote(manual, zh)!, /不會自動重試/);
  assert.doesNotMatch(cronRunNote(manual, en)!, /next scheduled time/);
  // A scheduled time that stayed offline keeps its own wording.
  assert.match(cronRunNote({ status: 'skipped_offline_final', result: null, trigger: null }, en)!, /until the next scheduled time/);
  // The label above either note is shared by both, so it cannot say "not
  // run": the run started by hand did run.
  assert.doesNotMatch(cronStatusLabel('skipped_offline_final', en), /not run/i);
  assert.doesNotMatch(cronStatusLabel('skipped_offline_final', zh), /沒有執行/);
});

test('the fixed sentences of the scheduler are shown in the interface language', () => {
  assert.equal(schedulerText('This automation is already running', zh), '此自動排程正在執行中。');
  assert.equal(schedulerText('This automation is already running', en), 'This automation is already running');
  assert.equal(schedulerText('Briefing shown; AI summary added', zh), '已顯示簡報，並已加入 AI 摘要。');
  assert.equal(schedulerText('Already shown today', zh), '今天已顯示過簡報。');
  assert.equal(schedulerText('Not shown: this briefing was for an earlier day', zh), '沒有顯示：這次簡報屬於較早的日子。');
  // The calendar job standing down while Calendar is not allowed for the main account.
  assert.equal(schedulerText('Skipped: Calendar not allowed', zh), '已略過：尚未允許存取日曆。');
  // A run the scheduler stopped: at its time limit, or on a panic in the job.
  assert.equal(schedulerText('Stopped: this run took too long and was ended. It runs again at its next scheduled time.', zh), '已停止：這次執行需時過長而被終止，下次排程時間會再執行。');
  assert.equal(schedulerText('Stopped: this run ended on an internal error. It runs again at its next scheduled time.', zh), '已停止：這次執行因內部錯誤而中止，下次排程時間會再執行。');
  // A sentence with a detail of its own keeps the detail.
  assert.equal(
    schedulerText('Briefing shown from what is saved on this Mac; the AI summary failed: No AI provider is set up', zh),
    '已根據此 Mac 上儲存的資料顯示簡報；未能取得 AI 摘要：No AI provider is set up',
  );
  assert.equal(schedulerText("Briefing time must be HH:MM between 00:00 and 23:59, not '25:00'", zh), "簡報時間必須是 00:00 至 23:59 之間的時間（HH:MM），不能是 '25:00'");
  // Anything else, a job's own output for one, is shown as it came.
  assert.equal(schedulerText('Synced 3 emails', zh), 'Synced 3 emails');
  assert.equal(schedulerText('', zh), '');
});

test('a calendar run that skipped the main account and synced others reads in the interface language, with what was synced first', () => {
  const record = 'Synced 3 events from other accounts; main account skipped: Calendar not allowed';
  assert.equal(schedulerText(record, zh), '已從其他帳戶同步 3 項活動。主帳戶已略過：尚未允許存取日曆。');
  assert.equal(schedulerText(record, en), record);
  assert.equal(schedulerText('Synced 12 events from other accounts; main account skipped: not authenticated', zh), '已從其他帳戶同步 12 項活動。主帳戶已略過：未登入 Google。');
  // An account that failed follows, in the words of the run.
  assert.equal(schedulerText(`${record}; work@example.com：未能連接`, zh), '已從其他帳戶同步 3 項活動。主帳戶已略過：尚未允許存取日曆。work@example.com：未能連接');
  assert.equal(schedulerText('Skipped: Calendar not allowed; work@example.com：未能連接', zh), '已略過：尚未允許存取日曆。work@example.com：未能連接');
  // A reason it does not know is not guessed at.
  const other = 'Synced 3 events from other accounts; main account skipped: something new';
  assert.equal(schedulerText(other, zh), other);

  const jobs = readFileSync(new URL('../src-tauri/src/scheduler/jobs.rs', import.meta.url), 'utf8');
  assert.ok(jobs.includes('"Synced {} events from other accounts; main account skipped: {}"'), 'what the job writes');
});

test('every sentence the mapping knows is one the backend still writes', () => {
  const backend = ['scheduler/engine.rs', 'scheduler/scheduled_briefing.rs', 'scheduler/jobs.rs', 'commands/cron.rs', 'plan.rs']
    .map(file => readFileSync(new URL(`../src-tauri/src/${file}`, import.meta.url), 'utf8'))
    .join('\n');
  for (const sentence of schedulerSentences) assert.ok(backend.includes(sentence), sentence);
});
