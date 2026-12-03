// Dates are shown in the Mac's own time zone: the tests fix one, before any date is read.
process.env.TZ = 'Asia/Hong_Kong';

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { allowanceHkd, balanceLabel, billedHkd, creditLine, debtHkd, hkd, hkdFor, isHkd, spendableBalance, type CreditNotice, type HistoryRow, type JarvisAiCredit, type UsageRow } from '../src/lib/jarvis-ai-service.ts';
import { creditFigures, featureLines, historyLine, lotLine, noticeLine, rateNote, requestLine } from '../src/settings/jarvis-credit-view.ts';

// The HK$ amounts the server sends beside its micro-US$ figures (GET /me:
// allowance.included_hkd, used_hkd, remaining_hkd; debt_hkd;
// usage_by_feature.<feature>.billed_hkd. GET /usage: items[].billed_hkd).
// Where one is there it is what is shown, as sent; where it is not, the
// US$ figure is shown as before (tests/credit-topups.test.ts, whose
// fixtures carry none of them). No amount is converted, subtracted or
// added up on this Mac.

const en = (english: string) => english;
const zh = (_english: string, chinese: string) => chinese;
const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const COLLOQUIAL = /[嘅咗唔係冇啲喺嚟]/;

const old: JarvisAiCredit = { entitled: true, state: 'complimentary', used_micros: 15_800_000, cap_micros: 20_000_000, paused: false, period_ends_at: '2026-12-31T16:00:00.000Z' };
const allowance = { included_usd_micros: 20_000_000, used_usd_micros: 15_800_000, resets_at: '2026-12-31T16:00:00.000Z', hkd_rate: '7.8000' };
// What a server before the HK$ amounts sends, and what one with them sends.
const before: JarvisAiCredit = {
  ...old, balance: { usd_micros: 8_102_564, hkd: '63.20' }, allowance, lots: [], debt_usd_micros: 0, notices: [],
  usage_by_feature: { chat: { requests: 12, billed_usd_micros: 13_080 }, mail_sort: { requests: 240, billed_usd_micros: 9_600 }, voice: { requests: 1, billed_usd_micros: 1_090 } },
};
const withHkd: JarvisAiCredit = {
  ...before, debt_hkd: '0.00',
  allowance: { ...allowance, included_hkd: '156.00', used_hkd: '123.24', remaining_hkd: '32.76' },
  usage_by_feature: { chat: { requests: 12, billed_usd_micros: 13_080, billed_hkd: '0.10' }, mail_sort: { requests: 240, billed_usd_micros: 9_600, billed_hkd: '0.07' }, voice: { requests: 1, billed_usd_micros: 1_090, billed_hkd: '0.01' } },
};
/** The same account with this much of the allowance used, in the three places the server says it. */
const used = (micros: number, usedHkd: string, remainingHkd: string): JarvisAiCredit => ({
  ...withHkd, used_micros: micros, allowance: { ...withHkd.allowance!, used_usd_micros: micros, used_hkd: usedHkd, remaining_hkd: remainingHkd },
});

test('the HK$ amounts are read in one place each, and are absent from a server before them', () => {
  assert.deepEqual(allowanceHkd(withHkd), { included: '156.00', used: '123.24', left: '32.76' });
  assert.equal(debtHkd(withHkd), '0.00');
  assert.equal(billedHkd(withHkd.usage_by_feature!.chat), '0.10');
  assert.equal(allowanceHkd(before), null);
  assert.equal(debtHkd(before), null);
  assert.equal(billedHkd(before.usage_by_feature!.chat), null);
  assert.equal(billedHkd({ billed_hkd: null }), null);
  for (const nobody of [null, undefined, old]) {
    assert.equal(allowanceHkd(nobody), null);
    assert.equal(debtHkd(nobody), null);
  }
  // One of the three alone is not shown beside US$ figures: all three, or none.
  for (const missing of ['included_hkd', 'used_hkd', 'remaining_hkd'] as const) {
    assert.equal(allowanceHkd({ ...withHkd, allowance: { ...withHkd.allowance!, [missing]: undefined } }), null, missing);
  }
  // An amount above zero that two decimals show as nothing is not "HK$0.00".
  assert.equal(hkdFor(1_090, '0.01', en), 'HK$0.01');
  assert.deepEqual([hkdFor(5, '0.00', en), hkdFor(5, '0.00', zh)], ['less than HK$0.01', '不足 HK$0.01']);
  assert.equal(hkdFor(0, '0.00', en), 'HK$0.00');
  // The names the server uses are written in the service file and read through these three; no other file under src reads them.
  const view = source('../src/settings/jarvis-credit-view.ts') + source('../src/settings/usage/JarvisAiCredit.tsx') + source('../src/components/PaywallGate.tsx') + source('../src/lib/paywall.ts');
  // (A purchase's own `remaining_hkd` and a notice's own `debt_hkd` are older members, read where they are shown.)
  assert.doesNotMatch(view, /included_hkd|used_hkd|(?<!lot\.)remaining_hkd|billed_hkd|credit\.debt_hkd/);
});

test('the credit line says the allowance in the server\'s HK$ when it sent them, and in US$ when it did not', () => {
  assert.equal(creditLine(withHkd, en), 'HK$32.76 of HK$156.00 JARVIS AI credit left. Top-up balance: HK$63.20.');
  assert.equal(creditLine(withHkd, zh), 'JARVIS AI 額度尚餘 HK$32.76（共 HK$156.00）。增值餘額：HK$63.20。');
  assert.equal(creditLine({ ...withHkd, balance: undefined }, en), 'HK$32.76 of HK$156.00 JARVIS AI credit left.');
  // What is left is the server's own string, not included less used worked out here.
  assert.equal(creditLine(used(15_800_000, '123.24', '32.75'), en), 'HK$32.75 of HK$156.00 JARVIS AI credit left. Top-up balance: HK$63.20.');
  assert.equal(creditLine(used(19_990_000, '155.92', '0.08'), en), 'HK$0.08 of HK$156.00 JARVIS AI credit left. Top-up balance: HK$63.20.');
  // Something is left that the server's two decimals show as nothing.
  assert.equal(creditLine(used(19_999_900, '156.00', '0.00'), en), 'Less than HK$0.01 of HK$156.00 JARVIS AI credit left. Top-up balance: HK$63.20.');
  assert.equal(creditLine(used(19_999_900, '156.00', '0.00'), zh), 'JARVIS AI 額度尚餘不足 HK$0.01（共 HK$156.00）。增值餘額：HK$63.20。');
  // Used up reads as it did: no amount is in it.
  assert.equal(creditLine(used(20_000_000, '156.00', '0.00'), en), 'The JARVIS AI credit included with your account is used up. Top-up balance: HK$63.20.');
  // A server before the HK$ amounts, and one that sent only some of them: US$, and the HK$ balance is not put
  // in the same line (its own figure shows it), so no line has two currencies.
  assert.equal(creditLine(before, en), 'US$4.20 of US$20.00 JARVIS AI credit left.');
  assert.equal(creditLine(before, zh), 'JARVIS AI 額度尚餘 US$4.20（共 US$20.00）。');
  assert.equal(creditLine({ ...withHkd, allowance: { ...withHkd.allowance!, remaining_hkd: undefined } }, en), 'US$4.20 of US$20.00 JARVIS AI credit left.');
  assert.equal(creditLine({ ...before, used_micros: 19_999_000 }, en), 'Less than US$0.01 of US$20.00 JARVIS AI credit left.');
  assert.deepEqual(creditFigures(before, 'en', en).map(figure => [figure.key, figure.value]), [['balance', 'HK$63.20'], ['allowance', 'US$4.20']]);
  for (const line of [creditLine(before, en), creditLine(before, zh), creditLine({ ...before, cap_micros: 5_000_000, used_micros: 0 }, en)]) {
    assert.equal(/US\$/.test(line) && /HK\$/.test(line), false, line);
  }
  // The line is about the limit the server stops at. Were the HK$ amounts about another figure, they are not put beside it.
  assert.equal(creditLine({ ...withHkd, cap_micros: 25_000_000 }, en), 'US$9.20 of US$25.00 JARVIS AI credit left.');
  assert.equal(creditLine({ ...withHkd, used_micros: 15_000_000 }, en), 'US$5.00 of US$20.00 JARVIS AI credit left.');
});

test('the figures: the allowance and the amount owing in the server\'s HK$, or in US$ from a server before them', () => {
  assert.deepEqual(creditFigures(withHkd, 'en', en)[1], { key: 'allowance', label: 'Allowance left', value: 'HK$32.76', hint: 'HK$123.24 of HK$156.00 used. Resets 1 Jan 2027.' });
  assert.deepEqual(creditFigures(withHkd, 'zh-HK', zh)[1], { key: 'allowance', label: '本期額度尚餘', value: 'HK$32.76', hint: '已使用 HK$123.24（共 HK$156.00）。2027年1月1日 重設。' });
  assert.deepEqual(creditFigures(before, 'en', en)[1], { key: 'allowance', label: 'Allowance left', value: 'US$4.20', hint: 'US$15.80 of US$20.00 used. Resets 1 Jan 2027.' });
  // A trial is one credit for its whole life: its date is when it ends, not when it is refilled.
  for (const state of ['grant_trial', 'trial']) {
    assert.deepEqual(creditFigures({ ...withHkd, state }, 'en', en)[1].hint, 'HK$123.24 of HK$156.00 used. Ends 1 Jan 2027.', state);
    assert.deepEqual(creditFigures({ ...withHkd, state }, 'zh-HK', zh)[1].hint, '已使用 HK$123.24（共 HK$156.00）。將於 2027年1月1日 結束。', state);
    assert.doesNotMatch(creditFigures({ ...before, state }, 'en', en)[1].hint + creditFigures({ ...before, state }, 'zh-HK', zh)[1].hint, /Resets|重設/, state);
  }
  // No date sent: nothing is said about one.
  assert.equal(creditFigures({ ...withHkd, state: 'grant_trial', allowance: { ...withHkd.allowance!, resets_at: null } }, 'en', en)[1].hint, 'HK$123.24 of HK$156.00 used.');
  // What is left is the server's string as sent: it is not subtracted here.
  assert.equal(creditFigures(used(15_800_000, '123.24', '32.75'), 'en', en)[1].value, 'HK$32.75');
  assert.equal(creditFigures(used(20_000_000, '156.00', '0.00'), 'en', en)[1].value, 'Used up');
  assert.equal(creditFigures(used(20_400_000, '159.12', '0.00'), 'en', en)[1].value, 'Used up');
  assert.deepEqual([creditFigures(used(19_999_900, '156.00', '0.00'), 'en', en)[1].value, creditFigures(used(19_999_900, '156.00', '0.00'), 'zh-HK', zh)[1].value], ['Less than HK$0.01', '不足 HK$0.01']);
  // Only some of the three came: the whole figure stays in US$, never two currencies in one.
  const partly = creditFigures({ ...withHkd, allowance: { ...withHkd.allowance!, used_hkd: undefined } }, 'en', en)[1];
  assert.doesNotMatch(partly.value + partly.hint, /HK\$/);

  // A limit set for this account alone (the server's capMicros differs from the allowance): the server stops at
  // that limit, so the allowance's figures would overstate what is left. No allowance tile; the credit line says the limit.
  for (const cap of [5_000_000, 25_000_000]) {
    const override: JarvisAiCredit = { ...withHkd, cap_micros: cap };
    assert.deepEqual(creditFigures(override, 'en', en).map(figure => figure.key), ['balance'], `${cap}`);
    assert.deepEqual(creditFigures({ ...before, cap_micros: cap }, 'en', en).map(figure => figure.key), ['balance'], `${cap}`);
    assert.doesNotMatch(creditLine(override, en), /HK\$(156\.00|123\.24|32\.76)/, `${cap}`);
  }
  assert.match(creditLine({ ...withHkd, cap_micros: 5_000_000, used_micros: 250_000 }, en), /^US\$4\.75 of US\$5\.00 JARVIS AI credit left\./);
  // The allowance and the limit are the same: the tile as before.
  assert.deepEqual(creditFigures(withHkd, 'en', en).map(figure => figure.key), ['balance', 'allowance']);

  // The amount owing is the top-level figure, which the server rounds up: the least a top-up must be to clear it.
  const owing: JarvisAiCredit = { ...withHkd, entitled: false, state: 'debt', debt_usd_micros: 1_282_051, debt_hkd: '10.01' };
  assert.equal(creditFigures(owing, 'en', en).at(-1)?.value, 'HK$10.01');
  assert.equal(creditFigures(owing, 'zh-HK', zh).at(-1)?.value, 'HK$10.01');
  assert.equal(creditFigures({ ...owing, debt_hkd: undefined }, 'en', en).at(-1)?.value, 'US$1.28', 'a server before debt_hkd');
  // A notice's own figure is the history of one event (it can read "0.00"): it is never the amount owing.
  const notice: CreditNotice = { kind: 'debt', at: '2026-12-02T04:00:00.000Z', lot_id: 'cs_test_a', hkd: '0.00', taken_hkd: '0.00', debt_usd_micros: 900, debt_hkd: '0.00' };
  assert.equal(creditFigures({ ...owing, debt_usd_micros: 900, debt_hkd: '0.01', notices: [notice] }, 'en', en).at(-1)?.value, 'HK$0.01');
  // Nothing owing: no figure for it, whatever "0.00" the server sent.
  assert.deepEqual(creditFigures(withHkd, 'en', en).map(figure => figure.key), ['balance', 'allowance']);
  // The state says so but no amount could be read: no figure is made up.
  assert.equal(creditFigures({ ...owing, debt_usd_micros: undefined, debt_hkd: undefined }, 'en', en).at(-1)?.value, '–');
  assert.equal(creditFigures({ ...owing, debt_usd_micros: undefined, debt_hkd: '0.00' }, 'en', en).at(-1)?.value, '–');
  assert.equal(creditFigures({ ...owing, debt_usd_micros: undefined }, 'en', en).at(-1)?.value, 'HK$10.01');

  // The note about US$ amounts and the rate is for a page that shows US$: gone when the allowance is in HK$.
  assert.equal(rateNote(withHkd, en), '');
  assert.equal(rateNote(before, en), 'US$ amounts are as the server counts them. Its rate for this period: HK$7.8000 per US$1.');
});

test('use by feature and each request show the server\'s HK$, and no total is added up here', () => {
  assert.deepEqual(featureLines(withHkd, en), [
    { feature: 'chat', label: 'Chat', requests: 12, billed: 'HK$0.10' },
    { feature: 'mail_sort', label: 'Mail sorting', requests: 240, billed: 'HK$0.07' },
    { feature: 'voice', label: 'Voice', requests: 1, billed: 'HK$0.01' },
  ]);
  assert.deepEqual(featureLines(before, en).map(line => line.billed), ['US$0.013', 'US$0.0096', 'US$0.0011']);
  // A charge under a cent is not "HK$0.00".
  const small = { ...withHkd, usage_by_feature: { chat: { requests: 1, billed_usd_micros: 5, billed_hkd: '0.00' } } };
  assert.deepEqual([featureLines(small, en)[0].billed, featureLines(small, zh)[0].billed], ['less than HK$0.01', '不足 HK$0.01']);
  // One feature without the amount falls back alone.
  const mixed = { ...withHkd, usage_by_feature: { chat: { requests: 12, billed_usd_micros: 13_080, billed_hkd: '0.10' }, voice: { requests: 1, billed_usd_micros: 1_090 } } };
  assert.deepEqual(featureLines(mixed, en).map(line => line.billed), ['HK$0.10', 'US$0.0011']);

  const row: UsageRow = {
    request_id: 'req-1', time: '2026-12-02T04:00:00.000Z', feature: 'chat', model: 'qwen.qwen3-32b-v1:0', input_tokens: 1000, output_tokens: 500, billed_usd_micros: 1090, billed_hkd: '0.01',
    status: 'ok', funding_source: 'mixed', allowance_usd_micros: 300, topup_usd_micros: 790, debt_usd_micros: 0, estimated: false,
  };
  assert.equal(requestLine(row, 'en', en).billed, 'HK$0.01');
  assert.equal(requestLine({ ...row, billed_hkd: null }, 'en', en).billed, 'US$0.0011', 'a server before billed_hkd');
  // Most requests cost under a cent.
  assert.deepEqual([requestLine({ ...row, billed_usd_micros: 109, billed_hkd: '0.00' }, 'en', en).billed, requestLine({ ...row, billed_usd_micros: 109, billed_hkd: '0.00' }, 'zh-HK', zh).billed], ['less than HK$0.01', '不足 HK$0.01']);
  assert.equal(requestLine({ ...row, billed_usd_micros: 0, billed_hkd: '0.00' }, 'en', en).billed, 'HK$0.00');
  assert.deepEqual([requestLine({ ...row, estimated: true }, 'en', en).billed, requestLine({ ...row, estimated: true }, 'zh-HK', zh).billed], ['HK$0.01 (estimate)', 'HK$0.01（估算）']);

  // Rounded rows do not add up to the feature's total, so nothing here adds amounts: totals are the server's per-feature figures only.
  const shown = source('../src/settings/jarvis-credit-view.ts') + source('../src/settings/usage/JarvisAiCredit.tsx');
  assert.doesNotMatch(shown, /\.reduce\(|parseFloat|Number\(|\btotal\b/i);
});

test('a refund that took no more credit back is a plain history line, and a notice is the history of one event', () => {
  const line = (row: HistoryRow) => [historyLine(row, 'en', en), historyLine(row, 'zh-HK', zh)].map(shown => `${shown.what} | ${shown.amount}`);
  // A refund sent again after an earlier failed one had already taken the credit back: "0.00", and nothing went wrong.
  const again = line({ kind: 'refund', at: '2026-12-01T04:00:00.000Z', hkd: '0.00', usd_micros: 0 });
  assert.deepEqual(again, ['Refund: its credit was already taken back earlier | HK$0.00', '退款：額度先前已收回 | HK$0.00']);
  for (const shown of again) assert.doesNotMatch(shown, /fail|error|could not|wrong|失敗|錯誤|未能/i);
  assert.doesNotMatch(again[1], COLLOQUIAL);
  assert.deepEqual(line({ kind: 'refund', at: '2026-12-01T04:00:00.000Z', hkd: '20.00', usd_micros: 2_564_102 }), ['Refund: credit taken back | HK$20.00', '退款：收回額度 | HK$20.00']);
  // An amount above zero that two decimals show as nothing.
  assert.deepEqual(line({ kind: 'debt', at: '2026-12-01T04:00:00.000Z', hkd: '0.00', usd_micros: 900 }), ['Recorded as an amount owing | less than HK$0.01', '記為欠款 | 不足 HK$0.01']);

  const notice = (over: Partial<CreditNotice>): CreditNotice => ({ kind: 'refund', at: '2026-12-02T04:00:00.000Z', lot_id: 'cs_test_a', hkd: '50.00', taken_hkd: '0.00', debt_usd_micros: 0, debt_hkd: '0.00', ...over });
  const said = (n: CreditNotice) => [noticeLine(n, en), noticeLine(n, zh)];
  // What a notice recorded as owing is said as what happened then, not as what the account owes now.
  assert.deepEqual(said(notice({ debt_usd_micros: 384_615, debt_hkd: '3.00' })), [
    'HK$50.00 was refunded. An amount owing of HK$3.00 was recorded then.',
    '已退款 HK$50.00。當時記下一筆 HK$3.00 的欠款。',
  ]);
  // A tiny debt reads "0.00" in the notice: not "HK$0.00", and not left out.
  assert.deepEqual(said(notice({ debt_usd_micros: 900, debt_hkd: '0.00' })), [
    'HK$50.00 was refunded. An amount owing of less than HK$0.01 was recorded then.',
    '已退款 HK$50.00。當時記下一筆不足 HK$0.01 的欠款。',
  ]);
  assert.deepEqual(said(notice({ kind: 'debt', hkd: '0.00', debt_usd_micros: 900, debt_hkd: '0.00' })), [
    'A request finished after its credit was refunded, so its cost was recorded as an amount owing. Your next top-up pays it off first.',
    '有一次使用在退款後才完成，費用已記為欠款，下次增值時會先扣除。',
  ]);
  for (const n of [notice({ debt_usd_micros: 384_615, debt_hkd: '3.00' }), notice({ kind: 'dispute_lost', debt_usd_micros: 384_615, debt_hkd: '3.00' })]) {
    for (const sentence of said(n)) {
      assert.doesNotMatch(sentence, /still owing|尚欠/);
      assert.doesNotMatch(sentence, COLLOQUIAL);
    }
  }
});

test('a server string that is not an HK$ amount is never shown as money', () => {
  // The one form the server writes: digits, a point, two decimals.
  for (const amount of ['0.00', '5.00', '63.20', '1000.00']) assert.equal(isHkd(amount), true, amount);
  const malformed = ['abc', '-5.00', '1e9', '', ' 1.00', '5', '1,000.00', '1.5', '1.000', '+1.00', '1.00 '];
  for (const bad of malformed) {
    assert.equal(isHkd(bad), false, JSON.stringify(bad));
    // No US$ figure beside it: "–", not "HK$abc".
    assert.equal(hkd(bad), '–', JSON.stringify(bad));
    // With the server's micro-US$ figure beside it, that figure is shown instead.
    assert.deepEqual([hkdFor(6_410_256, bad, en), hkdFor(6_410_256, bad, zh)], ['US$6.41', 'US$6.41'], JSON.stringify(bad));
    assert.equal(hkdFor(1_090, bad, en), 'US$0.0011', JSON.stringify(bad));
    assert.equal(balanceLabel({ usd_micros: 8_102_564, hkd: bad }, en), 'US$8.10', JSON.stringify(bad));
    // Each HK$ reader treats it as not sent, so its caller shows the US$ figure.
    assert.equal(allowanceHkd({ ...withHkd, allowance: { ...withHkd.allowance!, used_hkd: bad } }), null, JSON.stringify(bad));
    assert.equal(debtHkd({ ...withHkd, debt_hkd: bad }), null, JSON.stringify(bad));
    assert.equal(billedHkd({ billed_hkd: bad }), null, JSON.stringify(bad));
    const shown = [
      creditLine({ ...withHkd, allowance: { ...withHkd.allowance!, remaining_hkd: bad } }, en),
      ...creditFigures({ ...withHkd, balance: { usd_micros: 8_102_564, hkd: bad }, allowance: { ...withHkd.allowance!, included_hkd: bad }, entitled: false, state: 'debt', debt_usd_micros: 1_282_051, debt_hkd: bad }, 'en', en).map(figure => `${figure.value} ${figure.hint}`),
      featureLines({ ...withHkd, usage_by_feature: { chat: { requests: 1, billed_usd_micros: 13_080, billed_hkd: bad } } }, en)[0].billed,
      historyLine({ kind: 'purchase', at: '2026-12-01T04:00:00.000Z', hkd: bad, usd_micros: 6_410_256 }, 'en', en).amount,
      lotLine({ id: 'cs_test_a', hkd_paid: bad, remaining_usd_micros: 6_410_256, remaining_hkd: bad, purchased_at: '2026-12-01T04:00:00.000Z', expires_at: '2027-12-01T04:00:00.000Z', status: 'active' }, 'en', en).paid,
      ...['refund', 'refund_failed', 'debt', 'expiry', 'dispute_opened', 'dispute_won', 'dispute_lost'].flatMap(kind => {
        const notice: CreditNotice = { kind, at: '2026-12-02T04:00:00.000Z', lot_id: 'cs_test_a', hkd: bad, taken_hkd: bad, debt_usd_micros: 384_615, debt_hkd: bad };
        return [noticeLine(notice, en), noticeLine(notice, zh)];
      }),
    ];
    for (const line of shown) {
      assert.doesNotMatch(line, /HK\$(?!\d)|abc|1e9|HK\$-|HK\$1,000\.00/, `${JSON.stringify(bad)}: ${line}`);
      if (bad) assert.equal(line.includes(`HK$${bad}`), false, `${JSON.stringify(bad)}: ${line}`);
    }
  }
  // The amounts themselves: US$ where the server gave one, "–" where it gave none.
  const figures = creditFigures({ ...withHkd, balance: { usd_micros: 8_102_564, hkd: '1e9' }, entitled: false, state: 'debt', debt_usd_micros: 1_282_051, debt_hkd: '1e9' }, 'en', en);
  assert.deepEqual(figures.map(figure => figure.value), ['US$8.10', 'HK$32.76', 'US$1.28']);
  assert.deepEqual(figures.map(figure => figure.key), ['balance', 'allowance', 'debt']);
  // A notice whose amount owing is not an HK$ amount still says one was recorded, without a figure.
  const refund: CreditNotice = { kind: 'refund', at: '2026-12-02T04:00:00.000Z', lot_id: 'cs_test_a', hkd: '50.00', taken_hkd: 'abc', debt_usd_micros: 384_615, debt_hkd: '1,000.00' };
  assert.deepEqual([noticeLine(refund, en), noticeLine(refund, zh)], ['HK$50.00 was refunded. An amount owing was recorded then.', '已退款 HK$50.00。當時記下一筆欠款。']);
  assert.deepEqual([noticeLine({ ...refund, debt_hkd: null }, en), noticeLine({ ...refund, debt_hkd: null }, zh)], ['HK$50.00 was refunded. An amount owing was recorded then.', '已退款 HK$50.00。當時記下一筆欠款。']);
  assert.doesNotMatch('當時記下一筆欠款。', COLLOQUIAL);
});

test('an HK$ string the app could not read is absent, and the figure beside it still counts', () => {
  // The balance without its HK$ string (Rust leaves out one that is not a string): its US$ figure is shown, and it still passes the paywall.
  const noHkd: JarvisAiCredit = { ...withHkd, balance: { usd_micros: 8_102_564 } };
  assert.equal(spendableBalance(noHkd), true);
  assert.equal(creditFigures(noHkd, 'en', en)[0].value, 'US$8.10');
  assert.equal(creditFigures({ ...noHkd, balance: { usd_micros: 0 } }, 'en', en)[0].value, 'US$0');
  assert.equal(creditLine({ ...noHkd, used_micros: 20_000_000, allowance: { ...withHkd.allowance!, used_usd_micros: 20_000_000 } }, en), 'The JARVIS AI credit included with your account is used up. Top-up balance: US$8.10.');
  // A purchase without its HK$ strings: what was paid is not made up, what is left is the server's US$ figure.
  const lot = lotLine({ id: 'cs_test_a', remaining_usd_micros: 1_692_308, purchased_at: '2026-11-01T04:00:00.000Z', expires_at: '2027-11-01T04:00:00.000Z', status: 'active' }, 'en', en);
  assert.deepEqual([lot.paid, lot.left], ['–', 'US$1.69']);
  // The allowance without its rate: no rate is said.
  assert.equal(rateNote({ ...before, allowance: { ...allowance, hkd_rate: undefined } }, en), '');
});
