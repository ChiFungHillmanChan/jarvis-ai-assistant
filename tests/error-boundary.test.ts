import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { byTag, document, Element } from './dom.ts';
import './tsx.ts';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

// What a render error leaves on screen. The boundary is rendered for real,
// with the Tauri bridge replaced; the shell that places the boundaries
// (App.tsx) needs the whole app behind it, so its wiring is read as source.
const calls: { command: string; args: Record<string, unknown> }[] = [];
let locale = 'en';
let mailOpens = true;
let reloads = 0;
Object.assign(globalThis, {
  __TAURI_INTERNALS__: {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback: () => 0,
    invoke: async (command: string, args: Record<string, unknown>) => {
      calls.push({ command, args });
      if (command === 'get_settings') return { values: { ui_locale: locale } };
      if (command === 'plugin:app|version') return '1.0.3';
      if (command === 'open_url' && !mailOpens) throw new Error('no mail app');
      return null;
    },
  },
  location: { reload() { reloads += 1; } },
  addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
});
// React and the boundary both write a caught render error to the console, and
// every test here causes one on purpose.
console.error = () => {};

const { UiLocaleProvider, useUiLocale } = await import('../src/i18n/index.tsx');
const { default: ErrorBoundary } = await import('../src/components/ErrorBoundary.tsx');

async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 500 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), what);
}

const open: { unmount(): void }[] = [];
afterEach(() => { for (const root of open.splice(0)) root.unmount(); });

/** React keeps a node's handlers on the node; ./dom.ts dispatches no events. */
const handlers = (node: Element) => Object.entries(node).find(([key]) => key.startsWith('__reactProps$'))?.[1] as Record<string, (event?: unknown) => void>;

/**
 * A part that fails to render while `broken`, next to one that works. It
 * breaks once the interface language is known, as the app shows nothing
 * before that.
 */
async function show(scope: 'part' | 'window' | undefined, language = 'en') {
  locale = language;
  calls.length = 0;
  mailOpens = true;
  reloads = 0;
  const part = { broken: false };
  const Part = () => { if (part.broken) throw new Error('boom'); return createElement('p', null, 'The part works.'); };
  let ui!: ReturnType<typeof useUiLocale>;
  const Probe = () => { ui = useUiLocale(); return null; };
  const container = document.createElement('div');
  const root = createRoot(container as unknown as HTMLElement);
  open.push(root);
  const app = () => createElement(UiLocaleProvider, null, createElement(Probe),
    createElement('p', null, 'The rest of the app.'),
    createElement(ErrorBoundary, scope ? { scope } : null, createElement(Part)));
  flushSync(() => root.render(app()));
  await until(() => ui.ready && ui.locale === language, `the interface is in ${language}`);
  assert.ok((container.textContent ?? '').includes('The part works.'), 'nothing is said while nothing fails');
  part.broken = true;
  flushSync(() => root.render(app()));
  const named = (name: string) => byTag(container, 'button').filter(button => (button.getAttribute('aria-label') ?? button.textContent) === name);
  return {
    part,
    text: () => container.textContent ?? '',
    has: (name: string) => named(name).length > 0,
    click(name: string) {
      assert.equal(named(name).length, 1, `one "${name}" button`);
      handlers(named(name)[0]).onClick();
    },
  };
}
const WINDOW_BUTTONS = ['Close window', 'Minimize window', 'Enlarge or restore window'];

test('a part that fails next to working ones leaves them on screen and can be tried again', async () => {
  const page = await show('part');
  assert.ok(page.text().includes('The rest of the app.'), 'the rest stays');
  assert.ok(page.text().includes('This part of JARVIS could not be shown.'), page.text());
  assert.ok(!page.text().includes('boom'), 'a strip has no room for the technical message');
  for (const name of [...WINDOW_BUTTONS, 'Reload JARVIS', 'Report a problem']) assert.ok(!page.has(name), `no "${name}" inside a part`);

  page.click('Try again');
  await until(() => page.text().includes('This part of JARVIS could not be shown.'), 'still broken, so still said');
  page.part.broken = false;
  page.click('Try again');
  await until(() => page.text().includes('The part works.'), 'the part is back');
  assert.ok(!page.text().includes('could not be shown'));
});

test('the last-resort fallback keeps the window controls and offers a retry, a reload and a problem report', async () => {
  const page = await show('window');
  assert.ok(page.text().includes('JARVIS ran into a problem and could not show this screen.'), page.text());
  assert.ok(!page.text().includes('The part works.'));
  assert.ok(page.text().includes('boom'), 'the message a report can quote');
  for (const name of [...WINDOW_BUTTONS, 'Try again', 'Reload JARVIS', 'Report a problem']) assert.ok(page.has(name), `"${name}" is offered`);

  page.click('Reload JARVIS');
  assert.equal(reloads, 1, 'the page is loaded again');

  page.click('Report a problem');
  await until(() => calls.some(call => call.command === 'open_url'), 'the report email is opened');
  const url = String(calls.find(call => call.command === 'open_url')!.args.url);
  assert.match(url, /^mailto:contact@jarvis-automation\.com\?subject=JARVIS%20problem%20report%20\(v1\.0\.3\)&body=/);
  assert.ok(!url.includes('boom'), 'the email is written by the user: the error text is not put in it');
  assert.ok(!page.text().includes('Could not open your email app'));

  mailOpens = false;
  page.click('Report a problem');
  await until(() => page.text().includes('Could not open your email app. Please write to contact@jarvis-automation.com.'), 'where to write when no email app opens');

  page.part.broken = false;
  page.click('Try again');
  await until(() => page.text().includes('The part works.'), 'the app is back');
  assert.ok(!page.has('Reload JARVIS'));
});

test('both fallbacks are written in the interface language', async () => {
  const strip = await show('part', 'zh-HK');
  assert.ok(strip.text().includes('未能顯示此部分。'), strip.text());
  assert.ok(strip.has('重試'));

  const page = await show('window', 'zh-HK');
  assert.ok(page.text().includes('JARVIS 發生問題，未能顯示此畫面。'), page.text());
  for (const name of ['關閉視窗', '重試', '重新載入 JARVIS', '回報問題']) assert.ok(page.has(name), `"${name}" is offered`);
  mailOpens = false;
  page.click('回報問題');
  await until(() => page.text().includes('未能開啟電郵程式，請電郵至 contact@jarvis-automation.com。'), page.text());
});

test('a page keeps the panel it had: a tab page and a Settings section are inside the window', async () => {
  const page = await show(undefined);
  assert.ok(page.text().includes('This workspace could not load'), page.text());
  assert.ok(page.text().includes('boom'));
  assert.ok(page.text().includes('The rest of the app.'));
  for (const name of [...WINDOW_BUTTONS, 'Reload JARVIS', 'Report a problem']) assert.ok(!page.has(name), `no "${name}" inside a page`);
  page.part.broken = false;
  page.click('Try again');
  await until(() => page.text().includes('The part works.'), 'the page is back');
});

test('the shell gives the sidebar, the tab strip, the docked assistant and each notice a boundary of its own', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const has = (jsx: string, what: string) => assert.ok(app.includes(jsx), what);
  has('{sidebar && <ErrorBoundary scope="part"><Sidebar onSearch={() => setSearch(true)} onCollapse={() => setSidebar(false)} /></ErrorBoundary>}', 'the sidebar');
  has('<ErrorBoundary scope="part"><WorkspaceTabs sidebarVisible={sidebar} onShowSidebar={() => setSidebar(true)} /></ErrorBoundary>', 'the tab strip');
  // Inside the scope keyed by the session, so another task starts with a working panel.
  has('<WorkspaceTabScope key={chat.sessionId} id={`task:${chat.sessionId}`}><ErrorBoundary><AssistantPanel onClose={() => setAssistant(false)} onVoice={toggleVoice} /></ErrorBoundary></WorkspaceTabScope>', 'the docked assistant');
  for (const notice of ['ToastContainer', 'ModelPullToast', 'UpdateToast', 'UnencryptedNotice', 'ProPausedNotice', 'JarvisAiReadyNotice', 'ToolApproval', 'ModelDisabledNotice', 'AiNotices']) {
    has(`<ErrorBoundary scope="part"><${notice} /></ErrorBoundary>`, `${notice} fails alone`);
  }
  // Whatever is left (the title bar, the search picker, the dialogs, every
  // setup screen) falls to the one that carries the window controls.
  has('export default function App() { return <ErrorBoundary scope="window"><WorkspaceProvider><ChatProvider><AppGate /></ChatProvider></WorkspaceProvider></ErrorBoundary>; }', 'the last resort');
});
