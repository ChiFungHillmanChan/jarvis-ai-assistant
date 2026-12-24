import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { byTag, document, Element } from './dom.ts';
import './tsx.ts';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

// The Assistant panel rendered for real, with the chat hook behind it and the
// Tauri bridge replaced: a command listed in `answers` is answered at once,
// any other (a request to the model) waits until the test answers it.
interface Call { command: string; args: Record<string, unknown>; resolve(value: unknown): void; reject(error: unknown): void }
const calls: Call[] = [];
let answers: Record<string, unknown> = {};
Object.assign(globalThis, {
  __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: (command: string, args: Record<string, unknown>) => new Promise((resolve, reject) => {
      calls.push({ command, args, resolve, reject });
      if (command in answers) resolve(answers[command]);
    }),
  },
  addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
});
// What the panel touches that ./dom.ts leaves out.
Object.assign(document.documentElement, { dataset: {} });
const createPlain = document.createElement.bind(document);
document.createElement = (tag: string) => Object.assign(createPlain(tag), { scrollIntoView() {} });

const { UiLocaleProvider } = await import('../src/i18n/index.tsx');
const { SettingsProvider } = await import('../src/settings/SettingsContext.tsx');
const { WorkspaceProvider } = await import('../src/workspace/WorkspaceContext.tsx');
const { ChatProvider, useChatContext } = await import('../src/hooks/ChatContext.tsx');
const { default: AssistantPanel } = await import('../src/workspace/AssistantPanel.tsx');

/** Wait until `check` holds: a fixed pause is not enough for React on a busy machine. */
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 500 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), what);
}
const sent = (command: string) => calls.filter(call => call.command === command);

// A panel left on screen keeps its timers, and the test process, alive.
const open: { unmount(): void }[] = [];
afterEach(() => { for (const root of open.splice(0)) root.unmount(); });

/** React keeps a node's handlers on the node; ./dom.ts dispatches no events. */
const handlers = (node: Element) => Object.entries(node).find(([key]) => key.startsWith('__reactProps$'))?.[1] as Record<string, (event?: unknown) => void>;

/** The panel on screen, inside the providers the app gives it. */
function show(commands: Record<string, unknown> = {}, locale = 'en') {
  calls.length = 0;
  answers = { get_settings: { values: { ui_locale: locale } }, update_setting: null, 'plugin:event|listen': 0, get_conversations: [], think_harder_offered: null, cancel_chat: true, ...commands };
  let chat!: ReturnType<typeof useChatContext>;
  const Probe = () => { chat = useChatContext(); return null; };
  const container = document.createElement('div');
  const root = createRoot(container as unknown as HTMLElement);
  open.push(root);
  flushSync(() => root.render(createElement(UiLocaleProvider, null, createElement(SettingsProvider, null, createElement(WorkspaceProvider, null,
    createElement(ChatProvider, null, createElement(Probe), createElement(AssistantPanel, { full: true })))))));
  const named = (name: string) => byTag(container, 'button').filter(button => (button.getAttribute('aria-label') ?? button.textContent) === name);
  const composer = () => byTag(container, 'textarea')[0] as Element & { value: string };
  return {
    chat: () => chat,
    text: () => container.textContent ?? '',
    has: (name: string) => named(name).length > 0,
    canClick: (name: string) => named(name).some(button => button.getAttribute('disabled') === null),
    /** `detail` as the browser gives it: which click of a multi-click this is, 0 from the keyboard. */
    click(name: string, detail = 1) {
      assert.equal(named(name).length, 1, `one "${name}" button on the panel`);
      handlers(named(name)[0]).onClick({ detail });
    },
    draft: () => composer().value,
    type: (value: string) => handlers(composer()).onChange({ target: { value } }),
    submit: () => handlers(byTag(container, 'form')[0]).onSubmit({ preventDefault() {} }),
  };
}

/** A first message typed and sent; its request to the model is left waiting. */
async function sendFirstMessage(page: ReturnType<typeof show>, message: string) {
  await until(() => page.text().includes('What would you like to get done?'), 'the empty conversation has loaded');
  page.type(message);
  await until(() => page.canClick('Send message'), 'the message can be sent');
  page.submit();
  await until(() => sent('send_message').length === 1, 'the request is sent');
  return sent('send_message')[0];
}

test('a running request can be stopped from the composer, and the turn ends with the reply that says so', async () => {
  const page = show();
  assert.ok(!page.has('Stop this request'), 'nothing to stop while nothing runs');
  const request = await sendFirstMessage(page, 'Create an event at 3pm');
  await until(() => page.has('Stop this request'), 'Stop is offered while the request runs');
  assert.ok(!page.has('Send message'), 'in place of Send');

  page.click('Stop this request');
  await until(() => sent('cancel_chat').length === 1, 'the backend is told to stop');
  assert.deepEqual(sent('cancel_chat')[0].args, { runId: request.args.runId }, 'that run, by its id');

  // The backend ends a stopped turn with a saved reply (commands::chat::stopped_answer).
  request.resolve({ id: null, role: 'assistant', content: 'Stopped at your request.', created_at: null });
  await until(() => page.text().includes('Stopped at your request.'), 'the reply is shown');
  await until(() => page.has('Send message') && !page.has('Stop this request'), 'the composer is given back');
  assert.equal(page.chat().busy, false);
  assert.equal(page.chat().loading, false);
});

test('a double-click on Send does not stop the request it just sent; one click and the keyboard do stop it', async () => {
  // Send and Stop are one button: the second click of a double-click lands on Stop.
  for (const [how, detail] of [['one click', 1], ['the keyboard', 0]] as const) {
    const page = show();
    const request = await sendFirstMessage(page, 'Create an event at 3pm');
    await until(() => page.has('Stop this request'), 'Stop has taken the place of Send');
    page.click('Stop this request', 2);
    page.click('Stop this request', 3);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(sent('cancel_chat').length, 0, 'the rest of a multi-click stops nothing');
    assert.equal(page.chat().loading, true, 'and the request is still running');

    page.click('Stop this request', detail);
    await until(() => sent('cancel_chat').length === 1, `${how} stops it`);
    assert.deepEqual(sent('cancel_chat')[0].args, { runId: request.args.runId });
  }
});

test('a stopped run is not sent again, while one that only failed still can be', async () => {
  const page = show();
  const request = await sendFirstMessage(page, 'Create an event at 3pm');
  await until(() => page.has('Stop this request'), 'Stop is offered');
  page.click('Stop this request');
  request.resolve({ id: null, role: 'assistant', content: 'Stopped at your request.', created_at: null });
  await until(() => !page.chat().busy, 'the run has ended');
  await page.chat().retry(null);
  assert.equal(sent('send_message').length, 1, 'nothing is sent for the stopped run');

  const failing = show();
  const failed = await sendFirstMessage(failing, 'Create an event at 3pm');
  failed.reject('The request could not be sent.');
  await until(() => !failing.chat().busy && failing.chat().error !== null, 'the run has failed');
  void failing.chat().retry(null);
  await until(() => sent('send_message').length === 2, 'a failed run is sent again when asked');
  assert.equal(sent('send_message')[1].args.retryOf, failed.args.runId);

  // A Stop the backend had nothing to stop for (the run was not on record
  // yet, or had just ended) stops nothing: a failure of that run keeps its card.
  const late = show({ cancel_chat: false });
  const kept = await sendFirstMessage(late, 'Create an event at 3pm');
  await until(() => late.has('Stop this request'), 'Stop is offered');
  late.click('Stop this request');
  await until(() => sent('cancel_chat').length === 1, 'the backend is asked');
  await new Promise(resolve => setTimeout(resolve, 20));
  kept.reject(JSON.stringify({ jarvis_ai: { kind: 'failure', failure: {
    feature: 'chat', code: 'server_error', capability: null, alternatives: [], actions_ran: 0,
    model: { pick: { provider_type: 'jarvis_ai', base_url: null, endpoint_id: null, model_id: null }, provider: 'jarvis_ai', model: null, label: 'JARVIS AI' },
    message: 'JARVIS AI could not answer just now. Try again shortly, or pick another model.',
  } } }));
  await until(() => !late.chat().busy, 'the run has failed');
  await until(() => late.has('Try again'), 'the card stays, with its resend');
});

/** What Settings reports for the assistant's Google account. */
const google = (state: string, gmail: boolean) => ({ google_accounts: { main: { state, name: null, email: null, gmail, calendar: state !== 'not_connected' }, others: [] } });

/** What a suggestion leaves in the composer. */
async function suggested(page: ReturnType<typeof show>, name: string) {
  const before = page.draft();
  page.click(name);
  await until(() => page.draft() !== before, `"${name}" fills the composer`);
  return page.draft();
}

test('a first-chat suggestion types its request in the interface language', async () => {
  const english = show(google('connected', true));
  await until(() => english.has('Find email to follow up'), 'both suggestions, with Gmail connected');
  assert.equal(await suggested(english, 'Review my calendar'), 'What is on my calendar today?');
  assert.equal(await suggested(english, 'Find email to follow up'), 'Show the email waiting for a reply in my connected Google account.');

  const chinese = show(google('connected', true), 'zh-HK');
  await until(() => chinese.text().includes('需要處理甚麼工作？') && chinese.has('尋找待跟進郵件'), 'the panel is in Chinese');
  assert.equal(await suggested(chinese, '查看我的日曆'), '我今天有甚麼安排？');
  assert.equal(await suggested(chinese, '尋找待跟進郵件'), '列出我已連接的 Google 帳戶中待回覆的郵件。');
});

test('the mail suggestion is offered only when the assistant can read Gmail', async () => {
  // The default setup connects Calendar and no mail (pages/QuickSetup.tsx).
  const afterSetup = show(google('connected', false));
  await until(() => afterSetup.text().includes('What would you like to get done?') && sent('google_accounts').length === 1, 'the connection has been read');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(afterSetup.has('Review my calendar'), 'the calendar suggestion works right after setup');
  assert.ok(!afterSetup.has('Find email to follow up'), 'no mail suggestion without Gmail');

  // A grant that has to be renewed cannot read mail either.
  const lapsed = show(google('reconnect', true));
  await until(() => lapsed.text().includes('What would you like to get done?') && sent('google_accounts').length === 1, 'the connection has been read');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(!lapsed.has('Find email to follow up'));

  // Not offered while the connection is unknown, or when it cannot be read.
  const unknown = show();
  await until(() => unknown.text().includes('What would you like to get done?') && sent('google_accounts').length === 1, 'the connection is being read');
  assert.ok(unknown.has('Review my calendar') && !unknown.has('Find email to follow up'));
  sent('google_accounts')[0].reject('The Google account could not be read.');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(!unknown.has('Find email to follow up'));

  const connected = show(google('connected', true));
  await until(() => connected.has('Find email to follow up'), 'offered once Gmail is connected');
});
