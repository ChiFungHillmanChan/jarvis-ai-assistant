import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setupOptions, splitSetupOptions } from '../src/lib/ai-catalog.ts';
import { jarvisAiOffered } from '../src/lib/jarvis-ai-offered.ts';
import type { AiModelCatalog, SetupChoice } from '../src/lib/ai-models.ts';

// First-run "Choose your AI" (ChooseAi, in QuickSetup and the mail wizard).
// The pure rules are imported; the JSX cannot be imported under node, so its
// wiring is checked in the source.

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const chooseAi = source('../src/components/ChooseAi.tsx');

const choice = (id: string): SetupChoice => ({ id, name: { en: id, 'zh-HK': id }, hint: { en: '', 'zh-HK': '' }, key_page: null, model: 'optional' });
// The registry's own order (providers[].setup.order).
const REGISTRY_ORDER = ['ollama', 'openai', 'gemini', 'claude', 'kimi', 'qwen', 'openai_compat'];
const offered = (ids: string[]) => setupOptions({ setup: ids.map(choice) } as AiModelCatalog);

test('the main list is the three services people bring a key for; the rest wait under More options', () => {
  const { main, more } = splitSetupOptions(offered(REGISTRY_ORDER));
  assert.deepEqual(main.map(o => o.option), ['openai', 'gemini', 'claude']);
  assert.deepEqual(more.map(o => o.option), ['ollama', 'kimi', 'qwen', 'other']);
  assert.equal(main.length + more.length, REGISTRY_ORDER.length, 'nothing the registry offers is dropped');
});

test('a service the registry stops offering leaves its list, and nothing takes its place', () => {
  const { main, more } = splitSetupOptions(offered(['ollama', 'gemini', 'kimi']));
  assert.deepEqual(main.map(o => o.option), ['gemini']);
  assert.deepEqual(more.map(o => o.option), ['ollama', 'kimi']);
  assert.deepEqual(splitSetupOptions([]), { main: [], more: [] });
});

test('More options is one collapsed disclosure that holds the other services', () => {
  assert.match(chooseAi, /splitSetupOptions\(/);
  assert.equal((chooseAi.match(/<details/g) ?? []).length, 1);
  assert.match(chooseAi, /const \[moreOpen, setMoreOpen\] = useState\(false\)/, 'collapsed until told otherwise');
  // The main list sits above the disclosure, and the disclosure holds the rest: each list is rendered once, in its own place.
  assert.equal((chooseAi.match(/main\.map\(radio\)/g) ?? []).length, 1);
  assert.equal((chooseAi.match(/more\.map\(radio\)/g) ?? []).length, 1);
  assert.match(chooseAi, /<legend>[^\n]*<\/legend>\n\s*\{main\.map\(radio\)\}\n\s*\{more\.length > 0 && <details /);
  assert.match(chooseAi, /<summary[^\n]*<\/summary>\n\s*<div className="choose-ai-options">\{more\.map\(radio\)\}<\/div>\n\s*<\/details>/);
  assert.match(chooseAi, /<summary [^\n]*>\{text\('More options', '更多選項'\)\}<\/summary>/);
  // Opening and closing it is kept in state, so a later render does not undo what the user did.
  assert.match(chooseAi, /<details className="choose-ai-more" open=\{moreOpen \|\| pickedInMore\} onToggle=\{e => setMoreOpen\(e\.currentTarget\.open\)\}>/);
});

test('the service picked is never hidden behind a closed More options', () => {
  // The AI in use on load, or a service the user just picked inside it: the disclosure is open either way.
  assert.match(chooseAi, /const pickedInMore = more\.some\(o => o\.option === option\);/);
  assert.match(chooseAi, /open=\{moreOpen \|\| pickedInMore\}/);
  // And it cannot be collapsed over the selection: the summary's click does nothing then.
  assert.match(chooseAi, /<summary onClick=\{e => \{ if \(pickedInMore\) e\.preventDefault\(\); \}\}>/);
});

test('each service keeps its key field, key page, tick and test button', () => {
  for (const kept of ["text('Get a key', '取得密鑰')", '<TestConsent option={option}', "text('Test and use this AI', '測試並使用這個 AI')", 'type="password"']) assert.ok(chooseAi.includes(kept), kept);
});

test('the place for a future option at the top stays empty until it is offered', async () => {
  assert.equal(await jarvisAiOffered(), false);
  // Not shown until asked, and then only on the answer: the state starts
  // false and is set in one place, from what jarvisAiOffered() resolved.
  assert.match(chooseAi, /const \[jarvisAi, setJarvisAi\] = useState\(false\);/);
  assert.match(chooseAi, /void jarvisAiOffered\(\)\.then\(offered => \{ if \(mounted\.current\) setJarvisAi\(offered\); \}\)\.catch\(\(\) => \{\}\);/);
  assert.equal((chooseAi.match(/setJarvisAi\(/g) ?? []).length, 1);
  // One element, rendered only when offered, with a hook and no behaviour of its own.
  assert.match(chooseAi, /\{jarvisAi && <button type="button" className="choose-ai-jarvis" disabled=\{!!busy\} onClick=\{onChooseJarvisAi\}>JARVIS AI<\/button>\}/);
  assert.equal((chooseAi.match(/JARVIS AI</g) ?? []).length, 1, 'named nowhere else on the screen');
  assert.ok(chooseAi.indexOf('{jarvisAi && <button') < chooseAi.indexOf('<fieldset className="choose-ai-options"'), 'above the services');
});

test('the new copy is in both languages, in written Chinese', () => {
  assert.doesNotMatch(chooseAi, /[嘅咗唔係冇啲喺嚟]/);
  assert.doesNotMatch(chooseAi, /<select/);
});
