import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../../test-support/billing.cjs';
import { loadTs } from '../../test-support/load-ts.cjs';

const { readPack } = loadTs('lambda/stripe-checkout/body.ts');
const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');

const PRICES = '50=price_t50,100=price_t100,200=price_t200';
const setup = (over: Record<string, string> = {}) => createHarness({ STRIPE_TOPUP_PRICE_IDS: PRICES, ...over });
const request = (h: any, body: unknown) => ({ ...h.request(), body: typeof body === 'string' ? body : JSON.stringify(body) });
const topup = (h: any, body: unknown) => h.handler('stripe-checkout', 'topup')(request(h, body));
const created = (h: any) => h.calls.filter((c: any) => c.kind === 'checkout.create');
const configRow = (h: any, over: Record<string, unknown>) => h.ledger.seed('fixture-config', { config: 'current', body: JSON.stringify({ ...DEFAULT_CONFIG, ...over }) });

test('the pack is a whole number of Hong Kong dollars, and nothing else in the body is read', () => {
  assert.equal(readPack('{"pack":100}', false), 100);
  assert.equal(readPack(Buffer.from('{"pack":50}').toString('base64'), true), 50);
  for (const bad of ['{"pack":"100"}', '{"pack":50.5}', '{"pack":0}', '{"pack":-50}', '{"pack":null}', '{"pack":[50]}', '{}', 'not json', undefined]) assert.equal(readPack(bad, false), null, String(bad));
});

test('POST /topup starts a one-time Checkout for the pack and returns only its URL', async () => {
  const h = setup();
  const response = await topup(h, { pack: 100, locale: 'zh-HK' });
  assert.equal(response.statusCode, 200);
  const [call] = created(h);
  assert.deepEqual(JSON.parse(response.body), { checkoutUrl: [...h.sessions.values()][0].url });
  assert.deepEqual(call.input, {
    mode: 'payment', customer: 'cus_1',
    line_items: [{ price: 'price_t100', quantity: 1 }],
    client_reference_id: 'user_fixture',
    invoice_creation: { enabled: true },
    metadata: { project: 'jarvis', kind: 'topup', userId: 'user_fixture', pack: '100', rate: '7.8000' },
    payment_intent_data: { metadata: { project: 'jarvis', kind: 'topup', userId: 'user_fixture', pack: '100' } },
    success_url: 'https://example.test/zh-HK/payment/success?session_id={CHECKOUT_SESSION_ID}',
    cancel_url: 'https://example.test/zh-HK/payment/cancel',
    automatic_tax: { enabled: false },
    managed_payments: { enabled: false },
    locale: 'zh-HK',
  });
  // Starting a checkout gives no credit: the ledger is written only by the webhook, from what Stripe says was paid.
  assert.deepEqual(h.ledger.all('fixture-credits'), []);
  assert.equal(h.rows.get('user_fixture').billingLockOwner, undefined, 'the account lock is released');
});

test('the amount and the user come from the server: a body cannot name a price, an amount or another user', async () => {
  const h = setup();
  const response = await topup(h, { pack: 50, amount: 1, price: 'price_t200', userId: 'someone-else', rate: '1.0000' });
  assert.equal(response.statusCode, 200);
  const { input } = created(h)[0];
  assert.deepEqual(input.line_items, [{ price: 'price_t50', quantity: 1 }]);
  assert.equal(input.client_reference_id, 'user_fixture');
  assert.equal(input.metadata.rate, '7.8000');
});

test('a pack that is not on sale is refused without a Stripe call', async () => {
  const h = setup();
  for (const body of [{ pack: 75 }, { pack: '100' }, { pack: 50.5 }, {}, 'garbage', { tier: 'pro' }]) {
    const response = await topup(h, body);
    assert.equal(response.statusCode, 400, JSON.stringify(body));
    assert.deepEqual(JSON.parse(response.body), { error: 'invalid_pack' });
  }
  assert.deepEqual(created(h), []);
  assert.deepEqual(h.calls.filter((c: any) => c.kind === 'customer.create'), []);
});

test('without a Price for every pack, top-ups answer 503 topup_prices_not_configured and create nothing', async () => {
  for (const value of [undefined, '', '50=price_t50,100=price_t100', '50=price_t50,100=price_t100,200=prod_wrong', '50=price_t50,50=price_other,100=price_t100,200=price_t200', '50=price_same,100=price_same,200=price_t200', 'None']) {
    const h = createHarness(value === undefined ? {} : { STRIPE_TOPUP_PRICE_IDS: value });
    const response = await topup(h, { pack: 50 });
    assert.equal(response.statusCode, 503, String(value));
    assert.deepEqual(JSON.parse(response.body), { error: 'topup_prices_not_configured' });
    assert.deepEqual(created(h), []);
  }
});

test('the packs on sale and the rate recorded come from the stored settings', async () => {
  const h = createHarness({ STRIPE_TOPUP_PRICE_IDS: '100=price_t100,500=price_t500' });
  configRow(h, { hkdPerUsdE4: 77_500, topUpPacksHkd: [100, 500] });
  assert.equal((await topup(h, { pack: 50 })).statusCode, 400);
  assert.equal((await topup(h, { pack: 500 })).statusCode, 200);
  assert.deepEqual([created(h)[0].input.line_items[0].price, created(h)[0].input.metadata.rate], ['price_t500', '7.7500']);
});

test('no checkout is started while JARVIS AI is paused, its settings are invalid, or the account is suspended', async () => {
  const paused = setup(); configRow(paused, { globalPause: true });
  const invalid = setup(); invalid.ledger.seed('fixture-config', { config: 'current', body: '{' });
  const suspended = setup(); suspended.rows.set('user_fixture', { aiSuspended: true });
  const disputed = setup(); disputed.ledger.seed('fixture-credits', { pk: 'user#user_fixture', sk: 'a#acct', version: 3, debtMicros: 0, disputes: ['dp_1'] });
  const cases: [any, number, string][] = [[paused, 503, 'paused'], [invalid, 503, 'topup_unavailable'], [suspended, 403, 'suspended'], [disputed, 403, 'suspended']];
  for (const [h, status, code] of cases) {
    const response = await topup(h, { pack: 50 });
    assert.equal(response.statusCode, status, code);
    assert.deepEqual(JSON.parse(response.body), { error: code });
    assert.deepEqual(created(h), [], code);
  }
});

test('a user who owes a balance can still top up: the purchase is how the debt is settled', async () => {
  const h = setup();
  h.ledger.seed('fixture-credits', { pk: 'user#user_fixture', sk: 'a#acct', version: 3, debtMicros: 3_000_000, disputes: [] });
  assert.equal((await topup(h, { pack: 50 })).statusCode, 200);
});

test('a request without a verified identity is refused', async () => {
  const h = setup();
  const event = { ...request(h, { pack: 50 }), requestContext: { authorizer: { jwt: { claims: {} } } } };
  const response = await h.handler('stripe-checkout', 'topup')(event);
  assert.equal(response.statusCode, 401);
  assert.deepEqual(created(h), []);
});

test('two top-ups at the same moment share one Stripe customer', async () => {
  const h = setup();
  const responses = await Promise.all([topup(h, { pack: 50 }), topup(h, { pack: 200 })]);
  assert.deepEqual(responses.map((r: any) => r.statusCode).sort(), [200, 409]);
  assert.equal(h.customers.size, 1);
});
