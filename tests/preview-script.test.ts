import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  JOBS, MAIL, TASKS, briefText, calendarAnswer, cancelAnswer, classify, createAnswer, draftReply, eventsOn, inboxAnswer, interpretSchedule,
  localAt, moveAnswer, parseTime, pick, runResult, sampleEvents, shiftDay, stamp, type Locale,
} from '../src/dev/previewScript.ts';
import { draftReplyPrompt } from '../src/workspace/home/home-items.ts';
import type { MailItem } from '../src/lib/mail.ts';

// The workspace preview's scripted answers (src/dev/previewScript.ts): the
// requests the how-to videos type must get the matching answer, in the
// interface language, with times in local time.

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const COLLOQUIAL = /[嘅咗唔係冇啲喺嚟佢咁嗰哋]/;
const NOW = new Date(2026, 11, 3, 10, 0); // Thursday 3 December 2026, 10:00 local time
const en = (english: string) => english;
const zh = (_english: string, chinese: string) => chinese;

test('the prompts typed in the clip scripts get the right scripted answer, in both languages', () => {
  assert.deepEqual(classify("What's on my calendar tomorrow?"), { kind: 'calendar', day: 1 });
  assert.deepEqual(classify('我明天有甚麼安排？'), { kind: 'calendar', day: 1 });
  assert.deepEqual(classify('Which emails need a reply?'), { kind: 'inbox' });
  assert.deepEqual(classify('哪些郵件需要我回覆？'), { kind: 'inbox' });
  assert.deepEqual(classify('Create a meeting with Alex tomorrow at 3pm'), { kind: 'create', title: ['Meeting with Alex', '與 Alex 開會'], day: 1, hour: 15, minute: 0 });
  assert.deepEqual(classify('明天下午三時和 Alex 開會'), { kind: 'create', title: ['Meeting with Alex', '與 Alex 開會'], day: 1, hour: 15, minute: 0 });
  assert.deepEqual(classify('Move it to 4pm'), { kind: 'move', hour: 16, minute: 0 });
  assert.deepEqual(classify('改到下午四時'), { kind: 'move', hour: 16, minute: 0 });
  assert.deepEqual(classify('Cancel it'), { kind: 'cancel' });
  assert.deepEqual(classify('取消這個會議'), { kind: 'cancel' });
  assert.deepEqual(classify('Tell me a joke'), { kind: 'other' });
});

test('"Draft a reply" on Home is understood in both languages, with the sender and subject it names', () => {
  const item = { sender: 'Jordan Lee <jordan@example.com>', subject: 'Proposal: next steps' } as MailItem;
  for (const text of [en, zh]) {
    assert.deepEqual(classify(draftReplyPrompt(item, text)), { kind: 'draft', senderName: 'Jordan Lee', senderAddress: 'jordan@example.com', subject: 'Proposal: next steps' });
  }
  const intent = { kind: 'draft', senderName: 'Jordan Lee', senderAddress: 'jordan@example.com', subject: 'Proposal: next steps' } as const;
  const english = draftReply('en', intent), chinese = draftReply('zh-HK', intent);
  assert.equal(english.subject, 'Re: Proposal: next steps');
  assert.match(english.answer, /Gmail Drafts/);
  assert.match(english.answer, /Nothing was sent/);
  assert.match(chinese.answer, /Gmail 草稿/);
  assert.match(chinese.answer, /尚未寄出/);
});

test('times are read as said: am/pm, 24-hour and Chinese', () => {
  assert.deepEqual(parseTime('at 9am'), { hour: 9, minute: 0 });
  assert.deepEqual(parseTime('at 12pm'), { hour: 12, minute: 0 });
  assert.deepEqual(parseTime('at 12am'), { hour: 0, minute: 0 });
  assert.deepEqual(parseTime('at 4:30 pm'), { hour: 16, minute: 30 });
  assert.deepEqual(parseTime('at 15:45'), { hour: 15, minute: 45 });
  assert.deepEqual(parseTime('逢星期一至五早上九時同步日曆'), { hour: 9, minute: 0 });
  assert.deepEqual(parseTime('晚上十一時半'), { hour: 23, minute: 30 });
  assert.deepEqual(parseTime('下午兩點'), { hour: 14, minute: 0 });
  assert.equal(parseTime('no time here'), null);
});

test('the calendar answer lists the same events as the result tab, in local time and never in UTC', () => {
  for (const locale of ['en', 'zh-HK'] as Locale[]) {
    const tomorrow = eventsOn(sampleEvents(NOW, locale), shiftDay(NOW, 1));
    assert.deepEqual(tomorrow.map(e => e.summary), locale === 'en' ? ['Public holiday', 'Lunch with Sam'] : ['公眾假期', '與 Sam 午膳']);
    const answer = calendarAnswer(locale, NOW, 1, tomorrow);
    assert.match(answer, /13:00–14:00/);
    assert.doesNotMatch(answer, /UTC/);
    for (const event of tomorrow) assert.ok(answer.includes(event.summary), event.summary);
  }
  assert.match(calendarAnswer('en', NOW, 1, []), /clear tomorrow/);
  assert.equal(calendarAnswer('zh-HK', NOW, 0, []), '你今天沒有任何活動。');
});

test('an all-day event ends the day before its end date; a timed one belongs to its local start day', () => {
  const events = sampleEvents(NOW, 'en');
  const today = eventsOn(events, shiftDay(NOW, 0)).map(e => e.summary);
  assert.ok(!today.includes('Trip to Shenzhen'), 'the trip ended yesterday');
  assert.deepEqual(today, ['Standup', 'Client check-in', 'Client onboarding review', 'Mentor session']);
  assert.ok(eventsOn(events, shiftDay(NOW, -1)).some(e => e.summary === 'Trip to Shenzhen'));
});

test('the inbox answer names each email that needs a reply, with its summary in the interface language', () => {
  const rows = (locale: Locale) => MAIL.filter(m => m.attention).map(m => ({ sender: m.sender, subject: m.subject, summary: m.summary && pick(locale, m.summary) }));
  const english = inboxAnswer('en', rows('en')), chinese = inboxAnswer('zh-HK', rows('zh-HK'));
  assert.match(english, /^4 emails need your reply:/);
  assert.match(english, /Jordan Lee, “Proposal: next steps”: Jordan attached the proposal/);
  assert.match(chinese, /^以下 4 封郵件需要你回覆：/);
  assert.match(chinese, /Jordan Lee，「Proposal: next steps」：Jordan 已附上建議書/);
  assert.doesNotMatch(english, /媽媽/, 'the English answer uses the English summaries');
  assert.match(english, /Mum asks whether/);
});

test('create, move and cancel answers say where the event is, and that nothing was sent', () => {
  const event = { id: 500, google_id: 'x', summary: 'Meeting with Alex', description: null, location: null, start_time: localAt(NOW, 1, 15), end_time: localAt(NOW, 1, 16), attendees: '', status: 'confirmed', account: null };
  assert.match(createAnswer('en', NOW, event), /tomorrow, 15:00–16:00.*no invitations were sent/);
  assert.match(createAnswer('zh-HK', NOW, { ...event, summary: '與 Alex 開會' }), /明天 15:00–16:00。活動只在你自己的日曆，沒有發出邀請。/);
  assert.match(moveAnswer('en', NOW, event), /Moved “Meeting with Alex” to tomorrow/);
  assert.match(moveAnswer('en', NOW, null), /Which event/);
  assert.match(cancelAnswer('en', NOW, event, true), /Cancelled “Meeting with Alex” \(tomorrow, 15:00\)/);
  assert.match(cancelAnswer('zh-HK', NOW, event, false), /你沒有批准/);
  assert.equal(stamp(event.start_time), `${shiftDay(NOW, 1)} 15:00`, 'the approval card names the event as ai/tools.rs event_label does');
});

test('automations interpret into one of the six real jobs, with a schedule the scheduler reads', () => {
  const valid = [...(/const VALID_ACTIONS: &\[&str\] = &\[([^\]]+)\]/.exec(source('../src-tauri/src/commands/cron.rs'))![1]).matchAll(/"(\w+)"/g)].map(m => m[1]);
  assert.deepEqual(interpretSchedule('en', 'Every weekday at 9am, sync my calendar'), { name: 'Weekday calendar sync', schedule: '0 0 9 * * MON-FRI', action_type: 'calendar_sync', description: 'Every weekday at 9am, sync my calendar' });
  assert.deepEqual(interpretSchedule('zh-HK', '逢星期一至五早上九時同步日曆'), { name: '平日同步日曆', schedule: '0 0 9 * * MON-FRI', action_type: 'calendar_sync', description: '逢星期一至五早上九時同步日曆' });
  assert.equal(interpretSchedule('en', 'Every hour sync my mail').schedule, '0 0 * * * *');
  for (const request of ['sync Notion at 8am', 'GitHub every day', 'check deadlines', 'archive mail by my rules', 'sync my inbox', 'anything']) {
    assert.ok(valid.includes(interpretSchedule('en', request).action_type), request);
  }
  for (const job of JOBS) {
    assert.ok(valid.includes(job.action_type), job.action_type);
    assert.notEqual(runResult(job.action_type), 'No alerts');
  }
});

test('sample data names no real organisation and reads in written Chinese', () => {
  for (const file of ['../src/dev/previewScript.ts', '../src/dev/workspacePreview.ts']) {
    const code = source(file);
    for (const name of ['Evoke', 'HKSTP', 'Leeds', 'Manchester', 'Cyberport', '0.5.13']) assert.ok(!code.includes(name), `${file} mentions ${name}`);
    assert.doesNotMatch(code, COLLOQUIAL, file);
  }
  for (const m of MAIL) if (m.summary) assert.match(m.summary[0], /^[\x20-\x7e]+$/, `English summary for ${m.subject}`);
  for (const [title] of TASKS) assert.match(title[0], /^[\x20-\x7e]+$/);
  const brief = briefText('zh-HK', NOW, eventsOn(sampleEvents(NOW, 'zh-HK'), shiftDay(NOW, 0)), ['回覆建議書'], [], 3);
  assert.match(brief, /^12 月 3 日（星期四）\n會議：今天有 4 個/);
  assert.equal(briefText('en', NOW, [], [], [], 0), 'Thursday 3 December\nMeetings: none today\nTasks: nothing overdue or due today\nMail: nothing unread');
});
