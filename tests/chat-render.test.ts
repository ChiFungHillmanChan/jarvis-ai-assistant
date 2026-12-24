import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { byTag, document } from './dom.ts';
import './tsx.ts';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

// A reply rendered for real. The tags in it are written by the model, so
// nothing about their payload is promised: a payload of the wrong shape must
// not throw inside render, and a chart's JSON (which always holds arrays)
// must be read to its own end.
Object.assign(globalThis, {
  __TAURI_INTERNALS__: { transformCallback: () => 0, invoke: () => new Promise(() => {}) },
  addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
});
Object.assign(document.documentElement, { dataset: {} });

const { UiLocaleProvider } = await import('../src/i18n/index.tsx');
const { default: MessageRenderer } = await import('../src/components/chat/MessageRenderer.tsx');

const open: { unmount(): void }[] = [];
afterEach(() => { for (const root of open.splice(0)) root.unmount(); });

function show(content: string) {
  const container = document.createElement('div');
  const root = createRoot(container as unknown as HTMLElement);
  open.push(root);
  flushSync(() => root.render(createElement(UiLocaleProvider, null, createElement(MessageRenderer, { content }))));
  return container;
}

test('a status card whose title is not a string renders with the status type as its title', () => {
  const page = show('[STATUS:task_created|{"title":{"text":"Done"}}]');
  assert.equal(page.textContent, 'task createdCREATED');
});

test('a status card whose name is not a string renders too', () => {
  const page = show('[STATUS:task_created|{"name":["Buy milk"],"priority":2}]');
  assert.equal(page.textContent, 'task createdPriority: 2CREATED');
});

test('a status card keeps a string title, and a string name when there is no title', () => {
  assert.equal(show('[STATUS:task_created|{"title":"Buy milk"}]').textContent, 'Buy milkCREATED');
  assert.equal(show('[STATUS:task_created|{"title":7,"name":"Call Mary"}]').textContent, 'Call MaryCREATED');
});

test('a chart tag is read to the end of its JSON, not to the first closing bracket', () => {
  const page = show('Here it is. [CHART:line|{"labels":["Mon","Tue","Wed"],"series":[{"name":"Tasks","data":[1,2,3]}]}] Done.');
  assert.equal(byTag(page, 'polyline').length, 1, 'the line is drawn');
  const text = page.textContent ?? '';
  assert.ok(!text.includes('series'), 'none of the JSON is left on screen as text');
  assert.ok(!text.includes('[Chart: line]'), 'not the placeholder for a payload that could not be read');
  assert.ok(text.includes('Here it is.') && text.includes('Done.'), 'the text around the tag stays');
});

test('a closing bracket inside a chart label does not end the tag', () => {
  const page = show('[CHART:pie|{"segments":[{"label":"Done ] early","value":2},{"label":"Say \\"hi\\"","value":1}]}]');
  const text = page.textContent ?? '';
  assert.ok(text.includes('Done ] early') && text.includes('Say "hi"'), 'both labels are in the legend');
  assert.ok(!text.includes('segments'));
});

test('two tags in one reply are both rendered, with the text between them', () => {
  const page = show('[CHART:bar|{"labels":["A"],"series":[{"name":"S","data":[4]}]}] then [STATUS:email_synced|{"count":3}] end');
  const text = page.textContent ?? '';
  assert.ok(text.includes('SYNCED') && text.includes('Count: 3'), 'the status card');
  assert.ok(text.includes('then') && text.includes('end'), 'the text between and after the tags');
  assert.ok(!text.includes('series'));
});

test('a tag that never closes stays as text', () => {
  const page = show('Look: [CHART:line|{"labels":["Mon"');
  assert.ok((page.textContent ?? '').includes('[CHART:line|{"labels":["Mon"'));
});
