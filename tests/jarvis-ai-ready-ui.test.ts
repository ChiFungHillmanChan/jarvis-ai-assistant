import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { byTag, document, type Element } from './dom.ts';
import './tsx.ts';
import { createElement, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

// The notice rendered for real, with the Tauri bridge replaced: an account
// whose credit arrived after setup refused JARVIS AI gets JARVIS AI chosen
// and is told so, and so does one that signs in from the sidebar or from
// Settings > Account; an account with its own AI is left alone.
interface Call { command: string; args: Record<string, unknown> }
const calls: Call[] = [];
/** What each command answers; a function is asked at each call. Any other command never answers. */
let answers: Record<string, unknown> = {};
// lib/account.ts tells the notice about a sign-in through a window event.
const events = new EventTarget();
Object.assign(globalThis, {
  __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: (command: string, args: Record<string, unknown>) => {
      calls.push({ command, args });
      if (!(command in answers)) return new Promise(() => {});
      const answer = answers[command];
      return Promise.resolve(typeof answer === 'function' ? answer() : answer);
    },
  },
  addEventListener: (type: string, listener: EventListener) => events.addEventListener(type, listener),
  removeEventListener: (type: string, listener: EventListener) => events.removeEventListener(type, listener),
  dispatchEvent: (event: Event) => events.dispatchEvent(event),
});
Object.assign(document.documentElement, { dataset: {} });

const { UiLocaleProvider, setUiLocale } = await import('../src/i18n/index.tsx');
const { disclosure } = await import('../src/lib/jarvis-ai-service.ts');
const { SettingsProvider } = await import('../src/settings/SettingsContext.tsx');
const { default: JarvisAiReadyNotice } = await import('../src/components/JarvisAiReadyNotice.tsx');
const { default: SidebarAccount } = await import('../src/components/SidebarAccount.tsx');
const { default: AccountPanel } = await import('../src/components/AccountPanel.tsx');

const settle = () => new Promise(resolve => setTimeout(resolve, 50));
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 300 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), what);
}
const count = (command: string) => calls.filter(call => call.command === command).length;

const open: { unmount(): void }[] = [];
const closeAll = () => { for (const root of open.splice(0)) root.unmount(); };
afterEach(closeAll);

function mount(node: ReactNode) {
  const container = document.createElement('div');
  const root = createRoot(container as unknown as HTMLElement);
  open.push(root);
  flushSync(() => root.render(createElement(UiLocaleProvider, null, createElement(SettingsProvider, null, node))));
  return { container, close: () => { open.splice(open.indexOf(root), 1); root.unmount(); } };
}
function show(commands: Record<string, unknown>) {
  calls.length = 0;
  answers = { get_settings: { values: { ui_locale: 'en' } }, ...commands };
  return mount(createElement(JarvisAiReadyNotice)).container;
}
/** Click the enabled button with this label, or the one `find` picks. React keeps a node's handlers on the node; ./dom.ts dispatches no events. */
async function click(container: Element, name: string, find = (button: Element) => button.textContent === name) {
  const button = () => byTag(container, 'button').find(at => find(at) && at.getAttribute('disabled') === null);
  await until(() => !!button(), `"${name}" can be clicked`);
  const props = Object.entries(button()!).find(([key]) => key.startsWith('__reactProps$'))![1] as { onClick(): void };
  flushSync(() => props.onClick());
}

const approved = {
  offered: true, signed_in: true, in_use: false,
  credit: { entitled: true, state: 'grant_trial', used_micros: 0, cap_micros: 5_000_000, paused: false, period_ends_at: null },
};
const signedOut = { offered: true, signed_in: false, in_use: false, credit: null };
const jarvis = { provider: 'jarvis_ai', label: 'JARVIS AI', model: null, base_url: null };
const ownKey = { provider: 'openai', label: 'OpenAI', model: 'gpt-6-luna', base_url: null };
const account = (signed_in: boolean) => ({
  available: true, signed_in, email: signed_in ? 'alex@example.com' : null, tier: signed_in ? 'free' : null, subscription_status: null,
  trial_ends_at: null, period_ends_at: null, cancel_at_period_end: false, trial_days: 0, plan_checked: signed_in ? 'live' : 'none', accounts_only: true,
});

test('approved account with no AI: JARVIS AI is chosen and the notice says so', async () => {
  const page = show({ current_ai: null, jarvis_ai_status: approved, choose_ai: jarvis });
  await until(() => (page.textContent ?? '').includes('JARVIS AI is ready'), 'the notice appears');
  const chose = calls.filter(call => call.command === 'choose_ai');
  assert.equal(chose.length, 1);
  // keepChosen: an AI the user chooses while the test request runs is kept.
  assert.deepEqual(chose[0].args, { choice: { provider: 'jarvis_ai' }, keepChosen: true });
  assert.deepEqual(calls.find(call => call.command === 'jarvis_ai_status')?.args, { refresh: true });
});

test('the notice says where requests now go, in the words the user would have read before choosing JARVIS AI', async () => {
  const says = {
    en: ['JARVIS AI is ready', disclosure((en: string) => en)],
    'zh-HK': ['JARVIS AI 已可使用', disclosure((_en: string, zh: string) => zh)],
  };
  try {
    for (const locale of ['en', 'zh-HK'] as const) {
      const page = show({ get_settings: { values: { ui_locale: locale } }, current_ai: null, jarvis_ai_status: approved, choose_ai: jarvis });
      await until(() => (page.textContent ?? '').includes(says[locale][0]), `the notice appears (${locale})`);
      assert.ok((page.textContent ?? '').includes(says[locale][1]), `with the disclosure (${locale})`);
      closeAll();
    }
  } finally {
    // The interface language is kept outside the page: the tests after this one are in English again.
    void setUiLocale('en');
  }
});

test('an AI already chosen: nothing is chosen, the server is not asked, no notice', async () => {
  const page = show({ current_ai: ownKey, jarvis_ai_status: approved, choose_ai: jarvis });
  await until(() => calls.some(call => call.command === 'current_ai'), 'the current AI is read');
  await settle();
  assert.ok(!calls.some(call => call.command === 'choose_ai' || call.command === 'jarvis_ai_status'));
  assert.ok(!(page.textContent ?? '').includes('JARVIS AI is ready'));
});

/** The workspace of somebody signed out who has just opened it: the check made on launch found nobody signed in. */
async function openWorkspace(ai: unknown) {
  let chosen = ai;
  const page = show({
    current_ai: () => chosen, jarvis_ai_status: signedOut, account_status: account(false),
    choose_ai: () => { chosen = jarvis; return jarvis; },
  });
  await until(() => count('current_ai') === 1 && (!!ai || count('jarvis_ai_status') === 1), 'the check on launch');
  await settle();
  assert.equal(count('choose_ai'), 0);
  return page;
}
/** The browser sign-in is over: the backend answers, and the account now has its trial credit. */
function signInFinishes() { Object.assign(answers, { account_status: account(true), jarvis_ai_status: approved }); return account(true); }
const openMenu = (sidebar: Element) => click(sidebar, 'the account row', button => button.getAttribute('aria-haspopup') === 'menu');

test('signed in from the sidebar minutes after opening the workspace: JARVIS AI is chosen at once', async () => {
  const page = await openWorkspace(null);
  answers.account_sign_in = signInFinishes;
  const { container: sidebar } = mount(createElement(SidebarAccount, { active: undefined, onNavigate: () => {} }));
  await until(() => count('account_status') > 0, 'the account is read');
  await openMenu(sidebar);
  await click(sidebar, 'Sign in');
  await until(() => (page.textContent ?? '').includes('JARVIS AI is ready'), 'JARVIS AI is chosen, and the user is told');
  assert.deepEqual(calls.filter(call => call.command === 'choose_ai').map(call => call.args), [{ choice: { provider: 'jarvis_ai' }, keepChosen: true }]);
});

test('signed in from Settings > Account: JARVIS AI is chosen, also when Settings was closed while the browser was open', async () => {
  for (const closed of [false, true]) {
    const page = await openWorkspace(null);
    let finish = () => {};
    answers.account_sign_in = () => new Promise(resolve => { finish = () => resolve(signInFinishes()); });
    const settings = mount(createElement(AccountPanel));
    await click(settings.container, 'Continue with Google');
    await until(() => count('account_sign_in') === 1, 'the browser is open');
    if (closed) settings.close();
    finish();
    await until(() => (page.textContent ?? '').includes('JARVIS AI is ready'), `chosen (Settings closed: ${closed})`);
    assert.equal(count('choose_ai'), 1);
    closeAll();
  }
});

test('signing in never replaces an AI already chosen, and a sign-in that failed chooses nothing', async () => {
  for (const [ai, outcome] of [[ownKey, signInFinishes], [null, () => Promise.reject('sign_in_cancelled')]] as const) {
    const page = await openWorkspace(ai);
    const asked = count('jarvis_ai_status');
    answers.account_sign_in = outcome;
    const { container: sidebar } = mount(createElement(SidebarAccount, { active: undefined, onNavigate: () => {} }));
    await until(() => count('account_status') > 0, 'the account is read');
    await openMenu(sidebar);
    await click(sidebar, 'Sign in');
    await until(() => count('account_sign_in') === 1, 'the sign-in');
    await settle();
    assert.deepEqual([count('choose_ai'), count('jarvis_ai_status')], [0, asked]);
    assert.ok(!(page.textContent ?? '').includes('JARVIS AI is ready'));
    closeAll();
  }
});

test('signed in while a check still waits for the account: it is checked again, not missed', async () => {
  let answerFirst = (_: unknown) => {};
  const first = new Promise(resolve => { answerFirst = resolve; });
  const page = show({ current_ai: null, choose_ai: jarvis, jarvis_ai_status: () => (count('jarvis_ai_status') === 1 ? first : approved) });
  await until(() => count('jarvis_ai_status') === 1, 'the check on launch waits');
  const { accountSignedIn } = await import('../src/lib/account.ts');
  accountSignedIn();
  // The answer from before the sign-in.
  answerFirst(signedOut);
  await until(() => (page.textContent ?? '').includes('JARVIS AI is ready'), 'JARVIS AI is chosen');
  assert.deepEqual([count('jarvis_ai_status'), count('choose_ai')], [2, 1]);
});
