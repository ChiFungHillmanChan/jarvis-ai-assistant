import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { byTag, document, type Element } from './dom.ts';
import './tsx.ts';
import { createElement, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { AiModelCatalog } from '../src/lib/ai-models.ts';
import type { JarvisAiStatus } from '../src/lib/jarvis-ai-service.ts';

// One status read that failed must not take JARVIS AI off the screen. GET /me
// answers without JARVIS AI when the server could not read it (a moment's
// fault), and the app then reported "not offered": the only option without a
// key left first-run setup and Settings, with nothing to press. Both screens
// rendered for real, with the Tauri bridge replaced.
const calls: { command: string; args: Record<string, unknown> }[] = [];
let answers: Record<string, unknown> = {};
Object.assign(globalThis, {
  __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    // Any other command never answers. An answer that is an Error is a refusal.
    invoke: (command: string, args: Record<string, unknown>) => {
      calls.push({ command, args });
      const answer = answers[command];
      return !(command in answers) ? new Promise(() => {}) : answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
  },
  addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
});
Object.assign(document.documentElement, { dataset: {} });
const createPlain = document.createElement.bind(document);
document.createElement = (tag: string) => Object.assign(createPlain(tag), { style: { setProperty() {} }, scrollTo() {}, focus() {}, options: [] });

const { UiLocaleProvider } = await import('../src/i18n/index.tsx');
const { SettingsProvider } = await import('../src/settings/SettingsContext.tsx');
const { LocalSetupProvider } = await import('../src/settings/LocalSetupContext.tsx');
const { default: ChooseAi } = await import('../src/components/ChooseAi.tsx');
const { default: YourAi } = await import('../src/settings/sections/YourAi.tsx');

const READ: JarvisAiStatus = { offered: true, signed_in: true, in_use: false, credit: null };
// GET /me answered for the signed-in account without JARVIS AI.
const NOT_READ: JarvisAiStatus = { offered: false, signed_in: true, in_use: false, credit: null };
const LINE = ['The status of JARVIS AI could not be read just now. Please try again.', '目前未能讀取 JARVIS AI 的狀態，請再試一次。'];
const catalog = {
  defaults: { openai: '', claude: '', gemini_flash: '', gemini_pro: '', gemini_mail_sort: '', bedrock: '', whisper: '' },
  cloud: [], local: [], registry: { version: 1, issued_at: '', source: 'bundled' }, registry_updates: false, app_version: '1.0.2',
  presets: [], default_preset: '', setup: [], compatible: [],
} satisfies AiModelCatalog;

const open: { unmount(): void }[] = [];
afterEach(() => { for (const root of open.splice(0)) root.unmount(); });
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 300 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), what);
}

function show(node: ReactNode, locale: string, commands: Record<string, unknown>) {
  calls.length = 0;
  answers = { get_settings: { values: { ui_locale: locale } }, ai_models: catalog, current_ai: null, get_provider_chain: [], jarvis_ai_in_build: true, ...commands };
  const container = document.createElement('div');
  const root = createRoot(container as unknown as HTMLElement);
  open.push(root);
  flushSync(() => root.render(createElement(UiLocaleProvider, null, createElement(SettingsProvider, null, createElement(LocalSetupProvider, null, node)))));
  // The buttons with this label that can be pressed: neither disabled nor dimmed while they wait.
  const named = (name: string) => byTag(container, 'button').filter(button => button.textContent === name && button.getAttribute('disabled') === null && button.getAttribute('aria-disabled') !== 'true');
  return {
    text: () => container.textContent,
    alerts: () => byTag(container, 'p').filter(p => p.getAttribute('role') === 'alert').map(p => p.textContent),
    has: (name: string) => named(name).length === 1,
    click(name: string) {
      const props = Object.entries(named(name)[0] as Element).find(([key]) => key.startsWith('__reactProps$'))?.[1] as { onClick(): void };
      flushSync(() => props.onClick());
    },
  };
}
const reads = () => calls.filter(call => call.command === 'jarvis_ai_status');

for (const [screen, node, locale] of [
  ['first-run setup', () => createElement(ChooseAi, {}), 'en'],
  ['first-run setup', () => createElement(ChooseAi, {}), 'zh-HK'],
  ['Settings > Your AI', () => createElement(YourAi), 'en'],
  ['Settings > Your AI', () => createElement(YourAi), 'zh-HK'],
] as const) {
  const said = (english: string, chinese: string) => (locale === 'en' ? english : chinese);

  test(`${screen} (${locale}): a status that could not be read keeps JARVIS AI, says so and reads it again`, async () => {
    // What the server could not read, and a read that failed on this Mac.
    for (const failed of [NOT_READ, new Error('db read')]) {
      const page = show(node(), locale, { jarvis_ai_status: failed });
      await until(() => page.has(said('Retry', '重試')), 'the option is on the screen, with Retry');
      assert.deepEqual(page.alerts(), [said(LINE[0], LINE[1])]);
      assert.ok(!page.has(said('Use JARVIS AI', '使用 JARVIS AI')) && !page.has(said('Sign in to use JARVIS AI', '登入以使用 JARVIS AI')), 'nothing to choose until it is read');
      // Still not readable: the same line, and Retry again.
      const before = reads().length;
      page.click(said('Retry', '重試'));
      await until(() => reads().length === before + 1 && page.has(said('Retry', '重試')), 'read again');
      assert.deepEqual(reads()[before].args, { refresh: true }, 'from the server');
      assert.deepEqual(page.alerts(), [said(LINE[0], LINE[1])]);
      // Readable: JARVIS AI can be chosen, and the line is gone.
      answers.jarvis_ai_status = READ;
      page.click(said('Retry', '重試'));
      await until(() => page.has(said('Use JARVIS AI', '使用 JARVIS AI')), 'JARVIS AI can be chosen');
      assert.deepEqual([page.alerts(), page.has(said('Retry', '重試'))], [[], false]);
      assert.ok(!calls.some(call => call.command === 'choose_ai' || call.command === 'account_sign_in'), 'reading chooses nothing');
    }
  });

  test(`${screen} (${locale}): a build without JARVIS AI shows none, as before`, async () => {
    const page = show(node(), locale, { jarvis_ai_status: { offered: false, signed_in: false, in_use: false, credit: null }, jarvis_ai_in_build: false });
    await until(() => calls.some(call => call.command === 'jarvis_ai_in_build') && page.text().length > 0, 'the build is asked');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(!page.text().includes('JARVIS AI') && !page.has(said('Retry', '重試')), page.text());
  });
}
