import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../../test-support/billing.cjs';
import { loadTs } from '../../test-support/load-ts.cjs';

const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');
const { addMonths } = loadTs('lambda/ai-proxy/credits.ts');
const store = loadTs('lambda/ai-proxy/credit-store.ts');

const PRICES = '50=price_t50,100=price_t100,200=price_t200';
const TABLE = 'fixture-credits';
// Stripe's time of payment: an hour ago, so nothing in these tests has expired whenever they run.
const PAID = Math.floor(Date.now() / 1000) - 3600;
const PAID_ISO = new Date(PAID * 1000).toISOString();

function setup(over: Record<string, string> = {}) {
  const h = createHarness({ STRIPE_TOPUP_PRICE_IDS: PRICES, ...over });
  h.customers.set('cus_fixture', { id: 'cus_fixture', metadata: { userId: 'user_fixture', project: 'jarvis' } });
  h.rows.set('user_fixture', { stripeCustomerId: 'cus_fixture' });
  return h;
}

/** A top-up Checkout session as Stripe returns it once paid, with its line items expanded. */
function session(h: any, id: string, pack: number, over: Record<string, unknown> = {}) {
  const value = {
    id, mode: 'payment', status: 'complete', payment_status: 'paid', customer: 'cus_fixture', client_reference_id: 'user_fixture',
    currency: 'hkd', amount_total: pack * 100, payment_intent: `pi_${id}`,
    metadata: { project: 'jarvis', kind: 'topup', userId: 'user_fixture', pack: String(pack), rate: '7.8000' },
    line_items: { data: [{ price: { id: `price_t${pack}` }, quantity: 1 }] },
    ...over,
  };
  h.sessions.set(id, value);
  return value;
}

let eventCounter = 0;
const send = (h: any, type: string, object: unknown, created = PAID) => h.handler('stripe-webhook')(h.webhookEvent(type, object, `evt_${++eventCounter}`, created));
const paid = (h: any, id: string, type = 'checkout.session.completed', created = PAID) => send(h, type, { id, mode: 'payment' }, created);
const refund = (id: string, sessionId: string, amount: number, over: Record<string, unknown> = {}) => ({ id, object: 'refund', amount, currency: 'hkd', charge: `ch_${sessionId}`, payment_intent: `pi_${sessionId}`, status: 'succeeded', ...over });
const dispute = (id: string, sessionId: string, amount: number, status: string, over: Record<string, unknown> = {}) => ({ id, object: 'dispute', amount, currency: 'hkd', charge: `ch_${sessionId}`, payment_intent: `pi_${sessionId}`, status, ...over });

const ledger = (h: any) => ({ db: h.ledger, table: TABLE, sleep: async () => {} });
const state = (h: any) => store.loadState(ledger(h), 'user_fixture');
const lot = async (h: any, id: string) => (await state(h)).lots.find((l: any) => l.lotId === id);
const rows = (h: any, prefix: string, pk = 'user#user_fixture') => h.ledger.all(TABLE).filter((row: any) => row.pk === pk && row.sk.startsWith(prefix));
const flags = (h: any) => rows(h, '', '#flag');
/** Spends from the user's credit as the proxy does: hold, then settle. */
async function spend(h: any, micros: number, requestId: string) {
  const request = { requestId, periodKey: 'm', allowanceMicros: 0, lotMicros: micros, exact: true, workload: 'chat', modelId: 'm', requestBytes: 1, maxTokens: 1, appVersion: null };
  assert.equal((await store.reserveCredit(ledger(h), 'user_fixture', request, new Date())).ok, true);
  await store.settleCredit(ledger(h), 'user_fixture', requestId, micros, new Date(), () => []);
}

test('a paid top-up session creates one lot from what Stripe says was paid; the same event twice creates it once', async () => {
  const h = setup();
  session(h, 'cs_a', 50);
  assert.equal((await paid(h, 'cs_a')).statusCode, 200);
  assert.equal((await paid(h, 'cs_a')).statusCode, 200);
  const current = await state(h);
  assert.deepEqual(current.lots, [{
    lotId: 'cs_a', paymentIntentId: 'pi_cs_a', hkdPaidCents: 5_000, rateE4: 78_000, usdMicros: 6_410_256, remainingMicros: 6_410_256,
    refundedCents: 0, refundedMicros: 0, unrefundedCents: 0, expiredMicros: 0, expiredReturnedMicros: 0, debtPaidMicros: 0,
    purchasedAt: PAID_ISO, expiresAt: addMonths(PAID_ISO, 12),
  }]);
  assert.equal(current.version, 1);
  assert.deepEqual(rows(h, 'h#').map((entry: any) => [entry.kind, entry.hkdCents, entry.usdMicros]), [['purchase', 5_000, 6_410_256]]);
  // The session was read again from Stripe with its line items, not taken from the event.
  assert.deepEqual(h.calls.filter((c: any) => c.kind === 'checkout.retrieve')[0], { kind: 'checkout.retrieve', id: 'cs_a', params: { expand: ['line_items'] } });
});

test('metadata never sets the money: the pack and rate written on the session are ignored', async () => {
  const h = setup();
  session(h, 'cs_a', 50, { metadata: { project: 'jarvis', kind: 'topup', userId: 'user_fixture', pack: '200', rate: '1.0000' } });
  await paid(h, 'cs_a');
  const created = await lot(h, 'cs_a');
  assert.deepEqual([created.hkdPaidCents, created.rateE4, created.usdMicros], [5_000, 78_000, 6_410_256]);
});

test('the lot takes the rate in the stored settings when the payment is processed, and keeps it when the rate changes', async () => {
  const h = setup();
  session(h, 'cs_old', 50); session(h, 'cs_new', 50);
  await paid(h, 'cs_old');
  h.ledger.seed('fixture-config', { config: 'current', body: JSON.stringify({ ...DEFAULT_CONFIG, hkdPerUsdE4: 77_500, creditExpiryMonths: 6 }) });
  await paid(h, 'cs_new');
  const [older, newer] = [await lot(h, 'cs_old'), await lot(h, 'cs_new')];
  assert.deepEqual([older.rateE4, older.usdMicros, older.expiresAt], [78_000, 6_410_256, addMonths(PAID_ISO, 12)]);
  assert.deepEqual([newer.rateE4, newer.usdMicros, newer.expiresAt], [77_500, 6_451_612, addMonths(PAID_ISO, 6)]);
});

test('a session that is not exactly one pack for one known user creates no lot and is flagged for the founder', async () => {
  const cases: [string, Record<string, unknown>][] = [
    ['amount', { amount_total: 4_900 }],
    ['amount', { amount_total: 0, payment_status: 'paid' }],
    ['currency', { currency: 'usd' }],
    ['price', { line_items: { data: [{ price: { id: 'price_unknown' }, quantity: 1 }] } }],
    ['price', { line_items: { data: [{ price: { id: 'price_t50' }, quantity: 2 }] }, amount_total: 10_000 }],
    ['price', { line_items: { data: [{ price: { id: 'price_t50' }, quantity: 1 }, { price: { id: 'price_t50' }, quantity: 1 }] }, amount_total: 10_000 }],
    ['price', { line_items: undefined }],
    ['user', { client_reference_id: null }],
    ['user', { client_reference_id: 'someone_else' }],
    ['customer', { customer: 'cus_other' }],
    ['payment_intent', { payment_intent: null }],
  ];
  for (const [reason, over] of cases) {
    const h = setup();
    session(h, 'cs_odd', 50, over);
    assert.equal((await paid(h, 'cs_odd')).statusCode, 200, reason);
    assert.deepEqual(h.ledger.all(TABLE).filter((row: any) => row.pk !== '#flag'), [], `${reason}: no lot, no account row`);
    assert.deepEqual(flags(h).map((row: any) => [row.kind, row.ref, row.details.reason]), [['payment_mismatch', 'cs_odd', reason]], reason);
    // The founder's alarm counts this line; it names the kind and the session only.
    const metric = h.logs.map((line: any[]) => JSON.parse(line[1])).filter((line: any) => line.CreditFlag === 1);
    assert.deepEqual(metric.map((line: any) => [line.kind, line.ref, Object.keys(line).sort()]), [['payment_mismatch', 'cs_odd', ['CreditFlag', 'Env', '_aws', 'kind', 'ref']]], reason);
  }
});

test('a one-time payment for another product on the shared Stripe account is acknowledged and ignored', async () => {
  const h = createHarness();
  h.sessions.set('cs_other', { id: 'cs_other', mode: 'payment', status: 'complete', payment_status: 'paid', currency: 'hkd', amount_total: 5_000, metadata: {}, line_items: { data: [{ price: { id: 'price_x' }, quantity: 1 }] } });
  assert.equal((await paid(h, 'cs_other')).statusCode, 200);
  assert.deepEqual(h.ledger.all(TABLE), []);
});

test('a paid top-up is retried by Stripe, not lost, while the pack Prices or the settings are not usable', async () => {
  const h = createHarness();
  h.customers.set('cus_fixture', { id: 'cus_fixture', metadata: { userId: 'user_fixture', project: 'jarvis' } });
  h.rows.set('user_fixture', { stripeCustomerId: 'cus_fixture' });
  session(h, 'cs_a', 50);
  const unconfigured = await paid(h, 'cs_a');
  assert.equal(unconfigured.statusCode, 503);
  assert.deepEqual(JSON.parse(unconfigured.body), { error: 'topup_prices_not_configured' });
  assert.deepEqual(h.ledger.all(TABLE), []);
  h.env.STRIPE_TOPUP_PRICE_IDS = PRICES;
  h.ledger.seed('fixture-config', { config: 'current', body: '{' });
  assert.equal((await paid(h, 'cs_a')).statusCode, 503);
  assert.deepEqual(h.ledger.all(TABLE), []);
  h.ledger.seed('fixture-config', { config: 'current', body: JSON.stringify(DEFAULT_CONFIG) });
  assert.equal((await paid(h, 'cs_a')).statusCode, 200);
  assert.equal((await lot(h, 'cs_a')).remainingMicros, 6_410_256);
});

test('a delayed payment creates the lot only when it succeeds, and nothing when it fails', async () => {
  const h = setup();
  session(h, 'cs_wait', 100, { payment_status: 'unpaid' });
  assert.equal((await paid(h, 'cs_wait', 'checkout.session.completed')).statusCode, 200);
  assert.deepEqual(h.ledger.all(TABLE), [], 'completed but not paid: nothing yet');
  h.sessions.get('cs_wait').payment_status = 'paid';
  assert.equal((await paid(h, 'cs_wait', 'checkout.session.async_payment_succeeded', PAID + 600)).statusCode, 200);
  const created = await lot(h, 'cs_wait');
  assert.deepEqual([created.hkdPaidCents, created.usdMicros, created.purchasedAt], [10_000, 12_820_512, new Date((PAID + 600) * 1000).toISOString()]);

  const failed = setup();
  session(failed, 'cs_fail', 100, { payment_status: 'unpaid' });
  assert.equal((await paid(failed, 'cs_fail', 'checkout.session.completed')).statusCode, 200);
  assert.equal((await paid(failed, 'cs_fail', 'checkout.session.async_payment_failed')).statusCode, 200);
  assert.deepEqual(failed.ledger.all(TABLE), []);
});

test('the same refund delivered twice, under two event types, deducts once', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  assert.equal((await send(h, 'refund.created', refund('re_1', 'cs_a', 2_000))).statusCode, 200);
  assert.equal((await send(h, 'refund.updated', refund('re_1', 'cs_a', 2_000))).statusCode, 200);
  assert.equal((await send(h, 'refund.created', refund('re_1', 'cs_a', 2_000))).statusCode, 200);
  const current = await lot(h, 'cs_a');
  assert.deepEqual([current.remainingMicros, current.refundedCents], [6_410_256 - 2_564_102, 2_000]);
  assert.equal(rows(h, 'r#').length, 1);
  assert.deepEqual(rows(h, 'n#').map((notice: any) => [notice.kind, notice.hkdCents, notice.takenHkdCents]), [['refund', 2_000, 0]]);
});

test('two partial refunds on one charge are applied by their own ids, never from a cumulative figure', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  await send(h, 'refund.created', refund('re_1', 'cs_a', 2_000));
  await send(h, 'refund.created', refund('re_2', 'cs_a', 3_000));
  // A redelivery of the first after the second changes nothing.
  await send(h, 'refund.updated', refund('re_1', 'cs_a', 2_000));
  const current = await lot(h, 'cs_a');
  assert.deepEqual([current.remainingMicros, current.refundedCents, current.refundedMicros], [0, 5_000, 6_410_256]);
  assert.equal((await state(h)).debtMicros, 0);
  assert.deepEqual(rows(h, 'r#').map((record: any) => [record.refundId, record.usdMicros]), [['re_1', 2_564_102], ['re_2', 3_846_154]]);
});

test('a refund that arrives before its lot waits for it, and is applied once when the lot is created', async () => {
  const h = setup();
  session(h, 'cs_a', 50);
  assert.equal((await send(h, 'refund.created', refund('re_early', 'cs_a', 5_000))).statusCode, 200);
  assert.deepEqual(h.ledger.all(TABLE).map((row: any) => [row.pk, row.sk]), [['pi#pi_cs_a', 'pending#refund#re_early']]);
  await paid(h, 'cs_a');
  await paid(h, 'cs_a');
  await send(h, 'refund.updated', refund('re_early', 'cs_a', 5_000));
  const current = await lot(h, 'cs_a');
  assert.deepEqual([current.remainingMicros, current.refundedCents], [0, 5_000]);
  assert.equal((await state(h)).debtMicros, 0);
  assert.deepEqual(rows(h, 'pending#', 'pi#pi_cs_a'), []);
  assert.deepEqual(rows(h, 'h#').map((entry: any) => entry.kind).sort(), ['purchase', 'refund']);
});

test('a refund after partial spend comes off the lot at the lot’s own rate', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  await spend(h, 1_000_000, 'r1');
  await send(h, 'refund.created', refund('re_1', 'cs_a', 2_000));
  assert.equal((await lot(h, 'cs_a')).remainingMicros, 5_410_256 - 2_564_102);
  assert.equal((await state(h)).debtMicros, 0);
});

test('a refund larger than the lot has left takes the shortfall from other lots, then becomes a debt, which the next top-up settles first', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a', 'checkout.session.completed', PAID);
  session(h, 'cs_b', 50); await paid(h, 'cs_b', 'checkout.session.completed', PAID + 60);
  // Spend everything in the first lot and all but US$1 of the second, then refund the first purchase in full.
  await spend(h, 6_410_256 + 5_410_256, 'r1');
  assert.deepEqual([(await lot(h, 'cs_a')).remainingMicros, (await lot(h, 'cs_b')).remainingMicros], [0, 1_000_000]);
  assert.equal((await send(h, 'refund.created', refund('re_full', 'cs_a', 5_000))).statusCode, 200);
  let current = await state(h);
  assert.equal(current.debtMicros, 5_410_256);
  assert.deepEqual(current.lots.map((l: any) => l.remainingMicros), [0, 0]);
  assert.deepEqual(rows(h, 'h#').filter((entry: any) => entry.sourceId === 're_full').map((entry: any) => [entry.kind, entry.lotId, entry.usdMicros]).sort(), [
    ['debt', 'cs_a', 5_410_256], ['refund', 'cs_a', 6_410_256], ['refund_shortfall', 'cs_b', 1_000_000],
  ]);
  // "HK$50.00 was refunded; HK$7.80 of credit used from that purchase was taken from your remaining balance", and HK$42.20 is owed.
  assert.deepEqual(rows(h, 'n#').map((notice: any) => [notice.kind, notice.hkdCents, notice.takenHkdCents, notice.debtHkdCents]), [['refund', 5_000, 780, 4_220]]);
  assert.deepEqual(flags(h).map((row: any) => row.kind), ['debt_recorded']);

  // The next top-up of HK$50 pays the US$5.410256 owed; US$1 of it is left as credit.
  session(h, 'cs_c', 50); await paid(h, 'cs_c', 'checkout.session.completed', PAID + 120);
  current = await state(h);
  assert.equal(current.debtMicros, 0);
  const next = await lot(h, 'cs_c');
  assert.deepEqual([next.usdMicros, next.remainingMicros, next.debtPaidMicros], [6_410_256, 1_000_000, 5_410_256]);
  assert.deepEqual(rows(h, 'h#').filter((entry: any) => entry.kind === 'debt_settlement').map((entry: any) => [entry.lotId, entry.usdMicros, entry.hkdCents]), [['cs_c', 5_410_256, 4_220]]);
});

test('a refund that has not succeeded deducts nothing; one that fails after it was applied is flagged and shown to the user once, not re-credited', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  for (const status of ['pending', 'requires_action']) await send(h, 'refund.created', refund('re_1', 'cs_a', 2_000, { status }));
  assert.equal((await lot(h, 'cs_a')).remainingMicros, 6_410_256);
  await send(h, 'refund.updated', refund('re_1', 'cs_a', 2_000));
  assert.equal((await lot(h, 'cs_a')).remainingMicros, 6_410_256 - 2_564_102);
  assert.equal((await send(h, 'refund.failed', refund('re_1', 'cs_a', 2_000, { status: 'failed' }))).statusCode, 200);
  assert.equal((await lot(h, 'cs_a')).remainingMicros, 6_410_256 - 2_564_102);
  assert.deepEqual(flags(h).map((row: any) => [row.kind, row.ref, row.details.status, row.details.hkdCents]), [['refund_reversed', 're_1', 'failed', 2_000]]);
  // The account shows that the refund did not complete.
  const notices = () => rows(h, 'n#').map((row: any) => [row.kind, row.ref, row.hkdCents]);
  assert.deepEqual(notices(), [['refund', 're_1', 2_000], ['refund_failed', 're_1', 2_000]]);
  // Stripe reports the same failure again, as the same event type and as another: still one notice and one flag.
  await send(h, 'refund.failed', refund('re_1', 'cs_a', 2_000, { status: 'failed' }));
  await send(h, 'refund.updated', refund('re_1', 'cs_a', 2_000, { status: 'canceled' }));
  assert.equal(notices().length, 2);
  assert.equal(flags(h).length, 1);
  assert.equal((await lot(h, 'cs_a')).remainingMicros, 6_410_256 - 2_564_102);
  // A refund that failed without ever being applied needs no one's attention.
  await send(h, 'refund.failed', refund('re_never', 'cs_a', 1_000, { status: 'failed' }));
  assert.equal(flags(h).length, 1);
  assert.equal(notices().length, 2);
});

test('a refund that fails while it is still waiting for its lot is dropped, so the lot is created whole', async () => {
  const h = setup();
  session(h, 'cs_a', 50);
  await send(h, 'refund.created', refund('re_early', 'cs_a', 5_000));
  await send(h, 'refund.failed', refund('re_early', 'cs_a', 5_000, { status: 'failed' }));
  // The waiting refund is gone; what stays is the note that this refund failed.
  assert.deepEqual(h.ledger.all(TABLE).map((row: any) => [row.pk, row.sk, row.status]), [['pi#pi_cs_a', 'failed#re_early', 'failed']]);
  await paid(h, 'cs_a');
  assert.equal((await lot(h, 'cs_a')).remainingMicros, 6_410_256);
  assert.deepEqual(flags(h), []);
});

// ---- A refund reported as failed before its succeeded report was applied (Stripe does not promise event order) ----

const untouched = async (h: any) => {
  const current = await lot(h, 'cs_a');
  assert.deepEqual([current.remainingMicros, current.refundedCents, current.refundedMicros], [6_410_256, 0, 0]);
  assert.deepEqual([(await state(h)).debtMicros, rows(h, 'r#'), rows(h, 'n#')], [0, [], []]);
};
const skipped = (h: any) => flags(h).map((row: any) => [row.kind, row.ref, row.userId, row.details]);

test('refund.failed before a late succeeded report: the refund that failed is never deducted, and the founder is flagged once', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  // The succeeded report's first delivery was lost; Stripe will send it again. Meanwhile the refund fails.
  assert.equal((await send(h, 'refund.failed', refund('re_1', 'cs_a', 5_000, { status: 'failed' }))).statusCode, 200);
  assert.deepEqual(flags(h), []);
  assert.equal((await send(h, 'refund.created', refund('re_1', 'cs_a', 5_000))).statusCode, 200);
  await untouched(h);
  assert.deepEqual(skipped(h), [['refund_not_applied', 're_1', 'user_fixture', { refundId: 're_1', lotId: 'cs_a', status: 'failed', hkdCents: 5_000 }]]);
  // The same late report again, under either event type: still nothing deducted, still one flag.
  assert.equal((await send(h, 'refund.updated', refund('re_1', 'cs_a', 5_000))).statusCode, 200);
  assert.equal((await send(h, 'refund.created', refund('re_1', 'cs_a', 5_000))).statusCode, 200);
  await send(h, 'refund.failed', refund('re_1', 'cs_a', 5_000, { status: 'failed' }));
  await untouched(h);
  assert.equal(flags(h).length, 1);
  // Another refund of the same payment, which did succeed, is applied as usual.
  await send(h, 'refund.created', refund('re_2', 'cs_a', 2_000));
  assert.equal((await lot(h, 'cs_a')).remainingMicros, 6_410_256 - 2_564_102);
});

test('a cancelled refund is remembered the same way', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  await send(h, 'refund.updated', refund('re_1', 'cs_a', 5_000, { status: 'canceled' }));
  await send(h, 'refund.updated', refund('re_1', 'cs_a', 5_000));
  await untouched(h);
  assert.deepEqual(skipped(h).map((entry: any) => [entry[0], entry[3].status]), [['refund_not_applied', 'canceled']]);
});

test('the other order: succeeded, then failed, then the succeeded report again deducts once and tells the user and the founder once', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  await send(h, 'refund.created', refund('re_1', 'cs_a', 2_000));
  await send(h, 'refund.failed', refund('re_1', 'cs_a', 2_000, { status: 'failed' }));
  await send(h, 'refund.created', refund('re_1', 'cs_a', 2_000));
  await send(h, 'refund.updated', refund('re_1', 'cs_a', 2_000));
  const current = await lot(h, 'cs_a');
  assert.deepEqual([current.remainingMicros, current.refundedCents], [6_410_256 - 2_564_102, 2_000]);
  assert.deepEqual(flags(h).map((row: any) => row.kind), ['refund_reversed']);
  assert.deepEqual(rows(h, 'n#').map((row: any) => row.kind), ['refund', 'refund_failed']);
});

test('refund.failed before the lot exists: a late succeeded report waits for the lot, and the lot is then created whole with one flag', async () => {
  const h = setup();
  session(h, 'cs_a', 50);
  assert.equal((await send(h, 'refund.failed', refund('re_1', 'cs_a', 5_000, { status: 'failed' }))).statusCode, 200);
  assert.deepEqual(h.ledger.all(TABLE).map((row: any) => [row.pk, row.sk]), [['pi#pi_cs_a', 'failed#re_1']]);
  assert.equal((await send(h, 'refund.created', refund('re_1', 'cs_a', 5_000))).statusCode, 200);
  assert.equal((await paid(h, 'cs_a')).statusCode, 200);
  assert.equal((await paid(h, 'cs_a')).statusCode, 200);
  await untouched(h);
  assert.deepEqual(skipped(h).map((entry: any) => [entry[0], entry[1], entry[2]]), [['refund_not_applied', 're_1', 'user_fixture']]);
  assert.deepEqual(rows(h, 'pending#', 'pi#pi_cs_a'), []);
  // And with the succeeded report waiting first: failed drops it, the retried report waits again, the lot is whole.
  const other = setup();
  session(other, 'cs_a', 50);
  await send(other, 'refund.created', refund('re_1', 'cs_a', 5_000));
  await send(other, 'refund.failed', refund('re_1', 'cs_a', 5_000, { status: 'failed' }));
  await send(other, 'refund.updated', refund('re_1', 'cs_a', 5_000));
  await paid(other, 'cs_a');
  await untouched(other);
  assert.equal(flags(other).length, 1);
});

test('refund.failed lands while the succeeded report is being applied: the deduction is not written, Stripe retries, and the retry skips it', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  // The failure is recorded after the succeeded report's handler has read the ledger and before its write.
  h.ledger.hooks.beforeWrite = (kind: string) => {
    if (kind !== 'Transact') return;
    h.ledger.hooks.beforeWrite = null;
    h.ledger.seed(TABLE, { pk: 'pi#pi_cs_a', sk: 'failed#re_1', refundId: 're_1', status: 'failed', failedAt: new Date().toISOString() });
  };
  const first = await send(h, 'refund.created', refund('re_1', 'cs_a', 5_000));
  assert.ok(first.statusCode >= 500, String(first.statusCode));
  await untouched(h);
  assert.equal((await send(h, 'refund.created', refund('re_1', 'cs_a', 5_000))).statusCode, 200);
  await untouched(h);
  assert.deepEqual(skipped(h).map((entry: any) => entry[0]), ['refund_not_applied']);
});

test('the succeeded report and the failure of one refund delivered at the same moment, in either order, never end with the credit gone and nobody told', async () => {
  const outcomes = new Set<string>();
  // `slow` holds back the first write of one of the two handlers, so that each of them gets to finish first.
  for (const slow of [null, 'failure', 'deduction']) {
    for (const failureFirst of [false, true]) {
      const h = setup();
      session(h, 'cs_a', 50); await paid(h, 'cs_a');
      const succeeded = () => send(h, 'refund.created', refund('re_1', 'cs_a', 2_000));
      const failed = () => send(h, 'refund.failed', refund('re_1', 'cs_a', 2_000, { status: 'failed' }));
      h.ledger.hooks.beforeWrite = async (kind: string, input: any) => {
        const failureNote = kind === 'Put' && String(input.Item?.sk).startsWith('failed#');
        if ((slow === 'failure' && failureNote) || (slow === 'deduction' && kind === 'Transact')) {
          h.ledger.hooks.beforeWrite = null;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      };
      // Both at once. Stripe sends again whatever was not acknowledged, and then repeats both.
      const order = failureFirst ? [failed, succeeded] : [succeeded, failed];
      const answers = await Promise.all(order.map(deliver => deliver()));
      h.ledger.hooks.beforeWrite = null;
      const where = `slow ${slow}, failure first ${failureFirst}`;
      for (const [i, answer] of answers.entries()) if (answer.statusCode !== 200) assert.equal((await order[i]()).statusCode, 200, `${where}: redelivery`);
      const ending = async (stage: string) => {
        const current = await lot(h, 'cs_a');
        const told = flags(h).map((row: any) => row.kind);
        const notices = rows(h, 'n#').map((row: any) => row.kind);
        if (current.remainingMicros === 6_410_256) {
          // The failure was known first: nothing was deducted, and the founder is flagged once.
          assert.deepEqual([told, notices, current.unrefundedCents, current.refundedCents], [['refund_not_applied'], [], 0, 0], `${where}, ${stage}`);
          return 'not deducted';
        }
        // The deduction was written first: the credit stays removed, the user and the founder are told once, and the
        // amount is noted on the lot so that the refund issued again is not taken twice.
        assert.deepEqual([current.remainingMicros, told, notices, current.unrefundedCents], [6_410_256 - 2_564_102, ['refund_reversed'], ['refund', 'refund_failed'], 2_000], `${where}, ${stage}`);
        return 'deducted and told';
      };
      // Checked once each event has been acknowledged, before Stripe repeats them: a repeat could otherwise repair an
      // ending in which the credit is gone and nobody was told (the order of the failure handler's first two steps).
      const settled = await ending('once acknowledged');
      assert.equal((await failed()).statusCode, 200);
      assert.equal((await succeeded()).statusCode, 200);
      assert.equal(await ending('after both are repeated'), settled, where);
      outcomes.add(settled);
    }
  }
  // Both ways of ending were reached, so both are covered.
  assert.deepEqual([...outcomes].sort(), ['deducted and told', 'not deducted']);
});

// ---- A refund that failed after its credit was taken, then issued again under a new id (review R1) ----

test('refund HK$20, the refund fails, HK$20 is refunded again under a new id: the customer loses HK$20 of credit, not HK$40', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  await send(h, 'refund.created', refund('re_1', 'cs_a', 2_000));
  await send(h, 'refund.failed', refund('re_1', 'cs_a', 2_000, { status: 'canceled' }));
  assert.deepEqual([(await lot(h, 'cs_a')).remainingMicros, (await lot(h, 'cs_a')).unrefundedCents], [3_846_154, 2_000]);
  assert.deepEqual(flags(h).map((row: any) => [row.kind, row.ref, row.details.unrefundedCents]), [['refund_reversed', 're_1', 2_000]]);
  // The founder issues the refund again in Stripe.
  assert.equal((await send(h, 'refund.created', refund('re_2', 'cs_a', 2_000))).statusCode, 200);
  const after = await lot(h, 'cs_a');
  assert.deepEqual([after.remainingMicros, after.refundedCents, after.refundedMicros, after.unrefundedCents], [3_846_154, 2_000, 2_564_102, 0]);
  assert.equal((await state(h)).debtMicros, 0);
  // The user sees the first refund, its failure, and the refund that did go through; the founder has only the first flag.
  assert.deepEqual(rows(h, 'n#').map((row: any) => [row.kind, row.ref, row.hkdCents]), [['refund', 're_1', 2_000], ['refund_failed', 're_1', 2_000], ['refund', 're_2', 2_000]]);
  assert.deepEqual(flags(h).map((row: any) => row.kind), ['refund_reversed']);
  // The ledger shows the credit leaving once; the second refund's line moves nothing.
  assert.deepEqual(rows(h, 'h#').filter((row: any) => row.kind === 'refund').map((row: any) => [row.ref, row.usdMicros, row.hkdCents]), [['re_1', 2_564_102, 2_000], ['re_2', 0, 0]]);
  assert.deepEqual(rows(h, 'r#').map((row: any) => [row.refundId, row.hkdCents, row.countedCents, row.reusedCents, row.usdMicros, row.failedAt !== undefined]), [['re_1', 2_000, 2_000, 0, 2_564_102, true], ['re_2', 2_000, 2_000, 2_000, 0, false]]);
  // Every event again, in any order: nothing changes.
  await send(h, 'refund.updated', refund('re_2', 'cs_a', 2_000));
  await send(h, 'refund.created', refund('re_1', 'cs_a', 2_000));
  await send(h, 'refund.failed', refund('re_1', 'cs_a', 2_000, { status: 'canceled' }));
  assert.deepEqual([(await lot(h, 'cs_a')).remainingMicros, (await lot(h, 'cs_a')).unrefundedCents, flags(h).length, rows(h, 'n#').length], [3_846_154, 0, 1, 3]);
  // A further, new refund is deducted as usual: HK$30 refunded in all is 3,846,153 micros.
  await send(h, 'refund.created', refund('re_3', 'cs_a', 1_000));
  assert.deepEqual([(await lot(h, 'cs_a')).remainingMicros, (await lot(h, 'cs_a')).refundedCents], [6_410_256 - 3_846_153, 3_000]);
});

test('a refund issued again for more, for less, or in full after a failure: only cents beyond those already removed take credit', async () => {
  const fresh = async (first: number) => {
    const h = setup();
    session(h, 'cs_a', 50); await paid(h, 'cs_a');
    await send(h, 'refund.created', refund('re_1', 'cs_a', first));
    await send(h, 'refund.failed', refund('re_1', 'cs_a', first, { status: 'failed' }));
    return h;
  };
  // More: HK$20 failed, HK$30 issued. HK$10 more is removed.
  let h = await fresh(2_000);
  await send(h, 'refund.created', refund('re_2', 'cs_a', 3_000));
  assert.deepEqual([(await lot(h, 'cs_a')).remainingMicros, (await lot(h, 'cs_a')).refundedCents, (await lot(h, 'cs_a')).unrefundedCents], [6_410_256 - 3_846_153, 3_000, 0]);
  // Less: HK$20 failed, HK$5 issued. Nothing more is removed and HK$15 stays noted for the next refund.
  h = await fresh(2_000);
  await send(h, 'refund.created', refund('re_2', 'cs_a', 500));
  assert.deepEqual([(await lot(h, 'cs_a')).remainingMicros, (await lot(h, 'cs_a')).refundedCents, (await lot(h, 'cs_a')).unrefundedCents], [3_846_154, 2_000, 1_500]);
  // In full: HK$50 failed, HK$50 issued. Nothing more is removed, and it is not flagged as more than was paid.
  h = await fresh(5_000);
  await send(h, 'refund.created', refund('re_2', 'cs_a', 5_000));
  assert.deepEqual([(await lot(h, 'cs_a')).remainingMicros, (await lot(h, 'cs_a')).refundedCents, (await lot(h, 'cs_a')).unrefundedCents], [0, 5_000, 0]);
  assert.deepEqual(flags(h).map((row: any) => row.kind), ['refund_reversed']);
  // Fails again and is issued a third time: still removed once, and each failure flagged once.
  await send(h, 'refund.failed', refund('re_2', 'cs_a', 5_000, { status: 'failed' }));
  await send(h, 'refund.created', refund('re_3', 'cs_a', 5_000));
  assert.deepEqual([(await lot(h, 'cs_a')).remainingMicros, (await lot(h, 'cs_a')).refundedCents, (await lot(h, 'cs_a')).unrefundedCents], [0, 5_000, 0]);
  assert.deepEqual(flags(h).map((row: any) => [row.kind, row.ref]), [['refund_reversed', 're_1'], ['refund_reversed', 're_2']]);
  assert.equal((await state(h)).debtMicros, 0);
});

test('a refund that failed before it was ever applied leaves nothing noted: issued again, it is deducted once', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  await send(h, 'refund.failed', refund('re_1', 'cs_a', 2_000, { status: 'failed' }));
  await send(h, 'refund.created', refund('re_1', 'cs_a', 2_000));
  assert.deepEqual([(await lot(h, 'cs_a')).remainingMicros, (await lot(h, 'cs_a')).unrefundedCents], [6_410_256, 0]);
  await send(h, 'refund.created', refund('re_2', 'cs_a', 2_000));
  assert.deepEqual([(await lot(h, 'cs_a')).remainingMicros, (await lot(h, 'cs_a')).refundedCents, (await lot(h, 'cs_a')).unrefundedCents], [3_846_154, 2_000, 0]);
});

test('a debt booked for a refund that then failed is not booked again when the refund is issued again, and a lost dispute uses the removed credit too', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  await spend(h, 6_410_256, 'r1');
  await send(h, 'refund.created', refund('re_1', 'cs_a', 2_000));
  assert.equal((await state(h)).debtMicros, 2_564_102);
  await send(h, 'refund.failed', refund('re_1', 'cs_a', 2_000, { status: 'failed' }));
  // The ruling: nothing is given back by the failure.
  assert.equal((await state(h)).debtMicros, 2_564_102);
  await send(h, 'refund.created', refund('re_2', 'cs_a', 2_000));
  assert.equal((await state(h)).debtMicros, 2_564_102);
  assert.deepEqual(flags(h).map((row: any) => row.kind), ['debt_recorded', 'refund_reversed']);
  // A second lot of HK$50: HK$20 failed, then the whole HK$50 is lost in a dispute. HK$30 more is removed, HK$50 in all.
  session(h, 'cs_b', 50); await paid(h, 'cs_b');
  const before = (await lot(h, 'cs_b')).remainingMicros;
  await send(h, 'refund.created', refund('re_b', 'cs_b', 2_000));
  await send(h, 'refund.failed', refund('re_b', 'cs_b', 2_000, { status: 'failed' }));
  await send(h, 'charge.dispute.closed', dispute('dp_1', 'cs_b', 5_000, 'lost'));
  const lost = await lot(h, 'cs_b');
  assert.deepEqual([lost.refundedCents, lost.refundedMicros, lost.unrefundedCents, lost.remainingMicros], [5_000, 6_410_256, 0, 0]);
  assert.ok(!flags(h).some((row: any) => row.kind === 'refund_exceeds_purchase'));
  assert.ok(before > 0);
});

test('refunds that cannot be a top-up are ignored: no payment intent, or another currency on an unknown payment', async () => {
  const h = setup();
  await send(h, 'refund.created', refund('re_x', 'cs_none', 2_000, { payment_intent: null }));
  await send(h, 'refund.created', refund('re_y', 'cs_none', 2_000, { currency: 'usd' }));
  assert.deepEqual(h.ledger.all(TABLE), []);
  // A refund in another currency on a known top-up payment is not converted: it is flagged.
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  await send(h, 'refund.created', refund('re_z', 'cs_a', 2_000, { currency: 'usd' }));
  assert.equal((await lot(h, 'cs_a')).remainingMicros, 6_410_256);
  assert.deepEqual(flags(h).map((row: any) => [row.kind, row.ref]), [['currency_mismatch', 're_z']]);
});

test('a dispute suspends JARVIS AI for the user and flags the founder; won lifts it and leaves the credit', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  assert.equal((await send(h, 'charge.dispute.created', dispute('dp_1', 'cs_a', 5_000, 'needs_response'))).statusCode, 200);
  assert.equal((await send(h, 'charge.dispute.created', dispute('dp_1', 'cs_a', 5_000, 'needs_response'))).statusCode, 200);
  assert.deepEqual((await state(h)).disputes, ['dp_1']);
  assert.deepEqual(flags(h).map((row: any) => [row.kind, row.ref]), [['dispute_opened', 'dp_1']]);
  assert.equal((await lot(h, 'cs_a')).remainingMicros, 6_410_256);
  assert.equal((await send(h, 'charge.dispute.closed', dispute('dp_1', 'cs_a', 5_000, 'won'))).statusCode, 200);
  assert.deepEqual((await state(h)).disputes, []);
  assert.equal((await lot(h, 'cs_a')).remainingMicros, 6_410_256);
  assert.deepEqual(rows(h, 'h#').map((entry: any) => entry.kind).sort(), ['dispute_opened', 'dispute_won', 'purchase']);
  // A late redelivery of `created` must not suspend the user again.
  await send(h, 'charge.dispute.created', dispute('dp_1', 'cs_a', 5_000, 'needs_response'));
  assert.deepEqual((await state(h)).disputes, []);
});

test('a dispute lost is a refund of the disputed amount, applied once, and the suspension ends', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  await spend(h, 1_000_000, 'r1');
  await send(h, 'charge.dispute.created', dispute('dp_1', 'cs_a', 5_000, 'needs_response'));
  assert.equal((await send(h, 'charge.dispute.closed', dispute('dp_1', 'cs_a', 5_000, 'lost'))).statusCode, 200);
  assert.equal((await send(h, 'charge.dispute.closed', dispute('dp_1', 'cs_a', 5_000, 'lost'))).statusCode, 200);
  const current = await state(h);
  assert.deepEqual([current.disputes, current.lots[0].remainingMicros, current.lots[0].refundedCents, current.debtMicros], [[], 0, 5_000, 1_000_000]);
  assert.deepEqual(rows(h, 'r#').map((record: any) => [record.refundId, record.kind]), [['dp_1', 'dispute_lost']]);
  assert.deepEqual(flags(h).map((row: any) => row.kind).sort(), ['debt_recorded', 'dispute_lost', 'dispute_opened']);
});

test('dispute events out of order or before the lot: closed before created never suspends, and both wait for the lot', async () => {
  const h = setup();
  session(h, 'cs_a', 50);
  await send(h, 'charge.dispute.closed', dispute('dp_1', 'cs_a', 5_000, 'warning_closed'));
  await send(h, 'charge.dispute.created', dispute('dp_1', 'cs_a', 5_000, 'warning_needs_response'));
  assert.equal(rows(h, 'pending#', 'pi#pi_cs_a').length, 2);
  await paid(h, 'cs_a');
  const current = await state(h);
  assert.deepEqual([current.disputes, current.lots[0].remainingMicros], [[], 6_410_256]);
  assert.equal(rows(h, 'd#')[0].status, 'warning_closed');
  assert.deepEqual(rows(h, 'pending#', 'pi#pi_cs_a'), []);

  // Created before the lot and still open: the lot is created, and the user is suspended from that moment.
  const open = setup();
  session(open, 'cs_b', 50);
  await send(open, 'charge.dispute.created', dispute('dp_2', 'cs_b', 5_000, 'needs_response'));
  await paid(open, 'cs_b');
  assert.deepEqual((await state(open)).disputes, ['dp_2']);
});

test('a dispute closed with a status this code does not know keeps the user suspended and is flagged', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  await send(h, 'charge.dispute.created', dispute('dp_1', 'cs_a', 5_000, 'needs_response'));
  assert.equal((await send(h, 'charge.dispute.closed', dispute('dp_1', 'cs_a', 5_000, 'prevented'))).statusCode, 200);
  assert.deepEqual((await state(h)).disputes, ['dp_1']);
  assert.deepEqual(flags(h).map((row: any) => row.kind).sort(), ['dispute_opened', 'dispute_status_unknown']);
});

test('a ledger failure answers non-2xx so Stripe retries, and the retry finishes the work', async () => {
  const h = setup();
  session(h, 'cs_a', 50);
  await send(h, 'refund.created', refund('re_early', 'cs_a', 2_000));
  // The lot is written, then applying the waiting refund fails.
  let transactions = 0;
  h.ledger.hooks.beforeWrite = (kind: string) => { if (kind === 'Transact' && ++transactions === 2) throw new Error('Synthetic temporary database failure'); };
  assert.equal((await paid(h, 'cs_a')).statusCode, 500);
  assert.equal((await lot(h, 'cs_a')).remainingMicros, 6_410_256, 'the lot exists, the refund is still waiting');
  h.ledger.hooks.beforeWrite = null;
  assert.equal((await paid(h, 'cs_a')).statusCode, 200);
  assert.equal((await lot(h, 'cs_a')).remainingMicros, 6_410_256 - 2_564_102);
  assert.deepEqual(rows(h, 'pending#', 'pi#pi_cs_a'), []);
});

// ---- A change that could not be applied is never acknowledged (review I7) ----

test('a refund or dispute for a lot that exists answers non-2xx when the ledger write fails, and the next delivery applies it once', async () => {
  // Each case: the event, what to read afterwards, what it must be, and the records it leaves (refund, dispute).
  const cases: [string, unknown, (h: any) => Promise<unknown>, unknown, [number, number]][] = [
    ['refund.created', refund('re_1', 'cs_a', 2_000), async h => (await lot(h, 'cs_a')).remainingMicros, 6_410_256 - 2_564_102, [1, 0]],
    ['refund.updated', refund('re_1', 'cs_a', 2_000), async h => (await lot(h, 'cs_a')).remainingMicros, 6_410_256 - 2_564_102, [1, 0]],
    ['charge.dispute.created', dispute('dp_1', 'cs_a', 5_000, 'needs_response'), async h => (await state(h)).disputes, ['dp_1'], [0, 1]],
    ['charge.dispute.closed', dispute('dp_1', 'cs_a', 5_000, 'lost'), async h => (await lot(h, 'cs_a')).remainingMicros, 0, [1, 1]],
  ];
  for (const [type, object, read, applied, records] of cases) {
    const h = setup();
    session(h, 'cs_a', 50); await paid(h, 'cs_a');
    const before = JSON.stringify(h.ledger.all(TABLE));
    // The lot is found, so the event goes straight to the ledger, whose write fails.
    h.ledger.hooks.beforeWrite = (kind: string) => { if (kind === 'Transact') throw new Error('Synthetic temporary database failure'); };
    const failed = await send(h, type, object);
    assert.ok(failed.statusCode >= 500, `${type}: ${failed.statusCode}`);
    assert.equal(JSON.stringify(h.ledger.all(TABLE)), before, `${type}: nothing was written`);
    h.ledger.hooks.beforeWrite = null;
    assert.equal((await send(h, type, object)).statusCode, 200, type);
    assert.equal((await send(h, type, object)).statusCode, 200, type);
    assert.deepEqual(await read(h), applied, type);
    assert.deepEqual([rows(h, 'r#').length, rows(h, 'd#').length], records, `${type}: applied once`);
  }
});

test('a failed refund that cannot be recorded answers non-2xx, so Stripe sends it again', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  h.ledger.hooks.failNext = new Error('Synthetic temporary database failure');
  const failed = await send(h, 'refund.failed', refund('re_1', 'cs_a', 5_000, { status: 'failed' }));
  assert.ok(failed.statusCode >= 500, String(failed.statusCode));
  assert.equal((await send(h, 'refund.failed', refund('re_1', 'cs_a', 5_000, { status: 'failed' }))).statusCode, 200);
  assert.equal(rows(h, 'failed#', 'pi#pi_cs_a').length, 1);
});

// ---- Checks on what an event is about (review M-g) ----

test('a dispute in another currency is never converted: nothing is suspended or deducted, and a known payment is flagged', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  assert.equal((await send(h, 'charge.dispute.created', dispute('dp_1', 'cs_a', 5_000, 'needs_response', { currency: 'usd' }))).statusCode, 200);
  assert.equal((await send(h, 'charge.dispute.closed', dispute('dp_1', 'cs_a', 5_000, 'lost', { currency: 'usd' }))).statusCode, 200);
  const current = await state(h);
  assert.deepEqual([current.disputes, current.lots[0].remainingMicros, current.lots[0].refundedCents, current.debtMicros], [[], 6_410_256, 0, 0]);
  assert.deepEqual([rows(h, 'd#'), rows(h, 'r#'), rows(h, 'n#')], [[], [], []]);
  // One flag per event; two events in the same millisecond share a row.
  const raised = flags(h);
  assert.ok(raised.length === 1 || raised.length === 2, String(raised.length));
  for (const row of raised) assert.deepEqual([row.kind, row.ref, row.userId, row.details], ['currency_mismatch', 'dp_1', 'user_fixture', { disputeId: 'dp_1', lotId: 'cs_a', currency: 'usd', amount: 5_000 }]);
  // On a payment JARVIS has no lot for, it is another product's dispute: nothing is kept at all.
  const other = setup();
  await send(other, 'charge.dispute.created', dispute('dp_2', 'cs_none', 5_000, 'needs_response', { currency: 'usd' }));
  assert.deepEqual(other.ledger.all(TABLE), []);
});

test('only a session marked as a JARVIS top-up creates credit: a JARVIS payment of another kind, or none, creates nothing even when everything else matches', async () => {
  for (const metadata of [
    { project: 'jarvis', kind: 'gift', userId: 'user_fixture', pack: '50', rate: '7.8000' },
    { project: 'jarvis', userId: 'user_fixture', pack: '50', rate: '7.8000' },
    { project: 'jarvis', kind: 'TOPUP', userId: 'user_fixture' },
    { project: 'other', kind: 'topup', userId: 'user_fixture' },
  ]) {
    const h = setup();
    session(h, 'cs_a', 50, { metadata });
    assert.equal((await paid(h, 'cs_a')).statusCode, 200);
    assert.deepEqual(h.ledger.all(TABLE), [], JSON.stringify(metadata));
  }
});

// ---- A change too large for one database transaction (review M-i) ----

test('a refund that would have to take credit from more lots than one transaction can write changes nothing, is flagged for the founder and is acknowledged', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  // The refunded lot is spent, and the user has sixty other lots with US$0.10 left on each.
  const spent = h.ledger.item(TABLE, { pk: 'user#user_fixture', sk: 'a#lot#cs_a' });
  h.ledger.seed(TABLE, { ...spent, remainingMicros: 0 });
  for (let i = 0; i < 60; i++) {
    const lotId = `cs_x${String(i).padStart(2, '0')}`;
    h.ledger.seed(TABLE, { ...spent, sk: `a#lot#${lotId}`, lotId, paymentIntentId: `pi_${lotId}`, remainingMicros: 100_000 });
  }
  const before = JSON.stringify(h.ledger.all(TABLE));
  assert.equal((await send(h, 'refund.created', refund('re_big', 'cs_a', 5_000))).statusCode, 200);
  const after = h.ledger.all(TABLE);
  assert.deepEqual(flags(h).map((row: any) => [row.kind, row.ref, row.userId, row.details]), [['change_too_large', 're_big', 'user_fixture', { kind: 'refund', id: 're_big', lotId: 'cs_a', hkdCents: 5_000, writes: 128 }]]);
  assert.equal(JSON.stringify(after.filter((row: any) => row.pk !== '#flag')), before, 'no lot, debt, record or notice changed');
  // A lost dispute of that size is refused the same way: the user stays suspended until the founder has dealt with it.
  await send(h, 'charge.dispute.created', dispute('dp_big', 'cs_a', 5_000, 'needs_response'));
  assert.equal((await send(h, 'charge.dispute.closed', dispute('dp_big', 'cs_a', 5_000, 'lost'))).statusCode, 200);
  assert.deepEqual((await state(h)).disputes, ['dp_big']);
  assert.deepEqual(flags(h).map((row: any) => [row.kind, row.ref]).sort(), [['change_too_large', 'dp_big'], ['change_too_large', 're_big'], ['dispute_opened', 'dp_big']]);
});

test('a refund issued again fits one transaction however many lots the first one drew on, and one too large to write leaves nothing noted when it fails', async () => {
  const lots = async (h: any, count: number, micros: number) => {
    session(h, 'cs_a', 50); await paid(h, 'cs_a');
    const spent = h.ledger.item(TABLE, { pk: 'user#user_fixture', sk: 'a#lot#cs_a' });
    h.ledger.seed(TABLE, { ...spent, remainingMicros: 0 });
    for (let i = 0; i < count; i++) {
      const lotId = `cs_x${String(i).padStart(2, '0')}`;
      h.ledger.seed(TABLE, { ...spent, sk: `a#lot#${lotId}`, lotId, paymentIntentId: `pi_${lotId}`, remainingMicros: micros });
    }
  };
  const transacts = (h: any) => h.ledger.log.filter((entry: any) => entry.kind === 'Transact').map((entry: any) => entry.input.TransactItems.length);
  const others = async (h: any) => (await state(h)).lots.filter((l: any) => l.lotId !== 'cs_a').reduce((sum: number, l: any) => sum + l.remainingMicros, 0);

  // The lot is spent; the refund draws on forty other lots and still owes the rest: close to the limit, and written.
  let h = setup();
  await lots(h, 40, 100_000);
  await send(h, 'refund.created', refund('re_1', 'cs_a', 5_000));
  assert.deepEqual([await others(h), (await state(h)).debtMicros, flags(h).map((row: any) => row.kind)], [0, 6_410_256 - 4_000_000, ['debt_recorded']]);
  const first = transacts(h).at(-1);
  assert.ok(first > 80 && first <= 100, String(first));
  // It fails: one small write notes HK$50 on the lot. Nothing is given back.
  await send(h, 'refund.failed', refund('re_1', 'cs_a', 5_000, { status: 'failed' }));
  assert.deepEqual([(await lot(h, 'cs_a')).unrefundedCents, await others(h), (await state(h)).debtMicros, transacts(h).at(-1)], [5_000, 0, 2_410_256, 5]);
  // Issued again: nothing more is taken from any lot, nothing more is owed, and the write is a handful of rows.
  assert.equal((await send(h, 'refund.created', refund('re_2', 'cs_a', 5_000))).statusCode, 200);
  assert.deepEqual([(await lot(h, 'cs_a')).unrefundedCents, (await lot(h, 'cs_a')).refundedCents, await others(h), (await state(h)).debtMicros], [0, 5_000, 0, 2_410_256]);
  assert.ok(transacts(h).at(-1) <= 6, String(transacts(h).at(-1)));
  assert.deepEqual(flags(h).map((row: any) => row.kind), ['debt_recorded', 'refund_reversed']);
  assert.deepEqual(rows(h, 'h#').filter((row: any) => row.ref === 're_2').map((row: any) => [row.kind, row.usdMicros]), [['refund', 0]]);

  // Sixty lots: the refund cannot be written at all, so nothing was removed. When it then fails there is nothing to
  // note, the user is told nothing, and the failure is remembered for a late succeeded report.
  h = setup();
  await lots(h, 60, 100_000);
  await send(h, 'refund.created', refund('re_big', 'cs_a', 5_000));
  assert.deepEqual(flags(h).map((row: any) => row.kind), ['change_too_large']);
  assert.equal((await send(h, 'refund.failed', refund('re_big', 'cs_a', 5_000, { status: 'failed' }))).statusCode, 200);
  assert.deepEqual([(await lot(h, 'cs_a')).unrefundedCents, (await lot(h, 'cs_a')).refundedCents, await others(h), rows(h, 'n#').length], [0, 0, 6_000_000, 0]);
  assert.deepEqual(flags(h).map((row: any) => row.kind), ['change_too_large']);
  assert.equal((await send(h, 'refund.updated', refund('re_big', 'cs_a', 5_000))).statusCode, 200);
  assert.deepEqual([await others(h), flags(h).map((row: any) => row.kind)], [6_000_000, ['change_too_large', 'refund_not_applied']]);
  // The refund issued again is a new deduction of the same size: too large again, flagged again, nothing taken.
  assert.equal((await send(h, 'refund.created', refund('re_big2', 'cs_a', 5_000))).statusCode, 200);
  assert.deepEqual([await others(h), (await lot(h, 'cs_a')).refundedCents, flags(h).map((row: any) => [row.kind, row.ref])], [6_000_000, 0, [['change_too_large', 're_big'], ['refund_not_applied', 're_big'], ['change_too_large', 're_big2']]]);
});

test('top-up events write no user data to the log, and subscription events are still handled as before', async () => {
  const h = setup();
  session(h, 'cs_a', 50); await paid(h, 'cs_a');
  await send(h, 'refund.created', refund('re_1', 'cs_a', 5_000));
  await send(h, 'charge.dispute.created', dispute('dp_1', 'cs_a', 5_000, 'needs_response'));
  const text = JSON.stringify(h.logs);
  for (const secret of ['user_fixture', 'cus_fixture', 'buyer@example.test', 'pi_cs_a']) assert.ok(!text.includes(secret), secret);
  assert.deepEqual(h.logs.map((line: any[]) => JSON.parse(line[1]).kind), ['dispute_opened']);

  const sub = h.seedSubscription('active');
  assert.equal((await send(h, 'customer.subscription.updated', sub)).statusCode, 200);
  assert.equal(h.rows.get('user_fixture').tier, 'pro');
  h.sessions.set('cs_sub', { id: 'cs_sub', mode: 'subscription', customer: 'cus_fixture', client_reference_id: 'user_fixture', subscription: sub.id });
  assert.equal((await send(h, 'checkout.session.completed', { id: 'cs_sub', mode: 'subscription' })).statusCode, 200);
  assert.deepEqual(h.ledger.all(TABLE).filter((row: any) => row.sk === 'a#lot#cs_sub'), []);
});
