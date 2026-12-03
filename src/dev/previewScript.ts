// Development-only: the sample data and scripted answers of the workspace
// preview (src/dev/workspacePreview.ts), in both interface languages. Nothing
// here reaches a service or a release build. It imports nothing from Tauri, so
// tests/preview-script.test.ts can run it under node.

export type Locale = 'en' | 'zh-HK';
export type Pair = readonly [string, string];
export const pick = (locale: Locale, [en, zh]: Pair) => locale === 'zh-HK' ? zh : en;

const pad = (n: number) => String(n).padStart(2, '0');
/** A day as YYYY-MM-DD in local time. */
export const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const shiftDay = (now: Date, days: number) => { const d = new Date(now); d.setDate(d.getDate() + days); return localDate(d); };
/** A local time `days` from now, as an ISO string. Hours past 23 run into the next day. */
export const localAt = (now: Date, days: number, hour: number, minute = 0) => { const d = new Date(now); d.setDate(d.getDate() + days); d.setHours(hour, minute, 0, 0); return d.toISOString(); };
/** HH:MM in local time, never UTC. */
export const clock = (iso: string) => { const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
/** "YYYY-MM-DD HH:MM" in local time, as the approval card names an event (ai/tools.rs event_label). */
export const stamp = (iso: string) => `${localDate(new Date(iso))} ${clock(iso)}`;

export interface SampleEvent { id: number; google_id: string; summary: string; description: string | null; location: string | null; start_time: string; end_time: string; attendees: string; status: string; account: null }
const timed = (e: SampleEvent) => e.start_time.includes('T');

// [days from today, start hour, minute, end hour, minute, title, location]
const WEEK: [number, number, number, number, number, Pair, Pair | null][] = [
  [-2, 9, 0, 10, 0, ['Team standup', '團隊早會'], null], [-1, 10, 0, 11, 30, ['Investor prep', '準備投資者會議'], null], [-1, 10, 30, 11, 0, ['Call with Jordan', '與 Jordan 通話'], null],
  [0, 9, 30, 10, 0, ['Standup', '早會'], null], [0, 11, 0, 12, 30, ['Client check-in', '客戶進度會議'], ['Office, Central', '中環辦公室']], [0, 16, 0, 17, 0, ['Mentor session', '導師會議'], null],
  [1, 13, 0, 14, 0, ['Lunch with Sam', '與 Sam 午膳'], null], [2, 22, 0, 25, 30, ['Overnight deploy', '夜間部署'], null], [3, 15, 0, 16, 30, ['Design review', '設計檢討'], null], [5, 10, 0, 11, 0, ['Weekly planning', '每週計劃會議'], null],
];

/** A week around today: overlaps, all-day, multi-day and cross-midnight events. */
export function sampleEvents(now: Date, locale: Locale): SampleEvent[] {
  const event = (id: number, google_id: string, summary: Pair, start_time: string, end_time: string, description: Pair | null = null, location: Pair | null = null): SampleEvent =>
    ({ id, google_id, summary: pick(locale, summary), description: description && pick(locale, description), location: location && pick(locale, location), start_time, end_time, attendees: '', status: 'confirmed', account: null });
  return [
    event(1, 'sample-event', ['Client onboarding review', '客戶導入檢討'], localAt(now, 0, 14), localAt(now, 0, 14, 45), ['Review the rollout plan and answer open questions.', '檢視推出計劃並解答待決問題。'], ['Meeting room 2', '2 號會議室']),
    ...WEEK.map(([days, h1, m1, h2, m2, summary, location], index) => event(100 + index, `sample-week-${index}`, summary, localAt(now, days, h1, m1), localAt(now, days, h2, m2), null, location)),
    event(120, 'sample-allday', ['Public holiday', '公眾假期'], shiftDay(now, 1), shiftDay(now, 2)),
    event(121, 'sample-trip', ['Trip to Shenzhen', '深圳之行'], shiftDay(now, -3), shiftDay(now, 0)),
  ];
}

/** The events on one local day, all-day first, then by start time. An all-day event's end day is exclusive. */
export function eventsOn(events: SampleEvent[], day: string): SampleEvent[] {
  return events.filter(e => timed(e) ? localDate(new Date(e.start_time)) === day : e.start_time <= day && day < e.end_time)
    .sort((a, b) => Number(timed(a)) - Number(timed(b)) || a.start_time.localeCompare(b.start_time));
}

export interface MailSample { subject: string; sender: string; category: string; summary: Pair | null; importance: number; attention: boolean; dueDays: number | null; evidence: string | null; followUp: { kind: 'reply' | 'event' | 'deadline'; title: Pair; time: string | null; end: string | null } | null }

/** Sorted mail with summaries and follow-ups as the AI writes them, in the interface language. */
export const MAIL: MailSample[] = [
  { subject: 'September project review', sender: 'Sam Taylor <sam@example.com>', category: 'work', summary: ['Sam needs you to confirm the review timeline today and comment on the proposal.', 'Sam 需要你今天確認檢討時間表，並就建議書提出意見。'], importance: 2.4, attention: true, dueDays: 0, evidence: 'Could we confirm the review timeline today?', followUp: { kind: 'deadline', title: ['Confirm the review timeline', '確認檢討時間表'], time: null, end: null } },
  { subject: 'Proposal: next steps', sender: 'Jordan Lee <jordan@example.com>', category: 'work', summary: ['Jordan attached the proposal and is waiting to hear whether the quote works for you.', 'Jordan 已附上建議書，等待你回覆是否同意報價。'], importance: 2.1, attention: true, dueDays: null, evidence: 'Please let me know if the quote works for you.', followUp: { kind: 'reply', title: ['Reply about the quote', '回覆報價'], time: null, end: null } },
  { subject: 'Interview invitation: Product Engineer', sender: 'Talent Team <talent@acme.example>', category: 'jobs', summary: ['An invitation to a 45-minute video interview at 3:00 PM. Please confirm the slot.', '邀請你於下午 3 時進行 45 分鐘視像面試，請確認時段。'], importance: 2.6, attention: true, dueDays: 4, evidence: '3:00 PM, 45 minutes', followUp: { kind: 'event', title: ['Product Engineer interview', '產品工程師面試'], time: '15:00', end: '15:45' } },
  { subject: 'Your invoice INV-2041 is due', sender: 'Billing <billing@cloud.example>', category: 'finance', summary: ['The cloud service bill of HK$380.00 is due on the 1st of next month and is paid automatically.', '雲端服務帳單 HK$380.00 將於下月 1 日到期，會自動扣款。'], importance: 1.2, attention: false, dueDays: null, evidence: null, followUp: null },
  { subject: 'Booking confirmed: Hong Kong West Kowloon to Shenzhen Futian', sender: 'Rail Tickets <tickets@rail.example>', category: 'schedule', summary: ['Your train from Hong Kong West Kowloon to Shenzhen Futian at 12:15 is confirmed.', '已確認 12:15 由香港西九龍前往深圳福田的車票。'], importance: 1.4, attention: false, dueDays: 6, evidence: 'Outbound 12:15 Hong Kong West Kowloon to Shenzhen Futian', followUp: { kind: 'event', title: ['Train to Shenzhen Futian', '乘高鐵前往深圳福田'], time: '12:15', end: null } },
  { subject: 'New sign-in to your account', sender: 'Security <no-reply@service.example>', category: 'account', summary: null, importance: 0.8, attention: false, dueDays: null, evidence: null, followUp: null },
  { subject: 'Weekly product update', sender: 'Product News <news@startup.example>', category: 'promotions', summary: null, importance: 0.2, attention: false, dueDays: null, evidence: null, followUp: null },
  { subject: '晚飯時間', sender: 'Mum <mum@example.hk>', category: 'personal', summary: ['Mum asks whether you are coming home for dinner on Sunday.', '媽媽問你星期日是否回家吃晚飯。'], importance: 1.7, attention: true, dueDays: null, evidence: '星期日回家吃晚飯嗎？', followUp: { kind: 'reply', title: ['Reply to Mum', '回覆媽媽'], time: null, end: null } },
];

export const TASKS: [Pair, number][] = [[['Reply to the proposal', '回覆建議書'], -1], [['Send the review notes', '寄出檢討筆記'], 0], [['Confirm Friday planning', '確認星期五的計劃'], 2], [['Quarterly review', '季度檢討'], 10]];

/** Automations that run real job types (VALID_ACTIONS, src-tauri/src/commands/cron.rs). */
export const JOBS = [
  { id: 1, name: ['Hourly mail sync', '每小時同步郵件'] as Pair, schedule: '0 0 * * * *', action_type: 'email_sync', status: 'active', description: ['Every hour, sync my mail.', '每小時同步郵件。'] as Pair },
  { id: 2, name: ['Deadline check', '到期工作檢查'] as Pair, schedule: '0 0 8 * * *', action_type: 'deadline_monitor', status: 'paused', description: ['Every morning at 8am, check for tasks due within three days.', '每天早上八時檢查三日內到期的工作。'] as Pair },
];

/** A run's result as the scheduler writes it (scheduler/jobs.rs), in English in both languages, as the app shows it. */
export function runResult(action: string): string {
  switch (action) {
    case 'email_sync': return 'Synced 12 emails';
    case 'calendar_sync': return 'Synced 14 events';
    case 'deadline_monitor': return '2 tasks with deadlines within 3 days';
    case 'notion_sync': return 'Synced 1 pages';
    case 'github_digest': return 'Synced 1 GitHub items';
    case 'auto_archive_emails': return 'No active archive rules';
    default: return 'No alerts';
  }
}

/** The home page's briefing as scheduler/scheduled_briefing.rs writes it. */
export function briefText(locale: Locale, now: Date, today: SampleEvent[], overdue: string[], dueToday: string[], unread: number): string {
  const zh = locale === 'zh-HK';
  const weekday = ['日', '一', '二', '三', '四', '五', '六'][now.getDay()];
  const lines = [zh ? `${now.getMonth() + 1} 月 ${now.getDate()} 日（星期${weekday}）` : now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }).replace(',', '')];
  if (!today.length) lines.push(zh ? '會議：今天沒有會議' : 'Meetings: none today');
  else lines.push(zh ? `會議：今天有 ${today.length} 個` : `Meetings: ${today.length} today`);
  for (const e of today.slice(0, 5)) lines.push(`  ${timed(e) ? clock(e.start_time) : zh ? '全日' : 'All day'}　${e.summary}`);
  if (!overdue.length && !dueToday.length) lines.push(zh ? '工作：沒有已逾期或今天到期的工作' : 'Tasks: nothing overdue or due today');
  else lines.push(zh ? `工作：${overdue.length} 項已逾期，${dueToday.length} 項今天到期` : `Tasks: ${overdue.length} overdue, ${dueToday.length} due today`);
  if (overdue.length) lines.push(`  ${zh ? '已逾期：' : 'Overdue: '}${overdue.join(zh ? '、' : ', ')}`);
  if (dueToday.length) lines.push(`  ${zh ? '今天到期：' : 'Due today: '}${dueToday.join(zh ? '、' : ', ')}`);
  lines.push(!unread ? (zh ? '電郵：沒有未讀郵件' : 'Mail: nothing unread') : zh ? `電郵：${unread} 封未讀` : `Mail: ${unread} unread`);
  return lines.join('\n');
}
export const BRIEF_SUMMARY: Pair = ['Four meetings today. **Reply to Jordan about the quote** before the client onboarding review at 14:00.', '今天有四個會議。請在 14:00 客戶導入檢討前，**回覆 Jordan 有關報價的郵件**。'];

const NUMERALS: Record<string, number> = { 零: 0, 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function chineseNumber(value: string): number | null {
  if (/^\d+$/.test(value)) return Number(value);
  if (value === '十') return 10;
  const tens = /^([一二兩三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(value);
  if (tens) return (tens[1] ? NUMERALS[tens[1]] : 1) * 10 + (tens[2] ? NUMERALS[tens[2]] : 0);
  return value.length === 1 && value in NUMERALS ? NUMERALS[value] : null;
}

/** "3pm", "15:00", "下午三時", "早上九時半": the hour and minute, or null. */
export function parseTime(prompt: string): { hour: number; minute: number } | null {
  const en = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(prompt);
  if (en) { const h = Number(en[1]) % 12; return { hour: en[3].toLowerCase() === 'pm' ? h + 12 : h, minute: Number(en[2] ?? 0) }; }
  const zh = /(上午|早上|朝早|中午|下午|晚上)?\s*([零一二兩三四五六七八九十\d]{1,3})\s*[時点點](半|(\d{1,2})分|([零一二三四五六七八九十]{1,3})分)?/.exec(prompt);
  if (zh) {
    let hour = chineseNumber(zh[2]);
    if (hour === null || hour > 23) return null;
    if ((zh[1] === '下午' || zh[1] === '晚上') && hour < 12) hour += 12;
    if (zh[1] === '中午' && hour < 12) hour = 12;
    const minute = zh[3] === '半' ? 30 : zh[4] ? Number(zh[4]) : zh[5] ? chineseNumber(zh[5]) ?? 0 : 0;
    return { hour, minute };
  }
  const plain = /\b([01]?\d|2[0-3]):([0-5]\d)\b/.exec(prompt);
  return plain ? { hour: Number(plain[1]), minute: Number(plain[2]) } : null;
}

const dayOffset = (prompt: string): number | null => /tomorrow|明天|明日/i.test(prompt) ? 1 : /today|tonight|今天|今日|今晚/i.test(prompt) ? 0 : null;

export type Intent =
  | { kind: 'draft'; senderName: string; senderAddress: string; subject: string }
  | { kind: 'create'; title: Pair; day: number; hour: number; minute: number }
  | { kind: 'move'; hour: number; minute: number }
  | { kind: 'cancel' }
  | { kind: 'inbox' }
  | { kind: 'calendar'; day: number }
  | { kind: 'other' };

/** What a typed request asks, for the scripted answer. Only the requests the how-to videos type are understood. */
export function classify(prompt: string): Intent {
  const draft = /from "(.+?)" with the subject "(.+?)"/.exec(prompt) ?? /「(.+?)」寄來、主旨為「(.+?)」/.exec(prompt);
  if (draft && /draft|草擬/i.test(prompt)) {
    const [, sender, subject] = draft;
    return { kind: 'draft', senderName: sender.replace(/\s*<[^>]*>\s*$/, '') || sender, senderAddress: /<([^>]+)>/.exec(sender)?.[1] ?? sender, subject };
  }
  if (/\b(cancel|delete|remove)\b|取消|刪除/i.test(prompt)) return { kind: 'cancel' };
  const time = parseTime(prompt);
  if (time && /\b(move|reschedule|change|push)\b|改到|改至|改為|改成|移到|延到/i.test(prompt)) return { kind: 'move', ...time };
  if (/\b(create|book|add|set up|schedule a)\b|開會|建立|新增|約了?/i.test(prompt)) {
    const name = /\bwith ([A-Z][\w'-]*)/.exec(prompt)?.[1] ?? /(?:和|與|同)\s*([A-Za-z][\w'-]*|[一-鿿]{1,4}?)\s*(?:開會|會面|見面)/.exec(prompt)?.[1];
    const title: Pair = name ? [`Meeting with ${name}`, `與 ${name} 開會`] : ['Meeting', '會議'];
    return { kind: 'create', title, day: dayOffset(prompt) ?? 1, hour: time?.hour ?? 15, minute: time?.minute ?? 0 };
  }
  if (/repl|inbox|e-?mail|\bmail|回覆|郵件|電郵|收件匣/i.test(prompt)) return { kind: 'inbox' };
  if (/calendar|schedule|agenda|meeting|today|tomorrow|busy|free|日曆|安排|日程|會議|今天|明天|今日|明日/i.test(prompt)) return { kind: 'calendar', day: dayOffset(prompt) ?? 0 };
  return { kind: 'other' };
}

function dayWord(locale: Locale, now: Date, iso: string): string {
  const day = localDate(new Date(iso.includes('T') ? iso : `${iso}T00:00:00`));
  if (day === shiftDay(now, 0)) return pick(locale, ['today', '今天']);
  if (day === shiftDay(now, 1)) return pick(locale, ['tomorrow', '明天']);
  return day;
}
const range = (e: SampleEvent) => `${clock(e.start_time)}–${clock(e.end_time)}`;
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function calendarAnswer(locale: Locale, now: Date, day: number, events: SampleEvent[]): string {
  const when = day === 0 ? pick(locale, ['today', '今天']) : day === 1 ? pick(locale, ['tomorrow', '明天']) : shiftDay(now, day);
  if (!events.length) return pick(locale, [`Your calendar is clear ${when}.`, `你${when}沒有任何活動。`]);
  const lines = events.map(e => `- ${timed(e) ? range(e) : pick(locale, ['All day', '全日'])}${locale === 'zh-HK' && !timed(e) ? '：' : ' '}${e.summary}`);
  return locale === 'zh-HK'
    ? `你${when}有 ${events.length} 個活動：\n${lines.join('\n')}\n\n我已開啟日曆結果，方便你核對詳情。`
    : `${capital(when)} you have ${events.length} ${events.length === 1 ? 'event' : 'events'}:\n${lines.join('\n')}\n\nI opened the calendar result so you can check the details.`;
}

export function inboxAnswer(locale: Locale, rows: { sender: string; subject: string; summary: string | null }[]): string {
  if (!rows.length) return pick(locale, ['No sorted email is waiting for your reply.', '沒有已整理的郵件需要你回覆。']);
  const name = (sender: string) => sender.replace(/\s*<[^>]*>\s*$/, '');
  const lines = rows.map(r => locale === 'zh-HK' ? `- ${name(r.sender)}，「${r.subject}」${r.summary ? `：${r.summary}` : ''}` : `- ${name(r.sender)}, “${r.subject}”${r.summary ? `: ${r.summary}` : ''}`);
  return locale === 'zh-HK'
    ? `以下 ${rows.length} 封郵件需要你回覆：\n${lines.join('\n')}\n\n如需要，我可以為其中一封草擬回覆。`
    : `${rows.length} ${rows.length === 1 ? 'email needs' : 'emails need'} your reply:\n${lines.join('\n')}\n\nI can draft a reply to any of them.`;
}

export function draftReply(locale: Locale, intent: Extract<Intent, { kind: 'draft' }>): { subject: string; body: string; answer: string } {
  const subject = /^re:/i.test(intent.subject) ? intent.subject : `Re: ${intent.subject}`;
  const first = intent.senderName.split(/\s+/)[0];
  return locale === 'zh-HK'
    ? { subject, body: `${first} 你好：\n\n感謝你就「${intent.subject}」來信。我已細閱內容，會在星期五前回覆詳情。\n\nAlex 敬上`, answer: `我已草擬給 ${intent.senderName} 的回覆（主旨「${subject}」），並儲存至你的 Gmail 草稿。郵件尚未寄出：請在 Gmail 檢查草稿，再自行寄出。` }
    : { subject, body: `Hi ${first},\n\nThank you for your email about “${intent.subject}”. I have read it and will come back to you with the details by Friday.\n\nBest regards,\nAlex`, answer: `I drafted a reply to ${intent.senderName} (“${subject}”) and saved it in your Gmail Drafts. Nothing was sent: review the draft in Gmail and send it yourself.` };
}

export function createAnswer(locale: Locale, now: Date, e: SampleEvent): string {
  return pick(locale, [
    `Done. “${e.summary}” is on your calendar ${dayWord(locale, now, e.start_time)}, ${range(e)}. It is on your own calendar only: no invitations were sent.`,
    `已完成。「${e.summary}」已加入你的日曆，時間為${dayWord(locale, now, e.start_time)} ${range(e)}。活動只在你自己的日曆，沒有發出邀請。`,
  ]);
}
export function moveAnswer(locale: Locale, now: Date, e: SampleEvent | null): string {
  if (!e) return pick(locale, ['Which event should I move? Tell me its title and day.', '請告訴我要更改哪個活動，例如活動名稱及日期。']);
  return pick(locale, [`Moved “${e.summary}” to ${dayWord(locale, now, e.start_time)}, ${range(e)}.`, `已將「${e.summary}」改到${dayWord(locale, now, e.start_time)} ${range(e)}。`]);
}
export function cancelAnswer(locale: Locale, now: Date, e: SampleEvent | null, approved: boolean): string {
  if (!e) return pick(locale, ['Which event should I cancel? Tell me its title and day.', '請告訴我要取消哪個活動，例如活動名稱及日期。']);
  if (!approved) return pick(locale, ['You did not allow it, so the event was not changed.', '你沒有批准，因此活動沒有任何更改。']);
  return pick(locale, [`Cancelled “${e.summary}” (${dayWord(locale, now, e.start_time)}, ${clock(e.start_time)}).`, `已取消「${e.summary}」（${dayWord(locale, now, e.start_time)} ${clock(e.start_time)}）。`]);
}
export const OTHER_ANSWER: Pair = ['This preview answers a few sample requests, such as “What’s on my calendar tomorrow?” or “Which emails need a reply?”.', '此預覽只回答數個示範要求，例如「我明天有甚麼安排？」或「哪些郵件需要我回覆？」。'];
/** What the preview "hears" when the voice shortcut is used. No audio is recorded. */
export const SPOKEN_REQUEST: Pair = ['What’s on my calendar today?', '我今天有甚麼安排？'];

const ACTIONS: [RegExp, string, Pair][] = [
  [/archiv|封存/i, 'auto_archive_emails', ['mail archive', '封存郵件']],
  [/notion/i, 'notion_sync', ['Notion sync', '同步 Notion']],
  [/github/i, 'github_digest', ['GitHub sync', '同步 GitHub']],
  [/deadline|\bdue\b|到期|限期/i, 'deadline_monitor', ['deadline check', '到期工作檢查']],
  [/mail|inbox|郵件|電郵|收件匣/i, 'email_sync', ['mail sync', '同步郵件']],
  [/./, 'calendar_sync', ['calendar sync', '同步日曆']],
];

/** preview_custom_cron: a request read into one of the six real jobs and a schedule the scheduler accepts. */
export function interpretSchedule(locale: Locale, description: string): { name: string; schedule: string; action_type: string; description: string } {
  const [, action_type, label] = ACTIONS.find(([pattern]) => pattern.test(description))!;
  const hourly = /every hour|hourly|每小時/i.test(description);
  const weekdays = /weekday|monday to friday|mon-fri|平日|工作天|星期一至五|週一至五|周一至五/i.test(description);
  const time = parseTime(description) ?? { hour: 9, minute: 0 };
  const schedule = hourly ? '0 0 * * * *' : `0 ${time.minute} ${time.hour} * * ${weekdays ? 'MON-FRI' : '*'}`;
  const [prefixEn, prefixZh] = hourly ? ['Hourly', '每小時'] : weekdays ? ['Weekday', '平日'] : ['Daily', '每日'];
  return { name: locale === 'zh-HK' ? `${prefixZh}${label[1]}` : `${prefixEn} ${label[0]}`, schedule, action_type, description };
}
