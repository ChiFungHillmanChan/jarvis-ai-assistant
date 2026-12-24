import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { byTag, document, Element } from './dom.ts';
import './tsx.ts';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { Failure, FailureCode, Pick } from '../src/lib/ai-error.ts';

// The error card rendered for real (the rules it draws from are pinned in
// ai-error.test.ts): what it offers someone whose request failed, by the
// kind of failure and by whose model it was.
let locale = 'en';
Object.assign(globalThis, {
  __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (command: string) => (command === 'get_settings' ? { values: { ui_locale: locale } } : null),
  },
  addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
});
Object.assign(document.documentElement, { dataset: {} });

const { UiLocaleProvider, useUiLocale } = await import('../src/i18n/index.tsx');
const { SettingsProvider } = await import('../src/settings/SettingsContext.tsx');
const { default: ModelErrorCard } = await import('../src/components/ModelErrorCard.tsx');

async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 500 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), what);
}
const open: { unmount(): void }[] = [];
afterEach(() => { for (const root of open.splice(0)) root.unmount(); });
const handlers = (node: Element) => Object.entries(node).find(([key]) => key.startsWith('__reactProps$'))?.[1] as Record<string, (event?: unknown) => void>;

/** JARVIS AI, the only AI of someone who followed the default setup: no other model to offer. */
const jarvisAi = (code: FailureCode, over: Partial<Failure> = {}): Failure => ({
  feature: 'chat',
  model: { pick: { provider_type: 'jarvis_ai', base_url: null, endpoint_id: null, model_id: null }, provider: 'jarvis_ai', model: null, label: 'JARVIS AI' },
  code,
  capability: null,
  message: 'JARVIS AI could not answer just now. Try again shortly, or pick another model.',
  alternatives: [],
  actions_ran: 0,
  ...over,
});
/** A model on the user's own key. */
const ownKey = (code: FailureCode, over: Partial<Failure> = {}): Failure => jarvisAi(code, {
  model: { pick: { provider_type: 'openai', base_url: null, endpoint_id: null, model_id: 'gpt' }, provider: 'openai', model: 'gpt', label: 'GPT (OpenAI (GPT))' },
  message: 'GPT (OpenAI (GPT)) could not answer just now. Try again shortly, or pick another model.',
  ...over,
});
const claude = { pick: { provider_type: 'claude', base_url: null, endpoint_id: null, model_id: null }, label: 'Claude (Anthropic Claude)', saves_at: null };

/** The card on screen once the interface language is known. */
async function show(failure: Failure, onRetry: (pick: Pick | null) => Promise<void> | void = () => {}, language = 'en') {
  locale = language;
  let ui!: ReturnType<typeof useUiLocale>;
  const Probe = () => { ui = useUiLocale(); return null; };
  const container = document.createElement('div');
  const root = createRoot(container as unknown as HTMLElement);
  open.push(root);
  flushSync(() => root.render(createElement(UiLocaleProvider, null, createElement(Probe),
    createElement(SettingsProvider, null, createElement(ModelErrorCard, { failure, onRetry })))));
  await until(() => ui.ready && ui.locale === language, `the interface is in ${language}`);
  const named = (name: string) => byTag(container, 'button').filter(button => button.textContent === name);
  return {
    text: () => container.textContent ?? '',
    has: (name: string) => named(name).length > 0,
    canClick: (name: string) => named(name).some(button => button.getAttribute('disabled') === null),
    click(name: string) {
      assert.equal(named(name).length, 1, `one "${name}" button on the card`);
      handlers(named(name)[0]).onClick();
    },
  };
}

// The failures that can pass without the user changing anything
// (src-tauri/src/ai/failure.rs: the service is busy, down, unreachable, or
// returned nothing).
const PASSING: FailureCode[] = ['rate_limited', 'unreachable', 'empty_reply', 'server_error', 'failed', 'unavailable', 'paused'];
// The ones the user has to resolve first: sending the same request again
// gets the same answer.
const NEEDS_THE_USER: FailureCode[] = ['signed_out', 'not_entitled', 'credit_used', 'cap_reached', 'suspended', 'settle_balance', 'insufficient_credit', 'too_long', 'no_key', 'bad_key', 'bad_request', 'not_found', 'disabled', 'unsupported', 'no_model', 'google_content'];

test('a passing failure with no other model to offer can be sent again from the card', async () => {
  const sent: (Pick | null)[] = [];
  let answer!: () => void;
  const page = await show(jarvisAi('server_error'), pick => { sent.push(pick); return new Promise<void>(resolve => { answer = resolve; }); });
  assert.ok(page.has('Try again'), page.text());
  page.click('Try again');
  assert.deepEqual(sent, [null], 'the same request, on the saved choice');
  await until(() => !page.canClick('Try again'), 'not sent twice while it runs');
  page.click('Try again');
  assert.equal(sent.length, 1);
  answer();
  await until(() => page.canClick('Try again'), 'offered again once it has ended');

  for (const code of PASSING) assert.ok((await show(jarvisAi(code))).has('Try again'), code);
  for (const code of PASSING) assert.ok((await show(ownKey(code))).has('Try again'), `${code} on the user's own key`);
});

test('a failure the user has to resolve first offers no resend', async () => {
  for (const code of NEEDS_THE_USER) assert.ok(!(await show(jarvisAi(code))).has('Try again'), code);
  for (const code of NEEDS_THE_USER) assert.ok(!(await show(ownKey(code))).has('Try again'), `${code} on the user's own key`);
});

test('nothing is sent again after an action ran, and other models are offered as before', async () => {
  const acted = await show(jarvisAi('server_error', { actions_ran: 1 }));
  assert.ok(!acted.has('Try again'));
  assert.ok(acted.text().includes('Actions already carried out are kept.'), acted.text());

  const picks: (Pick | null)[] = [];
  const offered = await show(ownKey('server_error', { alternatives: [claude] }), pick => { picks.push(pick); });
  assert.ok(offered.text().includes('Run this request on another model (your saved choice stays as it is):'));
  assert.ok(!offered.has('Try again'), 'the card of someone with another model is as it was');
  offered.click('Claude (Anthropic Claude)');
  await until(() => picks.length === 1, 'the picked model runs it');
  assert.deepEqual(picks, [claude.pick]);
});

test('a JARVIS AI user is not told to add an API key', async () => {
  const addKey = 'No other model with a saved key can run this request. Add a key in Settings → Your AI.';
  for (const code of [...PASSING, ...NEEDS_THE_USER]) {
    const page = await show(jarvisAi(code));
    assert.ok(!page.text().includes(addKey), code);
    assert.ok(!page.text().includes('Add a key'), code);
  }
  // Someone on their own keys has a place to add one, and is still told.
  assert.ok((await show(ownKey('server_error'))).text().includes(addKey));
  assert.ok((await show(ownKey('bad_key'))).text().includes(addKey));
  // Credit is still offered where credit resolves it.
  const refused = await show(jarvisAi('credit_used'));
  assert.ok(refused.has('Top up') && !refused.has('Try again'));
});

test('a resend that is refused says why, and the card is in the interface language', async () => {
  const refusing = await show(jarvisAi('unavailable'), () => Promise.reject('Another assistant task is running. Please try again when it finishes.'));
  refusing.click('Try again');
  await until(() => refusing.text().includes('Another assistant task is running. Please try again when it finishes.'), refusing.text());
  assert.ok(refusing.canClick('Try again'));

  const zh = await show(jarvisAi('unavailable'), () => {}, 'zh-HK');
  assert.ok(zh.has('重試'), zh.text());
  assert.ok(!zh.text().includes('加入密鑰'), zh.text());
  assert.ok((await show(ownKey('unavailable'), () => {}, 'zh-HK')).text().includes('沒有其他已儲存密鑰的模型可以執行這個請求。請在「設定 → 你的 AI」加入密鑰。'));
});
