import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { byTag, document, Element } from './dom.ts';
import './tsx.ts';
import { createElement, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { AccountStatus } from '../src/lib/types.ts';

// The account's own sign-in controls: the sidebar menu and Settings >
// Account, rendered for real, and the paywall's sign-in screen, whose wiring
// is read in its source (its update toast does not run under node). A
// sign-in waits for the browser for minutes: each control says so, offers to
// cancel it, and says in the interface language why it ended.
// The Tauri bridge answers what `answers` lists at once; any other command
// waits until the test answers it. lib/account.ts tells every control about
// a sign-in through window events, so the window here delivers them.
interface Call { command: string; args: Record<string, unknown>; reply(value: unknown): void; refuse(reason: unknown): void }
const calls: Call[] = [];
let answers: Record<string, unknown> = {};
const events = new EventTarget();
Object.assign(globalThis, {
  __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: (command: string, args: Record<string, unknown>) => new Promise((reply, refuse) => {
      calls.push({ command, args, reply, refuse });
      if (command in answers) reply(answers[command]);
    }),
  },
  addEventListener: (type: string, listener: EventListener) => events.addEventListener(type, listener),
  removeEventListener: (type: string, listener: EventListener) => events.removeEventListener(type, listener),
  dispatchEvent: (event: Event) => events.dispatchEvent(event),
});
Object.assign(document.documentElement, { dataset: {} });
const createPlain = document.createElement.bind(document);
document.createElement = (tag: string) => Object.assign(createPlain(tag), { style: { setProperty() {} }, scrollTo() {} });

const { UiLocaleProvider } = await import('../src/i18n/index.tsx');
const { SettingsProvider } = await import('../src/settings/SettingsContext.tsx');
const { beginAccountSessionChange, finishAccountSessionChange } = await import('../src/lib/account.ts');
const { default: AccountPanel } = await import('../src/components/AccountPanel.tsx');
const { default: SidebarAccount } = await import('../src/components/SidebarAccount.tsx');

// What the sidebar also writes to the console for a tester's report: a code or the backend's sentence, never a token.
const warned: unknown[][] = [];
console.warn = (...said: unknown[]) => { warned.push(said); };

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 500 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), what);
}
const sent = (command: string) => calls.filter(call => call.command === command);
/** The newest call of this command: the one still waiting, when the test has not answered it. */
function last(command: string): Call {
  const all = sent(command);
  assert.ok(all.length > 0, `${command} was called`);
  return all[all.length - 1];
}

const status = (over: Partial<AccountStatus> = {}): AccountStatus => ({
  available: true, signed_in: false, email: null, tier: null, subscription_status: null,
  trial_ends_at: null, period_ends_at: null, cancel_at_period_end: false, trial_days: 0, plan_checked: 'none', accounts_only: true, ...over,
});
const SIGNED_IN = status({ signed_in: true, email: 'alex@example.com', tier: 'free', plan_checked: 'live' });
const WAITING = ['Finish signing in in your browser, then return to JARVIS.', '請在瀏覽器完成登入，再返回 JARVIS。'];
const TIMED_OUT = ['Sign-in ran out of time before you finished in the browser. If you created an account there, it was saved. Please sign in again.', '登入已逾時，未能及時在瀏覽器完成登入。如你剛才已建立帳戶，帳戶仍然有效，請再登入一次。'];
const PORTS_BUSY = ['JARVIS could not start the sign-in: another program is using the ports it needs (47821 to 47823). Quit that program or restart your Mac, then sign in again.', '未能開始登入：另一個程式正在使用登入所需的連接埠（47821 至 47823）。請結束該程式或重新啟動 Mac，然後再登入。'];
const UNFINISHED = ['Sign-in did not finish. Please try again.', '登入未完成，請再試一次。'];

// A page left on screen keeps its timers, and the test process, alive.
const open: { unmount(): void }[] = [];
afterEach(() => { for (const root of open.splice(0)) root.unmount(); });

/** A control on screen inside the providers the app gives it; in English unless `commands` saves another language. */
function show(node: ReactNode, commands: Record<string, unknown>) {
  calls.length = 0;
  answers = { get_settings: { values: { ui_locale: 'en' } }, account_cancel_sign_in: null, ...commands };
  const container = document.createElement('div');
  const root = createRoot(container as unknown as HTMLElement);
  open.push(root);
  flushSync(() => root.render(createElement(UiLocaleProvider, null, createElement(SettingsProvider, null, node))));
  const buttons = () => byTag(container, 'button');
  const named = (name: string) => buttons().filter(button => button.textContent === name);
  const ready = (name: string) => named(name).filter(button => button.getAttribute('disabled') === null);
  /** The text of every element with this role, in document order. */
  const said = (role: string) => {
    const found: string[] = [];
    const walk = (at: { childNodes: unknown[] }) => { if (at instanceof Element && at.getAttribute('role') === role) found.push(at.textContent); at.childNodes.forEach(child => walk(child as { childNodes: unknown[] })); };
    walk(container);
    return found;
  };
  return {
    text: () => container.textContent,
    count: (name: string) => named(name).length,
    has: (name: string) => named(name).length > 0,
    canClick: (name: string) => ready(name).length > 0,
    alerts: () => said('alert'),
    waits: () => said('status'),
    /** Click the enabled button with this label; `which` picks one when the label is on screen twice. */
    click(name: string, which?: number) {
      if (which === undefined) assert.equal(named(name).length, 1, `one "${name}" button`);
      assert.ok(ready(name).length > (which ?? 0), `"${name}" can be clicked`);
      flushSync(() => press(ready(name)[which ?? 0]));
    },
    /** The sidebar row: a click on it opens its menu. */
    openMenu() { this.accountRow().on('onClick'); },
    /** The sidebar row as the pointer and the keyboard reach it: hover is heard around it, a click on it. */
    accountRow() {
      const trigger = () => {
        const found = buttons().find(button => button.getAttribute('aria-haspopup') === 'menu');
        assert.ok(found, 'the account row');
        return found;
      };
      return {
        isOpen: () => trigger().getAttribute('aria-expanded') === 'true',
        on: (event: 'onClick' | 'onMouseEnter' | 'onMouseLeave') => flushSync(() => handlers(event === 'onClick' ? trigger() : trigger().parentNode as Element)[event]()),
      };
    },
  };
}
/** React keeps a node's handlers on the node; ./dom.ts dispatches no events. */
const handlers = (node: Element) => Object.entries(node).find(([key]) => key.startsWith('__reactProps$'))?.[1] as Record<string, () => void>;
const press = (button: Element) => handlers(button).onClick();
const sidebar = (commands: Record<string, unknown>) => show(createElement(SidebarAccount, { active: undefined, onNavigate: () => {} }), commands);

test('Settings > Account: a sign-in that waits for the browser says so and can be cancelled', async () => {
  const page = show(createElement(AccountPanel), { account_status: status() });
  await until(() => page.has('Continue with Google'), 'the sign-in buttons');
  assert.ok(!page.has('Cancel sign-in'), 'nothing waits yet');
  page.click('Continue with Google');
  await until(() => page.has('Cancel sign-in'), 'the wait can be cancelled');
  assert.deepEqual(last('account_sign_in').args, { provider: 'google' });
  assert.ok(page.waits().includes(WAITING[0]), 'and the page says the browser is open');
  assert.ok(!page.canClick('Continue with Google') && !page.canClick('Sign in with email'), 'one sign-in at a time');
  page.click('Cancel sign-in');
  await until(() => sent('account_cancel_sign_in').length === 1, 'the backend lets go of the sign-in');
  // The backend then ends the waiting sign-in with its cancel value.
  last('account_sign_in').refuse('sign_in_cancelled');
  await until(() => page.canClick('Continue with Google') && page.canClick('Sign in with email'), 'the buttons are free at once');
  assert.ok(!page.has('Cancel sign-in'));
  assert.ok(!page.waits().includes(WAITING[0]));
  assert.deepEqual(page.alerts(), [], 'what the user cancelled is not an error');
});

test('Settings > Account: a sign-in that ran out of time says so, and the line outlives the status reads that follow', async () => {
  const page = show(createElement(AccountPanel), { account_status: status() });
  await until(() => page.has('Sign in with email'), 'the sign-in buttons');
  page.click('Sign in with email');
  await until(() => sent('account_sign_in').length === 1, 'the sign-in starts');
  assert.deepEqual(last('account_sign_in').args, { provider: null });
  const reads = sent('account_status').length;
  last('account_sign_in').refuse('sign_in_timed_out');
  await until(() => page.alerts().length === 1, 'the time-out is said');
  assert.deepEqual(page.alerts(), [TIMED_OUT[0]]);
  // The account is read again when a sign-in ends and whenever the window is focused. The user was in the
  // browser when the wait ran out: neither read may take the line away before they are back to see it.
  await until(() => sent('account_status').length > reads, 'the account is read again');
  window.dispatchEvent(new Event('focus'));
  await until(() => sent('account_status').length > reads + 1, 'and once more on focus');
  await settle();
  assert.deepEqual(page.alerts(), [TIMED_OUT[0]]);
  assert.ok(page.canClick('Continue with Google'), 'signing in again is one click away');
  // The next sign-in starts clean.
  page.click('Continue with Google');
  await until(() => page.has('Cancel sign-in'), 'a new sign-in waits');
  assert.deepEqual(page.alerts(), []);
  // Whatever else the backend says is its own English: never shown as it came.
  last('account_sign_in').refuse('Token exchange failed: HTTP 502');
  await until(() => page.alerts().length === 1, 'the failure is said');
  assert.deepEqual(page.alerts(), [UNFINISHED[0]]);
  assert.ok(!page.text().includes('Token exchange failed'));
});

test('Settings > Account: the failure is in written Chinese when that is the interface language', async () => {
  const page = show(createElement(AccountPanel), { account_status: status(), get_settings: { values: { ui_locale: 'zh-HK' } } });
  await until(() => page.has('使用 Google 繼續'), 'the sign-in buttons, in written Chinese');
  page.click('使用 Google 繼續');
  await until(() => page.has('取消登入'), 'the wait can be cancelled');
  assert.ok(page.waits().includes(WAITING[1]));
  last('account_sign_in').refuse('sign_in_ports_busy');
  await until(() => page.alerts().length === 1, 'the failure is said');
  assert.deepEqual(page.alerts(), [PORTS_BUSY[1]]);
  assert.doesNotMatch(page.text(), /[嘅咗唔冇啲喺嚟]/);
});

test('Settings > Account: a sign-in waiting anywhere else is shown and can be ended here, not two dead buttons', async () => {
  const page = show(createElement(AccountPanel), { account_status: status() });
  await until(() => page.has('Continue with Google'), 'the sign-in buttons');
  // The sidebar's sign-in, say: lib/commands.ts marks the session as signing in until the backend answers.
  const revision = beginAccountSessionChange(true);
  try {
    await until(() => page.has('Cancel sign-in'), 'the wait is shown here too');
    assert.ok(page.waits().includes(WAITING[0]), 'with the reason the buttons are held');
    assert.ok(!page.canClick('Continue with Google'));
    page.click('Cancel sign-in');
    await until(() => sent('account_cancel_sign_in').length === 1, 'and it can be ended from here');
    // Settings closed and opened again while the browser is still open: the same.
    const reopened = show(createElement(AccountPanel), { account_status: status() });
    await until(() => reopened.has('Cancel sign-in'), 'a panel opened during the wait offers the cancel');
    assert.ok(reopened.waits().includes(WAITING[0]));
  } finally {
    finishAccountSessionChange(revision);
  }
  await until(() => page.canClick('Continue with Google'), 'the buttons are free again');
  assert.ok(!page.has('Cancel sign-in'));
});

test('the sidebar: Sign in says the browser is open, and the wait can be cancelled from the row and from the menu', async () => {
  const page = sidebar({ account_status: status() });
  page.openMenu();
  await until(() => page.has('Sign in'), 'the menu offers Sign in');
  page.click('Sign in');
  await until(() => sent('account_sign_in').length === 1, 'the browser sign-in starts');
  // The menu closes on the click: what is waiting is said beside the account row, where it stays in view.
  await until(() => page.count('Cancel sign-in') === 1, 'the wait can be cancelled');
  assert.deepEqual(page.waits(), [WAITING[0]]);
  // The menu item is not a dead "Sign in" meanwhile: it ends the wait too.
  page.openMenu();
  await until(() => page.count('Cancel sign-in') === 2, 'the menu item cancels');
  assert.ok(!page.has('Sign in'));
  page.click('Cancel sign-in', 1);
  await until(() => sent('account_cancel_sign_in').length === 1, 'the backend lets go of the sign-in');
  last('account_sign_in').refuse('sign_in_cancelled');
  await until(() => page.count('Cancel sign-in') === 0, 'the wait is over');
  assert.deepEqual([page.waits(), page.alerts()], [[], []], 'what the user cancelled is not an error');
  // And from the row itself.
  page.openMenu();
  await until(() => page.canClick('Sign in'), 'Sign in is offered again at once');
  page.click('Sign in');
  await until(() => page.count('Cancel sign-in') === 1, 'the second sign-in waits');
  page.click('Cancel sign-in');
  await until(() => sent('account_cancel_sign_in').length === 2, 'cancelled from the row');
  last('account_sign_in').refuse('sign_in_cancelled');
  await until(() => page.count('Cancel sign-in') === 0, 'the wait is over');
});

test('the sidebar: a sign-in that failed says why in the interface language, until it is dismissed', async () => {
  const page = sidebar({ account_status: status(), get_settings: { values: { ui_locale: 'zh-HK' } } });
  page.openMenu();
  await until(() => page.has('登入'), 'the menu offers sign-in, in written Chinese');
  page.click('登入');
  await until(() => sent('account_sign_in').length === 1, 'the browser sign-in starts');
  await until(() => page.waits().includes(WAITING[1]), 'the wait is said');
  const reads = sent('account_status').length;
  last('account_sign_in').refuse('sign_in_timed_out');
  await until(() => page.alerts().length === 1, 'the failure is said');
  assert.deepEqual(page.alerts(), [TIMED_OUT[1]]);
  // The account is read again when the sign-in ends: the line stays.
  await until(() => sent('account_status').length > reads, 'the account is read again');
  await settle();
  assert.deepEqual([page.alerts(), page.waits()], [[TIMED_OUT[1]], []]);
  page.click('關閉');
  await until(() => page.alerts().length === 0, 'dismissed');
  // Whatever else the backend says is its own English: never shown as it came.
  page.openMenu();
  await until(() => page.canClick('登入'), 'sign-in is offered again');
  page.click('登入');
  await until(() => sent('account_sign_in').length === 2, 'a second sign-in starts');
  last('account_sign_in').refuse('Sign-in did not complete: access_denied');
  await until(() => page.alerts().length === 1, 'the failure is said');
  assert.deepEqual(page.alerts(), [UNFINISHED[1]]);
  assert.deepEqual(warned.slice(-2), [['account action failed', 'sign_in_timed_out'], ['account action failed', 'Sign-in did not complete: access_denied']], 'the reason is still in the console');
  // A new sign-in, from any control, takes the old line away.
  const revision = beginAccountSessionChange(true);
  try { await until(() => page.alerts().length === 0, 'the old failure is gone'); } finally { finishAccountSessionChange(revision); }
});

test('a sign-out in progress is never shown as a sign-in that waits, in the sidebar or in Settings > Account', async () => {
  const page = sidebar({ account_status: SIGNED_IN });
  page.openMenu();
  await until(() => page.has('Sign out'), 'signed in');
  // A sign-out from Settings > Account ends the session on this Mac first and tells the server after:
  // a status read in between already says signed out.
  const revision = beginAccountSessionChange();
  try {
    answers.account_status = status();
    window.dispatchEvent(new Event('focus'));
    await until(() => page.has('Sign in'), 'the read says signed out');
    await settle();
    assert.deepEqual([page.waits(), page.count('Cancel sign-in')], [[], 0]);
    assert.ok(!page.canClick('Sign in'), 'no sign-in until the sign-out is done');
    const panel = show(createElement(AccountPanel), { account_status: status() });
    await until(() => panel.has('Continue with Google'), 'Settings > Account opened meanwhile');
    assert.deepEqual([panel.waits(), panel.has('Cancel sign-in'), panel.canClick('Continue with Google')], [[], false, false]);
  } finally {
    finishAccountSessionChange(revision);
  }
  await until(() => page.canClick('Sign in'), 'then Sign in is offered');
});

test('the sidebar menu: a click on the row keeps the menu that hover has just opened, and then toggles it', async () => {
  const page = sidebar({ account_status: status() });
  const row = page.accountRow();
  assert.equal(row.isOpen(), false);
  // A real mouse: the pointer enters the row before it clicks it.
  row.on('onMouseEnter');
  assert.equal(row.isOpen(), true, 'hover opens the menu');
  row.on('onClick');
  assert.equal(row.isOpen(), true, 'the click that follows does not close it');
  row.on('onClick');
  assert.equal(row.isOpen(), false, 'the next click closes it');
  row.on('onClick');
  assert.equal(row.isOpen(), true, 'and the one after opens it');
  row.on('onMouseLeave');
  await until(() => !row.isOpen(), 'the menu closes when the pointer leaves');
  // The keyboard, which never hovers, also after a hover that ended with no click.
  row.on('onMouseEnter');
  row.on('onMouseLeave');
  await until(() => !row.isOpen(), 'hovered past');
  for (const open of [true, false, true, false]) {
    row.on('onClick');
    assert.equal(row.isOpen(), open, 'each press toggles the menu');
  }
  // Hovering a menu that is open already does not make the next click keep it.
  row.on('onClick');
  row.on('onMouseEnter');
  row.on('onClick');
  assert.equal(row.isOpen(), false);
});

test('the paywall\'s sign-in screen offers the same cancel and words a failed sign-in the same way', () => {
  const gate = read('../src/components/PaywallGate.tsx');
  assert.match(gate, /\{busy === 'signin' && <>\s*<p role="status">\{t\('signingIn'\)\}<\/p>\s*<button className="text-button" onClick=\{\(\) => void accountCancelSignIn\(\)\.catch\(\(\) => \{\}\)\}>\{text\('Cancel sign-in', '取消登入'\)\}<\/button>\s*<\/>\}/);
  // Its own line, kept apart from `error`, which every status read clears.
  assert.match(gate, /if \(kind === 'signin'\) setSignInFailed\(message\); else setError\(message\);/);
  assert.match(gate, /\{signInFailed && <p className="setup-error" role="alert">\{signInFailureLine\(signInFailed, text\)\}<\/p>\}/);
  assert.doesNotMatch(gate, /onStatus: next => \{[^}]*setSignInFailed/);
});
