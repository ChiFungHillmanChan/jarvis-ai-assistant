import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { document } from './dom.ts';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { GOOGLE_ACCOUNT_NOT_CONFIRMED, GOOGLE_REVOKED, GOOGLE_WRONG_ACCOUNT, isGoogleRevoked, reconnectErrorText } from '../src/lib/google-reconnect.ts';
import type { MailAccount } from '../src/lib/mail.ts';

// The hook is rendered for real, with the Tauri bridge replaced by commands
// the test answers when it chooses.
interface Call { command: string; args: Record<string, unknown>; resolve(value: unknown): void; reject(error: unknown): void }
const calls: Call[] = [];
Object.assign(globalThis, {
  __TAURI_INTERNALS__: {
    invoke: (command: string, args: Record<string, unknown>) => new Promise((resolve, reject) => calls.push({ command, args, resolve, reject })),
  },
});
const { useMailboxConnect } = await import('../src/hooks/useMailboxConnect.ts');
const { useGoogleConnection } = await import('../src/settings/hooks/useGoogleConnection.ts');

// A Google connection that died (Google refuses a Testing app's grant every
// week) or that the user disconnected is brought back in one click, from the
// place that says so, for that same account.

const en = (a: string, _b: string) => a;
const zh = (_a: string, b: string) => b;
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** Wait until `check` holds: a fixed pause is not enough for React on a busy machine. */
async function until(check: () => boolean) {
  for (let i = 0; i < 300 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
}
const sent = (command: string) => calls.filter(call => call.command === command);
const box = (connected: boolean): MailAccount => ({ id: 'box-1', email: 'work@example.com', connected, last_synced: null, next_page_token: null, message_count: 12, calendar: connected });

/** The mailbox hook on a page, with the latest value it returned. */
function mounted() {
  calls.length = 0;
  const state = { hook: null as unknown as ReturnType<typeof useMailboxConnect>, changed: 0 };
  function Probe() { state.hook = useMailboxConnect(en, async () => { state.changed += 1; }); return null; }
  const root = createRoot(document.createElement('div') as unknown as HTMLElement);
  flushSync(() => root.render(createElement(Probe)));
  return state;
}

test('Reconnect signs that mailbox in again, then syncs it', async () => {
  const page = mounted();
  const running = page.hook.connect(box(false));
  await until(() => page.hook.connecting && sent('mail_connect_account').length > 0);
  assert.deepEqual(sent('mail_connect_account').map(call => call.args), [{ accountId: 'box-1' }], 'one sign-in, for this mailbox');
  assert.equal(page.hook.connecting, true);

  sent('mail_connect_account')[0].resolve(box(true));
  await running;
  await until(() => !page.hook.connecting && sent('mail_sync_account').length > 0);
  assert.deepEqual(sent('mail_sync_account').map(call => call.args), [{ accountId: 'box-1', older: false }], 'it catches up without another click');
  assert.match(page.hook.notice ?? '', /work@example\.com reconnected/);
  assert.equal(page.hook.error, null);
  assert.equal(page.hook.connecting, false);
  assert.equal(page.changed, 1, 'the page re-reads its accounts');
});

test('another account chosen in the browser changes nothing and says which account to choose', async () => {
  const page = mounted();
  const running = page.hook.connect(box(false));
  await until(() => sent('mail_connect_account').length > 0);
  sent('mail_connect_account')[0].reject(GOOGLE_WRONG_ACCOUNT);
  await running;
  await until(() => page.hook.error !== null && !page.hook.connecting);
  assert.match(page.hook.error ?? '', /work@example\.com was not reconnected and nothing was changed/);
  assert.equal(sent('mail_sync_account').length, 0);
  assert.equal(page.hook.connecting, false);
});

test('cancel stops a reconnect as it stops a new connection, and is not an error', async () => {
  const page = mounted();
  const running = page.hook.connect(box(false));
  await until(() => sent('mail_connect_account').length > 0);
  page.hook.cancel();
  assert.equal(sent('mail_cancel_connect').length, 1);
  sent('mail_connect_account')[0].reject('Google 登入未完成或已取消，請重試。');
  await running;
  await until(() => page.hook.notice !== null);
  assert.equal(page.hook.error, null);
  assert.equal(page.hook.notice, 'Google sign-in cancelled.');
});

test('adding an account names no mailbox, so Google shows its account chooser', async () => {
  const page = mounted();
  const running = page.hook.connect();
  await until(() => sent('mail_connect_account').length > 0);
  assert.deepEqual(sent('mail_connect_account').map(call => call.args), [{ accountId: undefined }]);
  sent('mail_connect_account')[0].resolve({ ...box(true), id: 'box-2', email: 'new@example.com' });
  await running;
  await until(() => page.hook.notice !== null);
  assert.match(page.hook.notice ?? '', /new@example\.com added/);
});

const dead = { main: { state: 'reconnect', name: 'Alex', email: 'me@example.com', gmail: true, calendar: true }, others: [] };

/** The main account's hook on a page whose account Google has refused. */
async function mainAccount() {
  calls.length = 0;
  const state = { hook: null as unknown as ReturnType<typeof useGoogleConnection> };
  function Probe() { state.hook = useGoogleConnection(en, key => key); return null; }
  const root = createRoot(document.createElement('div') as unknown as HTMLElement);
  flushSync(() => root.render(createElement(Probe)));
  await until(() => sent('google_accounts').length === 1);
  sent('google_accounts')[0].resolve(dead);
  await until(() => state.hook.google !== null);
  return state;
}
/** Answer the status read that follows every action. */
async function reread() {
  await until(() => sent('google_accounts').length === 2);
  sent('google_accounts')[1].resolve(dead);
}

test('the main account reconnects without switching account, and another account is explained', async () => {
  const page = await mainAccount();
  // The row shows the rejection; caught here at once so it is never unhandled.
  const failure = page.hook.connect(false).then(() => null, (e: Error) => e.message);
  await until(() => page.hook.busy === 'connect' && sent('google_connect').length > 0);
  assert.deepEqual(sent('google_connect').map(call => call.args), [{ force: false }], 'a reconnect, never a switch');
  assert.equal(page.hook.busy, 'connect');
  sent('google_connect')[0].reject(GOOGLE_WRONG_ACCOUNT);
  await reread();
  const message = await failure;
  assert.match(message ?? '', /me@example\.com was not reconnected and nothing was changed/);
  assert.match(message ?? '', /Switch account/);
  await until(() => page.hook.busy === null);
  assert.equal(page.hook.busy, null);
});

test('a main account Google did not name is explained without pointing at Switch account', async () => {
  const page = await mainAccount();
  const failure = page.hook.connect(false).then(() => null, (e: Error) => e.message);
  await until(() => sent('google_connect').length > 0);
  sent('google_connect')[0].reject(GOOGLE_ACCOUNT_NOT_CONFIRMED);
  await reread();
  const message = await failure;
  assert.match(message ?? '', /could not confirm which Google account was chosen, so nothing was changed/);
  assert.doesNotMatch(message ?? '', /Switch account/, 'no other account was chosen');
});

test('cancelling the main account sign-in is a notice, not a failure', async () => {
  const page = await mainAccount();
  const running = page.hook.connect(false);
  await until(() => sent('google_connect').length > 0);
  page.hook.cancel();
  assert.equal(sent('google_cancel_connect').length, 1);
  sent('google_connect')[0].reject('Google sign-in cancelled');
  await reread();
  await running;
  await until(() => page.hook.notice !== null);
  assert.equal(page.hook.notice, 'Google sign-in cancelled.');
});

test('the sentinels match the Rust constants word for word', () => {
  const rust = read('src-tauri/src/auth/google.rs');
  assert.ok(rust.includes(`pub const WRONG_ACCOUNT: &str = "${GOOGLE_WRONG_ACCOUNT}";`));
  assert.ok(rust.includes(`pub const REVOKED: &str = "${GOOGLE_REVOKED}";`));
  assert.ok(read('src-tauri/src/commands/google_auth.rs').includes(`pub const ACCOUNT_NOT_CONFIRMED: &str = "${GOOGLE_ACCOUNT_NOT_CONFIRMED}";`));
});

test('another account chosen in the browser is explained in the interface language', () => {
  const english = reconnectErrorText(GOOGLE_WRONG_ACCOUNT, 'work@example.com', en);
  const chinese = reconnectErrorText(GOOGLE_WRONG_ACCOUNT, 'work@example.com', zh);
  assert.ok(english?.includes('work@example.com') && /nothing was changed/i.test(english));
  assert.ok(chinese?.includes('work@example.com') && chinese.includes('沒有作出任何變更'));
  assert.equal(reconnectErrorText('Google 登入未完成或已取消，請重試。', 'work@example.com', en), null, 'anything else is shown as the backend said it');
  // A page that does not know the address yet still says a whole sentence.
  for (const said of [reconnectErrorText(GOOGLE_WRONG_ACCOUNT, '', en), reconnectErrorText(GOOGLE_WRONG_ACCOUNT, '', zh)]) {
    assert.ok(said && !/ {2}| ,| \.|選擇 。|並非 ，/.test(said), said ?? 'no sentence');
  }
  assert.match(reconnectErrorText(GOOGLE_WRONG_ACCOUNT, '', en) ?? '', /nothing was changed.*the account JARVIS was connected to/);
  assert.match(reconnectErrorText(GOOGLE_WRONG_ACCOUNT, '', zh) ?? '', /沒有作出任何變更.*原本連接的帳戶/);
  // Google did not say which account the sign-in was for: nothing was taken.
  assert.match(reconnectErrorText(GOOGLE_ACCOUNT_NOT_CONFIRMED, 'me@example.com', en) ?? '', /nothing was changed/);
  assert.match(reconnectErrorText(GOOGLE_ACCOUNT_NOT_CONFIRMED, 'me@example.com', zh) ?? '', /沒有作出任何變更/);
  assert.equal(isGoogleRevoked(GOOGLE_REVOKED), true);
  assert.equal(isGoogleRevoked(new Error(GOOGLE_REVOKED)), true);
  assert.equal(isGoogleRevoked('Network error'), false);
});

test('a mailbox reconnect names the mailbox; the generic connect names none', () => {
  assert.ok(read('src/lib/mail.ts').includes('export const mailConnectAccount = (accountId?: string) => invoke<MailAccount>("mail_connect_account", { accountId });'));
  const command = read('src-tauri/src/commands/mail.rs');
  assert.match(command, /pub async fn mail_connect_account\([^)]*account_id: Option<String>,/s);
  // The generic buttons keep asking Google for the account chooser.
  assert.ok(read('src/pages/EmailPage.tsx').includes('onClick={() => { void connectAccount(); }}>{text("Connect Gmail account", "連接 Gmail 帳戶")}'));
  assert.ok(read('src/components/OtherGoogleAccounts.tsx').includes('onClick={() => { void mailbox.connect(); }}>{text("Add another Google account", "加入其他 Google 帳戶")}'));
});

test('the Mail page reconnects a mailbox from its row, its Manage dialog and a failed sync', () => {
  const page = read('src/pages/EmailPage.tsx');
  assert.ok(page.includes('onClick={() => { void connectAccount(item); }}>{text("Reconnect", "重新連接")}'), 'the mailbox row');
  assert.ok(page.includes('void connectAccount(target); }}>{text("Reconnect", "重新連接")}'), 'the Manage dialog');
  assert.ok(page.includes('void connectAccount(dead); }}>'), 'the alert after a failed sync');
  assert.ok(page.includes('mail.mailConnectAccount(target?.id)'));
  // It no longer sends the user to the generic button and Google's chooser.
  assert.ok(!page.includes('Reconnect with “Connect Gmail account”'));
  assert.ok(!page.includes('請按「連接 Gmail 帳戶」重新連接'));
  assert.ok(!read('src-tauri/src/mail/sync.rs').includes('請按「連接 Gmail 帳戶」'));
  // A reconnected mailbox catches up without another click.
  assert.match(page, /if \(done\.account\) return sync\(done\.account\)/);
});

test('Settings and the Connections page reconnect an other account by its id', () => {
  const other = read('src/components/OtherGoogleAccounts.tsx');
  assert.ok(other.includes('onClick={() => { void mailbox.connect(account); }}'));
  assert.ok(!other.includes("Choose this account on Google's page."), 'Google opens on the account; there is nothing to choose');
  const hook = read('src/hooks/useMailboxConnect.ts');
  assert.ok(hook.includes('mail.mailConnectAccount(target?.id)'));
  assert.ok(hook.includes('reconnectErrorText(e, target.email, text)'));
  assert.ok(hook.includes('mail.mailCancelConnect()'), 'cancel still stops the wait');
  const page = read('src/workspace/ConnectionsPage.tsx');
  assert.ok(page.includes('onClick={() => { void mailbox.connect(account); }}>{text("Reconnect", "重新連接")}'));
});

test('the main account is reconnected in one click wherever a page says it died', () => {
  const control = read('src/components/ReconnectGoogle.tsx');
  assert.ok(control.includes('google.connect(false)'));
  assert.ok(control.includes('google.cancel'));
  assert.ok(control.includes("text('Reconnect', '重新連接')"));
  for (const file of ['src/workspace/home/HomeSetupCard.tsx', 'src/workspace/ConnectionsPage.tsx', 'src/pages/CalendarPage.tsx']) {
    assert.ok(read(file).includes('<ReconnectGoogle'), file);
  }
  assert.ok(read('src/workspace/AutomationOverview.tsx').includes("reconnect={data.google?.main.state === 'reconnect'}"));
  // Settings > Connections had the button already; another account chosen there is explained too.
  assert.ok(read('src/settings/hooks/useGoogleConnection.ts').includes('reconnectErrorText('));
  // First-run setup explains it as well, and has no Switch account control to point at.
  const setup = read('src/pages/QuickSetup.tsx');
  assert.ok(setup.includes("reconnectErrorText(e, google?.email ?? '', text) ?? googleSignInError(e, text)"));
  assert.ok(!/Switch account|切換帳戶/.test(setup));
});

test('the files with reconnect text have no emojis and no colloquial Cantonese', () => {
  // 係 is not in the list: written Chinese uses it too (關係).
  const COLLOQUIAL = /[嘅咗唔冇啲喺嚟]/;
  const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  const files = ['src/lib/google-reconnect.ts', 'src/components/ReconnectGoogle.tsx', 'src/hooks/useMailboxConnect.ts', 'src/components/OtherGoogleAccounts.tsx',
    'src/pages/EmailPage.tsx', 'src/pages/CalendarPage.tsx', 'src/workspace/ConnectionsPage.tsx', 'src/workspace/home/HomeSetupCard.tsx', 'src/settings/hooks/useGoogleConnection.ts'];
  for (const file of files) {
    const src = read(file);
    assert.doesNotMatch(src, COLLOQUIAL, file);
    assert.doesNotMatch(src, EMOJI, file);
  }
});
