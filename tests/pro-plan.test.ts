import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { byTag, document, Element } from './dom.ts';
import './tsx.ts';
import { createElement, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { PRO_PAUSED_NOTICE_KEY, PRO_REQUIRED, hasPro, isProRequired, pausedNoticeText, planAccess, proNoticeLine, proOffer, proOfferState, showPausedNotice, type ProPaused } from '../src/lib/plan.ts';
import type { AccountStatus } from '../src/lib/types.ts';
import type { MailAccount } from '../src/lib/mail.ts';

// JARVIS Pro in the app (v1.0.1). The backend decides (src-tauri/src/plan.rs);
// these check what the screens make of its answer, and render the screens for
// real for a free, a Pro and a signed-out account.

const en = (english: string) => english;
const zh = (_english: string, chinese: string) => chinese;
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const status = (over: Partial<AccountStatus> = {}): AccountStatus => ({
  available: true, signed_in: true, email: 'alex@example.com', tier: 'free', subscription_status: null,
  trial_ends_at: null, period_ends_at: null, cancel_at_period_end: false, trial_days: 0, plan_checked: 'live', accounts_only: true, ...over,
});

test('the plan the screens read: the backend\'s answer first, nothing locked before it arrives', () => {
  assert.equal(planAccess(null), 'open', 'not loaded yet: nothing flashes as locked');
  assert.equal(planAccess(status({ available: false })), 'open', 'no accounts in this build');
  assert.equal(planAccess(status({ signed_in: false, tier: null })), 'free', 'signed out');
  assert.equal(planAccess(status()), 'free');
  assert.equal(planAccess(status({ tier: 'pro' })), 'pro');
  assert.equal(planAccess(status({ tier: 'team' })), 'pro', 'Team has everything Pro has');
  assert.equal(planAccess(status({ tier: null, plan_checked: 'none' })), 'free', 'unreachable with nothing saved');
  // The backend's own answer wins (a saved paid plan within the 72-hour grace, say).
  assert.equal(planAccess(status({ tier: null, plan_access: 'pro' })), 'pro');
  assert.equal(planAccess(status({ tier: 'pro', plan_access: 'free' })), 'free');
  assert.deepEqual([hasPro(status()), hasPro(status({ tier: 'pro' })), hasPro(null)], [false, true, true]);
});

test('Settings > Account offers sign-in first, then the upgrade, then Manage subscription', () => {
  assert.equal(proOfferState(null), 'hidden');
  assert.equal(proOfferState(status({ available: false })), 'hidden', 'nothing is sold without accounts');
  assert.equal(proOfferState(status({ signed_in: false, tier: null })), 'sign-in');
  assert.equal(proOfferState(status()), 'upgrade');
  assert.equal(proOfferState(status({ tier: null })), 'upgrade', 'an unknown tier is never shown as paid');
  assert.equal(proOfferState(status({ tier: 'pro' })), 'manage');
  assert.equal(proOfferState(status({ tier: 'team' })), 'manage');
});

test('the Pro offer uses the website\'s own words, in English and written Chinese', () => {
  const english = proOffer(en);
  assert.equal(english.price, 'HK$148 a month');
  assert.equal(english.included, 'HK$50 of JARVIS AI usage included every month');
  assert.deepEqual(english.features, ['Notion, GitHub and Obsidian integrations', 'Automations: jobs that run on a schedule', 'Additional Google mailboxes']);
  assert.equal(english.manage, 'Manage subscription');
  const chinese = proOffer(zh);
  assert.equal(chinese.price, '每月 HK$148');
  assert.equal(chinese.included, '每月包含 HK$50 的 JARVIS AI 用量');
  assert.deepEqual(chinese.features, ['Notion、GitHub 及 Obsidian 整合', '自動排程：按時間表執行的工作', '加入其他 Google 郵箱']);
  assert.equal(chinese.manage, '管理訂閱');
  // Written Chinese, never colloquial; no emoji anywhere.
  const all = [...Object.values(chinese).flat(), ...(['integrations', 'automations', 'mailboxes'] as const).map(f => proNoticeLine(f, zh))].join('');
  assert.doesNotMatch(all, /[嘅咗唔係喺啲嚟佢冇]/);
  assert.doesNotMatch(all + Object.values(english).flat().join(''), /\p{Extended_Pictographic}/u);
  // The catalog names the portal button the same way, so the website's "Settings → Account" instructions hold.
  assert.match(read('../src/i18n/catalog.ts'), /manageSubscription: \['Manage subscription', '管理訂閱'\]/);
  assert.doesNotMatch(read('../src/i18n/catalog.ts'), /manageBilling/);
});

test('the backend\'s refusal is recognised however it arrives', () => {
  assert.ok(isProRequired(PRO_REQUIRED));
  assert.ok(isProRequired(new Error('pro_required')));
  assert.ok(!isProRequired('not_signed_in'));
  assert.equal(PRO_REQUIRED, read('../src-tauri/src/plan.rs').match(/pub const PRO_REQUIRED: &str = "([^"]+)";/)?.[1], 'the same code as the backend');
});

test('the settings section the website points to exists and holds the account panel', () => {
  const sections = read('../src/settings/sections.ts');
  assert.match(sections, /\['general', 'account', 'ai', 'usage'\]/);
  assert.match(sections, /case 'account': return text\('Account', '帳戶'\);/);
  assert.match(read('../src/settings/SettingsDialog.tsx'), /account: Account,/);
  assert.match(read('../src/settings/sections/Account.tsx'), /<AccountPanel \/>/);
  // Every "Upgrade to Pro" in a gated place leads there.
  assert.match(read('../src/components/ProUpgrade.tsx'), /onClick=\{\(\) => openSettings\('account'\)\}/);
});

// ---- The screens, rendered. The Tauri bridge answers what `answers` lists; anything else waits.
interface Call { command: string; args: Record<string, unknown> }
const calls: Call[] = [];
let answers: Record<string, unknown> = {};
Object.assign(globalThis, {
  __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: (command: string, args: Record<string, unknown>) => new Promise(resolve => {
      calls.push({ command, args });
      if (command in answers) resolve(answers[command]);
    }),
  },
  addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
});
Object.assign(document.documentElement, { dataset: {} });
const createPlain = document.createElement.bind(document);
document.createElement = (tag: string) => Object.assign(createPlain(tag), { style: { setProperty() {} }, scrollTo() {} });
Object.assign(document, { visibilityState: 'visible' });

const { UiLocaleProvider } = await import('../src/i18n/index.tsx');
const { SettingsProvider } = await import('../src/settings/SettingsContext.tsx');
const { default: AccountPanel } = await import('../src/components/AccountPanel.tsx');
const { default: OtherGoogleAccounts } = await import('../src/components/OtherGoogleAccounts.tsx');

async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 500 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), what);
}
const open: { unmount(): void }[] = [];
afterEach(() => { for (const root of open.splice(0)) root.unmount(); });

function show(node: ReactNode, commands: Record<string, unknown>) {
  calls.length = 0;
  answers = { get_settings: { values: {} }, ...commands };
  const container = document.createElement('div');
  const root = createRoot(container as unknown as HTMLElement);
  open.push(root);
  flushSync(() => root.render(createElement(UiLocaleProvider, null, createElement(SettingsProvider, null, node))));
  const named = (name: string) => byTag(container, 'button').filter(button => button.textContent === name);
  return {
    text: () => container.textContent,
    has: (name: string) => named(name).length > 0,
    click(name: string) {
      assert.equal(named(name).length, 1, `one "${name}" button`);
      press(named(name)[0]);
    },
  };
}
function press(button: Element) {
  const props = Object.entries(button).find(([key]) => key.startsWith('__reactProps$'))?.[1] as { onClick(): void };
  props.onClick();
}

test('a free account sees the offer, and Upgrade to Pro starts the Pro checkout', async () => {
  const page = show(createElement(AccountPanel), {
    account_status: status(),
    payments_start_checkout: { url: 'https://checkout.example/x', browser_opened: true, session_generation: 1, session_id: 's', already_subscribed: false },
  });
  await until(() => page.has('Upgrade to Pro'), 'the upgrade is offered');
  for (const line of ['HK$148 a month', 'HK$50 of JARVIS AI usage included every month', 'Notion, GitHub and Obsidian integrations', 'Automations: jobs that run on a schedule', 'Additional Google mailboxes']) {
    assert.ok(page.text().includes(line), line);
  }
  assert.ok(page.text().includes('Plan: Free'));
  assert.ok(!page.has('Manage subscription'), 'nothing to manage yet');
  page.click('Upgrade to Pro');
  await until(() => calls.some(call => call.command === 'payments_start_checkout'), 'checkout starts');
  assert.deepEqual(calls.find(call => call.command === 'payments_start_checkout')?.args, { tier: 'pro', locale: 'en' });
  await until(() => page.text().includes('Checkout opened in your browser.'), 'and says where it opened');
});

test('a Pro account sees Manage subscription and its allowance, not the offer', async () => {
  const page = show(createElement(AccountPanel), {
    account_status: status({ tier: 'pro', subscription_status: 'active', period_ends_at: '2027-01-04T00:00:00Z' }),
    payments_open_portal: { url: 'https://billing.example/x', browser_opened: true, session_generation: 1 },
  });
  await until(() => page.has('Manage subscription'), 'the portal is offered');
  assert.ok(!page.has('Upgrade to Pro'));
  assert.ok(page.text().includes('Plan: Pro'));
  assert.ok(page.text().includes('Pro includes HK$50 of JARVIS AI usage every month'));
  page.click('Manage subscription');
  await until(() => calls.some(call => call.command === 'payments_open_portal'), 'the portal opens');
});

test('signed out: sign in first; no checkout can be started', async () => {
  const page = show(createElement(AccountPanel), { account_status: status({ signed_in: false, email: null, tier: null, plan_checked: 'none' }) });
  await until(() => page.text().includes('Sign in first, then upgrade here.'), 'sign-in comes first');
  assert.ok(page.text().includes('HK$148 a month'), 'the offer is shown, to say what signing in leads to');
  assert.ok(!page.has('Upgrade to Pro') && !page.has('Manage subscription'));
  assert.ok(page.has('Continue with Google'));
});

const box = (over: Partial<MailAccount> = {}): MailAccount => ({ id: 'box-2', email: 'work@example.com', connected: true, last_synced: null, next_page_token: null, message_count: 12, calendar: true, extra: true, ...over });

test('without Pro an extra mailbox is kept and shown paused, and none can be added', async () => {
  const page = show(createElement(OtherGoogleAccounts, { accounts: [box()], canAdd: true, onChanged: async () => {} }), { account_status: status() });
  await until(() => page.text().includes('Paused until you upgrade'), 'the extra mailbox reads as paused');
  assert.ok(page.text().includes('work@example.com'), 'still listed: nothing is deleted');
  assert.ok(page.text().includes('Mail copies kept'));
  assert.ok(!page.has('Add another Google account'), 'a second mailbox needs Pro');
  assert.ok(page.has('Upgrade to Pro'));
  assert.ok(page.has('Disconnect'), 'it can still be removed');
});

test('with Pro the extra mailbox syncs as before and another can be added', async () => {
  const page = show(createElement(OtherGoogleAccounts, { accounts: [box()], canAdd: true, onChanged: async () => {} }), { account_status: status({ tier: 'pro' }) });
  await until(() => page.has('Add another Google account'), 'adding is open');
  assert.ok(!page.text().includes('Paused until you upgrade'));
  assert.ok(page.text().includes('Mail and calendar'));
});

// ---- The one-time notice after the update (review S6).
const nothing: ProPaused = { integrations: [], automations: 0, mailboxes: 0 };
const some: ProPaused = { integrations: ['Notion', 'GitHub'], automations: 2, mailboxes: 1 };

test('the paused notice is only for a free account with something paused, until dismissed', () => {
  assert.equal(showPausedNotice('free', some, false), true);
  assert.equal(showPausedNotice('free', nothing, false), false, 'nothing paused: nothing to say');
  assert.equal(showPausedNotice('free', some, true), false, 'dismissed stays dismissed');
  assert.equal(showPausedNotice('pro', some, false), false);
  assert.equal(showPausedNotice('open', some, false), false, 'a build without accounts sells nothing');
  assert.equal(showPausedNotice('free', null, false), false, 'not loaded yet');
  for (const one of [{ ...nothing, integrations: ['Obsidian'] }, { ...nothing, automations: 1 }, { ...nothing, mailboxes: 1 }]) {
    assert.equal(showPausedNotice('free', one, false), true, JSON.stringify(one));
  }
  assert.ok(!PRO_PAUSED_NOTICE_KEY.startsWith('account_'), 'the webview may not write account_ rows');
});

test('the paused notice says what is paused and that the data is kept, in English and written Chinese', () => {
  const english = pausedNoticeText(some, en);
  assert.deepEqual(english.lines, [
    'Your Notion and GitHub connections are paused.',
    '2 automations you created are paused.',
    '1 additional Google mailbox has stopped syncing.',
  ]);
  assert.match(english.kept, /nothing was deleted/);
  assert.match(english.kept, /HK\$148 a month/);
  assert.deepEqual(pausedNoticeText({ integrations: ['Obsidian'], automations: 1, mailboxes: 0 }, en).lines, ['Your Obsidian connection is paused.', '1 automation you created is paused.']);
  const chinese = pausedNoticeText(some, zh);
  assert.deepEqual(chinese.lines, ['你的 Notion、GitHub 連接已暫停。', '你建立的 2 項自動排程已暫停。', '1 個其他 Google 郵箱已停止同步。']);
  assert.match(chinese.kept, /沒有任何資料被刪除/);
  for (const line of [...chinese.lines, chinese.title, chinese.kept]) assert.doesNotMatch(line, /[嘅咗喺唔]/, 'written Chinese, not colloquial');
});

const { default: ProPausedNotice } = await import('../src/components/ProPausedNotice.tsx');

test('a free account with something paused sees the notice once; Not now is saved', async () => {
  const page = show(createElement(ProPausedNotice), { account_status: status(), pro_paused: some, set_user_preference: null });
  await until(() => page.has('Upgrade to Pro'), 'the notice shows');
  assert.ok(page.text().includes('Some features are now part of JARVIS Pro'));
  assert.ok(page.text().includes('nothing was deleted'));
  page.click('Not now');
  await until(() => !page.has('Upgrade to Pro'), 'dismissed');
  assert.deepEqual(calls.find(call => call.command === 'set_user_preference')?.args, { key: PRO_PAUSED_NOTICE_KEY, value: 'true' });
});

test('the notice stays away once dismissed, and for Pro', async () => {
  const dismissed = show(createElement(ProPausedNotice), { account_status: status(), pro_paused: some, get_settings: { values: { [PRO_PAUSED_NOTICE_KEY]: 'true' } } });
  await until(() => calls.some(call => call.command === 'pro_paused'), 'asked');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(!dismissed.has('Upgrade to Pro'));
  const pro = show(createElement(ProPausedNotice), { account_status: status({ tier: 'pro' }), pro_paused: some });
  await until(() => calls.some(call => call.command === 'account_status'), 'the plan was read');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(!pro.has('Upgrade to Pro'));
  assert.ok(!calls.some(call => call.command === 'pro_paused'), 'Pro is not asked what is paused');
});

test('the notice is in the workspace and the backend command is registered', () => {
  assert.match(read('../src/App.tsx'), /<ProPausedNotice \/>/);
  assert.match(read('../src-tauri/src/lib.rs'), /commands::account::pro_paused,/);
});

// ---- Review S7, the Account nav, and the plan read on focus.
test('a sync refused for Pro shows the upgrade line, never the raw code', () => {
  const page = read('../src/pages/EmailPage.tsx');
  const sync = page.slice(page.indexOf('async function sync('), page.indexOf('const addNeedsPro'));
  assert.match(sync, /const problem = isProRequired\(e\) \? proNoticeLine\("mailboxes", text\) : e;/);
  assert.match(sync, /throw problem;/);
  assert.match(sync, /String\(problem\)/);
  assert.doesNotMatch(sync, /throw e;|String\(e\)/);
});

test('a build without accounts shows no Account section; the plan is read again on focus', () => {
  const dialog = read('../src/settings/SettingsDialog.tsx');
  assert.match(dialog, /const accountShown = accountSectionVisible\(plan\.status\);/);
  assert.match(dialog, /navGroups\.map\(group =>/);
  assert.match(dialog, /searchRows\(query, ROWS, locale\)\.filter\(group => group\.section !== 'account' \|\| accountShown\)/);
  assert.doesNotMatch(dialog, /\{NAV_GROUPS\.map|NAV_GROUPS\.flat\(\)/, 'every nav list goes through navGroups');
  assert.match(read('../src/hooks/usePlan.ts'), /window\.addEventListener\('focus', focused\)/);
});
