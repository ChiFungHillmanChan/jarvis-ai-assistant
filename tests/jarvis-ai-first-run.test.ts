import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { document } from './dom.ts';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { CurrentAi } from '../src/lib/ai-choice.ts';
import type { JarvisAiStatus } from '../src/lib/jarvis-ai-service.ts';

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
const { NOT_AVAILABLE, NOT_OFFERED, actionLabel, offered, status } = await import('../src/lib/jarvis-ai-service.ts');
const { jarvisAiAvailable } = await import('../src/settings/ai-choice.ts');

beforeEach(() => { pending.length = 0; sent.length = 0; });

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
// How a refused test request arrives (ai/failure.rs): the sentence is the backend's, in the interface language.
const NO_CREDIT = JSON.stringify({ jarvis_ai: { kind: 'failure', failure: { code: 'not_entitled', message: 'No JARVIS AI credit is available for this account right now.', provider_reason: null } } });

/** The hook as ChooseAi mounts it: the first status read is answered with `first`. */
async function mount(first: JarvisAiStatus | 'unreadable') {
  const used: CurrentAi[] = [], failed: unknown[] = [];
  let now!: ReturnType<typeof useJarvisAiSetup>;
  function Probe() { now = useJarvisAiSetup(ai => used.push(ai), error => failed.push(error)); return null; }
  const root = createRoot(document.createElement('div') as unknown as HTMLElement);
  flushSync(() => root.render(createElement(Probe)));
  assert.equal(now.offered, false, 'nothing is offered before the status is read');
  if (first === 'unreadable') await refuse('jarvis_ai_status', 'no such command'); else await answer('jarvis_ai_status', first);
  return { used, failed, hook: () => now, unmount: () => flushSync(() => root.unmount()) };
}

test('first-run setup, Settings and the service module give one answer to "is JARVIS AI offered"', async () => {
  for (const [name, answered] of [['the free build', NOT_OFFERED], ['signed out', SIGNED_OUT], ['signed in', SIGNED_IN], ['no JARVIS AI for the account', NONE_FOR_ACCOUNT]] as const) {
    const screen = await mount(answered);
    const service = offered(); await answer('jarvis_ai_status', answered);
    const settings = status(); await answer('jarvis_ai_status', answered);
    assert.equal(screen.hook().offered, answered.offered, name);
    assert.equal(await service, answered.offered, name);
    assert.equal(jarvisAiAvailable(await settings), answered.offered, name);
    screen.unmount();
  }
  // A status that cannot be read is no offer, everywhere.
  const screen = await mount('unreadable');
  const service = offered(); await refuse('jarvis_ai_status', 'no such command');
  assert.equal(screen.hook().offered, false);
  assert.equal(await service, false);
  assert.equal(jarvisAiAvailable(NOT_OFFERED), false);
  screen.unmount();
  // One rule, not two copies of it.
  assert.match(source('../src/hooks/useJarvisAiSetup.ts'), /offered: jarvisAiAvailable\(status\)/);
  assert.match(source('../src/settings/sections/YourAi.tsx'), /const jarvis = jarvisAiAvailable\(jarvisAi\)/);
  assert.ok(!existsSync(new URL('../src/lib/jarvis-ai-offered.ts', import.meta.url)), 'the placeholder answer is gone');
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
  assert.deepEqual(none.failed, [NOT_AVAILABLE]);
  await answer('jarvis_ai_status', NONE_FOR_ACCOUNT);
  assert.equal(none.hook().offered, false, 'the option leaves with the offer; the line stays with the screen');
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
  assert.deepEqual(credit.failed, [NO_CREDIT]);
  await answer('jarvis_ai_status', SIGNED_IN);
  assert.equal(credit.hook().offered, true, 'still there to try later');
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
    assert.deepEqual(unfinished.failed.map(String), [reason]);
    unfinished.unmount();
    pending.length = 0;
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
  // The backend ends the wait with the value it also uses when the wait runs out.
  await refuse('account_sign_in', 'sign_in_cancelled');
  assert.equal(count('choose_ai'), 0);
  assert.deepEqual([screen.used, screen.failed], [[], []], 'the user pressed Cancel here: no line');
  assert.equal(setupFailureLine('sign_in_cancelled', en), 'Sign-in did not finish. Please try again.', 'the same value with no Cancel pressed is the wait running out (the refusals test above)');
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

test('a screen that was left reports nothing', async () => {
  const screen = await mount(SIGNED_IN);
  void screen.hook().use();
  await settle();
  await answer('jarvis_ai_status', SIGNED_IN);
  screen.unmount();
  await answer('choose_ai', JARVIS_AI);
  assert.deepEqual([screen.used, screen.failed], [[], []]);
});

test('every refusal has its line in both languages, from the service module or the backend', () => {
  assert.equal(setupFailureLine(NOT_AVAILABLE, en), 'JARVIS AI is not available for this account right now.');
  assert.equal(setupFailureLine(NOT_AVAILABLE, zh), '這個帳戶目前未能使用 JARVIS AI。');
  // Not finished, and given up after the wait: the same line.
  for (const reason of ['not_signed_in', 'sign_in_cancelled']) {
    assert.equal(setupFailureLine(reason, en), 'Sign-in did not finish. Please try again.');
    assert.equal(setupFailureLine(reason, zh), '登入未完成，請再試一次。');
  }
  // A refused test request is the backend's sentence, already in the interface language.
  assert.equal(setupFailureLine(NO_CREDIT, zh), 'No JARVIS AI credit is available for this account right now.');
  assert.equal(setupFailureLine('network down', en), 'network down');
});

test('the button says what pressing it does, in the words Settings uses', () => {
  assert.deepEqual([actionLabel(false, en), actionLabel(false, zh)], ['Sign in to use JARVIS AI', '登入以使用 JARVIS AI']);
  assert.deepEqual([actionLabel(true, en), actionLabel(true, zh)], ['Use JARVIS AI', '使用 JARVIS AI']);
  assert.match(source('../src/settings/ai/JarvisAiCard.tsx'), /: actionLabel\(status\.signed_in, text\);/);
});

const chooseAi = source('../src/components/ChooseAi.tsx');

test('the option is drawn only when offered, once, above the services a key is brought for', () => {
  assert.match(chooseAi, /const jarvis = useJarvisAiSetup\(used, e => setError\(setupFailureLine\(e, text\)\)\);/);
  assert.equal((chooseAi.match(/className="choose-ai-jarvis"/g) ?? []).length, 1);
  assert.match(chooseAi, /\n {4}\{jarvis\.offered && <section className="choose-ai-jarvis" aria-labelledby="choose-ai-jarvis-name">\n/);
  assert.ok(chooseAi.indexOf('{jarvis.offered && <section') < chooseAi.indexOf('<fieldset className="choose-ai-options"'), 'the first choice');
  // A button of its own, not one more radio of the key list.
  const option = chooseAi.slice(chooseAi.indexOf('{jarvis.offered && <section'), chooseAi.indexOf('</section>}'));
  // Unavailable while an own key is tested; while its own work runs it is dimmed and keeps the keyboard focus.
  assert.match(option, /<button type="button" className="setup-primary" disabled=\{!!ownBusy\} aria-disabled=\{!!jarvis\.step \|\| undefined\} aria-describedby="choose-ai-jarvis-about" onClick=\{chooseJarvisAi\}>\{actionLabel\(jarvis\.signedIn, text\)\}<\/button>/);
  assert.doesNotMatch(option, /type="radio"/);
  assert.match(option, /<p className="setup-hint" role="note">\{disclosure\(text\)\}<\/p>/, 'what it sends where, in the service module\'s words');
  // Waiting for the browser can be given up; nothing else can.
  assert.match(option, /\{jarvis\.step === 'sign-in' && <button type="button" onClick=\{jarvis\.cancel\}>\{text\('Cancel sign-in', '取消登入'\)\}<\/button>\}/);
  // While it works, the key list below and the wizard's own buttons wait, as during an own key's test.
  assert.match(chooseAi, /const busy = ownBusy \|\| \(jarvis\.step === 'sign-in' \? text\('Signing in', '登入中'\) : jarvis\.step === 'test' \? text\('Testing', '測試中'\) : ''\);/);
  assert.match(chooseAi, /useEffect\(\(\) => \{ onBusyChange\?\.\(!!busy\); \}, \[busy\]\);/);
});

test('JARVIS AI and an own key finish the same way: one piece of code tells the wizard', () => {
  assert.match(chooseAi, /function used\(chosen: CurrentAi\) \{\n {4}setCurrent\(chosen\); setApiKey\(''\); setConsent\(false\);\n {4}setNotice\(chosenNotice\(chosen, text\)\);\n {4}onChosen\?\.\(chosen\);\n {2}\}/);
  assert.equal((chooseAi.match(/onChosen\?\.\(chosen\)/g) ?? []).length, 1, 'the wizard is told in one place');
  assert.equal((chooseAi.match(/setNotice\(chosenNotice\(/g) ?? []).length, 1);
  // The own key's test ends in it, and so does the hook (the first test above).
  assert.match(chooseAi, /if \(!mounted\.current\) return;\n {6}used\(chosen\);/);
  // A new attempt starts from a clean line, as an own key's test does.
  assert.match(chooseAi, /function chooseJarvisAi\(\) \{\n {4}if \(jarvis\.step\) return;\n {4}setError\(''\); setNotice\(''\);\n {4}void jarvis\.use\(\);\n {2}\}/);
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
  const option = chooseAi.slice(chooseAi.indexOf('{jarvis.offered && <section'), chooseAi.indexOf('</section>}'));
  assert.ok(option.includes("text('No API key needed. Sign in with a JARVIS account, and JARVIS tests that the account can use it.', '無須 API 密鑰。以 JARVIS 帳戶登入後，JARVIS 會測試該帳戶能否使用。')"));
  const quick = source('../src/pages/QuickSetup.tsx');
  for (const said of [option, quick, source('../src/hooks/useJarvisAiSetup.ts')]) {
    assert.doesNotMatch(said, /US\$|HK\$|\bfree\b|免費|trial|試用|credit|額度|creditLine|Bedrock|Qwen|DeepSeek|Nova|Tokyo|東京/i);
    assert.doesNotMatch(said, /[嘅咗唔冇啲喺嚟]/);
    assert.doesNotMatch(said, /<select/);
  }
});
