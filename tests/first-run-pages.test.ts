import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { byTag, document, Element } from './dom.ts';
import './tsx.ts';
import { createElement, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { MailAccount, MailItem } from '../src/lib/mail.ts';

// The pages a new user meets during and right after setup, rendered for real:
// Home after the setup guide connected a mailbox, the guide's Gmail step and
// Quick setup's Google step. The Tauri bridge is replaced as in
// ./google-reconnect-ui.test.ts: a command listed in `answers` is answered at
// once, any other waits until the test answers it.
interface Call { command: string; args: Record<string, unknown>; resolve(value: unknown): void; reject(error: unknown): void }
const calls: Call[] = [];
let answers: Record<string, unknown> = {};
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
  addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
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

const { UiLocaleProvider } = await import('../src/i18n/index.tsx');
const { SettingsProvider } = await import('../src/settings/SettingsContext.tsx');
const { WorkspaceProvider } = await import('../src/workspace/WorkspaceContext.tsx');
const { ChatProvider } = await import('../src/hooks/ChatContext.tsx');
const { default: AutomationOverview } = await import('../src/workspace/AutomationOverview.tsx');
const { default: OnboardingWizard } = await import('../src/pages/OnboardingWizard.tsx');
const { default: QuickSetup } = await import('../src/pages/QuickSetup.tsx');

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
/** Home as the app mounts it, with what this Mac holds answered at once. */
function home(commands: Record<string, unknown>) {
  const page = createElement(ChatProvider, null, createElement(AutomationOverview, { activity: idle, onVoice() {}, listening: false, voiceState: 'Idle' } as never));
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
