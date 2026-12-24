import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import { NOT_AVAILABLE, NOT_OFFERED, actionLabel, cancelSignIn, creditLine, disclosure, offered, refusalLine, signInAndUse, signInCancelled, status, type JarvisAiCredit, type JarvisAiStatus } from '../src/lib/jarvis-ai-service.ts';
import { jarvisAiAvailable } from '../src/settings/ai-choice.ts';
import { gateScreen } from '../src/lib/paywall.ts';
import { providerLabel } from '../src/lib/usage.ts';
import { chainLabel } from '../src/settings/advanced-chain.ts';
import type { AccountStatus } from '../src/lib/types.ts';

(globalThis as unknown as { window: EventTarget }).window = new EventTarget();
afterEach(() => clearMocks());

const en = (english: string) => english;
const zh = (_english: string, chinese: string) => chinese;
// The server's automatic trial (GET /me `jarvisAi`), a quarter of it used.
const trial: JarvisAiCredit = { entitled: true, state: 'grant_trial', used_micros: 250_000, cap_micros: 1_000_000, paused: false, period_ends_at: '2027-01-01T09:30:00.000Z' };
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** A backend that answers jarvis_ai_status with `now` (a list: one answer per call, the last one repeated) and records every command. */
function backend(now: JarvisAiStatus | JarvisAiStatus[], answers: Record<string, (args: unknown) => unknown> = {}) {
  const calls: { command: string; args: unknown }[] = [];
  mockIPC((command, args) => {
    calls.push({ command, args });
    if (command === 'jarvis_ai_status') return Array.isArray(now) ? (now.length > 1 ? now.shift() : now[0]) : now;
    if (answers[command]) return answers[command](args);
    throw new Error(`unexpected command: ${command}`);
  });
  return calls;
}

test('the free build offers no JARVIS AI: no card, no sign-in, nothing chosen', async () => {
  const calls = backend(NOT_OFFERED);
  assert.equal(await offered(), false);
  assert.equal(jarvisAiAvailable(await status()), false);
  assert.equal(jarvisAiAvailable(null), false, 'not read yet is no card either');
  await assert.rejects(signInAndUse(), error => error === NOT_AVAILABLE);
  assert.deepEqual(calls.map(call => call.command), ['jarvis_ai_status', 'jarvis_ai_status', 'jarvis_ai_status'], 'neither account_sign_in nor choose_ai was called');
});

test('a status that cannot be read is no offer', async () => {
  mockIPC(() => { throw new Error('no such command'); });
  assert.equal(await offered(), false);
});

test('the Settings card and its face are drawn only when the build offers JARVIS AI', () => {
  const yourAi = read('../src/settings/sections/YourAi.tsx');
  assert.match(yourAi, /const jarvis = jarvisAiAvailable\(jarvisAi\)/);
  assert.match(yourAi, /\.\.\.\(jarvis \? \[\{ id: 'jarvis' as const/, 'the face is listed only when offered');
  assert.match(yourAi, /\{card === 'jarvis' && jarvis && <JarvisAiCard /, 'and so is its detail');
  assert.match(yourAi, /optionStatus\(true\)\.then\(setJarvisAi\)/, 'a failed read keeps it, to be read again (jarvis-ai-unread.test.ts)');
  // JARVIS AI is named in no other screen of the app outside its own files.
  for (const path of ['../src/components/AccountPanel.tsx', '../src/components/PaywallGate.tsx', '../src/components/SidebarAccount.tsx']) {
    assert.doesNotMatch(read(path), /JARVIS AI/, path);
  }
});

test('signed out: the browser sign-in comes first, then JARVIS AI is chosen through choose_ai', async () => {
  const account: Partial<AccountStatus> = { available: true, signed_in: true, email: 'a@example.com', tier: 'free' };
  const calls = backend({ offered: true, signed_in: false, in_use: false, credit: null }, {
    account_sign_in: () => account,
    choose_ai: () => ({ provider: 'jarvis_ai', label: 'JARVIS AI', model: null, base_url: null }),
  });
  await signInAndUse('google');
  assert.deepEqual(calls, [
    { command: 'jarvis_ai_status', args: { refresh: false } },
    { command: 'account_sign_in', args: { provider: 'google' } },
    { command: 'jarvis_ai_status', args: { refresh: false } },
    { command: 'choose_ai', args: { choice: { provider: 'jarvis_ai' } } },
  ]);
});

test('a server that reports no JARVIS AI for the account that signed in: nothing is chosen, and the line says so', async () => {
  const account = { available: true, signed_in: true, email: 'a@example.com' };
  const calls = backend([
    { offered: true, signed_in: false, in_use: false, credit: null },
    { offered: false, signed_in: true, in_use: false, credit: null },
  ], { account_sign_in: () => account });
  const error = await signInAndUse().then(() => null, reason => reason);
  assert.equal(error, NOT_AVAILABLE);
  assert.ok(!calls.some(call => call.command === 'choose_ai'));
  assert.equal(await offered(), false, 'first-run setup and Settings get the same answer');
  // The server always has JARVIS AI for an account: an answer without it is one it could not read (infra/lambda/me).
  assert.equal(refusalLine(error, en), 'The status of JARVIS AI could not be read just now. Please try again.');
  assert.equal(refusalLine(error, zh), '目前未能讀取 JARVIS AI 的狀態，請再試一次。');
  assert.equal(refusalLine('not_signed_in', zh), '登入未完成，請再試一次。');
  assert.equal(refusalLine('anything else', en), null);
});

test('signed in: no sign-in, and the caller\'s own way of saving a choice is used', async () => {
  const calls = backend({ offered: true, signed_in: true, in_use: false, credit: trial });
  const chosen: unknown[] = [];
  await signInAndUse(undefined, async choice => { chosen.push(choice); });
  assert.deepEqual(chosen, [{ provider: 'jarvis_ai' }]);
  assert.deepEqual(calls.map(call => call.command), ['jarvis_ai_status']);
});

test('the caller is told just before a browser sign-in starts, and only then; it can still stop it', async () => {
  const account: Partial<AccountStatus> = { available: true, signed_in: true, email: 'a@example.com', tier: 'free' };
  const answers = { account_sign_in: () => account, choose_ai: () => ({ provider: 'jarvis_ai', label: 'JARVIS AI', model: null, base_url: null }) };
  // Signed out by the status read here, whatever the caller last saw.
  let calls = backend({ offered: true, signed_in: false, in_use: false, credit: null }, answers);
  const seen: string[][] = [];
  await signInAndUse(undefined, undefined, () => { seen.push(calls.map(call => call.command)); });
  assert.deepEqual(seen, [['jarvis_ai_status']], 'once, after the status and before account_sign_in');
  assert.deepEqual(calls.map(call => call.command), ['jarvis_ai_status', 'account_sign_in', 'jarvis_ai_status', 'choose_ai']);
  // What it throws ends the attempt before the browser opens.
  calls = backend({ offered: true, signed_in: false, in_use: false, credit: null }, answers);
  await assert.rejects(signInAndUse(undefined, undefined, () => { throw 'stopped'; }), error => error === 'stopped');
  assert.deepEqual(calls.map(call => call.command), ['jarvis_ai_status']);
  // Signed in: no browser, so nothing is told.
  calls = backend({ offered: true, signed_in: true, in_use: false, credit: trial }, answers);
  await signInAndUse(undefined, undefined, () => assert.fail('no sign-in starts'));
  assert.deepEqual(calls.map(call => call.command), ['jarvis_ai_status', 'choose_ai']);
  // Not offered: the same.
  backend(NOT_OFFERED);
  await assert.rejects(signInAndUse(undefined, undefined, () => assert.fail('no sign-in starts')), error => error === NOT_AVAILABLE);
});

test('cancelling a sign-in that waits for the browser: the wait ends, nothing is chosen, and it is not an error', async () => {
  // The backend holds account_sign_in until the cancel command arrives, then
  // ends it with its sentinel, as auth/cognito.rs does.
  let end: (reason: unknown) => void = () => {};
  const calls = backend({ offered: true, signed_in: false, in_use: false, credit: null }, {
    account_sign_in: () => new Promise((_, reject) => { end = reject; }),
    account_cancel_sign_in: () => { end('sign_in_cancelled'); },
  });
  const waiting = signInAndUse().then(() => 'chosen', error => error);
  while (!calls.some(call => call.command === 'account_sign_in')) await new Promise(resolve => setTimeout(resolve, 0));
  await cancelSignIn();
  const error = await waiting;
  assert.equal(signInCancelled(error), true);
  assert.equal(refusalLine(error, en), null, 'no sentence: a cancel is not an error');
  assert.deepEqual(calls.map(call => call.command), ['jarvis_ai_status', 'account_sign_in', 'account_cancel_sign_in'], 'nothing was chosen');
  // Only the sentinel counts as a cancel.
  for (const other of [NOT_AVAILABLE, 'not_signed_in', new Error('sign_in_cancelled later'), null, undefined]) assert.equal(signInCancelled(other), false);
});

test('cancelling with no sign-in waiting asks the backend, which does nothing', async () => {
  const calls = backend(NOT_OFFERED, { account_cancel_sign_in: () => null });
  await cancelSignIn();
  assert.deepEqual(calls.map(call => call.command), ['account_cancel_sign_in']);
});

test('a cancelled or failed sign-in chooses nothing', async () => {
  const calls = backend({ offered: true, signed_in: false, in_use: false, credit: null }, {
    account_sign_in: () => { throw 'sign_in_cancelled'; },
  });
  await assert.rejects(signInAndUse(), error => String(error) === 'sign_in_cancelled');
  assert.ok(!calls.some(call => call.command === 'choose_ai'));

  clearMocks();
  const again = backend({ offered: true, signed_in: false, in_use: false, credit: null }, {
    account_sign_in: () => ({ available: true, signed_in: false }),
  });
  await assert.rejects(signInAndUse(), error => String(error) === 'not_signed_in');
  assert.ok(!again.some(call => call.command === 'choose_ai'));
});

test('a test request the server refuses rejects with its reason, and nothing more is tried', async () => {
  const refused = JSON.stringify({ jarvis_ai: { kind: 'failure', failure: { code: 'not_entitled', message: 'No JARVIS AI credit is available for this account right now.' } } });
  const calls = backend({ offered: true, signed_in: true, in_use: false, credit: null }, { choose_ai: () => { throw refused; } });
  await assert.rejects(signInAndUse(), error => String(error) === refused);
  assert.deepEqual(calls.map(call => call.command), ['jarvis_ai_status', 'choose_ai']);
});

test('the credit line is the server\'s figures, to the cent, in both languages', () => {
  assert.equal(creditLine(trial, en), 'US$0.75 of US$1.00 JARVIS AI credit left.');
  assert.equal(creditLine(trial, zh), 'JARVIS AI 額度尚餘 US$0.75（共 US$1.00）。');
  // Rounded down to the cent, never up: the line never shows more than there is.
  assert.equal(creditLine({ ...trial, used_micros: 240_001 }, en), 'US$0.75 of US$1.00 JARVIS AI credit left.');
  assert.equal(creditLine({ ...trial, used_micros: 990_000 }, en), 'US$0.01 of US$1.00 JARVIS AI credit left.');
  // Something left, under a cent.
  for (const used of [990_001, 999_999]) {
    assert.equal(creditLine({ ...trial, used_micros: used }, en), 'Less than US$0.01 of US$1.00 JARVIS AI credit left.');
    assert.equal(creditLine({ ...trial, used_micros: used }, zh), 'JARVIS AI 額度尚餘不足 US$0.01（共 US$1.00）。');
  }
  // Used up, the server still reports the trial as entitled: the figures say so.
  // What was used can pass the limit (requests in flight together): never a negative amount.
  for (const used of [1_000_000, 1_000_001, 99_000_000]) {
    assert.doesNotMatch(creditLine({ ...trial, used_micros: used }, en), /-|US\$/);
    assert.equal(creditLine({ ...trial, used_micros: used }, en), 'Your JARVIS AI credit is used up.');
    assert.equal(creditLine({ ...trial, used_micros: used }, zh), '你的 JARVIS AI 額度已用完。');
  }
  assert.equal(creditLine(null, en), '', 'nothing reported, nothing shown');
  assert.equal(creditLine({ ...trial, cap_micros: 0 }, en), '', 'no limit reported, no figure made up');
});

test('the credit line says why an account cannot use the service', () => {
  assert.equal(creditLine({ ...trial, paused: true }, en), 'JARVIS AI is temporarily paused. Please try again later.');
  assert.equal(creditLine({ ...trial, paused: true }, zh), 'JARVIS AI 暫時停止服務，請稍後再試。');
  assert.equal(creditLine({ ...trial, entitled: false, state: 'suspended' }, en), 'JARVIS AI is suspended on this account.');
  assert.equal(creditLine({ ...trial, entitled: false, state: 'suspended' }, zh), '這個帳戶的 JARVIS AI 已被暫停。');
  // Suspended and paused at once: the server refuses for the suspension first.
  assert.equal(creditLine({ ...trial, entitled: false, state: 'suspended', paused: true }, en), 'JARVIS AI is suspended on this account.');
  // entitled false, state "none": a trial that ended and an account never
  // given one look the same, so the line is true of both and names no trial.
  const none: JarvisAiCredit = { entitled: false, state: 'none', used_micros: 0, cap_micros: 0, paused: false, period_ends_at: null };
  assert.equal(creditLine(none, en), 'No JARVIS AI credit is available for this account right now.');
  assert.equal(creditLine(none, zh), '這個帳戶目前沒有可用的 JARVIS AI 額度。');
  assert.doesNotMatch(creditLine(none, en) + creditLine(none, zh), /trial|試用/i);
});

test('the disclosure says exactly what happens, in two plain sentences', () => {
  assert.equal(disclosure(en), 'With JARVIS AI, your requests go through JARVIS\'s server to AI models on AWS Bedrock. Their content is not stored; JARVIS keeps usage figures with your account ID and the time.');
  assert.equal(disclosure(zh), '使用 JARVIS AI 時，你的請求會經 JARVIS 的伺服器傳送至 AWS Bedrock 上的 AI 模型。請求內容不會被儲存；JARVIS 會保留用量數字，連同你的帳戶識別碼及時間。');
  // What is kept is named in full; no region and no model maker is.
  for (const said of [disclosure(en), disclosure(zh)]) assert.doesNotMatch(said, /only usage|只會保留|Tokyo|Singapore|東京|新加坡|Qwen|DeepSeek|Nova/i);
});

// Since v1.0.1 the accounts build sells Pro: it names the plan, offers the
// upgrade and opens "Manage subscription", like the billing build.
test('an accounts build names the plan, sells Pro and manages the subscription', () => {
  const panel = read('../src/components/AccountPanel.tsx');
  assert.doesNotMatch(panel, /!status\.accounts_only &&/);
  assert.match(panel, /<p style=\{styles\.hint\}>\{t\("planLabel"/);
  assert.match(panel, /\{offer === "manage" && \(\s*<button[^>]*onClick=\{\(\) => void manageSubscription\(\)\}>\{t\("manageSubscription"\)\}/);
  assert.match(panel, /paymentsStartCheckout\("pro", locale\)/);
});

test('the Settings card: sign in when signed out, use it when signed in, the disclosure and the credit', () => {
  const card = read('../src/settings/ai/JarvisAiCard.tsx');
  assert.match(card, /: actionLabel\(status\.signed_in, text\);/);
  assert.deepEqual([actionLabel(false, en), actionLabel(false, zh)], ['Sign in to use JARVIS AI', '登入以使用 JARVIS AI']);
  assert.deepEqual([actionLabel(true, en), actionLabel(true, zh)], ['Use JARVIS AI', '使用 JARVIS AI']);
  assert.match(card, /disclosure\(text\)/);
  assert.match(card, /creditLine\(status\.credit, text\)/);
  assert.match(card, /if \(!signInCancelled\(e\)\) setError\(/, 'a cancelled sign-in is no error');
  // While the browser is open for the sign-in, the card offers to cancel it.
  assert.match(card, /setWaiting\(!status\.signed_in\)/);
  assert.match(card, /\{waiting && <Button kind="quiet" onClick=\{cancelSignIn\}>\{text\('Cancel sign-in', '取消登入'\)\}<\/Button>\}/);
  assert.match(card, /choice => \{ setWaiting\(false\); return onTestAndUse\(choice\); \}/, 'signed in: the wait is over, and the choice is saved through the same path as every other');
  // Paused for everyone: not shown as ready, in use or not.
  assert.match(card, /const paused = status\.signed_in && status\.credit\?\.paused === true/);
  assert.match(card, /!paused && <p id="ai-jarvis-in-use"/);
  assert.match(card, /disabled=\{paused\}/);
  assert.match(card, /refusalLine\(e, text\) \?\? saveErrorLine\(e, text\)/, 'its own refusals are worded in both languages');
  assert.doesNotMatch(card, /<select|access_token|Bearer/);
  // Written Chinese, never colloquial Cantonese.
  for (const source of [card, read('../src/lib/jarvis-ai-service.ts')]) assert.doesNotMatch(source, /[嘅咗唔冇啲喺嚟]/);
});

test('an accounts build without the paywall lets everyone in; every other build gates as before', () => {
  const free: AccountStatus = { available: true, signed_in: true, email: 'a@example.com', tier: 'free', subscription_status: null, trial_ends_at: null, period_ends_at: null, cancel_at_period_end: false, trial_days: 28, plan_checked: 'live' };
  const tester = { ...free, accounts_only: true };
  assert.equal(gateScreen(tester, null), 'open', 'a signed-in free account reaches the app');
  assert.equal(gateScreen({ ...tester, signed_in: false, tier: null, plan_checked: 'none' }, null), 'open', 'signing in is optional: your own key works without an account');
  assert.equal(gateScreen({ ...tester, tier: null, plan_checked: 'none' }, null), 'open', 'offline too');
  assert.equal(gateScreen({ ...tester, tier: 'pro' }, 'waiting'), 'open');
  assert.equal(gateScreen(null, null), 'checking');
  // The billing build: unchanged, with the field absent or false.
  for (const billing of [free, { ...free, accounts_only: false }]) {
    assert.equal(gateScreen(billing, null), 'offer');
    assert.equal(gateScreen({ ...billing, signed_in: false, tier: null, plan_checked: 'none' }, null), 'sign-in');
    assert.equal(gateScreen({ ...billing, tier: null, plan_checked: 'none' }, null), 'offline');
  }
  // Only the exact flag opens it.
  assert.equal(gateScreen({ ...free, accounts_only: 'yes' as unknown as boolean }, null), 'offer');
});

test('usage and the provider order name the service', () => {
  assert.equal(providerLabel('jarvis_ai', en), 'JARVIS AI');
  assert.equal(chainLabel({ position: 0, provider_type: 'jarvis_ai', enabled: true }, null, en), 'JARVIS AI');
});
