import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { byTag, document, Element } from './dom.ts';
import './tsx.ts';
import { createElement, useEffect, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { GOOGLE_REVOKED } from '../src/lib/google-reconnect.ts';
import type { MailAccount } from '../src/lib/mail.ts';

// The pages and controls themselves, rendered for real: the Reconnect button
// is on the page where the page says a Google connection died, one click on
// it starts the sign-in for that account, and what follows happens without a
// second click. The Tauri bridge is replaced: a command listed in `answers`
// is answered at once, any other waits until the test answers it.
interface Call { command: string; args: Record<string, unknown>; resolve(value: unknown): void; reject(error: unknown): void }
const calls: Call[] = [];
let answers: Record<string, unknown> = {};
Object.assign(globalThis, {
  __TAURI_INTERNALS__: {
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
const createPlain = document.createElement.bind(document);
document.createElement = (tag: string) => Object.assign(createPlain(tag), { style: { setProperty() {} }, scrollTo() {} });

const { UiLocaleProvider } = await import('../src/i18n/index.tsx');
const { SettingsProvider } = await import('../src/settings/SettingsContext.tsx');
const { WorkspaceProvider, useWorkspace } = await import('../src/workspace/WorkspaceContext.tsx');
const { default: ReconnectGoogle } = await import('../src/components/ReconnectGoogle.tsx');
const { default: HomeSetupCard } = await import('../src/workspace/home/HomeSetupCard.tsx');
const { default: OtherGoogleAccounts } = await import('../src/components/OtherGoogleAccounts.tsx');
const { default: ConnectionsPage } = await import('../src/workspace/ConnectionsPage.tsx');
const { default: CalendarPage } = await import('../src/pages/CalendarPage.tsx');
const { default: EmailPage } = await import('../src/pages/EmailPage.tsx');

/** Wait until `check` holds: a fixed pause is not enough for React on a busy machine. */
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 500 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), what);
}
const sent = (command: string) => calls.filter(call => call.command === command);
const sentArgs = (command: string) => sent(command).map(call => call.args);

const box = (over: Partial<MailAccount> = {}): MailAccount => ({ id: 'box-1', email: 'work@example.com', connected: false, last_synced: null, next_page_token: null, message_count: 12, calendar: false, ...over });
const main = (state: string) => ({ main: { state, name: 'Alex', email: 'me@example.com', gmail: true, calendar: true }, others: [] });
const mailWorkspace = (accounts: MailAccount[]) => ({
  accounts, groups: [],
  settings: { processing_mode: 'local', local_model: '', bedrock_model: '', openai_model: '' },
  triage: { enabled: false, openai_key: false, chosen_ai: null, untriaged: 0, attention: 0, open_items: 0, categories: [] },
});

// A page left on screen keeps its timers, and the test process, alive.
const open: { unmount(): void }[] = [];
afterEach(() => { for (const root of open.splice(0)) root.unmount(); });

/** A page on screen, in English, inside the providers the app gives it. */
function show(node: ReactNode, commands: Record<string, unknown>) {
  calls.length = 0;
  answers = { get_settings: { values: {} }, ...commands };
  const container = document.createElement('div');
  const root = createRoot(container as unknown as HTMLElement);
  open.push(root);
  flushSync(() => root.render(createElement(UiLocaleProvider, null, createElement(SettingsProvider, null, createElement(WorkspaceProvider, null, node)))));
  // By label, or by accessible name where the page gives one.
  const named = (name: string) => byTag(container, 'button').filter(button => (button.getAttribute('aria-label') ?? button.textContent) === name);
  const ready = (name: string) => named(name).filter(button => button.getAttribute('disabled') === null);
  return {
    text: () => container.textContent,
    count: (name: string) => named(name).length,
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

test('Reconnect signs the main account in again without switching, then tells its page', async () => {
  let done = 0;
  const page = show(createElement(ReconnectGoogle, { onDone: () => { done += 1; } }), { google_accounts: main('reconnect') });
  page.click('Reconnect');
  await until(() => sent('google_connect').length === 1, 'one click starts the sign-in');
  assert.deepEqual(sentArgs('google_connect'), [{ force: false }], 'a reconnect, never a switch');
  await until(() => page.has('Cancel'), 'the sign-in can be cancelled while it waits');

  answers.google_accounts = main('connected');
  sent('google_connect')[0].resolve('Connected to Google');
  await until(() => done === 1, 'the page is told once the account is back');
  page.close();
});

test('a sign-in that did not bring the account back does not tell the page it did', async () => {
  let done = 0;
  const page = show(createElement(ReconnectGoogle, { onDone: () => { done += 1; } }), { google_accounts: main('reconnect') });
  page.click('Reconnect');
  await until(() => sent('google_connect').length === 1, 'the sign-in starts');
  await until(() => page.has('Cancel'), 'the sign-in can be cancelled while it waits');
  page.click('Cancel');
  await until(() => sent('google_cancel_connect').length === 1, 'Cancel stops the wait');
  sent('google_connect')[0].reject('Google sign-in cancelled');
  await until(() => page.text().includes('Google sign-in cancelled.'), 'a cancelled sign-in is a notice');
  await until(() => page.has('Reconnect'), 'and Reconnect is offered again');
  assert.equal(done, 0);
  assert.ok(!page.text().includes('That did not work'));
  page.close();
});

test('Home offers Reconnect only when Google refused the connection', () => {
  const card = (reconnect: boolean) => show(createElement(HomeSetupCard, { state: 'needs-google', aiReady: true, reconnect, onReconnected() {} }), { google_accounts: main('reconnect') });
  const refused = card(true);
  assert.ok(refused.has('Reconnect'), 'one click on Home, not a trip to Settings');
  assert.ok(refused.text().includes('Google no longer accepts this connection.'));
  assert.ok(!refused.has('Connect Gmail'));
  refused.close();

  const never = card(false);
  assert.ok(never.has('Connect Gmail'), 'a first connect is unchanged');
  assert.ok(!never.has('Reconnect'));
  never.close();

  const noAi = show(createElement(HomeSetupCard, { state: 'needs-ai', aiReady: false, reconnect: true, onReconnected() {} }), {});
  assert.ok(noAi.has('Set up') && !noAi.has('Reconnect'), 'the AI comes first, as before');
  noAi.close();
});

test('Settings reconnects an other account by its id; adding one still names none', async () => {
  const accounts = [box(), box({ id: 'box-2', email: 'side@example.com', connected: true, calendar: true })];
  const page = show(createElement(OtherGoogleAccounts, { accounts, canAdd: true, onChanged: async () => {} }), {});
  page.click('Reconnect');
  await until(() => sent('mail_connect_account').length === 1, 'one click starts the sign-in');
  assert.deepEqual(sentArgs('mail_connect_account'), [{ accountId: 'box-1' }], 'Google opens on this mailbox, not on its chooser');
  sent('mail_connect_account')[0].resolve(box({ connected: true, calendar: true }));
  await until(() => page.text().includes('work@example.com reconnected.'), 'the result is said on the page');
  await until(() => sent('mail_sync_account').length === 1, 'the mailbox catches up without another click');
  assert.deepEqual(sentArgs('mail_sync_account'), [{ accountId: 'box-1', older: false }]);

  page.click('Add another Google account');
  await until(() => sent('mail_connect_account').length === 2, 'the generic connect still works');
  assert.deepEqual(sentArgs('mail_connect_account')[1], { accountId: undefined }, 'no mailbox named: Google shows its chooser');
  page.close();
});

test('Allow calendar on a connected mailbox is not reported as a reconnect', async () => {
  const page = show(createElement(OtherGoogleAccounts, { accounts: [box({ connected: true })], canAdd: true, onChanged: async () => {} }), {});
  page.click('Allow calendar');
  await until(() => sent('mail_connect_account').length === 1, 'the sign-in starts');
  assert.deepEqual(sentArgs('mail_connect_account'), [{ accountId: 'box-1' }]);
  sent('mail_connect_account')[0].resolve(box({ connected: true, calendar: true }));
  await until(() => page.text().includes('Calendar allowed for work@example.com.'), 'it says what happened');
  assert.ok(!page.text().includes('reconnected'), 'the mailbox was never disconnected');
  page.close();

  const unticked = show(createElement(OtherGoogleAccounts, { accounts: [box({ connected: true })], canAdd: true, onChanged: async () => {} }), {});
  unticked.click('Allow calendar');
  await until(() => sent('mail_connect_account').length === 1, 'the sign-in starts');
  sent('mail_connect_account')[0].resolve(box({ connected: true, calendar: false }));
  await until(() => unticked.text().includes('work@example.com still has no calendar access.'), 'the calendar box was left unticked again');
  assert.ok(!unticked.text().includes('reconnected'));
  unticked.close();
});

/** The Connections tab, opened as the user would open it. */
function OpenConnections() {
  const { open, ready } = useWorkspace();
  useEffect(() => { if (ready) open('connections'); }, [open, ready]);
  return createElement(ConnectionsPage);
}

test('the Connections page reconnects the main account and a dead mailbox where it lists them', async () => {
  const page = show(createElement(OpenConnections), { mail_workspace: mailWorkspace([box()]), google_accounts: main('reconnect') });
  await until(() => page.text().includes('Google no longer accepts this connection.'), 'the page says the main account died');
  await until(() => page.has('Reconnect work@example.com'), 'the mailbox row has its own Reconnect');
  page.click('Reconnect');
  await until(() => sent('google_connect').length === 1, 'the main account: one click, on this page');
  assert.deepEqual(sentArgs('google_connect'), [{ force: false }]);

  page.click('Reconnect work@example.com');
  await until(() => sent('mail_connect_account').length === 1, 'the mailbox: one click, on its row');
  assert.deepEqual(sentArgs('mail_connect_account'), [{ accountId: 'box-1' }]);
  page.close();

  const healthy = show(createElement(OpenConnections), { mail_workspace: mailWorkspace([box({ connected: true })]), google_accounts: main('connected') });
  await until(() => healthy.text().includes('Google is connected for Assistant and Calendar.'), 'a working connection is shown as one');
  assert.ok(!healthy.has('Reconnect') && !healthy.has('Reconnect work@example.com'), 'nothing to reconnect');
  healthy.close();
});

test('a status read that was in flight when the mailbox came back does not leave its row stale', async () => {
  // Only the first read of each is answered at once; the test answers the rest.
  const page = show(createElement(OpenConnections), {});
  await until(() => sent('mail_workspace').length === 1 && sent('google_accounts').length === 1, 'the page reads its status');
  sent('mail_workspace')[0].resolve(mailWorkspace([box()]));
  sent('google_accounts')[0].resolve(main('connected'));
  await until(() => page.has('Reconnect work@example.com'), 'the mailbox is listed as disconnected');

  // A refresh starts (the window regained focus, say) and is still waiting...
  page.click('Refresh status');
  await until(() => sent('mail_workspace').length === 2, 'a refresh is in flight');
  // ...when the reconnect finishes and asks the page to read again.
  page.click('Reconnect work@example.com');
  await until(() => sent('mail_connect_account').length === 1, 'the sign-in starts');
  sent('mail_connect_account')[0].resolve(box({ connected: true, calendar: true }));
  await until(() => page.text().includes('work@example.com reconnected.'), 'the reconnect finished');
  // The read in flight answers with what was true before the reconnect.
  sent('mail_workspace')[1].resolve(mailWorkspace([box()]));
  sent('google_accounts')[1].resolve(main('connected'));
  await until(() => sent('mail_workspace').length === 3, 'so the page reads once more');
  sent('mail_workspace')[2].resolve(mailWorkspace([box({ connected: true, calendar: true })]));
  sent('google_accounts')[2].resolve(main('connected'));
  await until(() => !page.has('Reconnect work@example.com'), 'and the row shows the mailbox connected');
  page.close();
});

test('the Calendar page offers Reconnect when a sync reports that Google refused the main account', async () => {
  const quiet = { get_events: [], get_todays_events: [], mail_list_items: [], get_tasks: [], 'plugin:event|listen': 0, google_accounts: main('reconnect') };
  const page = show(createElement(CalendarPage), quiet);
  page.click('Sync calendar');
  await until(() => sent('sync_calendar').length === 1, 'the sync starts');
  // Other accounts synced; the main one is in the summary, not a rejection.
  sent('sync_calendar')[0].resolve(`Synced 3 events. ${GOOGLE_REVOKED}`);
  await until(() => page.has('Reconnect'), 'Reconnect is in the alert that says so');
  assert.ok(page.text().includes('Google no longer accepts this connection. Reconnect to sync your calendar.'));
  page.click('Reconnect');
  await until(() => sent('google_connect').length === 1, 'one click starts the sign-in');
  assert.deepEqual(sentArgs('google_connect'), [{ force: false }]);
  page.close();

  const fine = show(createElement(CalendarPage), quiet);
  fine.click('Sync calendar');
  await until(() => sent('sync_calendar').length === 1, 'the sync starts');
  sent('sync_calendar')[0].resolve('Synced 3 events.');
  await until(() => fine.text().includes('Calendar synced.'), 'an ordinary sync says so');
  assert.ok(!fine.has('Reconnect'));
  fine.close();
});

test('the Mail page reconnects a dead mailbox from its row, then syncs it', async () => {
  const page = show(createElement(EmailPage), { mail_workspace: mailWorkspace([box()]), mail_list_messages: { messages: [], total: 0, has_more: false } });
  await until(() => page.has('Reconnect work@example.com'), 'the disconnected mailbox has Reconnect on its row');
  page.click('Reconnect work@example.com');
  await until(() => sent('mail_connect_account').length === 1, 'one click starts the sign-in');
  assert.deepEqual(sentArgs('mail_connect_account'), [{ accountId: 'box-1' }], 'for this mailbox: Google opens on it, not on its chooser');

  answers.mail_workspace = mailWorkspace([box({ connected: true, calendar: true })]);
  sent('mail_connect_account')[0].resolve(box({ connected: true, calendar: true }));
  await until(() => sent('mail_sync_account').length === 1, 'the mailbox catches up without another click');
  assert.deepEqual(sentArgs('mail_sync_account'), [{ accountId: 'box-1', older: false }]);
  sent('mail_sync_account')[0].resolve({ saved: 4, has_more: false, warning: null });
  await until(() => page.text().includes('Saved 4 new emails.'), 'and says what it saved');
  await until(() => !page.has('Reconnect work@example.com'), 'the row no longer asks to reconnect');
  page.close();
});

test('a mailbox whose sync Google refuses gets Reconnect in the alert as well', async () => {
  const page = show(createElement(EmailPage), { mail_workspace: mailWorkspace([box({ connected: true })]), mail_list_messages: { messages: [], total: 0, has_more: false } });
  await until(() => page.canClick('Sync'), 'the mailbox is listed and can be synced');
  assert.ok(!page.has('Reconnect work@example.com'), 'a connected mailbox has nothing to reconnect');
  // Google refuses the grant during the sync; the backend marks the mailbox disconnected.
  answers.mail_workspace = mailWorkspace([box()]);
  page.click('Sync');
  await until(() => sent('mail_sync_account').length === 1, 'the sync starts');
  sent('mail_sync_account')[0].reject('Google no longer accepts this mailbox.');
  await until(() => page.text().includes('Google no longer accepts this mailbox.'), 'the failure is shown');
  // On the row (named by its address) and in the alert (labelled with it).
  await until(() => page.count('Reconnect work@example.com') === 2, 'Reconnect is on the row and in the alert');
  page.close();
});

test('the Mail page generic connect still names no mailbox, and the new mailbox syncs by itself', async () => {
  const page = show(createElement(EmailPage), { mail_workspace: mailWorkspace([box({ connected: true })]), mail_list_messages: { messages: [], total: 0, has_more: false } });
  await until(() => page.has('Connect Gmail account'), 'the generic button is there');
  page.click('Connect Gmail account');
  await until(() => sent('mail_connect_account').length === 1, 'the sign-in starts');
  assert.deepEqual(sentArgs('mail_connect_account'), [{ accountId: undefined }], 'Google shows its chooser');
  sent('mail_connect_account')[0].resolve(box({ id: 'box-2', email: 'new@example.com', connected: true, calendar: true }));
  // A new mailbox is empty until its first sync: it starts here, not at the next press of Sync.
  await until(() => sent('mail_sync_account').length === 1, 'the first sync starts without another click');
  assert.deepEqual(sentArgs('mail_sync_account'), [{ accountId: 'box-2', older: false }], 'the mailbox just connected, recent mail first');
  sent('mail_sync_account')[0].resolve({ saved: 7, has_more: false, warning: null });
  await until(() => page.text().includes('Saved 7 new emails.'), 'and says what it saved');
  assert.ok(!page.text().includes('Choose Sync'), 'nothing is left for the user to press');
  page.close();
});
