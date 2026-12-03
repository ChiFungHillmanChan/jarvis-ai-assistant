import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spendableBalance, type JarvisAiCredit } from '../src/lib/jarvis-ai-service.ts';
import { OFFLINE_GRACE_MS, gateScreen, keepCreditPass } from '../src/lib/paywall.ts';
import { catalog, type MessageKey } from '../src/i18n/catalog.ts';
import type { AccountStatus } from '../src/lib/types.ts';

// The billing build's paywall and top-up credit (P09 Scope item 6, a
// "decided by Claude" item in DECISIONS.md): credit the account can spend
// lets it in without a plan, in a build that sells top-ups. Pro and Team are
// as they were. The JSX cannot be imported under node, so the gate's wiring
// is checked in the source.

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const COLLOQUIAL = /[嘅咗唔係冇啲喺嚟]/;
/** A catalog message as [English, written Chinese]. */
const message = (key: MessageKey) => [catalog.en[key], catalog['zh-HK'][key]];

// GET /me `jarvisAi` as the account API's contract gives it (infra/README.md).
const lot = { id: 'cs_test_a', hkd_paid: '50.00', remaining_usd_micros: 6_410_256, remaining_hkd: '50.00', purchased_at: '2026-12-01T04:00:00.000Z', expires_at: '2027-12-01T04:00:00.000Z', status: 'active' };
// What a server from before top-ups reports: the six old members and nothing else.
const old: JarvisAiCredit = { entitled: true, state: 'complimentary', used_micros: 15_800_000, cap_micros: 20_000_000, paused: false, period_ends_at: '2026-12-31T16:00:00.000Z' };
const both: JarvisAiCredit = {
  ...old,
  balance: { usd_micros: 6_410_256, hkd: '50.00' },
  allowance: { included_usd_micros: 20_000_000, used_usd_micros: 15_800_000, resets_at: '2026-12-31T16:00:00.000Z', hkd_rate: '7.8000' },
  lots: [lot], debt_usd_micros: 0, usage_by_feature: {}, notices: [],
};
const usedUp: JarvisAiCredit = { ...both, used_micros: 20_000_000 };
const topUpOnly: JarvisAiCredit = { ...both, state: 'topup', used_micros: 0, cap_micros: 0 };
const zeroBalance: JarvisAiCredit = { ...topUpOnly, entitled: false, state: 'none', balance: { usd_micros: 0, hkd: '0.00' }, lots: [{ ...lot, remaining_usd_micros: 0, remaining_hkd: '0.00', status: 'depleted' }] };
const inDebt: JarvisAiCredit = { ...zeroBalance, state: 'debt', debt_usd_micros: 1_282_051 };
const suspended: JarvisAiCredit = { ...both, entitled: false, state: 'suspended' };

// The rule itself, on its own: it is one function, so that a change of the
// rule is a change to it and to this test, and to nothing else.
test('the pass rule: a top-up balance above zero, with no amount owing and no suspension', () => {
  // Passes: any balance above zero, with a plan's allowance or without, used up or not, however small.
  assert.equal(spendableBalance(topUpOnly), true);
  assert.equal(spendableBalance(both), true);
  assert.equal(spendableBalance(usedUp), true);
  assert.equal(spendableBalance({ ...topUpOnly, balance: { usd_micros: 1, hkd: '0.00' } }), true);
  // A pause for everyone is not the account's state: its balance still counts.
  assert.equal(spendableBalance({ ...topUpOnly, paused: true }), true);
  // Does not pass: no balance.
  assert.equal(spendableBalance(zeroBalance), false);
  assert.equal(spendableBalance({ ...both, balance: undefined }), false);
  assert.equal(spendableBalance({ ...both, balance: { usd_micros: -5, hkd: '0.00' } }), false);
  // Does not pass: an amount owing, by the state or by the figure, whatever the balance.
  assert.equal(spendableBalance(inDebt), false);
  assert.equal(spendableBalance({ ...both, entitled: false, state: 'debt' }), false);
  assert.equal(spendableBalance({ ...both, debt_usd_micros: 1 }), false);
  // Does not pass: a suspension (a payment in dispute), whatever the balance.
  assert.equal(spendableBalance(suspended), false);
  // Does not pass: the allowance alone, a server without top-ups, nothing reported.
  assert.equal(spendableBalance(old), false);
  assert.equal(spendableBalance(null), false);
  assert.equal(spendableBalance(undefined), false);
  // The HK$ strings are for showing: the rule reads the server's micro-US$ figures only.
  assert.equal(spendableBalance({ ...zeroBalance, balance: { usd_micros: 0, hkd: '50.00' } }), false);
  assert.equal(spendableBalance({ ...both, debt_hkd: '0.00' }), true);
  // The gate asks this function and reads nothing else about the credit: elsewhere only whether a credit was reported.
  const gate = source('../src/lib/paywall.ts');
  assert.equal(gate.match(/spendableBalance\(/g)?.length, 2, 'the gate and the pass');
  assert.equal(gate.match(/jarvis_ai\b/g)?.length, 4);
  assert.match(gate, /if \(topUps && \(spendableBalance\(status\.jarvis_ai\) \|\| passHolds\(status, pass, now\)\)\) return 'open';/);
});

test('the paywall: top-up credit that can be spent lets the account in, where the build sells it', () => {
  const free: AccountStatus = { available: true, signed_in: true, email: 'a@example.com', tier: 'free', subscription_status: null, trial_ends_at: null, period_ends_at: null, cancel_at_period_end: false, trial_days: 28, plan_checked: 'live' };
  const withCredit = (jarvis_ai: JarvisAiCredit | null | undefined): AccountStatus => ({ ...free, jarvis_ai });
  // A balance above zero, with nothing stopping the service.
  for (const credit of [topUpOnly, both, usedUp, { ...topUpOnly, balance: { usd_micros: 1, hkd: '0.00' } }]) {
    assert.equal(spendableBalance(credit), true);
    assert.equal(gateScreen(withCredit(credit), null, true), 'open');
    assert.equal(gateScreen(withCredit(credit), 'waiting', true), 'open', 'the credit arrived while it was waited for');
  }
  // No balance, an amount owing, a suspension, nothing reported, a server without top-ups: the paywall as before.
  const owingWithBalance = { ...both, entitled: false, state: 'debt', debt_usd_micros: 500_000 };
  for (const credit of [zeroBalance, inDebt, owingWithBalance, { ...both, debt_usd_micros: 1 }, suspended, old, { ...both, balance: undefined }, null, undefined]) {
    assert.equal(spendableBalance(credit), false);
    assert.equal(gateScreen(withCredit(credit), null, true), 'offer');
    assert.equal(gateScreen(withCredit(credit), 'waiting', true), 'waiting');
    assert.equal(gateScreen(withCredit(credit), 'unconfirmed', true), 'unconfirmed');
  }
  // A build that does not sell top-ups never counts credit, whatever the account holds.
  assert.equal(gateScreen(withCredit(topUpOnly), null), 'offer');
  assert.equal(gateScreen(withCredit(topUpOnly), null, false), 'offer');
  // Signing in and being reachable still come first.
  assert.equal(gateScreen({ ...withCredit(topUpOnly), signed_in: false }, null, true), 'sign-in');
  assert.equal(gateScreen({ ...withCredit(null), tier: null, plan_checked: 'none' }, null, true), 'offline');
  // Pro and Team are as they were, with credit or without, sold or not.
  for (const tier of ['pro', 'team']) {
    for (const credit of [topUpOnly, inDebt, suspended, null, undefined]) {
      for (const sold of [true, false]) {
        assert.equal(gateScreen({ ...withCredit(credit), tier }, null, sold), 'open', `${tier}`);
        assert.equal(gateScreen({ ...withCredit(credit), tier }, 'waiting', sold), 'open', `${tier}`);
      }
    }
  }
  // An accounts build and a free build never show the gate.
  assert.equal(gateScreen({ ...withCredit(zeroBalance), accounts_only: true }, null, true), 'open');
  assert.equal(gateScreen({ ...withCredit(zeroBalance), available: false }, null, true), 'open');
});

test('the paywall offers the three top-ups only where the build sells them, and says what credit is', () => {
  const gate = source('../src/components/PaywallGate.tsx');
  // Asked only of a billing build with someone signed in; a status that cannot be read is no offer.
  assert.match(gate, /const sold = next\.available && !next\.accounts_only && next\.signed_in \? await topUpsInBuild\(\) : false;/);
  assert.match(gate, /confirmed: next => gateScreen\(next, null, selling\.current\) === 'open',/, 'a payment is confirmed when the gate would open');
  assert.match(gate, /const screen = gateScreen\(status, payment, topUps, pass\.current\);/);
  // The pass is kept from every read the gate sees; a payment is confirmed by its own read, never by the pass.
  assert.equal(gate.match(/pass\.current = keepCreditPass\(pass\.current, next, Date\.now\(\)\);/g)?.length, 3);
  // Review M-10: an amount owing is shown with its figure, and a suspended or paused account gets the reason, not buttons.
  assert.match(gate, /\{topUps && <>\s*<p>\{t\('topUpTerms'\)\}<\/p>\s*\{status\?\.jarvis_ai\?\.state === 'debt' && <p>\{t\('topUpDebt'\)\} \{t\('amountOwing', \{ amount: owedLabel\(status\.jarvis_ai, text\) \}\)\}<\/p>\}\s*\{blocked\s*\? <p>\{blocked\}<\/p>\s*: <div className="setup-actions">\s*\{TOP_UP_PACKS_HKD\.map\(pack => <button key=\{pack\} disabled=\{disabled\} onClick=\{\(\) => void topUp\(pack\)\}>\{t\('topUpPack', \{ amount: `HK\$\$\{pack\}` \}\)\}<\/button>\)\}/);
  assert.match(gate, /const blocked = status\?\.jarvis_ai \? topUpBlocked\(status\.jarvis_ai, text\) : null;/);
  assert.match(gate, /next = await startTopUp\(pack, locale\);/);
  assert.match(gate, /setError\(topUpErrorLine\(e, text\)\)/, 'a refused top-up is worded, never shown as it came');
  assert.match(gate, /t\(screen === 'waiting' \? \(paying === 'topup' \? 'topUpChecking' : 'paymentChecking'\) : 'paymentUnconfirmed'\)/);
  // The subscription offer is as it was.
  assert.match(gate, /<button disabled=\{disabled\} onClick=\{\(\) => void checkout\('checkout'\)\}>\{trialDays > 0 \? t\('trialStart'\) : t\('subscribe'\)\}<\/button>/);
  assert.match(gate, /const next = await paymentsStartCheckout\('pro', locale, kind === 'code' \? code\.trim\(\) : undefined\);/);

  assert.deepEqual(message('topUpTerms'), [
    'Or use JARVIS AI, JARVIS\'s own AI service, with no subscription and no API key: top up below. JARVIS stays open while you have top-up credit to spend and nothing owing. Top-up credit is valid for 12 months from purchase.',
    '或無須訂閱及 API 密鑰，使用 JARVIS 自家的 AI 服務 JARVIS AI：在下方增值即可。只要帳戶仍有可用的增值餘額且沒有欠款，便可繼續使用 JARVIS。增值額度由購買日起計 12 個月內有效。',
  ]);
  assert.deepEqual(message('topUpPack'), ['Top up {amount}', '增值 {amount}']);
  assert.deepEqual(message('topUpDebt'), ['This account has an amount owing. A top-up pays it off first.', '這個帳戶有欠款，增值會先用於償還欠款。']);
  assert.deepEqual(message('topUpChecking'), ['Checking for your top-up for up to two minutes…', '正在檢查增值是否到帳，最多等候兩分鐘…']);
  for (const key of ['topUpTerms', 'topUpPack', 'topUpDebt', 'topUpChecking'] as const) {
    assert.doesNotMatch(message(key)[1], COLLOQUIAL, key);
    // Nothing is promised beyond what exists: no free credit, no refund, no discount, no auto top-up.
    assert.doesNotMatch(message(key).join(' '), /free|免費|refund|退款|discount|優惠|bonus|贈送|automatic|自動/i, key);
  }
});

// Review I-1: a read that reports no credit (the server was not reached, or
// its credit read failed) does not throw a credit-only user out of the app
// within the same offline grace a saved paid plan has; Pro keeps its own path.
test('a transient read keeps a credit-only account in for the offline grace, as a saved plan does', () => {
  const now = Date.parse('2026-12-03T10:00:00.000Z');
  const live: AccountStatus = { available: true, signed_in: true, email: 'a@example.com', tier: 'free', subscription_status: null, trial_ends_at: null, period_ends_at: null, cancel_at_period_end: false, trial_days: 0, plan_checked: 'live', jarvis_ai: topUpOnly };
  const unread: AccountStatus = { ...live, jarvis_ai: null };
  const offline: AccountStatus = { ...live, tier: null, plan_checked: 'none', jarvis_ai: undefined };
  const pass = keepCreditPass(null, live, now);
  assert.deepEqual(pass, { email: 'a@example.com', at: now });
  // The reads of the review, with the pass of an earlier good read.
  for (const read of [unread, offline]) {
    const closed = read === offline ? 'offline' : 'offer';
    assert.equal(gateScreen(read, null, true, null, now), closed, 'without a pass, as before');
    assert.equal(gateScreen(read, null, true, pass, now + 60_000), 'open');
    assert.equal(gateScreen(read, null, true, pass, now + OFFLINE_GRACE_MS), 'open', 'the last moment of the grace');
    assert.equal(gateScreen(read, null, true, pass, now + OFFLINE_GRACE_MS + 1), closed, 'past the grace');
    assert.equal(gateScreen(read, null, true, pass, now - 1), closed, 'a pass from the future vouches for nothing');
    assert.equal(gateScreen(read, null, false, pass, now), closed, 'a build without top-ups never counts it');
    // Such a read keeps the pass as it was: its date is not moved forward.
    assert.equal(keepCreditPass(pass, read, now + 1000), pass);
  }
  // Pro with a saved plan is open with no pass at all.
  assert.equal(gateScreen({ ...offline, tier: 'pro', plan_checked: 'saved' }, null, true, null, now), 'open');
  // A live read that reports the credit decides: no pass when it no longer passes, and the gate closes at once.
  for (const credit of [zeroBalance, inDebt, suspended]) {
    const read = { ...live, jarvis_ai: credit };
    assert.equal(keepCreditPass(pass, read, now + 1000), null);
    assert.equal(gateScreen(read, null, true, pass, now + 1000), 'offer');
  }
  // Another account, or nobody signed in: the pass is not theirs.
  const other = { ...unread, email: 'b@example.com' };
  assert.equal(keepCreditPass(pass, other, now), null);
  assert.equal(gateScreen(other, null, true, pass, now), 'offer');
  assert.equal(keepCreditPass(pass, { ...live, signed_in: false }, now), null);
  assert.equal(gateScreen({ ...unread, signed_in: false }, null, true, pass, now), 'sign-in');
  // A free build keeps nothing.
  assert.equal(keepCreditPass(pass, { ...live, available: false }, now), null);
});

test('the credit grace is the saved plan grace in auth/cognito.rs', () => {
  const rust = source('../src-tauri/src/auth/cognito.rs');
  const found = rust.match(/pub const OFFLINE_GRACE_SECS: i64 = ([\d\s*]+);/);
  assert.ok(found, 'OFFLINE_GRACE_SECS is a product of numbers');
  const secs = found[1].split('*').map(n => Number(n.trim())).reduce((a, b) => a * b, 1);
  assert.equal(OFFLINE_GRACE_MS, secs * 1000);
});
