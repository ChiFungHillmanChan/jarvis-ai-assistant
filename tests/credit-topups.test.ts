// Dates are shown in the Mac's own time zone: the tests fix one, before any date is read.
process.env.TZ = 'Asia/Hong_Kong';

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import {
  NOT_OFFERED, TOP_UP_PACKS_HKD, balanceLabel, creditLine, hkd, historyPage, spendableBalance, startTopUp, topUpArrived, topUpErrorLine, usagePage,
  type CreditNotice, type HistoryRow, type JarvisAiCredit, type JarvisAiStatus, type Page, type UsageRow,
} from '../src/lib/jarvis-ai-service.ts';
import {
  afterFailedRead, creditFigures, dayLabel, emptyPages, featureLines, fundingLabel, hasMore, historyLine, loadNext, lotLine, noticeLine, rateNote, requestLine,
  topUpBlocked, topUpStateLine, topUpTerms, usd,
} from '../src/settings/jarvis-credit-view.ts';
import { createAccountMonitor, PAYMENT_POLL_MS, PAYMENT_WAIT_MS } from '../src/lib/account-monitor.ts';
import { ROWS } from '../src/settings/rows.ts';
import type { AccountStatus } from '../src/lib/types.ts';

// Prepaid top-up credit in the desktop app. The fixtures are the shapes the
// account API's contract gives (infra/README.md: GET /me `jarvisAi`, GET
// /usage, GET /billing/history, POST /topup). The JSX cannot be imported
// under node, so where it puts these answers is checked in the source.

(globalThis as unknown as { window: EventTarget }).window = new EventTarget();
afterEach(() => clearMocks());

const en = (english: string) => english;
const zh = (_english: string, chinese: string) => chinese;
const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const COLLOQUIAL = /[嘅咗唔係冇啲喺嚟]/;

const lots = [
  { id: 'cs_test_a', hkd_paid: '50.00', remaining_usd_micros: 1_692_308, remaining_hkd: '13.20', purchased_at: '2026-11-01T04:00:00.000Z', expires_at: '2027-11-01T04:00:00.000Z', status: 'active' },
  { id: 'cs_test_b', hkd_paid: '50.00', remaining_usd_micros: 6_410_256, remaining_hkd: '50.00', purchased_at: '2026-12-01T04:00:00.000Z', expires_at: '2027-12-01T04:00:00.000Z', status: 'active' },
];
const usage_by_feature = { chat: { requests: 12, billed_usd_micros: 13_080 }, mail_analysis: { requests: 0, billed_usd_micros: 0 }, mail_sort: { requests: 240, billed_usd_micros: 9_600 }, voice: { requests: 1, billed_usd_micros: 1_090 } };
// What a server from before top-ups reports: the six old members and nothing else.
const old: JarvisAiCredit = { entitled: true, state: 'complimentary', used_micros: 15_800_000, cap_micros: 20_000_000, paused: false, period_ends_at: '2026-12-31T16:00:00.000Z' };
// A plan's allowance partly used, with two top-ups.
const both: JarvisAiCredit = {
  ...old,
  balance: { usd_micros: 8_102_564, hkd: '63.20' },
  allowance: { included_usd_micros: 20_000_000, used_usd_micros: 15_800_000, resets_at: '2026-12-31T16:00:00.000Z', hkd_rate: '7.8000' },
  lots, debt_usd_micros: 0, usage_by_feature, notices: [],
};
const usedUp: JarvisAiCredit = { ...both, used_micros: 20_000_000, allowance: { ...both.allowance!, used_usd_micros: 20_000_000 } };
// No plan, credit bought: the server reports no allowance at all.
const topUpOnly: JarvisAiCredit = { ...both, state: 'topup', used_micros: 0, cap_micros: 0, allowance: { included_usd_micros: 0, used_usd_micros: 0, resets_at: null, hkd_rate: '7.8000' } };
const zeroBalance: JarvisAiCredit = { ...topUpOnly, entitled: false, state: 'none', balance: { usd_micros: 0, hkd: '0.00' }, lots: [{ ...lots[0], remaining_usd_micros: 0, remaining_hkd: '0.00', status: 'depleted' }] };
const inDebt: JarvisAiCredit = { ...zeroBalance, state: 'debt', debt_usd_micros: 1_282_051 };
const suspended: JarvisAiCredit = { ...both, entitled: false, state: 'suspended' };
const paused: JarvisAiCredit = { ...both, paused: true };

test('an HK$ amount is the server\'s string with its digits grouped, never a figure worked out here', () => {
  assert.equal(hkd('63.20'), 'HK$63.20');
  assert.equal(hkd('0.00'), 'HK$0.00');
  assert.equal(hkd('1280.00'), 'HK$1,280.00');
  assert.equal(hkd('1234567.05'), 'HK$1,234,567.05');
  // A string of another shape is not an amount.
  assert.equal(hkd('63.2'), '–');
  assert.equal(hkd('about 60'), '–');
  // Something left that two decimals show as nothing is not "HK$0.00".
  assert.deepEqual([balanceLabel({ usd_micros: 900, hkd: '0.00' }, en), balanceLabel({ usd_micros: 900, hkd: '0.00' }, zh)], ['less than HK$0.01', '不足 HK$0.01']);
  assert.equal(balanceLabel({ usd_micros: 8_102_564, hkd: '63.20' }, en), 'HK$63.20');
  // No conversion exists in these files: no rate is multiplied or divided anywhere.
  for (const file of ['../src/lib/jarvis-ai-service.ts', '../src/settings/jarvis-credit-view.ts', '../src/settings/usage/JarvisAiCredit.tsx']) {
    const code = source(file);
    assert.doesNotMatch(code, /HKD_PER_USD|toHkd|formatMoney|7\.8\b|hkd_rate\s*[*/)]|parseFloat|Number\([^)]*hkd/, file);
  }
});

test('the credit line in each state of an account, in both languages', () => {
  const lines: [string, JarvisAiCredit, string, string][] = [
    ['allowance left, no top-up', { ...both, balance: { usd_micros: 0, hkd: '0.00' }, lots: [] }, 'US$4.20 of US$20.00 JARVIS AI credit left.', 'JARVIS AI 額度尚餘 US$4.20（共 US$20.00）。'],
    // In US$ (a server before the HK$ amounts): the allowance alone, the balance is in its own figure.
    ['allowance left, and a top-up balance', both, 'US$4.20 of US$20.00 JARVIS AI credit left.', 'JARVIS AI 額度尚餘 US$4.20（共 US$20.00）。'],
    ['allowance used up, a positive balance', usedUp, 'The JARVIS AI credit included with your account is used up. Top-up balance: HK$63.20.', '你的帳戶所包含的 JARVIS AI 額度已用完。增值餘額：HK$63.20。'],
    ['allowance used up, no balance', { ...usedUp, balance: { usd_micros: 0, hkd: '0.00' } }, 'Your JARVIS AI credit is used up.', '你的 JARVIS AI 額度已用完。'],
    ['top-up only, with a balance', topUpOnly, 'JARVIS AI top-up balance: HK$63.20.', 'JARVIS AI 增值餘額：HK$63.20。'],
    ['zero balance', zeroBalance, 'No JARVIS AI credit is available for this account right now.', '這個帳戶目前沒有可用的 JARVIS AI 額度。'],
    ['an amount owing', inDebt, 'This account has an amount owing, so JARVIS AI has stopped. Your next top-up pays it off first.', '這個帳戶有欠款，JARVIS AI 已停止服務。下一次增值會先償還欠款。'],
    ['suspended', suspended, 'JARVIS AI is suspended on this account.', '這個帳戶的 JARVIS AI 已被暫停。'],
    ['paused for everyone', paused, 'JARVIS AI is temporarily paused. Please try again later.', 'JARVIS AI 暫時停止服務，請稍後再試。'],
  ];
  for (const [state, credit, english, chinese] of lines) {
    assert.deepEqual([creditLine(credit, en), creditLine(credit, zh)], [english, chinese], state);
    assert.doesNotMatch(chinese, COLLOQUIAL, state);
  }
  // The order the server refuses in: a suspension, then an amount owing, then a pause for everyone.
  assert.equal(creditLine({ ...inDebt, state: 'suspended', paused: true }, en), 'JARVIS AI is suspended on this account.');
  assert.match(creditLine({ ...inDebt, paused: true }, en), /^This account has an amount owing/);
  // Under a cent of allowance left, in US$: the allowance alone.
  assert.equal(creditLine({ ...both, used_micros: 19_999_000 }, en), 'Less than US$0.01 of US$20.00 JARVIS AI credit left.');
  assert.equal(creditLine({ ...both, used_micros: 19_999_000 }, zh), 'JARVIS AI 額度尚餘不足 US$0.01（共 US$20.00）。');
  // Entitled, no allowance and no balance reported: no figure is made up.
  assert.equal(creditLine({ ...topUpOnly, balance: undefined }, en), '');
});

test('a server from before top-ups reads exactly as it did', () => {
  assert.equal(creditLine(old, en), 'US$4.20 of US$20.00 JARVIS AI credit left.');
  assert.equal(creditLine(old, zh), 'JARVIS AI 額度尚餘 US$4.20（共 US$20.00）。');
  assert.equal(creditLine({ ...old, used_micros: 20_000_000 }, en), 'Your JARVIS AI credit is used up.');
  assert.equal(creditLine({ ...old, entitled: false, state: 'none', used_micros: 0, cap_micros: 0 }, en), 'No JARVIS AI credit is available for this account right now.');
  // Nothing about top-ups is shown for it: no figure, no rate, no purchase, no notice, no feature.
  assert.deepEqual(creditFigures(old, 'en', en), []);
  assert.equal(rateNote(old, en), '');
  assert.deepEqual(featureLines(old, en), []);
  assert.equal(spendableBalance(old), false);
  // A member the app could not read is absent in the same way, one at a time.
  const partly: JarvisAiCredit = { ...both, balance: undefined, lots: undefined, notices: undefined };
  assert.deepEqual(creditFigures(partly, 'en', en).map(figure => figure.key), ['allowance']);
  assert.equal(creditLine(partly, en), 'US$4.20 of US$20.00 JARVIS AI credit left.');
});

test('the figures: the balance in the server\'s HK$, the allowance used, left and reset, and an amount owing', () => {
  assert.deepEqual(creditFigures(both, 'en', en), [
    { key: 'balance', label: 'Top-up balance', value: 'HK$63.20', hint: 'Top-up credit that has not expired.' },
    { key: 'allowance', label: 'Allowance left', value: 'US$4.20', hint: 'US$15.80 of US$20.00 used. Resets 1 Jan 2027.' },
  ]);
  assert.deepEqual(creditFigures(both, 'zh-HK', zh), [
    { key: 'balance', label: '增值餘額', value: 'HK$63.20', hint: '尚未到期的增值額度。' },
    { key: 'allowance', label: '本期額度尚餘', value: 'US$4.20', hint: '已使用 US$15.80（共 US$20.00）。2027年1月1日 重設。' },
  ]);
  // On Pro the allowance is the usage the plan includes each month, and says so.
  const pro = creditFigures(both, 'en', en, true)[1];
  assert.deepEqual([pro.label, pro.hint], ['Pro allowance left', 'Included with Pro each month. US$15.80 of US$20.00 used. Resets 1 Jan 2027.']);
  const proZh = creditFigures(both, 'zh-HK', zh, true)[1];
  assert.deepEqual([proZh.label, proZh.hint], ['Pro 本期額度尚餘', 'Pro 每月包含。已使用 US$15.80（共 US$20.00）。2027年1月1日 重設。']);
  // Used up, and what was used past the limit: never a negative amount.
  for (const used of [20_000_000, 20_400_000]) {
    const figure = creditFigures({ ...both, allowance: { ...both.allowance!, used_usd_micros: used } }, 'en', en)[1];
    assert.equal(figure.value, 'Used up');
    assert.doesNotMatch(figure.value + figure.hint, /-/);
  }
  assert.equal(creditFigures({ ...both, allowance: { ...both.allowance!, used_usd_micros: 19_999_500 } }, 'zh-HK', zh)[1].value, '不足 US$0.01');
  // Top-up only: no allowance is shown, and a zero balance is the server's "0.00".
  assert.deepEqual(creditFigures(topUpOnly, 'en', en).map(figure => [figure.key, figure.value]), [['balance', 'HK$63.20']]);
  assert.deepEqual(creditFigures(zeroBalance, 'en', en).map(figure => [figure.key, figure.value]), [['balance', 'HK$0.00']]);
  // An amount owing: the server's figure, and what clears it.
  assert.deepEqual(creditFigures(inDebt, 'en', en).at(-1), { key: 'debt', label: 'Amount owing', value: 'US$1.28', hint: 'Your next top-up pays this off first. JARVIS AI is stopped until it is cleared.' });
  assert.deepEqual(creditFigures(inDebt, 'zh-HK', zh).at(-1), { key: 'debt', label: '欠款', value: 'US$1.28', hint: '下一次增值會先償還欠款。欠款還清前，JARVIS AI 會停止服務。' });
  // The state says so but the amount could not be read: no figure is made up.
  assert.equal(creditFigures({ ...inDebt, debt_usd_micros: undefined }, 'en', en).at(-1)?.value, '–');
  // The rate is the server's string, as written.
  assert.equal(rateNote(both, en), 'US$ amounts are as the server counts them. Its rate for this period: HK$7.8000 per US$1.');
  assert.equal(rateNote(both, zh), '美元金額為伺服器的計算結果。本期匯率：每 1 美元兌 HK$7.8000。');
});

test('each purchase shows what was paid, what is left, and when it expires or how it ended', () => {
  assert.deepEqual(lotLine(lots[0], 'en', en), { id: 'cs_test_a', bought: '1 Nov 2026', paid: 'HK$50.00', left: 'HK$13.20', status: 'Expires 1 Nov 2027' });
  assert.deepEqual(lotLine(lots[0], 'zh-HK', zh), { id: 'cs_test_a', bought: '2026年11月1日', paid: 'HK$50.00', left: 'HK$13.20', status: '2027年11月1日 到期' });
  const ended = (status: string) => [lotLine({ ...lots[0], status }, 'en', en).status, lotLine({ ...lots[0], status }, 'zh-HK', zh).status];
  assert.deepEqual(ended('depleted'), ['Used up', '已用完']);
  assert.deepEqual(ended('expired'), ['Expired 1 Nov 2027', '已於 2027年11月1日 到期']);
  assert.deepEqual(ended('refunded'), ['Refunded', '已退款']);
  // Credit left that two decimals show as nothing reads as the balance figure reads it, not "HK$0.00".
  const crumb = { ...lots[0], remaining_usd_micros: 900, remaining_hkd: '0.00' };
  assert.deepEqual([lotLine(crumb, 'en', en).left, lotLine(crumb, 'zh-HK', zh).left], ['less than HK$0.01', '不足 HK$0.01']);
  assert.equal(lotLine(crumb, 'en', en).left, balanceLabel({ usd_micros: 900, hkd: '0.00' }, en));
  assert.equal(lotLine({ ...lots[0], remaining_usd_micros: 0, remaining_hkd: '0.00', status: 'depleted' }, 'en', en).left, 'HK$0.00');
  // A status this version does not know is said as the server wrote it, with the date.
  assert.deepEqual(ended('on_hold'), ['on_hold (expiry date 1 Nov 2027)', 'on_hold（到期日 2027年11月1日）']);
  // A date that cannot be read is shown as it came.
  assert.equal(dayLabel('soon', 'en'), 'soon');
  // The expiry is the server's date: twelve months are said, never counted here.
  assert.doesNotMatch(source('../src/settings/jarvis-credit-view.ts'), /setMonth|setFullYear|\+ 12\b|365/);
  assert.match(topUpTerms(en), /valid for 12 months from purchase/);
  assert.match(topUpTerms(zh), /由購買日起計 12 個月內有效/);
});

test('each notice kind has its sentence, with the server\'s amounts and nothing else', () => {
  const notice = (over: Partial<CreditNotice>): CreditNotice => ({ kind: 'refund', at: '2026-12-02T04:00:00.000Z', lot_id: 'cs_test_a', hkd: null, taken_hkd: null, debt_usd_micros: null, debt_hkd: null, ...over });
  const both = (n: CreditNotice) => [noticeLine(n, en), noticeLine(n, zh)];
  // A refund: the amount; what was taken from other credit; what was recorded as owing then.
  assert.deepEqual(both(notice({ hkd: '20.00', taken_hkd: '0.00', debt_usd_micros: 0, debt_hkd: '0.00' })), ['HK$20.00 was refunded.', '已退款 HK$20.00。']);
  assert.deepEqual(both(notice({ hkd: '20.00', taken_hkd: '5.00', debt_usd_micros: 0, debt_hkd: '0.00' })), [
    'HK$20.00 was refunded. Of the credit from that purchase already used, HK$5.00 was taken back from your balance.',
    '已退款 HK$20.00。該次購買已使用的額度中，HK$5.00 已從你的餘額扣回。',
  ]);
  assert.deepEqual(both(notice({ hkd: '50.00', taken_hkd: '5.00', debt_usd_micros: 384_615, debt_hkd: '3.00' })), [
    'HK$50.00 was refunded. Of the credit from that purchase already used, HK$5.00 was taken back from your balance. An amount owing of HK$3.00 was recorded then.',
    '已退款 HK$50.00。該次購買已使用的額度中，HK$5.00 已從你的餘額扣回。當時記下一筆 HK$3.00 的欠款。',
  ]);
  assert.deepEqual(both(notice({ kind: 'refund_failed', hkd: '20.00', taken_hkd: '0.00', debt_hkd: '0.00' })), ['A refund of HK$20.00 could not be completed. We will follow it up.', '一筆 HK$20.00 的退款未能完成，我們會跟進。']);
  assert.deepEqual(both(notice({ kind: 'debt', hkd: '0.85', taken_hkd: '0.00', debt_usd_micros: 108_974, debt_hkd: '0.85' })), [
    'A request finished after its credit was refunded, so its cost of HK$0.85 was recorded as an amount owing. Your next top-up pays it off first.',
    '有一次使用在退款後才完成，費用 HK$0.85 已記為欠款，下次增值時會先扣除。',
  ]);
  assert.deepEqual(both(notice({ kind: 'expiry', hkd: '13.20' })), ['HK$13.20 of top-up credit expired.', 'HK$13.20 的增值額度已到期。']);
  assert.deepEqual(both(notice({ kind: 'dispute_opened', hkd: '50.00' })), [
    'A payment of HK$50.00 is in dispute. Until the dispute is settled, JARVIS AI is suspended on this account and it cannot be topped up.',
    '一筆 HK$50.00 的付款出現爭議。爭議解決前，這個帳戶的 JARVIS AI 會暫停，亦不能增值。',
  ]);
  assert.deepEqual(both(notice({ kind: 'dispute_won', hkd: '50.00' })), [
    'The dispute over a payment of HK$50.00 has ended and the payment stands. This dispute no longer suspends JARVIS AI.',
    '一筆 HK$50.00 付款的爭議已結束，該筆付款維持有效。這宗爭議已不再令 JARVIS AI 暫停。',
  ]);
  // Stays true with another dispute still open: it never says the account is no longer suspended.
  for (const line of both(notice({ kind: 'dispute_won' }))) assert.doesNotMatch(line, /lifted|解除|no longer suspended|不再暫停/);
  assert.deepEqual(both(notice({ kind: 'dispute_lost', hkd: '50.00', taken_hkd: '12.00', debt_hkd: '3.00' })), [
    'The dispute over a payment of HK$50.00 has ended and the money went back to the payer, so its credit was taken back. Of the credit from that purchase already used, HK$12.00 was taken back from your balance. An amount owing of HK$3.00 was recorded then.',
    '一筆 HK$50.00 付款的爭議已結束，款項已退回付款人，相應的額度已收回。該次購買已使用的額度中，HK$12.00 已從你的餘額扣回。當時記下一筆 HK$3.00 的欠款。',
  ]);
  // A kind this version does not know, and a notice with no kind: a general line, never dropped and never an error.
  for (const kind of ['chargeback_review', '']) {
    assert.deepEqual(both(notice({ kind, hkd: '20.00' })), [
      'There is a notice about your JARVIS AI credit that this version of JARVIS cannot show in full.',
      '有一則關於你的 JARVIS AI 額度的通知，這個版本的 JARVIS 未能完整顯示。',
    ]);
  }
  // A known kind whose amount did not come still has a sentence, without an amount.
  for (const kind of ['refund', 'refund_failed', 'debt', 'expiry', 'dispute_opened', 'dispute_won', 'dispute_lost']) {
    for (const line of both(notice({ kind }))) {
      assert.ok(line.length > 0, kind);
      assert.doesNotMatch(line, /HK\$|US\$|null|undefined|NaN/, kind);
      assert.doesNotMatch(line, COLLOQUIAL, kind);
    }
  }
  // The section lists every notice the server sent, each with its day.
  const section = source('../src/settings/usage/JarvisAiCredit.tsx');
  assert.match(section, /\{notices\.map\(\(notice, at\) => <li key=\{at\}>\{notice\.at && <span className="ui-hint">\{dayLabel\(notice\.at, locale\)\} <\/span>\}\{noticeLine\(notice, text\)\}<\/li>\)\}/);
});

test('this period by feature, and what one request reads as', () => {
  assert.deepEqual(featureLines(both, en), [
    { feature: 'chat', label: 'Chat', requests: 12, billed: 'US$0.013' },
    { feature: 'mail_sort', label: 'Mail sorting', requests: 240, billed: 'US$0.0096' },
    { feature: 'voice', label: 'Voice', requests: 1, billed: 'US$0.0011' },
  ]);
  assert.deepEqual(featureLines(both, zh).map(line => line.label), ['對話', '郵件分類', '語音']);
  // A feature the server adds later is listed under its own name, after the four.
  assert.deepEqual(featureLines({ ...both, usage_by_feature: { video: { requests: 1, billed_usd_micros: 5 }, chat: { requests: 1, billed_usd_micros: 5 } } }, en).map(line => line.label), ['Chat', 'video']);

  const row: UsageRow = {
    request_id: 'req-1', time: '2026-12-02T04:00:00.000Z', feature: 'chat', model: 'qwen.qwen3-32b-v1:0', input_tokens: 1000, output_tokens: 500, billed_usd_micros: 1090, billed_hkd: null,
    status: 'ok', funding_source: 'mixed', allowance_usd_micros: 300, topup_usd_micros: 790, debt_usd_micros: 0, estimated: false,
  };
  assert.deepEqual(requestLine(row, 'en', en), { id: 'req-1', time: '2 Dec 2026, 12:00', feature: 'Chat', model: 'qwen.qwen3-32b-v1:0', tokens: '1,000 in, 500 out', billed: 'US$0.0011', paidFrom: 'Allowance and top-up credit' });
  assert.deepEqual(requestLine(row, 'zh-HK', zh), { id: 'req-1', time: '2026年12月2日 12:00', feature: '對話', model: 'qwen.qwen3-32b-v1:0', tokens: '輸入 1,000，輸出 500', billed: 'US$0.0011', paidFrom: '本期額度及增值額度' });
  // A request that never finished was charged an estimate; one that failed says so.
  const stale = requestLine({ ...row, feature: 'voice', status: 'error', estimated: true }, 'en', en);
  assert.deepEqual([stale.feature, stale.billed], ['Voice (failed)', 'US$0.0011 (estimate)']);
  const staleZh = requestLine({ ...row, feature: 'voice', status: 'error', estimated: true }, 'zh-HK', zh);
  assert.deepEqual([staleZh.feature, staleZh.billed], ['語音（失敗）', 'US$0.0011（估算）']);
  const paid = (over: Partial<UsageRow>) => [fundingLabel({ ...row, ...over }, en), fundingLabel({ ...row, ...over }, zh)];
  assert.deepEqual(paid({ funding_source: 'allowance' }), ['Allowance', '本期額度']);
  assert.deepEqual(paid({ funding_source: 'topup' }), ['Top-up credit', '增值額度']);
  assert.deepEqual(paid({ funding_source: 'none' }), ['Not taken from your credit', '沒有從你的額度扣除']);
  assert.deepEqual(paid({ funding_source: 'gift' }), ['–', '–'], 'a source this version does not know');
  // Its credit was refunded before it finished: the cost is owed. All of it, or only part of it beside credit that paid.
  assert.deepEqual(paid({ funding_source: 'topup', allowance_usd_micros: 0, topup_usd_micros: 0, debt_usd_micros: 790 }), ['Recorded as an amount owing', '已記為欠款']);
  assert.deepEqual(paid({ funding_source: 'topup', allowance_usd_micros: 0, topup_usd_micros: 500, debt_usd_micros: 290 }), ['Includes an amount owing', '包括欠款']);
  assert.deepEqual(paid({ funding_source: 'mixed', allowance_usd_micros: 300, topup_usd_micros: 0, debt_usd_micros: 790 }), ['Includes an amount owing', '包括欠款']);
  assert.deepEqual(paid({ funding_source: 'mixed', allowance_usd_micros: 300, topup_usd_micros: 400, debt_usd_micros: 390 }), ['Includes an amount owing', '包括欠款']);
  assert.equal(usd(0), 'US$0');
  assert.equal(usd(-5), 'US$0');
});

test('the credit history: the kind in words and the amount as the server sent it', () => {
  const line = (kind: string, hkdAmount: string | null = '50.00') => {
    const row: HistoryRow = { kind, at: '2026-12-01T04:00:00.000Z', hkd: hkdAmount, usd_micros: 6_410_256 };
    return [historyLine(row, 'en', en), historyLine(row, 'zh-HK', zh)].map(shown => `${shown.day} | ${shown.what} | ${shown.amount}`);
  };
  assert.deepEqual(line('purchase'), ['1 Dec 2026 | Top-up | HK$50.00', '2026年12月1日 | 增值 | HK$50.00']);
  const words: Record<string, [string, string]> = {
    debt_settlement: ['Used to pay off the amount owing', '用於償還欠款'],
    refund: ['Refund: credit taken back', '退款：收回額度'],
    refund_shortfall: ['Refund: taken from other credit', '退款：從其他額度扣回'],
    debt: ['Recorded as an amount owing', '記為欠款'],
    expiry: ['Credit expired', '額度到期'],
    dispute_opened: ['Payment dispute opened', '付款出現爭議'],
    dispute_won: ['Payment dispute ended: the payment stands', '付款爭議結束：付款維持有效'],
    dispute_lost: ['Payment dispute ended: the money went back', '付款爭議結束：款項已退回'],
    // A kind this version does not know.
    promo: ['Other entry', '其他帳目'],
  };
  for (const [kind, [english, chinese]] of Object.entries(words)) {
    assert.deepEqual(line(kind), [`1 Dec 2026 | ${english} | HK$50.00`, `2026年12月1日 | ${chinese} | HK$50.00`], kind);
    assert.doesNotMatch(chinese, COLLOQUIAL, kind);
  }
  // No HK$ figure applies: the server's US$ amount, not one converted here.
  assert.deepEqual(line('debt_settlement', null), ['1 Dec 2026 | Used to pay off the amount owing | US$6.41', '2026年12月1日 | 用於償還欠款 | US$6.41']);
});

test('a list is read a page at a time with the cursor the server gave', async () => {
  const asked: (string | null)[] = [];
  const pages: Record<string, Page<number>> = { first: { items: [1, 2], next_cursor: 'c1' }, c1: { items: [3], next_cursor: 'c2' }, c2: { items: [], next_cursor: null } };
  const read = async (cursor: string | null) => { asked.push(cursor); return pages[cursor ?? 'first']; };
  let list = emptyPages<number>();
  assert.equal(hasMore(list), true, 'nothing read yet');
  list = await loadNext(list, read);
  assert.deepEqual([list.items, list.next, hasMore(list)], [[1, 2], 'c1', true]);
  list = await loadNext(list, read);
  list = await loadNext(list, read);
  assert.deepEqual([list.items, list.next, hasMore(list)], [[1, 2, 3], null, false]);
  // The last page was read: nothing more is asked.
  assert.equal(await loadNext(list, read), list);
  assert.deepEqual(asked, [null, 'c1', 'c2']);
  // A page that fails leaves the list as it was, to be asked again with the same cursor.
  const partial = await loadNext(emptyPages<number>(), read);
  await assert.rejects(loadNext(partial, async () => { throw 'credit_request_failed'; }));
  assert.deepEqual([partial.items, partial.next], [[1, 2], 'c1']);

  // The commands the two lists read, with the cursor passed as given.
  const calls: { command: string; args: unknown }[] = [];
  mockIPC((command, args) => { calls.push({ command, args }); return { items: [], next_cursor: null }; });
  await usagePage(null);
  await usagePage('eyJ0IjoiMjAyNi0xMi0wMiJ9+/=');
  await historyPage('page-2');
  assert.deepEqual(calls, [
    { command: 'jarvis_ai_usage', args: { cursor: null } },
    { command: 'jarvis_ai_usage', args: { cursor: 'eyJ0IjoiMjAyNi0xMi0wMiJ9+/=' } },
    { command: 'jarvis_ai_billing_history', args: { cursor: 'page-2' } },
  ]);
});

test('a top-up: the three amounts, the command, and when it has arrived', async () => {
  assert.deepEqual([...TOP_UP_PACKS_HKD], [50, 100, 200]);
  const calls: { command: string; args: unknown }[] = [];
  mockIPC((command, args) => { calls.push({ command, args }); return { url: 'https://checkout.stripe.com/c/pay/cs_test_topup', browser_opened: true, session_generation: 3 }; });
  const page = await startTopUp(100, 'zh-HK');
  assert.deepEqual(calls, [{ command: 'payments_start_topup', args: { pack: 100, locale: 'zh-HK' } }]);
  assert.deepEqual(page, { url: 'https://checkout.stripe.com/c/pay/cs_test_topup', browser_opened: true, session_generation: 3 });

  // Arrived: a purchase not listed before, a higher balance, or a smaller amount owing.
  const bought = { id: 'cs_test_c', hkd_paid: '100.00', remaining_usd_micros: 12_820_512, remaining_hkd: '100.00', purchased_at: '2026-12-02T04:00:00.000Z', expires_at: '2027-12-02T04:00:00.000Z', status: 'active' };
  assert.equal(topUpArrived(both, both), false, 'nothing changed yet');
  assert.equal(topUpArrived(both, { ...both, used_micros: 16_000_000 }), false, 'spending is not a top-up');
  assert.equal(topUpArrived(both, { ...both, balance: { usd_micros: 7_000_000, hkd: '54.60' } }), false, 'a lower balance is not one either');
  assert.equal(topUpArrived(both, { ...both, lots: [...lots, bought] }), true);
  assert.equal(topUpArrived(both, { ...both, balance: { usd_micros: 20_923_076, hkd: '163.20' } }), true);
  // A top-up smaller than what is owed adds no balance: the debt falls, and the purchase is listed by its new id.
  const payingOff = { ...bought, remaining_usd_micros: 0, remaining_hkd: '0.00', status: 'depleted' };
  assert.equal(topUpArrived({ ...inDebt, debt_usd_micros: 12_820_512 }, { ...inDebt, debt_usd_micros: 6_410_256, lots: [...inDebt.lots!, payingOff] }), true);
  // The debt falls with no new purchase: a hold released when a request finished paid it, not a top-up.
  assert.equal(topUpArrived({ ...inDebt, debt_usd_micros: 12_820_512 }, { ...inDebt, debt_usd_micros: 6_410_256 }), false);
  assert.equal(topUpArrived({ ...inDebt, debt_usd_micros: 1_282_051 }, { ...zeroBalance, debt_usd_micros: 0 }), false);
  assert.equal(topUpArrived(inDebt, { ...zeroBalance, lots: [...zeroBalance.lots!, { ...bought, remaining_hkd: '90.00' }], balance: { usd_micros: 11_538_461, hkd: '90.00' } }), true);
  // What the account stood at is not known, or the server reported nothing: nothing is claimed.
  assert.equal(topUpArrived(null, both), false);
  assert.equal(topUpArrived(both, null), false);
  assert.equal(topUpArrived(both, undefined), false);
});

test('a top-up that could not be started has a line in both languages, never the error as it came', () => {
  const lines: Record<string, [string, string]> = {
    billing_busy: ['Another payment for this account is still being processed. Please try again shortly.', '這個帳戶的另一項付款仍在處理中，請稍後再試。'],
    paused: ['JARVIS AI is temporarily paused, so top-ups are not on sale. Please try again later.', 'JARVIS AI 暫時停止服務，期間不設增值，請稍後再試。'],
    suspended: ['JARVIS AI is suspended on this account, so it cannot be topped up.', '這個帳戶的 JARVIS AI 已被暫停，未能增值。'],
    topup_unavailable: ['Top-ups are not available right now. Please try again later.', '目前未能增值，請稍後再試。'],
    not_signed_in: ['Please sign in to your JARVIS account again.', '請重新登入 JARVIS 帳戶。'],
  };
  for (const [code, [english, chinese]] of Object.entries(lines)) {
    assert.deepEqual([topUpErrorLine(code, en), topUpErrorLine(code, zh)], [english, chinese], code);
    assert.doesNotMatch(chinese, COLLOQUIAL, code);
  }
  const other = ['The top-up could not be started. Check the network connection and try again.', '未能開始增值。請檢查網絡連線後再試。'];
  for (const raw of ['credit_request_failed', 'network down', new Error('no such command'), '未能連接伺服器']) {
    assert.deepEqual([topUpErrorLine(raw, en), topUpErrorLine(raw, zh)], other, String(raw));
  }
  // While it is waited for, and how the wait ended.
  assert.deepEqual([topUpStateLine('waiting', en), topUpStateLine('waiting', zh)], ['Finish the payment in your browser. JARVIS checks for the new credit for up to two minutes.', '請在瀏覽器完成付款。JARVIS 會檢查新增的額度，最多等候兩分鐘。']);
  assert.deepEqual([topUpStateLine('confirmed', en), topUpStateLine('confirmed', zh)], ['Top-up received. The figures here are up to date.', '已收到增值，此處的數字已更新。']);
  assert.deepEqual([topUpStateLine('unconfirmed', en), topUpStateLine('unconfirmed', zh)], ['The top-up has not arrived yet. If you completed the payment, choose Refresh shortly. You do not need to pay again.', '增值尚未到帳。如已完成付款，請稍後按「重新整理」，無須再次付款。']);
  assert.equal(topUpStateLine(null, en), '');
  // Suspended (a dispute included) and paused: the buttons are off and the reason is said. An account that owes can top up.
  assert.deepEqual([topUpBlocked(suspended, en), topUpBlocked(suspended, zh)], lines.suspended);
  assert.deepEqual([topUpBlocked(paused, en), topUpBlocked(paused, zh)], lines.paused);
  for (const open of [both, usedUp, topUpOnly, zeroBalance, inDebt, old]) assert.equal(topUpBlocked(open, en), null);
});

test('waiting for a top-up: the account is read until the credit is there, for two minutes at most', async () => {
  const account = (jarvis_ai: JarvisAiCredit | null): AccountStatus => ({ available: true, signed_in: true, email: 'a@example.com', tier: 'free', subscription_status: null, trial_ends_at: null, period_ends_at: null, cancel_at_period_end: false, trial_days: 0, plan_checked: 'live', accounts_only: true, jarvis_ai });
  function harness(answers: AccountStatus[]) {
    let now = 0, next = 0, reads = 0;
    const timers = new Map<number, { at: number; run: () => void }>();
    const payments: (string | null)[] = [];
    const monitor = createAccountMonitor({
      fetchStatus: async () => answers[Math.min(reads++, answers.length - 1)],
      onStatus: () => {}, onPayment: state => payments.push(state), onError: () => {},
      confirmed: status => topUpArrived(both, status.jarvis_ai),
      now: () => now,
      schedule: (run, delay) => { const id = ++next; timers.set(id, { at: now + delay, run }); return () => timers.delete(id); },
    });
    const advance = async (ms: number) => {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.run(); }
      await new Promise(resolve => setImmediate(resolve));
    };
    return { monitor, payments, advance, timers, reads: () => reads };
  }
  const arrived = account({ ...both, balance: { usd_micros: 14_512_820, hkd: '113.20' } });
  // The webhook credits it a few seconds later: the second read sees it, and the reading stops.
  const h = harness([account(both), arrived]);
  h.monitor.waitForPayment();
  await h.advance(0);
  assert.deepEqual(h.payments, ['waiting']);
  await h.advance(PAYMENT_POLL_MS);
  assert.deepEqual(h.payments, ['waiting', 'confirmed']);
  assert.equal(h.timers.size, 0);
  // A paid plan is not a top-up: an account on Pro whose credit has not changed is still waited for.
  const pro = harness([{ ...account(both), tier: 'pro' }]);
  pro.monitor.waitForPayment();
  await pro.advance(0);
  await pro.advance(PAYMENT_POLL_MS);
  assert.deepEqual(pro.payments, ['waiting']);
  // Never arrives: after two minutes it says so and stops asking.
  await pro.advance(PAYMENT_WAIT_MS);
  assert.equal(pro.payments.at(-1), 'unconfirmed');
  assert.equal(pro.payments.includes('confirmed'), false);
  assert.equal(pro.timers.size, 0);
  const asked = pro.reads();
  await pro.advance(PAYMENT_WAIT_MS);
  assert.equal(pro.reads(), asked);
});

test('Settings, Usage shows the JARVIS AI section first, from the server\'s figures', () => {
  const usage = source('../src/settings/sections/Usage.tsx');
  assert.equal(ROWS.filter(row => row.section === 'usage')[0].id, 'usage-jarvis-ai');
  assert.deepEqual(ROWS.find(row => row.id === 'usage-jarvis-ai')?.title, ['JARVIS AI credit', 'JARVIS AI 額度']);
  assert.match(usage, /const credit = row\('usage-jarvis-ai'\);/);
  assert.match(usage, /return <>\s*<JarvisAiCredit id=\{credit\.id\} title=\{credit\.title\} \/>\s*\{period\}/);

  const section = source('../src/settings/usage/JarvisAiCredit.tsx');
  // Not offered (the free build, or no JARVIS AI for the account): nothing at all, and Usage is as it was.
  assert.match(section, /if \(!status\.offered\) return null;/);
  // A status read that fails after the section was shown keeps it, with its buttons, and says the credit could not be read.
  assert.match(section, /const read = \(refresh = true\) => jarvisAiStatus\(refresh\)\.then\(next => \{[\s\S]*?\}, \(\) => \{ if \(live\.current\) setStatus\(afterFailedRead\); \}\);/);
  assert.doesNotMatch(section, /setStatus\(NOT_OFFERED\)/);
  const shown: JarvisAiStatus = { offered: true, signed_in: true, in_use: false, credit: both };
  assert.deepEqual(afterFailedRead(shown), { offered: true, signed_in: true, in_use: false, credit: null });
  assert.deepEqual(afterFailedRead(NOT_OFFERED), NOT_OFFERED, 'never read: still nothing to show');
  assert.match(section, /\} else if \(!credit\) \{\s*body = <p className="settings-usage-empty">\s*\{text\('Your JARVIS AI credit could not be read just now\.'/);
  // The figures, the buttons, what a top-up is, the purchases, the notices, the features and the two lists.
  assert.match(section, /creditFigures\(credit, locale, text, plan\.access === 'pro'\)\.map\(/);
  // While a top-up is waited for, no second one can be started (its arrival would confirm the wrong one); opening the page again stays.
  assert.match(section, /TOP_UP_PACKS_HKD\.map\(pack => <Button key=\{pack\} kind="secondary" disabled=\{blocked !== null \|\| busy \|\| payment === 'waiting'\} onClick=\{\(\) => topUp\(pack\)\} onError=\{failed\}>\{text\(`Top up HK\$\$\{pack\}`, `增值 HK\$\$\{pack\}`\)\}<\/Button>\)/);
  assert.match(section, /\{page && payment !== 'confirmed' && <Button kind="quiet" onClick=\{reopen\} onError=\{failed\}>\{t\('reopenCheckout'\)\}<\/Button>\}/);
  assert.match(section, /<p className="ui-hint">\{topUpTerms\(text\)\}<\/p>/);
  assert.match(section, /lots\.map\(lot => lotLine\(lot, locale, text\)\)/);
  assert.match(section, /featureLines\(credit, text\)/);
  assert.match(section, /rateNote\(credit, text\)/);
  assert.match(section, /loadNext\(requests, usagePage\)/);
  assert.match(section, /loadNext\(history, historyPage\)/);
  // A top-up: the page opens in the browser, then the account is read until the credit is there.
  assert.match(section, /const opened = await startTopUp\(pack, locale\);/);
  assert.match(section, /before\.current = credit;/);
  assert.match(section, /confirmed: next => topUpArrived\(before\.current, next\.jarvis_ai\),/);
  assert.match(section, /if \(opened\.browser_opened\) monitor\.current\?\.waitForPayment\(\);/);
  // Read again by hand, or on coming back: credit that is there now ends the wait as received.
  assert.match(section, /if \(topUpArrived\(before\.current, next\.credit\)\) \{ forget\(\); monitor\.current\?\.cancelPayment\(\); setPayment\('confirmed'\); \}/);
  // What the account stood at is dropped once the top-up is confirmed, once nobody is signed in, and on any sign-in or
  // sign-out in the app (the status read here carries no account id to compare), so another account is never "received".
  assert.match(section, /const forget = \(\) => \{ before\.current = null; \};/);
  assert.match(section, /if \(!live\.current\) return;\s*if \(!next\.signed_in\) forget\(\);\s*setStatus\(next\);/);
  assert.match(section, /onStatus: next => \{\s*if \(!next\.signed_in\) forget\(\);/);
  assert.match(section, /onPayment: state => \{ if \(state === 'confirmed'\) forget\(\); setPayment\(state\); \},/);
  assert.match(section, /const unsubscribe = onAccountChanged\(\(\) => \{ forget\(\); watcher\.cancelPayment\(\); setPage\(null\); \}\);/);
  assert.match(section, /return \(\) => \{\s*live\.current = false;\s*unsubscribe\(\);/);
  assert.equal(section.match(/before\.current = /g)?.length, 2, 'set when a top-up starts, and cleared in one place');
  assert.match(section, /paymentsReopenUrl\(page\.url, page\.session_generation\)/);
  assert.match(section, /window\.addEventListener\('focus', resume\);/, 'coming back from the browser reads the account again');
  // The shared controls, no figure of its own, and written Chinese.
  assert.doesNotMatch(section, /<select|<button/);
  assert.doesNotMatch(section, /access_token|Bearer|console\.log/);
  for (const file of ['../src/settings/usage/JarvisAiCredit.tsx', '../src/settings/jarvis-credit-view.ts', '../src/lib/jarvis-ai-service.ts']) {
    assert.doesNotMatch(source(file), COLLOQUIAL, file);
  }
});
