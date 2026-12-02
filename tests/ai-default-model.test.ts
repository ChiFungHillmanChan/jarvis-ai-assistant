import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cheapestFor, defaultModelFor, setupDefaultModel } from '../src/settings/ai-choice.ts';
import type { AiModelCatalog, CloudModel } from '../src/lib/ai-models.ts';

// The model a service gets when the user picks none is one rule
// (defaultModelFor), whichever screen the service is chosen on.

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const chooseAi = source('../src/components/ChooseAi.tsx');

const model = (provider: string, id: string, input: number, tools = true): CloudModel => ({
  provider, id, label: id, family: false, status: 'active', tools, max_output_tokens: null,
  price: { input_per_million: input, output_per_million: input * 5, cache_read_per_million: 0, cache_write_per_million: 0 },
});
const cloud: CloudModel[] = [
  model('openai', 'gpt-6.1-sol', 2), model('openai', 'gpt-6-luna', 0.1), model('openai', 'gpt-5.6-luna', 0.2),
  model('claude', 'claude-sonnet-5-5', 2), model('claude', 'claude-haiku-5-5', 0.1), model('claude', 'claude-opus-5-5', 4),
  model('gemini', 'gemini-3.8-flash', 0.75), model('gemini', 'gemini-2.5-flash-lite', 0.1),
];
const catalog = { cloud, defaults: { openai: 'gpt-6-luna', claude: 'claude-sonnet-5-5', gemini_flash: 'gemini-3.8-flash' } } as AiModelCatalog;

test('one default model per provider: the lowest-priced one for OpenAI and Claude, the registry default for Gemini', () => {
  assert.equal(defaultModelFor(catalog, 'openai')?.id, 'gpt-6-luna');
  assert.equal(defaultModelFor(catalog, 'claude')?.id, 'claude-haiku-5-5', 'not the chat default the registry names');
  // Gemini saves no model, so each task keeps the registry's Gemini default.
  assert.equal(defaultModelFor(catalog, 'gemini'), null);
  for (const other of ['compatible', 'ollama', 'bedrock']) assert.equal(defaultModelFor(catalog, other), null, other);
});

test('the default is a model that can call tools, however cheap one that cannot is', () => {
  const withMute = [model('claude', 'claude-mute', 0.01, false), ...cloud];
  assert.equal(cheapestFor(withMute, 'claude')?.id, 'claude-haiku-5-5');
  assert.equal(defaultModelFor({ ...catalog, cloud: withMute }, 'claude')?.id, 'claude-haiku-5-5');
  assert.equal(cheapestFor([model('claude', 'claude-mute', 0.01, false)], 'claude'), null);
});

// Someone already on OpenAI or Claude with no model saved follows the
// registry's default ("latest"). The mail guide asks them to test their AI
// again; that must not quietly move them to another model.
test('testing the AI in use again keeps it on "latest"; a new or changed service gets the default', () => {
  const using = (provider: string, model: string | null) => ({ provider, model });
  for (const provider of ['openai', 'claude']) {
    assert.equal(setupDefaultModel(catalog, provider, using(provider, null)), null, `${provider} stays on latest`);
    assert.equal(setupDefaultModel(catalog, provider, using(provider, '')), null);
  }
  // No AI yet, another service in use, or a model already saved with this one.
  assert.equal(setupDefaultModel(catalog, 'claude', null)?.id, 'claude-haiku-5-5');
  assert.equal(setupDefaultModel(catalog, 'claude', using('openai', null))?.id, 'claude-haiku-5-5');
  assert.equal(setupDefaultModel(catalog, 'claude', using('gemini', null))?.id, 'claude-haiku-5-5');
  assert.equal(setupDefaultModel(catalog, 'openai', using('claude', 'claude-sonnet-5-5'))?.id, 'gpt-6-luna');
  assert.equal(setupDefaultModel(catalog, 'claude', using('claude', 'claude-haiku-5-5'))?.id, 'claude-haiku-5-5');
  assert.equal(setupDefaultModel(catalog, 'gemini', using('gemini', null)), null);
  // Setup asks with the AI in use, sends nothing when the answer is none, and names the latest model in that case.
  assert.match(chooseAi, /const lowCost = catalog && provider \? setupDefaultModel\(catalog, provider, current\) : null;/);
  assert.match(chooseAi, /const latest = !catalog \? '' : option === 'openai' \? catalog\.defaults\.openai : option === 'claude' \? catalog\.defaults\.claude : option === 'gemini' \? catalog\.defaults\.gemini_flash : '';/);
  assert.match(chooseAi, /label: lowCost \? text\(`Recommended: \$\{lowCost\.label\}, low cost`, [^)]*\) : text\(`Latest \(recommended\)\$\{latest \? `: \$\{latest\}` : ''\}, updates with JARVIS`/);
});

test('a service with no priced model that calls tools falls back to the registry default, by name', () => {
  const none = { ...catalog, cloud: cloud.filter(m => m.provider !== 'claude') };
  assert.equal(setupDefaultModel(none, 'claude', null), null);
  assert.equal(defaultModelFor(none, 'claude'), null);
});

test('setup, Your AI and Advanced all take the default from the same rule', () => {
  // Setup: the blank model is sent as the default, not as no model.
  assert.match(chooseAi, /model: needsModel \|\| optionalModel \? model \|\| lowCost\?\.id : undefined/);
  // Your AI > Other services.
  const other = source('../src/settings/ai/OtherServiceCard.tsx');
  assert.match(other, /const cheapest = named \? null : defaultModelFor\(catalog, service\);/);
  assert.match(other, /model: cheapest\?\.id/);
  // Advanced > Models starts on it and goes back to it when the service changes.
  const advanced = source('../src/settings/sections/advanced/ChooseModel.tsx');
  assert.match(advanced, /const lowCost = defaultModelFor\(catalog, provider\);/);
  // It opens on what is saved ("latest" included), and "Latest" is saved as no model: neither is turned into the default.
  assert.match(advanced, /const \[model, setModel\] = useState\(CLOUDS\.some\(c => c\.value === saved\?\.provider\) \? saved\?\.model \?\? '' : ''\);/);
  assert.match(advanced, /onClick=\{\(\) => run\('model', \{ provider, model: model \|\| undefined \}\)\}/);
  assert.match(advanced, /onChange=\{v => \{ setProvider\(v\); setModel\(defaultModelFor\(catalog, v\)\?\.id \?\? ''\); setModelConsent\(false\); \}\}/);
  for (const file of [chooseAi, other, advanced]) assert.doesNotMatch(file, /gemini-\d|gpt-\d|claude-\w+-\d/, 'no model id is written in the frontend');
});
