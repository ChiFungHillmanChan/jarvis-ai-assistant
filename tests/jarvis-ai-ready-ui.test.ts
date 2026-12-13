import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { document } from './dom.ts';
import './tsx.ts';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

// The notice rendered for real, with the Tauri bridge replaced: an account
// whose credit arrived after setup refused JARVIS AI gets JARVIS AI chosen
// and is told so; an account with its own AI is left alone.
interface Call { command: string; args: Record<string, unknown> }
const calls: Call[] = [];
let answers: Record<string, unknown> = {};
Object.assign(globalThis, {
  __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: (command: string, args: Record<string, unknown>) => {
      calls.push({ command, args });
      return command in answers ? Promise.resolve(answers[command]) : new Promise(() => {});
    },
  },
  addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
});
Object.assign(document.documentElement, { dataset: {} });

const { UiLocaleProvider } = await import('../src/i18n/index.tsx');
const { SettingsProvider } = await import('../src/settings/SettingsContext.tsx');
const { default: JarvisAiReadyNotice } = await import('../src/components/JarvisAiReadyNotice.tsx');

async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 300 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), what);
}

const open: { unmount(): void }[] = [];
afterEach(() => { for (const root of open.splice(0)) root.unmount(); });

function show(commands: Record<string, unknown>) {
  calls.length = 0;
  answers = { get_settings: { values: {} }, ...commands };
  const container = document.createElement('div');
  const root = createRoot(container as unknown as HTMLElement);
  open.push(root);
  flushSync(() => root.render(createElement(UiLocaleProvider, null, createElement(SettingsProvider, null, createElement(JarvisAiReadyNotice)))));
  return container;
}

const approved = {
  offered: true, signed_in: true, in_use: false,
  credit: { entitled: true, state: 'grant_trial', used_micros: 0, cap_micros: 5_000_000, paused: false, period_ends_at: null },
};
const jarvis = { provider: 'jarvis_ai', label: 'JARVIS AI', model: null, base_url: null };

test('approved account with no AI: JARVIS AI is chosen and the notice says so', async () => {
  const page = show({ current_ai: null, jarvis_ai_status: approved, choose_ai: jarvis });
  await until(() => (page.textContent ?? '').includes('JARVIS AI is ready'), 'the notice appears');
  const chose = calls.filter(call => call.command === 'choose_ai');
  assert.equal(chose.length, 1);
  assert.deepEqual(chose[0].args, { choice: { provider: 'jarvis_ai' } });
  assert.deepEqual(calls.find(call => call.command === 'jarvis_ai_status')?.args, { refresh: true });
});

test('an AI already chosen: nothing is chosen, the server is not asked, no notice', async () => {
  const page = show({ current_ai: { provider: 'openai', label: 'OpenAI', model: 'gpt-6-luna', base_url: null }, jarvis_ai_status: approved, choose_ai: jarvis });
  await until(() => calls.some(call => call.command === 'current_ai'), 'the current AI is read');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(!calls.some(call => call.command === 'choose_ai' || call.command === 'jarvis_ai_status'));
  assert.ok(!(page.textContent ?? '').includes('JARVIS AI is ready'));
});
