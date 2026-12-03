import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { catalog } from '../src/i18n/catalog.ts';

// The "Create an automation" panel shows its text in the interface language.
// The JSX cannot be imported under node, so its wiring is checked in the source.

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const FLOW = source('../src/components/cron/ConversionFlow.tsx');
const COLLOQUIAL = /[嘅咗唔係冇啲喺嚟佢咁嗰哋]/;
const keys = (Object.keys(catalog.en) as (keyof typeof catalog.en)[]).filter(key => key.startsWith('automation'));

test('every automation panel string has written Chinese, not English or colloquial Cantonese', () => {
  assert.ok(keys.length >= 20, `found ${keys.length} automation keys`);
  for (const key of keys) {
    const zh = catalog['zh-HK'][key];
    assert.match(zh, /[一-鿿]/, `${key} has Chinese text`);
    assert.doesNotMatch(zh, COLLOQUIAL, `${key} is written Chinese`);
    assert.notEqual(zh, catalog.en[key], key);
  }
});

test('the button labels match what the how-to video narrates', () => {
  assert.equal(catalog['zh-HK'].automationReview, '檢視排程');
  assert.equal(catalog['zh-HK'].automationCreate, '建立排程');
  assert.equal(catalog.en.automationReview, 'Review schedule');
  assert.equal(catalog.en.automationCreate, 'Create automation');
});

test('the panel reads every label from the catalog and hardcodes no English', () => {
  for (const key of keys.filter(key => !key.startsWith('automationAction') || key === 'automationAction')) {
    assert.match(FLOW, new RegExp(`t\\("${key}"\\)`), `${key} is used`);
  }
  for (const english of ['Create an automation', 'Schedule request', 'Review schedule', 'Interpreting…', 'View schedule expression', 'Edit request', 'Create automation', 'Calculating…', 'Creating…', '"Local time"']) {
    assert.ok(!FLOW.includes(english), `"${english}" is not hardcoded`);
  }
});

test('each job an automation can run has a label in both languages', () => {
  const valid = /const VALID_ACTIONS: &\[&str\] = &\[([^\]]+)\]/.exec(source('../src-tauri/src/commands/cron.rs'))?.[1];
  assert.ok(valid, 'VALID_ACTIONS found');
  const actions = [...valid.matchAll(/"(\w+)"/g)].map(match => match[1]);
  assert.equal(actions.length, 6);
  for (const action of actions) {
    const key = new RegExp(`${action}: "(\\w+)"`).exec(FLOW)?.[1] as keyof typeof catalog.en | undefined;
    assert.ok(key && key in catalog.en, `${action} has a label`);
    assert.doesNotMatch(catalog['zh-HK'][key], COLLOQUIAL);
  }
});
