import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { document } from './dom.ts';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { catalog, translate, type MessageKey } from '../src/i18n/catalog.ts';
import type { JarvisAiCredit } from '../src/lib/jarvis-ai-service.ts';
import type { AccessOutcome } from '../src/lib/jarvis-ai-access.ts';

// Free JARVIS AI test credit (founder decision 2026-12-03): automatic trials
// are off, and credit is given only when the founder approves a request. An
// account without credit is offered the request and a top-up, in first-run
// setup and in Settings > Usage; nothing promises when, whether or how much.

const events = new EventTarget();
Object.assign(globalThis, {
  addEventListener: events.addEventListener.bind(events),
  removeEventListener: events.removeEventListener.bind(events),
  dispatchEvent: (event: Event) => events.dispatchEvent(event),
});
const { EARLIER_REQUEST_MS, FIRST_RUN_PACK_HKD, accessOutcome, accessView, firstRunActions, requestTestCredit, settingsMayRequest } = await import('../src/lib/jarvis-ai-access.ts');
const { useTestCreditRequest } = await import('../src/hooks/useJarvisAiCredit.ts');
const { accountChanged } = await import('../src/lib/account.ts');

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const en = (english: string) => english;
const zh = (_english: string, chinese: string) => chinese;
const tEn = (key: MessageKey, params?: Record<string, string | number>) => translate('en', key, params);
const tZh = (key: MessageKey, params?: Record<string, string | number>) => translate('zh-HK', key, params);
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

// GET /me `jarvisAi` for a new account with nothing: no plan, no balance, nothing owing.
const none: JarvisAiCredit = {
  entitled: false, state: 'none', used_micros: 0, cap_micros: 0, paused: false, period_ends_at: null,
  balance: { usd_micros: 0, hkd: '0.00' }, allowance: { included_usd_micros: 0, used_usd_micros: 0, resets_at: null }, lots: [], debt_usd_micros: 0, debt_hkd: '0.00',
};
const asked: JarvisAiCredit = { ...none, access_requested_at: '2026-12-02T09:00:00.000Z' };
const owing: JarvisAiCredit = { ...none, state: 'debt', debt_usd_micros: 1_282_051, debt_hkd: '10.00' };
const suspended: JarvisAiCredit = { ...none, state: 'suspended' };
const trial: JarvisAiCredit = { ...none, entitled: true, state: 'grant_trial', cap_micros: 20_000_000, allowance: { included_usd_micros: 20_000_000, used_usd_micros: 0, resets_at: '2027-01-02T00:00:00.000Z' } };
const topUp: JarvisAiCredit = { ...none, entitled: true, state: 'topup', balance: { usd_micros: 6_410_256, hkd: '50.00' } };

test('first run: each refusal is offered what the account can do about it', () => {
  // No credit to use: request free test credit, and a top-up.
  for (const code of ['not_entitled', 'credit_used', 'cap_reached', 'insufficient_credit']) {
    assert.deepEqual(firstRunActions(code, none, en), { request: true, topUp: true, owed: null }, code);
    assert.deepEqual(firstRunActions(code, null, en), { request: true, topUp: true, owed: null }, `${code}: the credit could not be read`);
  }
  // An amount owing: only the top-up, with the server's own figure (top-level debt_hkd), never worked out here.
  assert.deepEqual(firstRunActions('settle_balance', owing, en), { request: false, topUp: true, owed: 'HK$10.00' });
  assert.deepEqual(firstRunActions('settle_balance', { ...owing, debt_hkd: undefined }, en), { request: false, topUp: true, owed: 'US$1.28' }, 'a server before HK$: its US$ figure');
  assert.deepEqual(firstRunActions('settle_balance', { ...owing, debt_hkd: undefined, debt_usd_micros: 0 }, en), { request: false, topUp: true, owed: null }, 'no figure: no amount');
  assert.deepEqual(firstRunActions('settle_balance', null, en), { request: false, topUp: true, owed: null });
  // A suspended account: neither, whatever the refusal said.
  for (const code of ['suspended', 'not_entitled', 'settle_balance']) assert.equal(firstRunActions(code, suspended, en), null, code);
  // Paused for everyone: no top-ups are sold, so none is offered.
  assert.deepEqual(firstRunActions('not_entitled', { ...none, paused: true }, en), { request: true, topUp: false, owed: null });
  // Every other refusal: nothing beside its line.
  for (const code of ['signed_out', 'suspended', 'paused', 'unavailable', 'unreachable', 'rate_limited', null]) assert.equal(firstRunActions(code, none, en), null, String(code));
  assert.equal(FIRST_RUN_PACK_HKD, 50);
});

test('the server\'s answer to a request: sent now, or one already sent in the last 24 hours', () => {
  const now = Date.parse('2026-12-03T10:00:00.000Z');
  assert.deepEqual(accessOutcome({ requested_at: '2026-12-03T10:00:00.000Z' }, now), { kind: 'sent', at: '2026-12-03T10:00:00.000Z' });
  // This Mac's clock a little ahead of the server's: still the request just sent.
  assert.deepEqual(accessOutcome({ requested_at: new Date(now - EARLIER_REQUEST_MS).toISOString() }, now).kind, 'sent');
  assert.deepEqual(accessOutcome({ requested_at: '2026-12-02T09:00:00.000Z' }, now), { kind: 'already', at: '2026-12-02T09:00:00.000Z' });
  // A reply that did not say when: recorded, with no date.
  for (const reply of [{ requested_at: null }, { requested_at: 'yesterday' }, null, undefined]) assert.deepEqual(accessOutcome(reply, now), { kind: 'sent', at: null }, JSON.stringify(reply));
});

test('the request command: success, already requested, signed out, server error', async () => {
  const at = Date.parse('2026-12-03T10:00:00.000Z');
  const clock = () => at;
  assert.deepEqual(await requestTestCredit(clock, async () => ({ requested_at: '2026-12-03T10:00:01.000Z' })), { kind: 'sent', at: '2026-12-03T10:00:01.000Z' });
  assert.deepEqual(await requestTestCredit(clock, async () => ({ requested_at: '2026-12-02T09:00:00.000Z' })), { kind: 'already', at: '2026-12-02T09:00:00.000Z' });
  // payments::credit::CreditError codes: signed out (also: the account changed while the reply was on its way), and anything else.
  assert.deepEqual(await requestTestCredit(clock, async () => { throw 'not_signed_in'; }), { kind: 'signed_out' });
  for (const reason of ['credit_request_failed', 'Preview: x is not connected', new Error('network')]) {
    assert.deepEqual(await requestTestCredit(clock, async () => { throw reason; }), { kind: 'failed' }, String(reason));
  }
  // The command it sends by default, and nothing in it but the call.
  assert.match(source('../src/lib/jarvis-ai-access.ts'), /send: \(\) => Promise<AccessReply> = \(\) => invoke<AccessReply>\('jarvis_ai_request_access'\)/);
});

test('what the request action shows, for each outcome and for a request /me already reports', () => {
  const view = (credit: JarvisAiCredit | null, outcome: AccessOutcome | null) => [accessView(credit, outcome, 'en', tEn), accessView(credit, outcome, 'zh-HK', tZh)];
  assert.deepEqual(view(none, null), [{ button: true, line: null, alert: false }, { button: true, line: null, alert: false }]);
  assert.deepEqual(view(none, { kind: 'sent', at: '2026-12-03T10:00:00.000Z' }), [
    { button: false, line: 'Request sent. You can use JARVIS AI once it is approved. You can also top up now.', alert: false },
    { button: false, line: '已送出申請。獲批後即可使用 JARVIS AI；你亦可以現在增值。', alert: false },
  ]);
  assert.deepEqual(view(none, { kind: 'already', at: '2026-12-02T09:00:00.000Z' }), [
    { button: false, line: 'You already sent a request on 2 Dec 2026. You can use JARVIS AI once it is approved. You can also top up now.', alert: false },
    { button: false, line: '你已於 2026年12月2日 送出申請。獲批後即可使用 JARVIS AI；你亦可以現在增值。', alert: false },
  ]);
  // First-run setup says how to carry on there.
  assert.deepEqual([accessView(none, { kind: 'sent', at: null }, 'en', tEn, 'first_run'), accessView(none, { kind: 'sent', at: null }, 'zh-HK', tZh, 'first_run')], [
    { button: false, line: 'Request sent. Once it is approved, choose Use JARVIS AI again. You can top up now, or skip this step and finish setup meanwhile.', alert: false },
    { button: false, line: '已送出申請。獲批後，請再選擇「使用 JARVIS AI」。你可以現在增值，或先略過此步驟完成其餘設定。', alert: false },
  ]);
  assert.match(source('../src/components/JarvisAiCreditActions.tsx'), /accessView\(credit, ask\.outcome, locale, t, 'first_run'\)/);
  // GET /me carries accessRequestedAt: the line instead of the button.
  assert.deepEqual(view(asked, null), [
    { button: false, line: 'Request sent on 2 Dec 2026', alert: false },
    { button: false, line: '已於 2026年12月2日 送出申請', alert: false },
  ]);
  assert.deepEqual(view(asked, { kind: 'failed' })[0], { button: false, line: 'Request sent on 2 Dec 2026', alert: false }, 'a request on record stands');
  // A failure keeps the button, with an honest line.
  assert.deepEqual(view(none, { kind: 'signed_out' }), [
    { button: true, line: 'Please sign in to your JARVIS account again, then send the request.', alert: true },
    { button: true, line: '請重新登入 JARVIS 帳戶，然後再送出申請。', alert: true },
  ]);
  assert.deepEqual(view(none, { kind: 'failed' }), [
    { button: true, line: 'The request could not be sent. Check the network connection and try again.', alert: true },
    { button: true, line: '未能送出申請。請檢查網絡連線後再試。', alert: true },
  ]);
});

test('Settings offers the request beside the top-ups only to an account with no allowance and no balance', () => {
  assert.equal(settingsMayRequest(none), true);
  assert.equal(settingsMayRequest(asked), true, 'the sent line is shown in its place');
  assert.equal(settingsMayRequest({ ...none, allowance: undefined }), true, 'a server without the allowance: its cap, 0');
  for (const [name, credit] of [['a trial', trial], ['a top-up balance', topUp], ['an amount owing', owing], ['suspended', suspended], ['owing by the figure', { ...none, debt_usd_micros: 1 }], ['a cap from an old server', { ...none, allowance: undefined, cap_micros: 1 }]] as const) {
    assert.equal(settingsMayRequest(credit), false, name);
  }
  const section = source('../src/settings/usage/JarvisAiCredit.tsx');
  assert.match(section, /const access = settingsMayRequest\(credit\) \? accessView\(credit, ask\.outcome, locale, t\) : null;/);
  // Beside the three top-ups, in the same row; its line under them.
  assert.match(section, /\{payment === 'unconfirmed' && <Button kind="quiet" onClick=\{\(\) => read\(\)\}>\{t\('refresh'\)\}<\/Button>\}\s*\{access\?\.button && <Button kind="secondary" busy=\{ask\.busy\} onClick=\{ask\.ask\}>\{ask\.busy \? t\('testCreditSending'\) : t\('testCreditRequest'\)\}<\/Button>\}\s*<\/div>\s*\{access\?\.line && <p className=\{access\.alert \? 'ui-secret-error' : 'ui-hint'\} role=\{access\.alert \? 'alert' : 'status'\}>\{access\.line\}<\/p>\}/);
});

test('a request answered after a sign-in or sign-out is not shown, and one at a time is sent', async () => {
  let reply!: (outcome: AccessOutcome) => void;
  let sent = 0;
  const send = () => { sent++; return new Promise<AccessOutcome>(resolve => { reply = resolve; }); };
  let now!: ReturnType<typeof useTestCreditRequest>;
  function Probe() { now = useTestCreditRequest(send); return null; }
  const root = createRoot(document.createElement('div') as unknown as HTMLElement);
  flushSync(() => root.render(createElement(Probe)));

  void now.ask(); await settle();
  void now.ask(); await settle();
  assert.deepEqual([sent, now.busy], [1, true], 'a second press sends nothing');
  reply({ kind: 'sent', at: null }); await settle();
  assert.deepEqual([now.busy, now.outcome], [false, { kind: 'sent', at: null }]);

  // The account changes while the next one is on its way: its answer belongs to the account before.
  void now.ask(); await settle();
  accountChanged(); await settle();
  assert.deepEqual([now.busy, now.outcome], [false, null], 'what was shown for the account before goes too');
  reply({ kind: 'already', at: '2026-12-02T09:00:00.000Z' }); await settle();
  assert.equal(now.outcome, null);
  // And the screen can ask again for the account now signed in.
  void now.ask(); await settle();
  reply({ kind: 'signed_out' }); await settle();
  assert.deepEqual([sent, now.outcome], [3, { kind: 'signed_out' }]);
  flushSync(() => root.unmount());
});

test('first-run setup: the actions under the refusal, the HK$50 top-up waited for as Settings waits, no second "Use JARVIS AI"', () => {
  const actions = source('../src/components/JarvisAiCreditActions.tsx');
  assert.match(actions, /const actions = firstRunActions\(code, credit, text\);\s*if \(!actions\) return null;/);
  assert.match(actions, /\{actions\.owed && <p>\{t\('amountOwing', \{ amount: actions\.owed \}\)\}<\/p>\}/);
  assert.match(actions, /onClick=\{\(\) => void topUp\.start\(FIRST_RUN_PACK_HKD, locale\)\}>\{t\('topUpPack', \{ amount: `HK\$\$\{FIRST_RUN_PACK_HKD\}` \}\)\}/);
  assert.match(actions, /disabled=\{disabled \|\| topUp\.busy \|\| topUp\.payment === 'waiting'\}/, 'no second top-up while one is waited for');
  assert.match(actions, /\{request\?\.button && <button type="button" disabled=\{disabled \|\| ask\.busy\} onClick=\{\(\) => void ask\.ask\(\)\}>/);
  // The wait: the existing top-up command, the account read until the purchase shows, the Settings lines.
  const hook = source('../src/hooks/useJarvisAiCredit.ts');
  assert.match(hook, /const opened = await startTopUp\(pack, locale\);/);
  assert.match(hook, /before\.current = credit;/);
  assert.match(hook, /confirmed: next => topUpArrived\(before\.current, next\.jarvis_ai\),/);
  assert.match(hook, /const unsubscribe = onAccountChanged\(\(\) => \{ forget\(\); watcher\.cancelPayment\(\); setPage\(null\); \}\);/);
  assert.match(actions, /topUpStateLine\(topUp\.payment, text\)/);
  // Item e: JARVIS AI already in use and nothing running: the line above says so, and no button repeats it.
  const chooseAi = source('../src/components/ChooseAi.tsx');
  assert.match(chooseAi, /\{!\(jarvisChosen && !jarvis\.step\) && <div className="setup-actions">\s*<button ref=\{jarvisButton\}/);
});

test('the new lines: both languages, written Chinese, and no promise of when, whether or how much', () => {
  const keys: MessageKey[] = ['testCreditRequest', 'testCreditSending', 'testCreditSent', 'testCreditSentFirstRun', 'testCreditSentOn', 'testCreditAlready', 'testCreditSignedOut', 'testCreditFailed', 'firstRunNoCredit', 'firstRunOwing', 'amountOwing', 'firstRunTopUpReceived'];
  for (const key of keys) {
    const [english, chinese] = [catalog.en[key], catalog['zh-HK'][key]];
    assert.ok(english && chinese, key);
    assert.doesNotMatch(chinese, /[嘅咗唔係冇啲喺嚟佢咁嗰哋]/, key);
    assert.doesNotMatch(english + chinese, /HK\$|US\$|\d|within|hours|days|soon|guarantee|will receive|小時|日內|保證|盡快/i, key);
    assert.doesNotMatch(english + chinese, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, `${key}: no emoji`);
  }
});
