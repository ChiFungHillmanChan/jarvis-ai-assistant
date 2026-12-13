import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { CurrentAi } from '../src/lib/ai-choice.ts';
import type { JarvisAiCredit, JarvisAiStatus } from '../src/lib/jarvis-ai-service.ts';
import { chooseJarvisAiIfReady, shouldChooseJarvisAi, type ReadyIo } from '../src/lib/jarvis-ai-ready.ts';

// Credit can arrive after first-run setup refused JARVIS AI (founder approval,
// an automatic trial, a top-up). The app then chooses JARVIS AI itself when no
// AI is chosen, and never replaces an AI the user chose.

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const credit = (over: Partial<JarvisAiCredit> = {}): JarvisAiCredit => ({
  entitled: true, state: 'grant_trial', used_micros: 0, cap_micros: 5_000_000, paused: false, period_ends_at: null, ...over,
} as JarvisAiCredit);
const ready = (over: Partial<JarvisAiStatus> = {}): JarvisAiStatus => ({ offered: true, signed_in: true, in_use: false, credit: credit(), ...over });
const jarvis: CurrentAi = { provider: 'jarvis_ai', label: 'JARVIS AI', model: null, base_url: null };
const ownKey: CurrentAi = { provider: 'openai', label: 'OpenAI', model: 'gpt-6-luna', base_url: null };

test('chooses JARVIS AI only with no AI chosen and usable credit', () => {
  assert.equal(shouldChooseJarvisAi(null, ready()), true);
  assert.equal(shouldChooseJarvisAi(ownKey, ready()), false, 'an AI the user chose is never replaced');
  assert.equal(shouldChooseJarvisAi(null, ready({ signed_in: false })), false);
  assert.equal(shouldChooseJarvisAi(null, ready({ offered: false })), false);
  assert.equal(shouldChooseJarvisAi(null, ready({ credit: null })), false);
  assert.equal(shouldChooseJarvisAi(null, ready({ credit: credit({ entitled: false, state: 'none', cap_micros: 0 }) })), false);
  assert.equal(shouldChooseJarvisAi(null, ready({ credit: credit({ paused: true }) })), false);
  assert.equal(shouldChooseJarvisAi(null, ready({ credit: credit({ state: 'suspended' }) })), false);
  assert.equal(shouldChooseJarvisAi(null, ready({ credit: credit({ used_micros: 5_000_000 }) })), false, 'trial used up');
  assert.equal(shouldChooseJarvisAi(null, ready({ credit: credit({ state: 'topup', cap_micros: 0, balance: { usd_micros: 6_410_256 } }) })), true, 'a top-up balance counts');
});

function io(over: Partial<ReadyIo> & { calls?: string[] } = {}): ReadyIo & { calls: string[] } {
  const calls = over.calls ?? [];
  return {
    calls,
    current: over.current ?? (async () => { calls.push('current'); return null; }),
    status: over.status ?? (async () => { calls.push('status'); return ready(); }),
    choose: over.choose ?? (async () => { calls.push('choose'); return jarvis; }),
  };
}

test('approved account with no AI: JARVIS AI is chosen', async () => {
  const fake = io();
  assert.deepEqual(await chooseJarvisAiIfReady(fake), jarvis);
  assert.deepEqual(fake.calls, ['current', 'status', 'current', 'choose']);
});

test('an AI already chosen: the server is not asked and nothing changes', async () => {
  const calls: string[] = [];
  const fake = io({ calls, current: async () => { calls.push('current'); return ownKey; } });
  assert.equal(await chooseJarvisAiIfReady(fake), null);
  assert.deepEqual(calls, ['current']);
});

test('no credit yet: nothing is chosen', async () => {
  const calls: string[] = [];
  const fake = io({ calls, status: async () => { calls.push('status'); return ready({ credit: credit({ entitled: false, state: 'none', cap_micros: 0 }) }); } });
  assert.equal(await chooseJarvisAiIfReady(fake), null);
  assert.ok(!calls.includes('choose'));
});

test('the user chose an AI while the server answered: it is kept', async () => {
  const calls: string[] = [];
  let reads = 0;
  const fake = io({ calls, current: async () => { calls.push('current'); return reads++ === 0 ? null : ownKey; } });
  assert.equal(await chooseJarvisAiIfReady(fake), null);
  assert.ok(!calls.includes('choose'));
});

test('a refused test request or an unreadable status never throws', async () => {
  assert.equal(await chooseJarvisAiIfReady(io({ choose: async () => { throw new Error('not_entitled'); } })), null);
  assert.equal(await chooseJarvisAiIfReady(io({ status: async () => { throw new Error('offline'); } })), null);
});

test('the notice is mounted in the workspace and checks on focus, not more than every few minutes', () => {
  assert.match(source('../src/App.tsx'), /<JarvisAiReadyNotice \/>/);
  const notice = source('../src/components/JarvisAiReadyNotice.tsx');
  assert.match(notice, /addEventListener\('focus', check\)/);
  assert.match(notice, /READY_CHECK_INTERVAL_MS/);
  assert.match(notice, /JARVIS AI 已可使用/);
});
