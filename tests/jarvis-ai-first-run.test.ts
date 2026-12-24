import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { document } from './dom.ts';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { CurrentAi } from '../src/lib/ai-choice.ts';
import type { JarvisAiStatus } from '../src/lib/jarvis-ai-service.ts';
import type { JarvisAiStep } from '../src/hooks/useJarvisAiSetup.ts';

// JARVIS AI in first-run setup (ChooseAi, in QuickSetup and the mail
// wizard). What it does is a hook, rendered here for real against a Tauri
// bridge the test answers one command at a time; the JSX cannot be imported
// under node, so where it puts the hook's answers is checked in the source.

interface Pending { command: string; args: Record<string, unknown>; reply(value: unknown): void; refuse(reason: unknown): void }
const pending: Pending[] = [];
const sent: string[] = [];
const events = new EventTarget();
Object.assign(globalThis, {
  // lib/account.ts tells the rest of the app about a sign-in through window events.
  dispatchEvent: (event: Event) => events.dispatchEvent(event),
  __TAURI_INTERNALS__: {
    invoke: (command: string, args: Record<string, unknown>) => new Promise((reply, refuse) => { sent.push(command); pending.push({ command, args, reply, refuse }); }),
  },
});
const { useJarvisAiSetup, setupFailureLine } = await import('../src/hooks/useJarvisAiSetup.ts');
const { NOT_AVAILABLE, NOT_OFFERED, SIGN_IN_BROWSER_FAILED, SIGN_IN_PORTS_BUSY, SIGN_IN_TIMED_OUT, actionLabel, offered, signInFailureLine, status } = await import('../src/lib/jarvis-ai-service.ts');
const { jarvisAiAvailable } = await import('../src/settings/ai-choice.ts');

// What the hook writes to the console for a tester's report.
const warned: unknown[][] = [];
console.warn = (...said: unknown[]) => { warned.push(said); };

beforeEach(() => { pending.length = 0; sent.length = 0; warned.length = 0; });

const settle = () => new Promise(resolve => setTimeout(resolve, 20));
/** The oldest call of this command still waiting, taken off the list. */
function take(command: string): Pending {
  const at = pending.findIndex(call => call.command === command);
  assert.ok(at >= 0, `${command} was called`);
  return pending.splice(at, 1)[0];
}
async function answer(command: string, value: unknown) { take(command).reply(value); await settle(); }
async function refuse(command: string, reason: unknown) { take(command).refuse(reason); await settle(); }
const count = (command: string) => sent.filter(name => name === command).length;
const args = (command: string) => pending.find(call => call.command === command)?.args;

const en = (english: string) => english;
const zh = (_english: string, chinese: string) => chinese;
const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const SIGNED_OUT: JarvisAiStatus = { offered: true, signed_in: false, in_use: false, credit: null };
const SIGNED_IN: JarvisAiStatus = { offered: true, signed_in: true, in_use: false, credit: null };
const IN_USE: JarvisAiStatus = { offered: true, signed_in: true, in_use: true, credit: null };
// The server answered for the account that signed in, without JARVIS AI.
const NONE_FOR_ACCOUNT: JarvisAiStatus = { offered: false, signed_in: true, in_use: false, credit: null };
const ACCOUNT = { available: true, signed_in: true, email: 'alex@example.com', tier: 'free' };
const JARVIS_AI: CurrentAi = { provider: 'jarvis_ai', label: 'JARVIS AI', model: null, base_url: null };
// The backend's sentence for each refusal of a JARVIS AI request (ai/failure.rs reason_text), in English and in
// written Chinese. Each one of the service's own ends by sending the reader to Settings, which a first-run
// screen with the key list right below must not do.
const SENTENCES = {
  signed_out: ['Sign in to your JARVIS account to use JARVIS AI: open Settings, Your AI.', '請先登入 JARVIS 帳戶，才可使用 JARVIS AI：請開啟「設定」的「你的 AI」。'],
  not_entitled: ['No JARVIS AI credit is available for this account right now. Try again later, or use your own API key: open Settings, Your AI.', '這個帳戶目前沒有可用的 JARVIS AI 額度。請稍後再試，或改用自己的 API 密鑰：請開啟「設定」的「你的 AI」。'],
  credit_used: ['Your JARVIS AI trial credit is used up, so JARVIS AI has stopped. To keep going, use your own API key: open Settings, Your AI.', '你的 JARVIS AI 試用額度已用完，JARVIS AI 已停止服務。如要繼續使用，請改用自己的 API 密鑰：請開啟「設定」的「你的 AI」。'],
  cap_reached: ['Your JARVIS AI allowance for this period is used up, so JARVIS AI has stopped until the next period starts. Until then, use your own API key: open Settings, Your AI.', '你在本期的 JARVIS AI 額度已用完，JARVIS AI 會在下一期開始時恢復服務。在此之前，請改用自己的 API 密鑰：請開啟「設定」的「你的 AI」。'],
  suspended: ['JARVIS AI is suspended on this account. You can use your own API key instead: open Settings, Your AI.', '這個帳戶的 JARVIS AI 已被暫停。你可改用自己的 API 密鑰：請開啟「設定」的「你的 AI」。'],
  settle_balance: ['This account has an amount owing, so JARVIS AI has stopped. Your next top-up pays it off first, and JARVIS AI can be used again once it is paid off and credit is left: open Settings, Usage.', '這個帳戶有欠款，JARVIS AI 已停止服務。下一次增值會先償還欠款；欠款還清而仍有額度時，即可繼續使用 JARVIS AI：請開啟「設定」的「用量」。'],
  insufficient_credit: ['Your JARVIS AI credit left is not enough for this request. Top up to keep going: open Settings, Usage. If other requests are still running, try again once they finish.', '你的 JARVIS AI 額度餘額不足以支付這個請求。如要繼續使用，請增值：請開啟「設定」的「用量」。如有其他請求仍在進行，可待其完成後再試。'],
  paused: ['JARVIS AI is paused for now. Try again later, or use your own API key: open Settings, Your AI.', 'JARVIS AI 目前暫停服務。請稍後再試，或改用自己的 API 密鑰：請開啟「設定」的「你的 AI」。'],
  unavailable: ['JARVIS AI is not available just now. The problem is on our side, not with your account. Try again later, or use your own API key: open Settings, Your AI.', 'JARVIS AI 目前未能提供服務。問題出於我們的系統，與你的帳戶無關。請稍後再試，或改用自己的 API 密鑰：請開啟「設定」的「你的 AI」。'],
  // Not the service's own refusals: the sentences every provider shares, which offer "another model".
  rate_limited: ['JARVIS AI is limiting requests or is out of quota (429). Try again shortly, or pick another model.', 'JARVIS AI 暫時限速或額度不足（429），請稍後重試，或改用其他模型。'],
  unreachable: ['Could not reach JARVIS AI. Check the network, or pick another model.', '未能連接 JARVIS AI，請檢查網絡，或改用其他模型。'],
} as const;
type Refusal = keyof typeof SENTENCES;
/** How a refused test request arrives: the error card's data (ai/failure.rs Failure::to_error), whole, its sentence in the interface language. */
function refusal(code: Refusal, chinese = false): string {
  const model = { pick: { provider_type: 'jarvis_ai', base_url: null, endpoint_id: null, model_id: null }, provider: 'jarvis_ai', model: null, label: 'JARVIS AI' };
  return JSON.stringify({ jarvis_ai: { kind: 'failure', failure: { feature: 'other', model, code, capability: null, message: SENTENCES[code][chinese ? 1 : 0], provider_reason: null, alternatives: [], actions_ran: 0 } } });
}
const NO_CREDIT = refusal('not_entitled');
// What a sign-in that failed is rejected with (auth/cognito.rs) where it has no code of its own: the backend's words, in English only.
const SIGN_IN_FAILURES = ['Sign-in did not complete: access_denied', 'Token exchange failed: HTTP 502', 'Sign-in listener failed: connection reset'];
// The three ends of a sign-in the backend names by a code, each with its own line in both languages.
const SIGN_IN_CODES = {
  sign_in_timed_out: ['Sign-in ran out of time before you finished in the browser. If you created an account there, it was saved. Please sign in again.', '登入已逾時，未能及時在瀏覽器完成登入。如你剛才已建立帳戶，帳戶仍然有效，請再登入一次。'],
  sign_in_ports_busy: ['JARVIS could not start the sign-in: another program is using the ports it needs (47821 to 47823). Quit that program or restart your Mac, then sign in again.', '未能開始登入：另一個程式正在使用登入所需的連接埠（47821 至 47823）。請結束該程式或重新啟動 Mac，然後再登入。'],
  sign_in_browser_failed: ['JARVIS could not open your browser for the sign-in. Check that your Mac has a default web browser set, then sign in again.', '未能開啟瀏覽器以進行登入。請確認此 Mac 已設定預設網頁瀏覽器，然後再登入。'],
} as const;

/** The hook as ChooseAi mounts it: the first status read is answered with `first`, in a build that offers JARVIS AI unless it is the free build's answer. */
async function mount(first: JarvisAiStatus | 'unreadable') {
  const used: CurrentAi[] = [], failed: unknown[] = [], during: JarvisAiStep[] = [];
  let now!: ReturnType<typeof useJarvisAiSetup>;
  function Probe() { now = useJarvisAiSetup(ai => used.push(ai), (error, step) => { failed.push(error); during.push(step); }); return null; }
  const root = createRoot(document.createElement('div') as unknown as HTMLElement);
  flushSync(() => root.render(createElement(Probe)));
  assert.equal(now.offered, false, 'nothing is offered before the status is read');
  if (first === 'unreadable') await refuse('jarvis_ai_status', 'no such command'); else await answer('jarvis_ai_status', first);
  if (first === 'unreadable' || !first.offered) await answer('jarvis_ai_in_build', first !== NOT_OFFERED);
  return { used, failed, during, hook: () => now, unmount: () => flushSync(() => root.unmount()) };
}

test('first-run setup, Settings and the service module give one answer to "is JARVIS AI offered"', async () => {
  for (const [name, answered] of [['the free build', NOT_OFFERED], ['signed out', SIGNED_OUT], ['signed in', SIGNED_IN]] as const) {
    const screen = await mount(answered);
    const service = offered(); await answer('jarvis_ai_status', answered);
    const settings = status(); await answer('jarvis_ai_status', answered);
    assert.equal(screen.hook().offered, answered.offered, name);
    assert.equal(await service, answered.offered, name);
    assert.equal(jarvisAiAvailable(await settings), answered.offered, name);
    screen.unmount();
  }
  // One that could not be read, on this Mac or on the server (it then answers for the account without JARVIS AI), is
  // no offer to act on, but the option keeps its place on both screens and says it can be read again.
  for (const first of ['unreadable', NONE_FOR_ACCOUNT] as const) {
    const screen = await mount(first);
    assert.deepEqual([screen.hook().offered, screen.hook().unread], [true, true]);
    screen.unmount();
  }
  const service = offered(); await refuse('jarvis_ai_status', 'no such command');
  assert.equal(await service, false);
  assert.equal(jarvisAiAvailable(NOT_OFFERED), false);
  // One rule, not two copies of it.
  assert.match(source('../src/hooks/useJarvisAiSetup.ts'), /offered: jarvisAiAvailable\(status\)/);
  assert.match(source('../src/settings/sections/YourAi.tsx'), /const jarvis = jarvisAiAvailable\(jarvisAi\)/);
  assert.ok(!existsSync(new URL('../src/lib/jarvis-ai-offered.ts', import.meta.url)), 'the placeholder answer is gone');
});

test('a status that could not be read: the button reads it again from the server, and signs nobody in until it is read', async () => {
  const screen = await mount(NONE_FOR_ACCOUNT);
  for (const [again, unread] of [[NONE_FOR_ACCOUNT, true], [SIGNED_IN, false]] as const) {
    void screen.hook().use();
    await settle();
    assert.deepEqual([screen.hook().checking, screen.hook().step], [true, null], 'the button waits for the answer');
    assert.deepEqual(args('jarvis_ai_status'), { refresh: true }, 'not the answer the app holds for a minute');
    await answer('jarvis_ai_status', again);
    if (!again.offered) await answer('jarvis_ai_in_build', true);
    assert.deepEqual([screen.hook().offered, screen.hook().unread, screen.hook().checking], [true, unread, false]);
  }
  assert.deepEqual([count('account_sign_in'), count('choose_ai'), screen.failed], [0, 0, []]);
  // Read: the next press uses JARVIS AI.
  void screen.hook().use();
  await settle();
  assert.equal(screen.hook().step, 'test');
  screen.unmount();
  pending.length = 0;
});

test('not offered: the option is not drawn, and asking anyway signs nobody in and chooses nothing', async () => {
  const screen = await mount(NOT_OFFERED);
  assert.equal(screen.hook().offered, false);
  void screen.hook().use();
  await settle();
  await answer('jarvis_ai_status', NOT_OFFERED);
  await answer('jarvis_ai_status', NOT_OFFERED);
  assert.equal(count('account_sign_in') + count('choose_ai'), 0);
  assert.deepEqual(screen.used, []);
  assert.deepEqual(screen.failed, [NOT_AVAILABLE]);
  screen.unmount();
});

test('signed out: the browser sign-in comes first, then the short test; a second press starts nothing', async () => {
  const screen = await mount(SIGNED_OUT);
  assert.deepEqual([screen.hook().offered, screen.hook().signedIn, screen.hook().step], [true, false, null]);
  void screen.hook().use();
  await settle();
  assert.equal(screen.hook().step, 'sign-in', 'waiting for the browser');
  void screen.hook().use();
  await settle();
  assert.equal(count('jarvis_ai_status'), 2, 'the read on mount and one attempt');
  await answer('jarvis_ai_status', SIGNED_OUT);
  assert.deepEqual(args('account_sign_in'), { provider: null });
  await answer('account_sign_in', ACCOUNT);
  await answer('jarvis_ai_status', SIGNED_IN);
  assert.equal(screen.hook().step, 'test', 'the short test request is on its way');
  assert.deepEqual(screen.used, [], 'nothing is reported before the test answers');
  assert.deepEqual(args('choose_ai'), { choice: { provider: 'jarvis_ai' } });
  assert.deepEqual([count('account_sign_in'), count('choose_ai')], [1, 1]);
  screen.unmount();
});

test('success reports the AI now in use exactly once, and the option then reads as signed in', async () => {
  const screen = await mount(SIGNED_OUT);
  void screen.hook().use();
  await settle();
  await answer('jarvis_ai_status', SIGNED_OUT);
  await answer('account_sign_in', ACCOUNT);
  await answer('jarvis_ai_status', SIGNED_IN);
  await answer('choose_ai', JARVIS_AI);
  assert.deepEqual(screen.used, [JARVIS_AI], 'what choose_ai returned, as an own key reports it');
  assert.deepEqual(screen.failed, []);
  assert.equal(screen.hook().step, null);
  await answer('jarvis_ai_status', IN_USE);
  assert.equal(screen.hook().signedIn, true);
  assert.equal(count('choose_ai'), 1);
  screen.unmount();
});

test('signed in already: no browser, the test starts at once', async () => {
  const screen = await mount(SIGNED_IN);
  assert.equal(screen.hook().signedIn, true);
  void screen.hook().use();
  await settle();
  assert.equal(screen.hook().step, 'test');
  await answer('jarvis_ai_status', SIGNED_IN);
  await answer('choose_ai', JARVIS_AI);
  assert.equal(count('account_sign_in'), 0);
  assert.deepEqual(screen.used, [JARVIS_AI]);
  screen.unmount();
});

test('a refusal chooses nothing, tells the wizard nothing and leaves the screen ready for an own key', async () => {
  // The server has no JARVIS AI for the account that signed in.
  const none = await mount(SIGNED_OUT);
  void none.hook().use();
  await settle();
  await answer('jarvis_ai_status', SIGNED_OUT);
  await answer('account_sign_in', ACCOUNT);
  await answer('jarvis_ai_status', NONE_FOR_ACCOUNT);
  assert.deepEqual([count('choose_ai'), none.used.length, none.hook().step], [0, 0, null]);
  assert.deepEqual([none.failed, none.during], [[NOT_AVAILABLE], ['sign-in']]);
  assert.deepEqual(warned.splice(0), [['JARVIS AI setup failed', NOT_AVAILABLE]], 'what failed can be found in a tester\'s report');
  await answer('jarvis_ai_status', NONE_FOR_ACCOUNT);
  await answer('jarvis_ai_in_build', true);
  assert.deepEqual([none.hook().offered, none.hook().unread], [true, true], 'the option stays, to be read again');
  none.unmount();

  // The test request is refused: no credit for this account (a new account on a day no more is handed out, too).
  sent.length = 0;
  const credit = await mount(SIGNED_IN);
  void credit.hook().use();
  await settle();
  await answer('jarvis_ai_status', SIGNED_IN);
  await refuse('choose_ai', NO_CREDIT);
  assert.equal(count('choose_ai'), 1, 'tried once, never again on its own');
  assert.deepEqual([credit.used.length, credit.hook().step], [0, null]);
  assert.deepEqual([credit.failed, credit.during], [[NO_CREDIT], ['test']]);
  assert.equal(credit.hook().refused, 'not_entitled', 'the code, for the credit actions beside the line');
  assert.deepEqual(warned, [['JARVIS AI setup failed', NO_CREDIT]]);
  assert.equal(credit.hook().checking, false);
  assert.deepEqual(args('jarvis_ai_status'), { refresh: false }, 'the status as the app holds it: the account is still signed in');
  await answer('jarvis_ai_status', SIGNED_IN);
  assert.equal(credit.hook().offered, true, 'still there to try later');
  // The next attempt starts with no refusal on the screen.
  void credit.hook().use();
  await settle();
  assert.equal(credit.hook().refused, null);
  pending.length = 0;
  credit.unmount();

  // The browser sign-in came back without a session, or was never finished.
  for (const [left, reason] of [[() => answer('account_sign_in', { available: true, signed_in: false }), 'not_signed_in'], [() => refuse('account_sign_in', 'sign_in_cancelled'), 'sign_in_cancelled']] as const) {
    sent.length = 0;
    const unfinished = await mount(SIGNED_OUT);
    void unfinished.hook().use();
    await settle();
    await answer('jarvis_ai_status', SIGNED_OUT);
    await left();
    assert.deepEqual([count('choose_ai'), unfinished.used.length, unfinished.hook().step], [0, 0, null], reason);
    assert.deepEqual([unfinished.failed.map(String), unfinished.during], [[reason], ['sign-in']]);
    unfinished.unmount();
    pending.length = 0;
  }
});

test('a session the service no longer accepts: the server is asked, and the option asks for a sign-in again', async () => {
  const screen = await mount(SIGNED_IN);
  void screen.hook().use();
  await settle();
  await answer('jarvis_ai_status', SIGNED_IN);
  await refuse('choose_ai', refusal('signed_out'));
  assert.deepEqual([screen.used.length, screen.hook().step, screen.during], [0, null, ['test']]);
  assert.equal(setupFailureLine(screen.failed[0], en, screen.during[0]), 'Please sign in to your JARVIS account again.');
  // What the app holds may still say "signed in": the server is asked, and it ends a session it does not accept.
  assert.deepEqual(args('jarvis_ai_status'), { refresh: true });
  // Until it answers the button still reads "Use JARVIS AI", so it cannot be pressed.
  assert.deepEqual([screen.hook().signedIn, screen.hook().checking], [true, true]);
  sent.length = 0;
  void screen.hook().use();
  await settle();
  assert.deepEqual([sent, screen.hook().step, screen.failed.length], [[], null, 1], 'nothing starts');
  await answer('jarvis_ai_status', SIGNED_OUT);
  assert.deepEqual([screen.hook().offered, screen.hook().signedIn, screen.hook().checking], [true, false, false]);
  assert.equal(actionLabel(screen.hook().signedIn, en), 'Sign in to use JARVIS AI');
  // Pressing it again opens the browser.
  void screen.hook().use();
  await settle();
  assert.equal(screen.hook().step, 'sign-in');
  await answer('jarvis_ai_status', SIGNED_OUT);
  assert.equal(count('account_sign_in'), 1);
  screen.unmount();
  pending.length = 0;
});

test('the step follows what happens: signed in by what the screen last read, signed out by the fresh read', async () => {
  // Cancel works whenever a browser sign-in is really running.
  const screen = await mount(SIGNED_IN);
  void screen.hook().use();
  await settle();
  assert.equal(screen.hook().step, 'test', 'as far as the screen knows');
  await answer('jarvis_ai_status', SIGNED_OUT);
  assert.deepEqual([screen.hook().step, count('account_sign_in')], ['sign-in', 1], 'the browser is open: the step says so, and Cancel is there');
  flushSync(() => screen.hook().cancel());
  assert.deepEqual([screen.hook().step, count('account_cancel_sign_in')], [null, 1]);
  await answer('account_cancel_sign_in', null);
  await refuse('account_sign_in', 'sign_in_cancelled');
  assert.deepEqual([count('choose_ai'), screen.used, screen.failed], [0, [], []]);
  screen.unmount();
  pending.length = 0;

  // Leaving the screen ends that sign-in too.
  sent.length = 0;
  const left = await mount(SIGNED_IN);
  void left.hook().use();
  await settle();
  await answer('jarvis_ai_status', SIGNED_OUT);
  left.unmount();
  assert.equal(count('account_cancel_sign_in'), 1);
  pending.length = 0;

  // A sign-in another control ended, and what the backend says in English only, read as on any sign-in.
  for (const raw of ['sign_in_cancelled', ...SIGN_IN_FAILURES]) {
    sent.length = 0;
    const waited = await mount(SIGNED_IN);
    void waited.hook().use();
    await settle();
    await answer('jarvis_ai_status', SIGNED_OUT);
    await refuse('account_sign_in', raw);
    assert.deepEqual([waited.failed, waited.during, waited.hook().step], [[raw], ['sign-in'], null], raw);
    assert.equal(setupFailureLine(waited.failed[0], zh, waited.during[0]), '登入未完成，請再試一次。', raw);
    waited.unmount();
    pending.length = 0;
  }
});

test('Cancel before the browser opens: it never opens', async () => {
  const screen = await mount(SIGNED_OUT);
  void screen.hook().use();
  await settle();
  assert.equal(screen.hook().step, 'sign-in');
  // The status the sign-in starts from has not been answered yet.
  flushSync(() => screen.hook().cancel());
  await answer('jarvis_ai_status', SIGNED_OUT);
  await settle();
  assert.deepEqual([count('account_sign_in'), count('choose_ai'), screen.used, screen.failed, screen.hook().step], [0, 0, [], [], null]);
  assert.deepEqual(warned, [], 'what the user cancelled is not a failure');
  screen.unmount();
  pending.length = 0;
});

test('a sign-in that failed reads as not finished in the interface language, never as the backend\'s English', async () => {
  for (const raw of SIGN_IN_FAILURES) {
    sent.length = 0;
    const screen = await mount(SIGNED_OUT);
    void screen.hook().use();
    await settle();
    await answer('jarvis_ai_status', SIGNED_OUT);
    await refuse('account_sign_in', raw);
    assert.deepEqual([count('choose_ai'), screen.used.length, screen.hook().step], [0, 0, null], raw);
    assert.deepEqual([screen.failed, screen.during], [[raw], ['sign-in']], raw);
    // A screen in written Chinese.
    assert.equal(setupFailureLine(screen.failed[0], zh, screen.during[0]), '登入未完成，請再試一次。', raw);
    assert.equal(setupFailureLine(screen.failed[0], en, screen.during[0]), 'Sign-in did not finish. Please try again.', raw);
    screen.unmount();
    pending.length = 0;
  }
  // No JARVIS AI for the account that signed in is not a sign-in that failed.
  assert.equal(setupFailureLine(NOT_AVAILABLE, zh, 'sign-in'), '目前未能讀取 JARVIS AI 的狀態，請再試一次。');
});

test('a sign-in that ran out of time, found its ports taken or could not open a browser says which, and what to do', async () => {
  for (const [code, lines] of Object.entries(SIGN_IN_CODES)) {
    sent.length = 0;
    const screen = await mount(SIGNED_OUT);
    void screen.hook().use();
    await settle();
    await answer('jarvis_ai_status', SIGNED_OUT);
    await refuse('account_sign_in', code);
    assert.deepEqual([count('choose_ai'), screen.used.length, screen.hook().step], [0, 0, null], code);
    assert.deepEqual([screen.failed, screen.during], [[code], ['sign-in']], code);
    assert.deepEqual([setupFailureLine(screen.failed[0], en, screen.during[0]), setupFailureLine(screen.failed[0], zh, screen.during[0])], lines, code);
    // Written Chinese, never colloquial.
    assert.doesNotMatch(lines[1], /[嘅咗唔冇啲喺嚟]/, code);
    screen.unmount();
    pending.length = 0;
  }
  // Trying again cannot free a port or set a browser: those two lines say what can.
  assert.match(SIGN_IN_CODES.sign_in_ports_busy.join(' '), /Quit that program or restart your Mac.*請結束該程式或重新啟動 Mac/);
  assert.match(SIGN_IN_CODES.sign_in_browser_failed.join(' '), /default web browser.*預設網頁瀏覽器/);
  // The codes and the ports named are the backend's own (auth/cognito.rs).
  const cognito = source('../src-tauri/src/auth/cognito.rs');
  for (const [name, code] of [['SIGN_IN_TIMED_OUT', SIGN_IN_TIMED_OUT], ['SIGN_IN_PORTS_BUSY', SIGN_IN_PORTS_BUSY], ['SIGN_IN_BROWSER_FAILED', SIGN_IN_BROWSER_FAILED]]) {
    assert.match(cognito, new RegExp(`pub const ${name}: &str = "${code}";`), name);
  }
  assert.deepEqual([SIGN_IN_TIMED_OUT, SIGN_IN_PORTS_BUSY, SIGN_IN_BROWSER_FAILED], Object.keys(SIGN_IN_CODES));
  assert.match(cognito, /pub const LOOPBACK_PORTS: \[u16; 3\] = \[47821, 47822, 47823\];/);
  // The time-out is the backend's own value now, not its cancel value, which stays "nothing to show".
  assert.match(cognito, /FlowError::TimedOut => AccountError::Failed\(SIGN_IN_TIMED_OUT\.to_string\(\)\),/);
  // The account's own sign-in controls word the same ends the same way, and anything else as not finished.
  for (const [code, lines] of Object.entries(SIGN_IN_CODES)) assert.deepEqual([signInFailureLine(code, en), signInFailureLine(code, zh)], lines, code);
  for (const raw of [...SIGN_IN_FAILURES, 'not_signed_in', 'Accounts are not configured for this build.']) {
    assert.deepEqual([signInFailureLine(raw, en), signInFailureLine(raw, zh)], ['Sign-in did not finish. Please try again.', '登入未完成，請再試一次。'], raw);
  }
});

test('Cancel ends the sign-in in the backend too, and what the user cancelled is not an error', async () => {
  const screen = await mount(SIGNED_OUT);
  void screen.hook().use();
  await settle();
  await answer('jarvis_ai_status', SIGNED_OUT);
  assert.equal(screen.hook().step, 'sign-in');
  flushSync(() => screen.hook().cancel());
  assert.equal(screen.hook().step, null, 'the screen is free at once');
  assert.equal(count('account_cancel_sign_in'), 1, 'the backend is told, so its wait and its port are let go');
  await answer('account_cancel_sign_in', null);
  // The backend ends the wait with the value it also uses when another control ends the sign-in.
  await refuse('account_sign_in', 'sign_in_cancelled');
  assert.equal(count('choose_ai'), 0);
  assert.deepEqual([screen.used, screen.failed], [[], []], 'the user pressed Cancel here: no line');
  assert.equal(setupFailureLine('sign_in_cancelled', en, 'sign-in'), 'Sign-in did not finish. Please try again.', 'the same value with no Cancel pressed here is a sign-in another control ended (the refusals test above)');
  screen.unmount();
  pending.length = 0;
});

test('a sign-in that finishes after Cancel chooses nothing, whatever the backend did with the cancel', async () => {
  const screen = await mount(SIGNED_OUT);
  void screen.hook().use();
  await settle();
  await answer('jarvis_ai_status', SIGNED_OUT);
  flushSync(() => screen.hook().cancel());
  // The cancel could not be delivered: the screen stays free and nothing is reported.
  await refuse('account_cancel_sign_in', 'no such command');
  assert.equal(screen.hook().step, null);
  await answer('account_sign_in', ACCOUNT);
  await answer('jarvis_ai_status', SIGNED_IN);
  await settle();
  assert.equal(count('choose_ai'), 0);
  assert.deepEqual([screen.used, screen.failed], [[], []], 'neither a success nor an error');
  screen.unmount();
  pending.length = 0;

  // Once the test request is out it is not abandoned: no cancel is sent, and its answer is reported.
  sent.length = 0;
  const testing = await mount(SIGNED_IN);
  void testing.hook().use();
  await settle();
  await answer('jarvis_ai_status', SIGNED_IN);
  flushSync(() => testing.hook().cancel());
  assert.equal(testing.hook().step, 'test');
  assert.equal(count('account_cancel_sign_in'), 0);
  await answer('choose_ai', JARVIS_AI);
  assert.deepEqual(testing.used, [JARVIS_AI]);
  testing.unmount();
});

test('a screen that was left reports nothing, and a sign-in it was waiting for is ended in the backend', async () => {
  const screen = await mount(SIGNED_IN);
  void screen.hook().use();
  await settle();
  await answer('jarvis_ai_status', SIGNED_IN);
  screen.unmount();
  assert.equal(count('account_cancel_sign_in'), 0, 'a test request is not a sign-in');
  await answer('choose_ai', JARVIS_AI);
  assert.deepEqual([screen.used, screen.failed], [[], []]);

  // Left while the browser was open: the backend's wait and its port are let go, and what the sign-in ends with is nothing here.
  sent.length = 0; pending.length = 0;
  const waiting = await mount(SIGNED_OUT);
  void waiting.hook().use();
  await settle();
  await answer('jarvis_ai_status', SIGNED_OUT);
  assert.equal(waiting.hook().step, 'sign-in');
  waiting.unmount();
  assert.equal(count('account_cancel_sign_in'), 1);
  await answer('account_cancel_sign_in', null);
  await refuse('account_sign_in', 'sign_in_cancelled');
  assert.deepEqual([count('choose_ai'), waiting.used, waiting.failed], [0, [], []]);

  // Left with nothing going on: nothing is cancelled.
  sent.length = 0; pending.length = 0;
  const idle = await mount(SIGNED_OUT);
  idle.unmount();
  assert.equal(count('account_cancel_sign_in'), 0);
});

test('every refusal has its line in both languages, and none sends a first-run user to Settings', () => {
  assert.equal(setupFailureLine(NOT_AVAILABLE, en, 'sign-in'), 'The status of JARVIS AI could not be read just now. Please try again.');
  assert.equal(setupFailureLine(NOT_AVAILABLE, zh, 'sign-in'), '目前未能讀取 JARVIS AI 的狀態，請再試一次。');
  // Not finished, and ended by another control: the same line.
  for (const reason of ['not_signed_in', 'sign_in_cancelled']) {
    assert.equal(setupFailureLine(reason, en, 'sign-in'), 'Sign-in did not finish. Please try again.');
    assert.equal(setupFailureLine(reason, zh, 'sign-in'), '登入未完成，請再試一次。');
  }
  // A refused test request: the reason its code gives, and the key list right below, not the backend's sentence.
  // No credit to use (founder decision 2026-12-03: automatic trials are off): the request for test credit and a top-up are beside the line.
  const account = ['This account has no JARVIS AI credit to use right now. You can request free test credit or top up, or use your own API key below.', '這個帳戶目前沒有可用的 JARVIS AI 額度。你可申請免費測試額度或增值，亦可在下方使用自己的 API 密鑰。'];
  const owing = ['This account has an amount owing, so JARVIS AI has stopped. A top-up pays it off first, and JARVIS AI can be used again once it is cleared and credit is left. You can also use your own API key below.', '這個帳戶有欠款，JARVIS AI 已停止服務。增值會先用於償還欠款；欠款還清而仍有額度時，即可再使用 JARVIS AI。你亦可在下方使用自己的 API 密鑰。'];
  const service = ['JARVIS AI is temporarily unavailable. You can use your own API key below, or try again later.', 'JARVIS AI 暫時未能使用。你可在下方使用自己的 API 密鑰，或稍後再試。'];
  const other = ['JARVIS AI could not be tested just now. You can use your own API key below, or try again later.', '目前未能測試 JARVIS AI。你可在下方使用自己的 API 密鑰，或稍後再試。'];
  // The request never left this Mac: an own key would not get through either.
  const network = ['Could not reach JARVIS AI. Check the network connection and try again.', '未能連接 JARVIS AI。請檢查網絡連線後再試。'];
  const lines: Record<Refusal, readonly string[]> = {
    signed_out: ['Please sign in to your JARVIS account again.', '請重新登入 JARVIS 帳戶。'],
    not_entitled: account, credit_used: account, cap_reached: account, insufficient_credit: account,
    settle_balance: owing,
    suspended: ['This account cannot use JARVIS AI. You can use your own API key below.', '這個帳戶不能使用 JARVIS AI。你可在下方使用自己的 API 密鑰。'],
    paused: service, unavailable: service,
    rate_limited: other, unreachable: network,
  };
  for (const code of Object.keys(SENTENCES) as Refusal[]) {
    assert.deepEqual([setupFailureLine(refusal(code), en, 'test'), setupFailureLine(refusal(code, true), zh, 'test')], lines[code], code);
    for (const line of lines[code]) {
      assert.doesNotMatch(line, /Settings|設定|another model|其他模型/, `${code}: the key list is on this screen`);
      // True of an account never given any, of one that used its own up, and on a day no more is handed out: no amount,
      // no date, and no promise that credit will be given. "Free test credit" names the request beside the line, nothing more.
      assert.doesNotMatch(line.replace('free test credit', '').replace('免費測試額度', ''), /US\$|HK\$|\bfree\b|免費|trial|試用|allowance|period|本期|will be|approved|獲批|\d/i, code);
      assert.doesNotMatch(line, /[嘅咗唔冇啲喺嚟]/, code);
    }
    if (code !== 'signed_out' && code !== 'unreachable') assert.match(lines[code].join(' '), /your own API key below.*在下方使用自己的 API 密鑰/, code);
  }
  // A sign-in another control ended reads the same whatever the step was.
  assert.deepEqual([setupFailureLine('sign_in_cancelled', en, 'test'), setupFailureLine('sign_in_cancelled', zh, 'test')], ['Sign-in did not finish. Please try again.', '登入未完成，請再試一次。']);
  // Anything else is never shown as it came: the backend's words may be in one language only.
  for (const raw of ['network down', '未能讀取所選 AI。', new Error('no such command')]) {
    assert.deepEqual([setupFailureLine(raw, en, 'test'), setupFailureLine(raw, zh, 'test')], other, String(raw));
  }
});

test('the button says what pressing it does, in the words Settings uses', () => {
  assert.deepEqual([actionLabel(false, en), actionLabel(false, zh)], ['Sign in to use JARVIS AI', '登入以使用 JARVIS AI']);
  assert.deepEqual([actionLabel(true, en), actionLabel(true, zh)], ['Use JARVIS AI', '使用 JARVIS AI']);
  assert.match(source('../src/settings/ai/JarvisAiCard.tsx'), /: actionLabel\(status\.signed_in, text\);/);
});

const chooseAi = source('../src/components/ChooseAi.tsx');

const option = chooseAi.slice(chooseAi.indexOf('{jarvis.offered && <section'), chooseAi.indexOf('</section>}'));
const count_of = (text: string, part: string) => text.split(part).length - 1;

test('the option is drawn only when offered, once, above the services a key is brought for', () => {
  assert.match(chooseAi, /const jarvis = useJarvisAiSetup\(used, \(e, during\) => setJarvisError\(setupFailureLine\(e, text, during\)\)\);/);
  assert.equal(count_of(chooseAi, 'className="choose-ai-jarvis"'), 1);
  assert.match(chooseAi, /\n {4}\{jarvis\.offered && <section className="choose-ai-jarvis" aria-labelledby="choose-ai-jarvis-name">\n/);
  assert.ok(chooseAi.indexOf('{jarvis.offered && <section') < chooseAi.indexOf('<fieldset className="choose-ai-options"'), 'the first choice');
  // The region has a name.
  assert.ok(option.includes('<h3 id="choose-ai-jarvis-name">JARVIS AI</h3>'));
  // A button of its own, not one more radio of the key list.
  // Unavailable while an own key is tested; while its own work runs it is dimmed and keeps the keyboard focus.
  assert.match(option, /<button ref=\{jarvisButton\} type="button" className="setup-primary" disabled=\{!!ownBusy\} aria-disabled=\{!!jarvis\.step \|\| jarvis\.checking \|\| undefined\} aria-describedby="choose-ai-jarvis-about" onClick=\{chooseJarvisAi\}>\{jarvis\.unread \? text\('Retry', '重試'\) : actionLabel\(jarvis\.signedIn, text\)\}<\/button>/);
  assert.doesNotMatch(option, /type="radio"/);
  assert.match(option, /<p className="setup-hint" role="note">\{disclosure\(text\)\}<\/p>/, 'what it sends where, in the service module\'s words');
  // Waiting for the browser can be given up; nothing else can.
  assert.match(option, /\{jarvis\.step === 'sign-in' && <button type="button" onClick=\{cancelJarvisSignIn\}>\{text\('Cancel sign-in', '取消登入'\)\}<\/button>\}/);
});

test('while JARVIS AI signs in or is tested, the own-key path and the wizard wait', () => {
  assert.match(chooseAi, /const jarvisBusy = jarvis\.step === 'sign-in' \? text\('Signing in', '登入中'\) : jarvis\.step === 'test' \? text\('Testing', '測試中'\) : '';/);
  assert.match(chooseAi, /const busy = ownBusy \|\| jarvisBusy;/);
  // The wizard's own buttons.
  assert.match(chooseAi, /useEffect\(\(\) => \{ onBusyChange\?\.\(!!busy\); \}, \[busy\]\);/);
  // No own-key action starts: loading models and the key's test both go through `run`.
  assert.match(chooseAi, /async function run\(label: string, action: \(\) => Promise<void>\) \{\n {4}if \(busy\) return;\n/);
  // The services and everything under them cannot be changed.
  assert.match(chooseAi, /<fieldset className="choose-ai-options" disabled=\{!!busy\}>/);
  assert.match(chooseAi, /<button type="button" className="setup-primary" disabled=\{!ready \|\| !!busy\} onClick=\{testAndUse\}>/);
  // Every own-key control follows the two together. The own-key state alone is read in three places:
  // where the two are joined, the JARVIS AI button (above), and the own-key progress line.
  assert.equal(count_of(chooseAi, 'ownBusy'), 5, 'declared, joined, the JARVIS AI button, and twice in its own line');
  assert.match(chooseAi, /\n {4}\{ownBusy && <p role="status">\{ownBusy\}…<\/p>\}\n/);
  assert.equal(count_of(chooseAi, 'disabled={!!busy'), 12, 'the list and each control under it, and the credit actions after a refusal');
});

test('what JARVIS AI is doing, and what came of it, is said at the option and to a screen reader', () => {
  // Progress inside the option, as a status; the browser hint is part of it.
  assert.ok(option.includes("      {jarvis.step && <div role=\"status\">\n        <p>{jarvisBusy}…</p>\n        {jarvis.step === 'sign-in' && <p className=\"setup-hint\">{t('signingIn')}</p>}\n      </div>}\n"));
  // The refusal and the success directly under it, above the key list; a refusal stays when the option leaves with the offer.
  const under = chooseAi.slice(chooseAi.indexOf('</section>}'), chooseAi.indexOf('<fieldset className="choose-ai-options"'));
  // Under the refusal, what the account can do about it (JarvisAiCreditActions): only after one, and only while offered.
  assert.equal(under, '</section>}\n    {jarvisError && <p ref={jarvisAlert} tabIndex={-1} className="setup-error choose-ai-jarvis-said" role="alert">{jarvisError}</p>}\n    {jarvis.offered && jarvis.refused && <JarvisAiCreditActions code={jarvis.refused} credit={jarvis.credit} disabled={!!busy} onCredit={() => void jarvis.reread()} />}\n    {notice && jarvisChosen && <p className="setup-notice choose-ai-jarvis-said" role="status">{notice}</p>}\n    ');
  assert.match(chooseAi, /const jarvisChosen = current\?\.provider === 'jarvis_ai';/);
  // An own key's lines stay below the key.
  const below = chooseAi.slice(chooseAi.lastIndexOf('onClick={testAndUse}'));
  assert.ok(below.includes('    {error && <p className="setup-error" role="alert">{error}</p>}\n    {notice && !jarvisChosen && <p className="setup-notice" role="status">{notice}</p>}\n'));
  assert.equal(count_of(chooseAi, '{notice}'), 2);
  assert.equal(count_of(chooseAi, '{jarvisError}'), 1);
});

test('the keyboard focus is not lost when Cancel or the option leaves the screen', () => {
  // Cancel goes with the wait: the focus returns to the option's own button.
  assert.match(chooseAi, /function cancelJarvisSignIn\(\) \{\n {4}jarvis\.cancel\(\);\n {4}jarvisButton\.current\?\.focus\(\);\n {2}\}/);
  // The option left with a refusal: the focus goes to the line that says so, above the key list.
  assert.match(chooseAi, /useEffect\(\(\) => \{ if \(!jarvis\.offered && jarvisError\) jarvisAlert\.current\?\.focus\(\); \}, \[jarvis\.offered\]\);/);
});

test('JARVIS AI and an own key finish the same way: one piece of code tells the wizard', () => {
  assert.match(chooseAi, /function used\(chosen: CurrentAi\) \{\n {4}setCurrent\(chosen\); setApiKey\(''\); setConsent\(false\); setJarvisError\(''\);\n {4}setNotice\(chosenNotice\(chosen, text\)\);\n {4}onChosen\?\.\(chosen\);\n {2}\}/);
  assert.equal(count_of(chooseAi, 'onChosen?.(chosen)'), 1, 'the wizard is told in one place');
  assert.equal(count_of(chooseAi, 'setNotice(chosenNotice('), 1);
  // The own key's test ends in it, and so does the hook (the first test above).
  assert.match(chooseAi, /if \(!mounted\.current\) return;\n {6}used\(chosen\);/);
  // A new attempt starts from a clean line, as an own key's test does.
  assert.match(chooseAi, /function chooseJarvisAi\(\) \{\n {4}if \(jarvis\.step \|\| jarvis\.checking\) return;\n {4}setError\(''\); setNotice\(''\); setJarvisError\(''\);\n {4}void jarvis\.use\(\);\n {2}\}/);
});

test('both wizards mount the same step, with nothing that could turn the option off in one of them', () => {
  // What a wizard passes in is told things; nothing it passes decides whether the option is drawn.
  assert.match(chooseAi, /export default function ChooseAi\(\{ onChosen, onBusyChange, onJarvisAiOffered \}: \{ onChosen\?: \(ai: CurrentAi\) => void; onBusyChange\?: \(busy: boolean\) => void; onJarvisAiOffered\?: \(offered: boolean\) => void \}\) \{/);
  assert.equal((chooseAi.match(/onJarvisAiOffered/g) ?? []).length, 4, 'named in the comment and the signature, and used once: to report');
  assert.match(chooseAi, /useEffect\(\(\) => \{ onJarvisAiOffered\?\.\(jarvis\.offered\); \}, \[jarvis\.offered\]\);/);
  assert.match(source('../src/pages/QuickSetup.tsx'), /<ChooseAi onChosen=\{\(\) => setAiReady\(true\)\} onBusyChange=\{setAiBusy\} onJarvisAiOffered=\{setJarvisAi\} \/>/);
  assert.match(source('../src/pages/OnboardingWizard.tsx'), /<ChooseAi onChosen=\{\(\) => void verifyMail\(\)\} onBusyChange=\{setLocalBusy\} \/>/);
  for (const wizard of ['../src/pages/QuickSetup.tsx', '../src/pages/OnboardingWizard.tsx']) {
    assert.equal((source(wizard).match(/<ChooseAi /g) ?? []).length, 1, wizard);
    assert.doesNotMatch(source(wizard), /useJarvisAiSetup|choose-ai-jarvis/, wizard);
  }
});

test('the copy reads correctly offered and not offered, and not offered is the text as it was', () => {
  // ChooseAi's opening line.
  assert.ok(chooseAi.includes("text(`Choose ${jarvis.offered ? 'JARVIS AI, or ' : ''}the AI you already use. Only this AI is used for the assistant, voice replies and mail. You can change it later in Settings.`, `請選擇${jarvis.offered ? ' JARVIS AI，或' : ''}你已在使用的 AI。AI 助理、語音回覆及電郵都只會使用這一個 AI，之後可在設定中更換。`)"));
  // QuickSetup's step 1 sentence follows the option on the screen (what ChooseAi reports, and nothing else), and is the old sentence when there is none.
  const quick = source('../src/pages/QuickSetup.tsx');
  assert.match(quick, /const \[jarvisAi, setJarvisAi\] = useState\(false\);/);
  assert.equal((quick.match(/setJarvisAi/g) ?? []).length, 2, 'set only by what ChooseAi reports');
  assert.ok(quick.includes("<p>{jarvisAi\n          ? text('Use JARVIS AI, which needs no API key, or the AI you already have: paste its key, tick the box and choose Test and use this AI.', '你可使用無須 API 密鑰的 JARVIS AI，或使用你已有的 AI：貼上密鑰，剔選方格，再按「測試並使用這個 AI」。')\n          : text('JARVIS uses the AI you already have. Paste its key, tick the box and choose Test and use this AI.', 'JARVIS 會使用你已有的 AI。請貼上密鑰，剔選方格，再按「測試並使用這個 AI」。')}</p>"));
});

test('the option promises no credit and names no amount, price, model or region', () => {
  // Signed out, and signed in already: nobody signed in is told to sign in.
  assert.ok(option.includes("<p id=\"choose-ai-jarvis-about\">{jarvis.signedIn\n        ? text('No API key needed. JARVIS tests that your account can use it.', '無須 API 密鑰。JARVIS 會測試你的帳戶能否使用。')\n        : text('No API key needed. Sign in with a JARVIS account, and JARVIS tests that the account can use it.', '無須 API 密鑰。以 JARVIS 帳戶登入後，JARVIS 會測試該帳戶能否使用。')}</p>"));
  const quick = source('../src/pages/QuickSetup.tsx');
  // The hook names the server's refusal codes and the catalog keys of its lines; what it says is checked line by line above.
  const hook = source('../src/hooks/useJarvisAiSetup.ts').replaceAll("'credit_used'", '').replaceAll("'insufficient_credit'", '').replaceAll("'firstRunNoCredit'", '').replace('credit: status.credit', '')
    .replace(/\/\*\*\n \* A refused test request on this screen\.[\s\S]*?\*\/\n/, '').replace("// The code the last attempt's test request was refused with: what the account can do about it is offered beside the line.", '');
  for (const said of [option, quick, hook]) {
    assert.doesNotMatch(said, /US\$|HK\$|\bfree\b|免費|trial|試用|credit|額度|creditLine|Bedrock|Qwen|DeepSeek|Nova|Tokyo|東京/i);
    assert.doesNotMatch(said, /[嘅咗唔冇啲喺嚟]/);
    assert.doesNotMatch(said, /<select/);
  }
});
