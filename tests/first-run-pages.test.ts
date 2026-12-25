import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { byTag, document, Element } from './dom.ts';
import './tsx.ts';
import { createElement, useEffect, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { MailAccount, MailItem, MailTriageStatus } from '../src/lib/mail.ts';
import type { CalendarEventView, Task } from '../src/lib/types.ts';
import { dayKey } from '../src/lib/calendar-layout.ts';
import { GOOGLE_REVOKED } from '../src/lib/google-reconnect.ts';

// The pages a new user meets during and right after setup, rendered for real:
// Home after the setup guide connected a mailbox, the guide's Gmail step,
// Quick setup's Google step and the Calendar page Quick setup lands on. The
// Tauri bridge is replaced as in ./google-reconnect-ui.test.ts: a command
// listed in `answers` is answered at once, any other waits until the test
// answers it.
interface Call { command: string; args: Record<string, unknown>; resolve(value: unknown): void; reject(error: unknown): void }
const calls: Call[] = [];
let answers: Record<string, unknown> = {};
// Window events are delivered: the Calendar page reads again when the window comes back to the front.
const windowEvents = new EventTarget();
Object.assign(globalThis, {
  __TAURI_INTERNALS__: {
    // The setup screens draw the window buttons, which ask which window this is.
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
    transformCallback: () => 0,
    invoke: (command: string, args: Record<string, unknown>) => new Promise((resolve, reject) => {
      calls.push({ command, args, resolve, reject });
      if (command in answers) resolve(answers[command]);
    }),
  },
  addEventListener: windowEvents.addEventListener.bind(windowEvents), removeEventListener: windowEvents.removeEventListener.bind(windowEvents), dispatchEvent: windowEvents.dispatchEvent.bind(windowEvents),
});
// What these pages touch that ./dom.ts leaves out.
Object.assign(document.documentElement, { dataset: {} });
Object.assign(document, { hidden: false });
const createPlain = document.createElement.bind(document);
document.createElement = (tag: string) => {
  const element = Object.assign(createPlain(tag), { style: { setProperty() {} }, scrollTo() {} });
  // React marks the chosen <option> through the select's own list of them.
  if (tag === 'select') Object.defineProperty(element, 'options', { get: () => byTag(element, 'option') });
  return element;
};

const { UiLocaleProvider, setUiLocale } = await import('../src/i18n/index.tsx');
const { SettingsProvider } = await import('../src/settings/SettingsContext.tsx');
const { WorkspaceProvider, WorkspaceTabScope, useWorkspace } = await import('../src/workspace/WorkspaceContext.tsx');
const { ChatProvider } = await import('../src/hooks/ChatContext.tsx');
const { default: AutomationOverview } = await import('../src/workspace/AutomationOverview.tsx');
const { default: OnboardingWizard } = await import('../src/pages/OnboardingWizard.tsx');
const { default: QuickSetup } = await import('../src/pages/QuickSetup.tsx');
const { default: CalendarPage } = await import('../src/pages/CalendarPage.tsx');

/** Wait until `check` holds: a fixed pause is not enough for React on a busy machine. */
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 500 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), what);
}
const sent = (command: string) => calls.filter(call => call.command === command);

const box = (over: Partial<MailAccount> = {}): MailAccount => ({ id: 'box-1', email: 'work@example.com', connected: true, last_synced: null, next_page_token: null, message_count: 12, calendar: true, ...over });
const google = (state: string, others: MailAccount[] = [], gmail = false) => ({ main: { state, name: state === 'not_connected' ? null : 'Alex', email: state === 'not_connected' ? null : 'me@example.com', gmail, calendar: state !== 'not_connected' }, others });
const mailWorkspace = (accounts: MailAccount[]) => ({
  accounts, groups: [],
  settings: { processing_mode: 'local', local_model: '', bedrock_model: '', openai_model: '' },
  triage: { enabled: true, openai_key: false, chosen_ai: 'openai', untriaged: 0, given_up: 0, attention: 1, open_items: 1, categories: [] },
});
const reply: MailItem = {
  id: 1, message_id: 101, kind: 'reply', title: 'Reply to Dana about the venue', due_date: null, due_time: null, end_time: null, location: null, evidence: '',
  evidence_verified: false, status: 'open', remind_at: null, reminded_at: null, calendar_event_id: null, subject: 'Venue', sender: 'Dana Lee <dana@example.com>', superseded_by: null,
};
const ai = { provider: 'openai', label: 'OpenAI', model: 'gpt-test', base_url: null };

// A page left on screen keeps its timers, and the test process, alive.
const open: { unmount(): void }[] = [];
afterEach(() => { for (const root of open.splice(0)) root.unmount(); });

/** A page on screen, in English, inside the providers the app gives it. */
function show(node: ReactNode, commands: Record<string, unknown>) {
  calls.length = 0;
  answers = { get_settings: { values: {} }, 'plugin:event|listen': 0, ...commands };
  const container = document.createElement('div');
  const root = createRoot(container as unknown as HTMLElement);
  open.push(root);
  flushSync(() => root.render(createElement(UiLocaleProvider, null, createElement(SettingsProvider, null, createElement(WorkspaceProvider, null, node)))));
  // By label, or by accessible name where the page gives one.
  const named = (name: string) => byTag(container, 'button').filter(button => (button.getAttribute('aria-label') ?? button.textContent) === name);
  const ready = (name: string) => named(name).filter(button => button.getAttribute('disabled') === null);
  return {
    text: () => container.textContent,
    /** What the page says in elements with this role: "alert" for errors, "status" for notices. */
    said: (role: string) => ['p', 'div', 'span'].flatMap(tag => byTag(container, tag)).filter(node => node.getAttribute('role') === role).map(node => node.textContent).join(' | '),
    has: (name: string) => named(name).length > 0,
    canClick: (name: string) => ready(name).length > 0,
    /** Click the one enabled button with this label or accessible name. */
    click(name: string) {
      assert.equal(named(name).length, 1, `one "${name}" button on the page`);
      assert.equal(ready(name).length, 1, `"${name}" can be clicked`);
      press(ready(name)[0]);
    },
    close: () => root.unmount(),
  };
}
/** React keeps a node's handlers on the node; ./dom.ts dispatches no events. */
function press(button: Element) {
  const props = Object.entries(button).find(([key]) => key.startsWith('__reactProps$'))?.[1] as { onClick(): void };
  props.onClick();
}

// ---- Home, after the setup guide ----

const idle = { state: 'idle', phase: 'idle', status: '', tool: null, clearTool() {}, tts: { current: 0 }, mic: { current: 0 } };
/** The tabs open in the workspace Home is shown in. */
let openViews: string[] = [];
const Tabs = () => { openViews = useWorkspace().state.tabs.map(tab => tab.view); return null; };
/** Home as the app mounts it, with what this Mac holds answered at once. */
function home(commands: Record<string, unknown>) {
  const page = createElement(ChatProvider, null, createElement(Tabs), createElement(AutomationOverview, { activity: idle, onVoice() {}, listening: false, voiceState: 'Idle' } as never));
  return show(page, { get_cron_jobs: [], get_tasks: [], mail_list_items: [reply], get_todays_events: [], get_daily_briefing: null, get_conversations: [], current_ai: ai, ...commands });
}
const loaded = (page: ReturnType<typeof show>) => until(() => sent('google_accounts').length > 0 && !page.text().includes('Loading your calendar'), 'Home has read what this Mac holds');

test('Home shows the mail results of a mailbox the setup guide connected, and does not ask for Gmail again', async () => {
  // The guide connects a Mail mailbox only: the Assistant's own Google account was never connected.
  const page = home({ google_accounts: google('not_connected', [box()]), mail_workspace: mailWorkspace([box()]) });
  await until(() => page.text().includes('Reply to Dana about the venue'), 'the reply JARVIS found in that mailbox is on Home');
  assert.ok(page.text().includes('Your day'), 'the side panels are shown as well');
  assert.ok(!page.has('Connect Gmail'), 'Gmail is connected: Home does not ask for it again');
  assert.ok(!page.text().includes('Connect Gmail and JARVIS will find the emails that need a reply'));
  page.close();
});

test('the Overview reply column lists that mailbox\'s replies instead of asking to turn Gmail on', async () => {
  const overview = { get_settings: { values: { home_view: 'overview' } } };
  const guide = home({ ...overview, google_accounts: google('not_connected', [box()]), mail_workspace: mailWorkspace([box()]) });
  await until(() => guide.text().includes('Reply to Dana about the venue'), 'the reply is listed under Needs your reply');
  assert.ok(!guide.text().includes('Turn on Gmail to see the emails that need a reply.'));
  assert.ok(!guide.has('Open Connections'));
  guide.close();

  // Quick setup connected Google without Gmail, then the guide connected the same address as a mailbox:
  // google_accounts leaves the main account's own mailbox out of `others`.
  const both = home({ ...overview, google_accounts: google('connected', []), mail_workspace: mailWorkspace([box({ email: 'me@example.com' })]) });
  await until(() => both.text().includes('Reply to Dana about the venue'), 'the reply is listed, whichever account the mailbox is on');
  assert.ok(!both.text().includes('Turn on Gmail to see the emails that need a reply.'));
  both.close();

  // No mailbox at all and Gmail off on the main account: the column still says where to turn it on.
  const none = home({ ...overview, mail_list_items: [], google_accounts: google('connected', []), mail_workspace: mailWorkspace([]) });
  await until(() => none.text().includes('Turn on Gmail to see the emails that need a reply.'), 'unchanged without a mailbox');
  assert.ok(none.has('Open Connections'));
  none.close();
});

test('with a mailbox connected and no AI chosen, Home asks for the AI, not for Gmail', async () => {
  const page = home({ current_ai: null, google_accounts: google('not_connected', [box()]), mail_workspace: mailWorkspace([box()]) });
  await until(() => page.has('Set up'), 'the card asks for what is missing');
  assert.ok(page.text().includes('Choose an AI so JARVIS can read and sort your mail'));
  assert.ok(!page.has('Connect Gmail'), 'the button that led back into the same guide is gone');
  page.close();
});

test('Home still asks to connect when nothing is connected, and to reconnect when Google refused the main account', async () => {
  const nothing = home({ mail_list_items: [], google_accounts: google('not_connected', []), mail_workspace: mailWorkspace([]) });
  await until(() => nothing.has('Connect Gmail'), 'a first connect is unchanged');
  nothing.close();

  // A mailbox that was disconnected has nothing new to show.
  const dead = home({ mail_list_items: [], google_accounts: google('not_connected', [box({ connected: false })]), mail_workspace: mailWorkspace([box({ connected: false })]) });
  await until(() => dead.has('Connect Gmail'), 'a disconnected mailbox does not count');
  dead.close();

  const refused = home({ google_accounts: google('reconnect', [box()]), mail_workspace: mailWorkspace([box()]) });
  await until(() => refused.has('Reconnect'), 'the dead main account is still one click from repair');
  assert.ok(refused.text().includes('Google no longer accepts this connection.'));
  await loaded(refused);
  refused.close();
});

// What Home says when there is nothing to list, in Focus and in Overview.
const NOTHING = /Nothing needs you today|No emails need a reply|今天沒有需要你處理的事項|沒有需要回覆的郵件/;
const LOCALES = ['en', 'zh-HK'] as const;
/** Home with one mailbox from the Mail page, nothing to list, and this much of its mail sorted. */
function quietHome(view: 'focus' | 'overview', locale: string, triage: Partial<MailTriageStatus>, over: Partial<MailAccount> = {}) {
  const mailbox = box({ last_synced: '2026-12-24 08:00:00', ...over });
  const workspace = mailWorkspace([mailbox]);
  return home({
    get_settings: { values: { ui_locale: locale, home_view: view } }, mail_list_items: [], google_accounts: google('not_connected', [mailbox]),
    mail_workspace: { ...workspace, triage: { ...workspace.triage, attention: 0, open_items: 0, ...triage } },
  });
}

test('Home does not say that nothing needs the user while none of the mail has been sorted', async () => {
  const states: [string, Partial<MailTriageStatus>, Partial<MailAccount>?][] = [
    ['sorting is off', { enabled: false, untriaged: 50 }],
    ['sorting is on and has not run', { enabled: true, untriaged: 50 }],
    ['sorting gave up on all of it', { enabled: true, given_up: 2 }],
    ['the first sync has not finished', { enabled: true }, { last_synced: null, message_count: 0 }],
  ];
  try {
    for (const [state, triage, over] of states) for (const locale of LOCALES) for (const view of ['focus', 'overview'] as const) {
      const page = quietHome(view, locale, triage, over);
      await until(() => page.text().includes(locale === 'en' ? 'Your mail has not been sorted yet' : '你的郵件尚未整理'), `${state}, ${view}, ${locale}: Home says so`);
      assert.doesNotMatch(page.text(), NOTHING, `${state}, ${view}, ${locale}`);
      assert.ok(page.canClick(locale === 'en' ? 'See all mail' : '查看所有郵件'), `${state}, ${view}, ${locale}: with the way to Mail`);
      page.close();
    }
  } finally { void setUiLocale('en'); }
});

test('with only part of the mail sorted, Home says that some of it is not', async () => {
  try {
    for (const locale of LOCALES) for (const view of ['focus', 'overview'] as const) {
      const page = quietHome(view, locale, { untriaged: 3, categories: [['work', 40]] });
      await until(() => page.text().includes(locale === 'en' ? 'Some of your mail has not been sorted yet' : '部分郵件尚未整理'), `${view}, ${locale}`);
      assert.doesNotMatch(page.text(), NOTHING, `${view}, ${locale}`);
      page.close();
    }
  } finally { void setUiLocale('en'); }
});

test('with all of the mail sorted and nothing in it for the user, Home still says so', async () => {
  const said = { focus: { en: 'Nothing needs you today', 'zh-HK': '今天沒有需要你處理的事項' }, overview: { en: 'No emails need a reply.', 'zh-HK': '沒有需要回覆的郵件。' } };
  try {
    for (const locale of LOCALES) for (const view of ['focus', 'overview'] as const) {
      const page = quietHome(view, locale, { categories: [['work', 10], ['promotions', 2]] });
      // Home draws the calendar and the mail it read together: before that the sentence proves nothing.
      await until(() => page.text().includes(said[view][locale]) && !/Loading your calendar|正在載入日曆/.test(page.text()), `${view}, ${locale}`);
      assert.doesNotMatch(page.text(), /not been sorted yet|尚未整理/, `${view}, ${locale}`);
      page.close();
    }
    // A mailbox with no mail in it has nothing to sort.
    const empty = quietHome('focus', 'en', {}, { message_count: 0 });
    await until(() => empty.text().includes('Nothing needs you today') && !empty.text().includes('Loading your calendar'), 'an empty mailbox');
    assert.doesNotMatch(empty.text(), /not been sorted yet/);
    empty.close();
  } finally { void setUiLocale('en'); }
});

test('See all mail opens Mail from both views while the mail is not sorted', async () => {
  for (const view of ['focus', 'overview'] as const) {
    openViews = [];
    const page = quietHome(view, 'en', { enabled: false, untriaged: 50 });
    await until(() => page.text().includes('Your mail has not been sorted yet'), `${view}: the sentence is on screen`);
    assert.ok(!openViews.includes('email'), 'Mail is not open yet');
    page.click('See all mail');
    await until(() => openViews.includes('email'), `${view}: Mail is opened`);
    page.close();
  }
});

// ---- The mail setup guide, step 2: Gmail ----

const setupStatus = { mail: { scope: 'mail', state: 'ready', provider: null, model: null, checkedAt: null, errorCode: null, credentialAvailable: true, consent: null }, gmail: { connectedAccounts: 0, totalAccounts: 0, messageCount: 0 } };
// What the guide said for every failure: the AI test's line.
const AI_TEST_LINE = 'Check the selected model, credentials, balance and connection';
// The one sentence the backend has for a mailbox sign-in that was refused, abandoned or cancelled.
const NOT_FINISHED = 'Google 登入未完成或已取消，請重試。';

/** The guide on its Gmail step, with these mailboxes already in Mail. */
async function gmailStep(accounts: MailAccount[] = []) {
  const page = show(createElement(OnboardingWizard, { onComplete() {} }), { mail_workspace: mailWorkspace(accounts), get_setup_status: setupStatus });
  await until(() => page.canClick('Continue'), 'the guide has read the saved settings');
  page.click('Continue');
  await until(() => page.has('Connect Gmail and sync first batch'), 'step 2 is on screen');
  return page;
}

test('the mail guide says why Gmail did not connect, not the line about the AI model, credentials and balance', async () => {
  const page = await gmailStep();
  page.click('Connect Gmail and sync first batch');
  await until(() => sent('mail_connect_account').length === 1, 'the sign-in starts');
  sent('mail_connect_account')[0].reject(NOT_FINISHED);
  await until(() => page.said('alert').includes('Gmail was not connected.'), 'a Gmail failure is said as one');
  assert.ok(page.said('alert').includes(`Reason: ${NOT_FINISHED}`), "with the backend's own reason");
  assert.ok(!page.text().includes(AI_TEST_LINE));
  page.close();
});

test('Cancel Gmail sign-in in the mail guide ends in a notice, not an error', async () => {
  const page = await gmailStep();
  page.click('Connect Gmail and sync first batch');
  await until(() => page.has('Cancel Gmail sign-in'), 'the wait can be cancelled');
  page.click('Cancel Gmail sign-in');
  await until(() => sent('mail_cancel_connect').length === 1, 'Cancel stops the wait');
  // The backend answers a cancel with the same sentence as any unfinished sign-in.
  sent('mail_connect_account')[0].reject(NOT_FINISHED);
  await until(() => page.said('status').includes('Gmail sign-in cancelled.'), 'the cancel is said plainly');
  assert.equal(page.said('alert'), '', 'nothing failed');
  assert.ok(!page.text().includes(AI_TEST_LINE));
  assert.ok(page.canClick('Connect Gmail and sync first batch'), 'and the sign-in can be started again');
  page.close();
});

test('a first sync that fails after Gmail connected says so, and Sync selected mailbox can retry it', async () => {
  const page = await gmailStep();
  assert.ok(!page.canClick('Sync selected mailbox'), 'no mailbox to sync yet');
  page.click('Connect Gmail and sync first batch');
  await until(() => sent('mail_connect_account').length === 1, 'the sign-in starts');
  const connected = box({ id: 'box-9', email: 'new@example.com', message_count: 0 });
  answers.mail_workspace = mailWorkspace([connected]);
  sent('mail_connect_account')[0].resolve(connected);
  await until(() => sent('mail_sync_account').length === 1, 'the first sync starts');
  sent('mail_sync_account')[0].reject('The network connection was lost.');
  await until(() => page.said('alert').includes('Gmail is connected, but its first sync did not finish.'), 'the failure is the sync, and Gmail is connected');
  assert.ok(page.said('alert').includes('Reason: The network connection was lost.'));
  assert.ok(!page.text().includes(AI_TEST_LINE) && !page.said('alert').includes('Gmail was not connected'));
  // The guide lists the mailbox it just connected, so the retry is a sync, not another Google sign-in.
  await until(() => page.canClick('Sync selected mailbox'), 'the new mailbox can be synced from the guide');
  page.click('Sync selected mailbox');
  await until(() => sent('mail_sync_account').length === 2, 'the retry starts');
  assert.deepEqual(sent('mail_sync_account')[1].args, { accountId: 'box-9', older: false });
  sent('mail_sync_account')[1].reject('The network connection was lost.');
  await until(() => page.said('alert').includes('The selected mailbox was not synced.'), 'a failed retry is a sync failure too');
  assert.ok(page.said('alert').includes('Reason: The network connection was lost.') && !page.text().includes(AI_TEST_LINE));
  page.close();
});

test('a second mailbox without Pro gets the upgrade line in the mail guide', async () => {
  const page = await gmailStep([box()]);
  page.click('Connect Gmail and sync first batch');
  await until(() => sent('mail_connect_account').length === 1, 'the sign-in starts');
  sent('mail_connect_account')[0].reject('pro_required');
  await until(() => page.said('alert').includes('Additional Google mailboxes are part of JARVIS Pro'), 'the plan is the reason, and it is said');
  assert.ok(!page.text().includes(AI_TEST_LINE) && !page.said('alert').includes('pro_required'));
  page.close();
});

// ---- Quick setup, step 2: Google Calendar ----

/** Quick setup on its Google step, with a sign-in waiting for the browser. */
async function signingIn() {
  const page = show(createElement(QuickSetup, { onDone() {}, onMailSetup() {} }), { google_accounts: google('not_connected'), current_ai: ai });
  await until(() => page.canClick('Continue'), 'step 1 has read the AI in use');
  page.click('Continue');
  await until(() => page.canClick('Connect Google'), 'step 2 is on screen');
  page.click('Connect Google');
  await until(() => sent('google_connect').length === 1, 'the sign-in starts');
  assert.deepEqual(sent('google_connect')[0].args, { force: false });
  return page;
}

test('Cancel on the Quick setup Google step is a notice, not a red error', async () => {
  const page = await signingIn();
  await until(() => page.has('Cancel'), 'the wait can be cancelled');
  page.click('Cancel');
  await until(() => sent('google_cancel_connect').length === 1, 'Cancel stops the wait');
  sent('google_connect')[0].reject('Google sign-in cancelled');
  await until(() => page.said('status').includes('Google sign-in cancelled.'), 'the cancel is said as a notice');
  assert.equal(page.said('alert'), '', 'the user cancelled on purpose: nothing failed');
  assert.ok(page.canClick('Connect Google') && page.canClick('Skip for now'), 'the step can be tried again or skipped');
  // Trying again clears the notice, and a real failure after that is an error.
  page.click('Connect Google');
  await until(() => sent('google_connect').length === 2 && page.said('status') === '', 'the second sign-in starts, without the old notice');
  sent('google_connect')[1].reject('Google sign-in did not finish. Please try again.');
  await until(() => page.said('alert').includes('Google sign-in did not finish. Please try again.'), 'a failure is still an error');
  assert.equal(page.said('status'), '');
  page.close();
});

test('a Google sign-in that fails on Quick setup is worded for the user, not shown as the backend sent it', async () => {
  const denied = await signingIn();
  sent('google_connect')[0].reject('Google OAuth denied: access_denied');
  await until(() => denied.said('alert').includes('Google did not allow the sign-in, so nothing was connected.'), 'declining on Google\'s page is explained');
  assert.ok(!denied.said('alert').includes('Google OAuth denied'), 'not the raw sentence');
  assert.equal(denied.said('status'), '');
  denied.close();

  const late = await signingIn();
  sent('google_connect')[0].reject('OAuth timeout: no response within 10 minutes. Please try again.');
  await until(() => late.said('alert').includes('The Google sign-in was not finished within 10 minutes'), 'a sign-in left too long is explained');
  assert.ok(!late.said('alert').includes('OAuth timeout'));
  late.close();

  // Another account chosen on a reconnect keeps its own explanation.
  const other = await signingIn();
  sent('google_connect')[0].reject('Another Google account was chosen');
  await until(() => other.said('alert').includes('Another Google account was chosen, so the connection was not restored'), 'unchanged');
  other.close();
});

// ---- The Calendar page, where Quick setup lands ----

/** The Calendar page on its own tab, in front: where "Open my calendar" lands. */
function CalendarTab() {
  const { open, ready, state } = useWorkspace();
  useEffect(() => { if (ready) open('calendar'); }, [ready]);
  const tab = state.tabs.find(tab => tab.view === 'calendar');
  return tab ? createElement(WorkspaceTabScope, { id: tab.id }, createElement(CalendarPage)) : null;
}
const nothingSaved = { get_events: [], mail_list_items: [], get_tasks: [] };
const calendar = (commands: Record<string, unknown>) => show(createElement(CalendarTab), { ...nothingSaved, ...commands });
const today = dayKey(new Date());
// What the Today panel states about a calendar it holds nothing for.
const EMPTY_FACTS = ['0 events', 'No events today.', 'Nothing else scheduled today.'];
const pause = () => new Promise(resolve => setTimeout(resolve, 50));

test('the Calendar page says Google Calendar is not connected and offers to connect it, instead of "No events today."', async () => {
  const page = calendar({ google_accounts: google('not_connected') });
  await until(() => page.canClick('Connect Google'), 'the page offers the sign-in Quick setup offers');
  assert.ok(page.text().includes('Google Calendar is not connected'));
  for (const fact of EMPTY_FACTS) assert.ok(!page.text().includes(fact), `nothing is known about the calendar: ${fact}`);
  assert.ok(page.has('Sync calendar') && !page.canClick('Sync calendar'), 'there is nothing to sync from');
  assert.equal(sent('sync_calendar').length, 0, 'and Google is not asked');

  // Cancel is the user's own choice: a notice, not an error.
  page.click('Connect Google');
  await until(() => sent('google_connect').length === 1 && page.has('Cancel'), 'the sign-in starts and can be cancelled');
  assert.deepEqual(sent('google_connect')[0].args, { force: false });
  page.click('Cancel');
  await until(() => sent('google_cancel_connect').length === 1, 'Cancel stops the wait');
  sent('google_connect')[0].reject('Google sign-in cancelled');
  await until(() => page.said('status').includes('Google sign-in cancelled.'), 'said as a notice');
  assert.equal(page.said('alert'), '');

  // A sign-in Google refused is explained in the interface language.
  await until(() => page.canClick('Connect Google'), 'the sign-in can be started again');
  page.click('Connect Google');
  await until(() => sent('google_connect').length === 2, 'a second sign-in starts');
  sent('google_connect')[1].reject('Google OAuth denied: access_denied');
  await until(() => page.said('alert').includes('Google did not allow the sign-in, so nothing was connected.'), 'the refusal is explained');
  assert.ok(!page.text().includes('Google OAuth denied'));
  page.close();
});

test('with Google connected but Calendar not allowed, the Calendar page says so and offers Allow Calendar', async () => {
  const connected = google('connected');
  const page = calendar({ google_accounts: { ...connected, main: { ...connected.main, calendar: false } } });
  await until(() => page.canClick('Allow Calendar'), 'the page offers to allow Calendar');
  assert.ok(page.text().includes('Calendar access was not allowed, so JARVIS cannot see your calendar.'));
  for (const fact of EMPTY_FACTS) assert.ok(!page.text().includes(fact), fact);
  assert.equal(sent('sync_calendar').length, 0);
  page.click('Allow Calendar');
  await until(() => sent('google_connect').length === 1, 'the same sign-in, which asks for Calendar again');
  assert.deepEqual(sent('google_connect')[0].args, { force: false });
  page.close();
});

test('the not-connected Calendar page is in written Chinese when the interface is', async () => {
  const page = calendar({ google_accounts: google('not_connected'), get_settings: { values: { ui_locale: 'zh-HK' } } });
  try {
    await until(() => page.canClick('連接 Google'), 'the connect action, in Chinese');
    assert.ok(page.text().includes('尚未連接 Google 日曆，因此 JARVIS 沒有活動可在此顯示。'));
    assert.doesNotMatch(page.text(), /Google Calendar is not connected|No events today|今天沒有活動/);
    page.click('連接 Google');
    await until(() => sent('google_connect').length === 1, 'the sign-in starts');
    sent('google_connect')[0].reject('Google OAuth denied: access_denied');
    await until(() => page.said('alert').includes('Google 未允許此次登入，因此沒有連接任何帳戶。'), 'a refused sign-in is explained in Chinese');
    assert.doesNotMatch(page.said('alert'), /Google OAuth denied|Google did not allow/);
  } finally {
    // The interface language is kept outside the page: the tests after this one are in English again.
    void setUiLocale('en');
    page.close();
  }
});

test('choosing another Google account on the Calendar page is explained in the interface language, naming the account', async () => {
  const page = calendar({ google_accounts: withoutCalendar(), get_settings: { values: { ui_locale: 'zh-HK' } } });
  try {
    await until(() => page.canClick('允許日曆'), 'the sign-in, in Chinese');
    page.click('允許日曆');
    await until(() => sent('google_connect').length === 1, 'the sign-in starts');
    sent('google_connect')[0].reject('Another Google account was chosen');
    await until(() => page.said('alert').includes('所選的並非 me@example.com，因此未有重新連接'), 'which account to choose, in Chinese');
    assert.doesNotMatch(page.said('alert'), /Another Google account|Google 登入出現問題/);
  } finally {
    void setUiLocale('en');
    page.close();
  }
});

test('connecting Google on the Calendar page fetches the days on screen, and only then states what the calendar holds', async () => {
  const page = calendar({ google_accounts: google('not_connected') });
  await until(() => page.canClick('Connect Google'), 'not connected');
  page.click('Connect Google');
  await until(() => sent('google_connect').length === 1, 'the sign-in starts');
  answers.google_accounts = google('connected');
  sent('google_connect')[0].resolve('Connected to Google');
  await until(() => sent('sync_calendar').length === 1, 'the days on screen are fetched without Sync calendar being pressed');
  const { dateFrom, dateTo } = sent('sync_calendar')[0].args as { dateFrom: string; dateTo: string };
  assert.ok(dateFrom <= today && today <= dateTo && dateFrom < dateTo, 'the whole week on screen, not only the days from now on');
  // Until Google answers, the empty saved copy is not stated as the calendar.
  await until(() => page.text().includes('Syncing your calendar with Google…'), 'the page says it is fetching');
  for (const fact of EMPTY_FACTS) assert.ok(!page.text().includes(fact), fact);
  assert.ok(!page.has('Connect Google') && !page.canClick('Sync calendar'), 'connected, and one fetch at a time');
  sent('sync_calendar')[0].resolve('Synced 0 events');
  await until(() => page.text().includes('No events today.'), 'what Google answered is stated');
  assert.ok(page.text().includes('Synced with Google at'), 'with when it was fetched');
  assert.ok(!page.text().includes('Calendar synced.'), "the page's own fetch is quiet");
  page.close();
});

test('Google connected elsewhere while the Calendar page is open: back in front, the page fetches and stops asking to connect', async () => {
  const page = calendar({ google_accounts: google('not_connected') });
  await until(() => page.canClick('Connect Google'), 'not connected');
  // Settings connected the account; the sign-in brings the window back to the front.
  answers.google_accounts = google('connected');
  window.dispatchEvent(new Event('focus'));
  await until(() => sent('sync_calendar').length === 1, 'the page reads the account again and fetches');
  sent('sync_calendar')[0].resolve('Synced 0 events');
  await until(() => !page.has('Connect Google') && page.text().includes('No events today.'), 'and states what Google answered');
  page.close();
});

test('a Calendar page that is not in front does not ask Google for events', async () => {
  const page = show(createElement(CalendarPage), { ...nothingSaved, google_accounts: google('connected') });
  await until(() => sent('google_accounts').length > 0, 'the account is read');
  await pause();
  assert.equal(sent('sync_calendar').length, 0);
  page.close();
});

test("a Mail mailbox's calendar is a calendar to show, and New event asks for Google Calendar itself", async () => {
  const page = calendar({ google_accounts: google('not_connected', [box()]), sync_calendar: 'Synced 0 events' });
  await until(() => sent('sync_calendar').length === 1 && page.text().includes('No events today.'), "the mailbox's calendar is fetched and stated");
  assert.ok(!page.has('Connect Google'), 'the calendar has a source');
  // The mailbox's calendar is read-only: an event is created on the main account.
  page.click('New event');
  await until(() => page.canClick('Connect Google'), 'the form that could only fail is not offered');
  assert.ok(page.text().includes('Creating an event needs Google Calendar.'));
  assert.ok(!page.has('Create personal event'));
  page.close();
});

/** Google connected with the Calendar box left unticked; `mailbox_calendar`: that account's own Mail mailbox supplies its calendar. */
const withoutCalendar = (others: MailAccount[] = [], mailbox_calendar = false) => {
  const connected = google('connected', others);
  return { ...connected, main: { ...connected.main, calendar: false, mailbox_calendar } };
};

test("with Calendar not allowed for the main account, a sync of the other account's calendar is complete", async () => {
  // The backend no longer lists the main account's missing permission as a problem (commands/calendar.rs, sync_main).
  const page = calendar({ google_accounts: withoutCalendar([box()]), sync_calendar: 'Synced 0 events' });
  await until(() => page.text().includes('Synced with Google at'), 'the fetch is stated with its time');
  assert.ok(!page.text().includes('JARVIS could not get everything'));
  page.click('Sync calendar');
  await until(() => page.said('status').includes('Calendar synced.'), 'and Sync calendar ends in synced');
  page.close();
});

test("a calendar read through the main account's own mailbox can be synced, and the page does not say it cannot see it", async () => {
  const page = calendar({ google_accounts: withoutCalendar([], true), sync_calendar: 'Synced 0 events' });
  await until(() => sent('sync_calendar').length === 1 && page.text().includes('Synced with Google at'), 'the days on screen are fetched');
  assert.ok(page.canClick('Sync calendar'), 'Sync calendar can be pressed');
  const CANNOT_SEE = 'so JARVIS cannot see your calendar';
  assert.ok(!page.text().includes(CANNOT_SEE) && !page.has('Allow Calendar'), 'the events are on screen');
  assert.ok(page.text().includes('No events today.'), 'Today states what the calendar holds');
  // That mailbox is read-only: a new event still needs the permission, and that is what is said.
  page.click('New event');
  await until(() => page.canClick('Allow Calendar'), 'the permission is asked for');
  assert.ok(!page.text().includes(CANNOT_SEE), 'still not true');
  assert.ok(page.text().includes('Creating an event needs Calendar access.'));
  page.close();

  // When that mailbox could not sync, the page says so as for any other account.
  const failed = calendar({ google_accounts: withoutCalendar([], true), sync_calendar: 'Synced 0 events (me@example.com: offline)' });
  await until(() => failed.said('status').includes('JARVIS could not get everything from Google Calendar just now'), 'said, with what to do');
  failed.close();
});

test('when its own fetch fails the Calendar page says the saved copy may be incomplete, and offers Reconnect when Google refused the account', async () => {
  const page = calendar({ google_accounts: google('connected') });
  await until(() => sent('sync_calendar').length === 1, 'the days on screen are fetched');
  sent('sync_calendar')[0].reject('error sending request');
  await until(() => page.said('status').includes('JARVIS could not get everything from Google Calendar just now'), 'said calmly, with what to do');
  assert.ok(page.said('status').includes('Choose Sync calendar to try again.'));
  assert.equal(page.said('alert'), '', 'not a red error: nothing the user did failed');
  assert.ok(!page.text().includes('error sending request'));
  await pause();
  assert.equal(sent('sync_calendar').length, 1, 'and it is not tried again at once');
  // Sync calendar is the retry.
  page.click('Sync calendar');
  await until(() => sent('sync_calendar').length === 2, 'the retry');
  sent('sync_calendar')[1].resolve('Synced 0 events');
  await until(() => page.text().includes('Calendar synced.') && !page.text().includes('JARVIS could not get everything'), 'a fetch that worked takes the line away');
  // On other days Google cannot be reached: "Calendar synced." does not stay on screen to contradict that.
  page.click('Next week');
  await until(() => sent('sync_calendar').length === 3, 'the days now on screen are fetched');
  sent('sync_calendar')[2].reject('error sending request');
  await until(() => page.said('status').includes('JARVIS could not get everything') && !page.text().includes('Calendar synced.'), 'the earlier notice gives way');
  page.close();

  const refused = calendar({ google_accounts: google('reconnect') });
  await until(() => sent('sync_calendar').length === 1, 'the days on screen are fetched');
  sent('sync_calendar')[0].reject(GOOGLE_REVOKED);
  await until(() => refused.has('Reconnect'), 'Reconnect is offered without Sync calendar being pressed');
  assert.ok(refused.text().includes('Google no longer accepts this connection. Reconnect to sync your calendar.'));
  refused.close();
});

test('a fetch that left an account out is not stated as synced', async () => {
  // What the backend answers while a mail operation holds the other accounts' calendars back.
  const held = 'Synced 0 events (其他帳戶的日曆會在郵件操作完成後同步。)';
  const page = calendar({ google_accounts: google('not_connected', [box()]), sync_calendar: held });
  await until(() => page.said('status').includes('JARVIS could not get everything from Google Calendar just now'), 'said, with what to do');
  assert.ok(!page.text().includes('Synced with Google at'));
  await pause();
  assert.equal(sent('sync_calendar').length, 1, 'and it is not tried again at once');
  page.click('Sync calendar');
  await until(() => sent('sync_calendar').length === 2, 'Sync calendar tries again');
  await pause();
  assert.ok(!page.text().includes('Calendar synced.') && !page.text().includes('Synced with Google at'), 'a partial fetch is not called synced');
  page.close();

  // The same answer with no other account connected: no calendar was left out.
  const alone = calendar({ google_accounts: google('connected'), sync_calendar: held });
  await until(() => alone.text().includes('Synced with Google at'), 'the one calendar there is was fetched');
  assert.ok(!alone.text().includes('JARVIS could not get everything'));
  alone.close();

  // A mailbox connected on the Mail page while the fetch was running: its calendar was left out.
  const joined = calendar({ google_accounts: google('connected') });
  await until(() => sent('sync_calendar').length === 1, 'the days on screen are fetched');
  const reads = sent('google_accounts').length;
  answers.google_accounts = google('connected', [box()]);
  window.dispatchEvent(new Event('focus'));
  await until(() => sent('google_accounts').length > reads, 'the accounts are read again');
  await pause();
  sent('sync_calendar')[0].resolve(held);
  await until(() => joined.said('status').includes('JARVIS could not get everything from Google Calendar just now'), 'said for the account that joined');
  assert.ok(!joined.text().includes('Synced with Google at'));
  joined.close();
});

test('the sync summary the Calendar page reads still ends with the accounts that did not sync, in brackets', () => {
  const rust = readFileSync(new URL('../src-tauri/src/commands/calendar.rs', import.meta.url), 'utf8');
  assert.ok(rust.includes('let mut summary = format!("Synced {} events", main + others);'));
  assert.ok(rust.includes('summary.push_str(&format!(" ({})", problems.join(" ")));'));
});

test('what is due today stays on the Calendar page without Google Calendar, and while the first sync runs', async () => {
  const task = (over: Partial<Task>): Task => ({ id: 1, title: 'Renew the domain', description: null, deadline: today, priority: 0, status: 'pending', source: 'manual', created_at: null, ...over });
  const due = {
    get_tasks: [task({}), task({ id: 2, title: 'Send the invoice', deadline: dayKey(new Date(Date.now() - 2 * 86_400_000)) }), task({ id: 3, title: 'Next year', deadline: '2099-01-01' })],
    mail_list_items: [{ ...reply, due_date: today, due_time: '17:00' }],
  };
  const page = calendar({ ...due, google_accounts: google('not_connected') });
  await until(() => page.text().includes('Renew the domain'), 'a task due today is on the page');
  assert.ok(page.canClick('Connect Google') && page.text().includes('Google Calendar is not connected'), 'under the notice, not in place of it');
  assert.ok(page.text().includes('Task · Due today') && page.text().includes('Send the invoiceTask · Overdue 2 days'));
  assert.ok(!page.text().includes('Next year'), 'only what is due');
  for (const fact of EMPTY_FACTS) assert.ok(!page.text().includes(fact), fact);
  // A mail follow-up opens from here as it does from Today.
  page.click('Reply to Dana about the venueEmail · Due by 17:00');
  await until(() => page.text().includes('From your email'), 'the follow-up opens');
  page.click('Back to today');
  await until(() => page.text().includes('Renew the domain'), 'and the list is back');
  page.close();

  const syncing = calendar({ ...due, google_accounts: google('connected') });
  // The notice can be on screen a moment before the fetch is sent: on a busy machine React draws first and runs the effect after.
  await until(() => sent('sync_calendar').length === 1, 'the first fetch starts when the page opens');
  await until(() => syncing.text().includes('Syncing your calendar with Google…'), 'the first sync runs');
  assert.ok(syncing.text().includes('Renew the domain') && syncing.text().includes('Reply to Dana about the venue'), 'what is due does not wait for it');
  sent('sync_calendar')[0].resolve('Synced 0 events');
  await until(() => syncing.text().includes('No events today.'), 'then Today itself');
  assert.equal(syncing.text().split('Renew the domain').length, 2, 'which lists it once');
  syncing.click('Reply to Dana about the venueEmail · Due by 17:00');
  await until(() => syncing.text().includes('From your email'), 'and opens a follow-up the same way');
  syncing.close();
});

// Last: useTauriCommand keeps answers for 30 seconds across pages, so only this test puts an event on screen.
test('landing on the Calendar page with Google connected, the page fetches the week by itself and draws it when the fetch ends', async () => {
  const page = calendar({ google_accounts: google('connected') });
  await until(() => sent('sync_calendar').length === 1, 'the first fetch starts when the page opens');
  await until(() => page.text().includes('Syncing your calendar with Google…'), 'and the page says so');
  for (const fact of EMPTY_FACTS) assert.ok(!page.text().includes(fact), fact);

  const now = new Date();
  const standup: CalendarEventView = {
    id: 7, google_id: 'g-7', summary: 'Standup with Dana', description: null, location: null, attendees: '', status: 'confirmed', account: null,
    start_time: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0).toISOString(), end_time: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 30).toISOString(),
  };
  answers.get_events = [standup];
  sent('sync_calendar')[0].resolve('Synced 1 events');
  await until(() => page.text().includes('Standup with Dana'), 'the page draws what the fetch saved');
  assert.ok(page.text().includes('1 event') && page.text().includes('Synced with Google at'));
  // Back in front a moment later: the account is read again, the same days are not fetched again.
  const reads = sent('google_accounts').length;
  window.dispatchEvent(new Event('focus'));
  await until(() => sent('google_accounts').length > reads, 'the account is read again');
  await pause();
  assert.equal(sent('sync_calendar').length, 1);
  page.close();
});
