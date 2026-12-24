import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHarness } from '../../test-support/billing.cjs';
import { loadTs } from '../../test-support/load-ts.cjs';

const { userHash } = loadTs('lambda/ai-proxy/log.ts');
const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');

const USER = userHash('user_fixture');
const TOPUP_PRICES = { STRIPE_TOPUP_PRICE_IDS: '50=price_t50,100=price_t100,200=price_t200' };
/** An error shaped like the Stripe SDK's: a type, a code and a request id beside a message that names the buyer. */
const stripeError = (type: string, over: Record<string, unknown> = {}) => Object.assign(new Error('No such customer for buyer@example.test'), { type, ...over });
/** The billing_failed lines a harness has logged, in order. */
const failed = (h: any) => h.logs.map((entry: any[]) => entry[1])
  .filter((text: unknown) => typeof text === 'string' && text.startsWith('{')).map((text: string) => JSON.parse(text))
  .filter((line: any) => line.event === 'billing_failed');
/** What makes a line count as Jarvis/Billing BillingFailure, for the env and for the function. */
const metric = (fn: string) => ({
  _aws: { Timestamp: 0, CloudWatchMetrics: [{ Namespace: 'Jarvis/Billing', Dimensions: [['Env'], ['Env', 'Function']], Metrics: [{ Name: 'BillingFailure', Unit: 'Count' }] }] },
  Env: 'sandbox', Function: fn, BillingFailure: 1,
});
const withoutTime = (line: any) => (line._aws ? { ...line, _aws: { ...line._aws, Timestamp: 0 } } : line);
/** The one line an answer left: it must carry the answer's own status and error value. */
function lineOf(h: any, response: any) {
  const lines = failed(h);
  assert.equal(lines.length, 1, 'one billing_failed line');
  assert.deepEqual([lines[0].statusCode, lines[0].code], [response.statusCode, JSON.parse(response.body).error]);
  return withoutTime(lines[0]);
}
const withBody = (h: any, body: unknown) => ({ ...h.request(), body: JSON.stringify(body) });
const anonymous = (h: any) => ({ ...h.request(), requestContext: { authorizer: { jwt: { claims: {} } } } });
const leaseHeld = (h: any) => h.rows.set('user_fixture', { ...h.rows.get('user_fixture'), billingLockOwner: 'another-invocation', billingLockUntil: Date.now() + 60_000 });

test('a Stripe refusal answers 500 and leaves one line: the function, the status, the code, ids only, and the alarm metric', async () => {
  const h = createHarness();
  h.stripe.customers.create = async () => { throw stripeError('StripeAuthenticationError', { code: 'api_key_expired', requestId: 'req_fixture', statusCode: 401 }); };
  const response = await h.handler('stripe-checkout')(h.request());
  assert.equal(response.statusCode, 500);
  assert.deepEqual(JSON.parse(response.body), { error: 'billing_unavailable' });
  assert.equal(typeof failed(h)[0]._aws.Timestamp, 'number');
  assert.deepEqual(lineOf(h, response), {
    event: 'billing_failed', fn: 'checkout', statusCode: 500, code: 'billing_unavailable', userHash: USER,
    errorName: 'Error', stripeType: 'StripeAuthenticationError', stripeCode: 'api_key_expired', stripeRequestId: 'req_fixture',
    ...metric('checkout'),
  });
  const text = JSON.stringify(h.logs);
  for (const secret of ['user_fixture', 'buyer@example.test', 'No such customer']) assert.ok(!text.includes(secret), secret);
});

test('an error that is not Stripe\'s is logged by its name; a name, code or request id that is not a plain identifier is left out', async () => {
  const h = createHarness();
  h.stripe.customers.create = async () => { throw Object.assign(new Error('no answer for buyer@example.test'), { name: 'TimeoutError', code: 'ETIMEDOUT' }); };
  assert.deepEqual(lineOf(h, await h.handler('stripe-checkout')(h.request())), {
    event: 'billing_failed', fn: 'checkout', statusCode: 500, code: 'billing_unavailable', userHash: USER, errorName: 'TimeoutError', ...metric('checkout'),
  });

  const odd = createHarness();
  odd.stripe.subscriptions.list = async () => {
    throw stripeError('StripeAPIError', { name: 'refused buyer@example.test', code: 'email_invalid: buyer@example.test', requestId: 'req for buyer@example.test' });
  };
  assert.deepEqual(lineOf(odd, await odd.handler('stripe-checkout')(odd.request())), {
    event: 'billing_failed', fn: 'checkout', statusCode: 500, code: 'billing_unavailable', userHash: USER, stripeType: 'StripeAPIError', ...metric('checkout'),
  });
  assert.ok(!JSON.stringify(odd.logs).includes('example.test'));
});

test('checkout: a refusal below 500 leaves the line without the metric', async () => {
  const cases: [string, (h: any) => any, number, string][] = [
    ['lease held', h => { leaseHeld(h); return h.request(); }, 409, 'billing_busy'],
    ['unknown tier', h => withBody(h, { tier: 'gold' }), 400, 'invalid_tier'],
    ['code of the wrong shape', h => withBody(h, { tier: 'pro', code: 7 }), 400, 'invalid_code'],
    ['unknown code', h => withBody(h, { tier: 'pro', code: 'NOPE' }), 400, 'invalid_code'],
  ];
  for (const [name, request, status, code] of cases) {
    const h = createHarness();
    const response = await h.handler('stripe-checkout')(request(h));
    assert.equal(response.statusCode, status, name);
    assert.deepEqual(lineOf(h, response), { event: 'billing_failed', fn: 'checkout', statusCode: status, code, userHash: USER }, name);
  }
  const h = createHarness();
  const response = await h.handler('stripe-checkout')(anonymous(h));
  assert.equal(response.statusCode, 401);
  assert.deepEqual(lineOf(h, response), { event: 'billing_failed', fn: 'checkout', statusCode: 401, code: 'missing_identity' });
});

test('a 503 is counted, except the deliberate "paused"', async () => {
  const missing = createHarness({ ENV: 'prod' });
  assert.deepEqual(lineOf(missing, await missing.handler('stripe-checkout')(missing.request())), {
    event: 'billing_failed', fn: 'checkout', statusCode: 503, code: 'billing_prices_not_configured', userHash: USER, ...metric('checkout'), Env: 'prod',
  });

  const topup = (h: any, body: unknown = { pack: 50 }) => h.handler('stripe-checkout', 'topup')(withBody(h, body));
  const paused = createHarness(TOPUP_PRICES);
  paused.ledger.seed('fixture-config', { config: 'current', body: JSON.stringify({ ...DEFAULT_CONFIG, globalPause: true }) });
  assert.deepEqual(lineOf(paused, await topup(paused)), { event: 'billing_failed', fn: 'topup', statusCode: 503, code: 'paused', userHash: USER });

  const invalid = createHarness(TOPUP_PRICES);
  invalid.ledger.seed('fixture-config', { config: 'current', body: '{' });
  assert.deepEqual(lineOf(invalid, await topup(invalid)), { event: 'billing_failed', fn: 'topup', statusCode: 503, code: 'topup_unavailable', userHash: USER, ...metric('topup') });
});

test('top-up: each refusal leaves its line, and a Stripe failure is counted for the function', async () => {
  const topup = (h: any, request: any) => h.handler('stripe-checkout', 'topup')(request);
  const cases: [string, (h: any) => any, number, string, boolean][] = [
    ['no identity', h => anonymous(h), 401, 'missing_identity', false],
    ['no pack', h => withBody(h, {}), 400, 'invalid_pack', true],
    ['pack not on sale', h => withBody(h, { pack: 75 }), 400, 'invalid_pack', true],
    ['suspended', h => { h.rows.set('user_fixture', { aiSuspended: true }); return withBody(h, { pack: 50 }); }, 403, 'suspended', true],
    ['lease held', h => { leaseHeld(h); return withBody(h, { pack: 50 }); }, 409, 'billing_busy', true],
  ];
  for (const [name, request, status, code, known] of cases) {
    const h = createHarness(TOPUP_PRICES);
    const response = await topup(h, request(h));
    assert.equal(response.statusCode, status, name);
    assert.deepEqual(lineOf(h, response), { event: 'billing_failed', fn: 'topup', statusCode: status, code, ...(known ? { userHash: USER } : {}) }, name);
  }
  const h = createHarness(TOPUP_PRICES);
  h.stripe.checkout.sessions.create = async () => { throw stripeError('StripePermissionError', { requestId: 'req_topup' }); };
  assert.deepEqual(lineOf(h, await topup(h, withBody(h, { pack: 50 }))), {
    event: 'billing_failed', fn: 'topup', statusCode: 500, code: 'billing_unavailable', userHash: USER,
    errorName: 'Error', stripeType: 'StripePermissionError', stripeRequestId: 'req_topup', ...metric('topup'),
  });
});

test('portal: each refusal leaves its line', async () => {
  const anon = createHarness();
  assert.deepEqual(lineOf(anon, await anon.handler('stripe-portal')(anonymous(anon))), { event: 'billing_failed', fn: 'portal', statusCode: 401, code: 'missing_identity' });

  const none = createHarness();
  assert.deepEqual(lineOf(none, await none.handler('stripe-portal')(none.request())), { event: 'billing_failed', fn: 'portal', statusCode: 404, code: 'billing_customer_missing', userHash: USER });

  const unset = createHarness({ ENV: 'prod' }); unset.seedSubscription();
  assert.deepEqual(lineOf(unset, await unset.handler('stripe-portal')(unset.request())), {
    event: 'billing_failed', fn: 'portal', statusCode: 503, code: 'billing_portal_not_configured', userHash: USER, ...metric('portal'), Env: 'prod',
  });

  const foreign = createHarness(); foreign.seedSubscription();
  foreign.customers.get('cus_fixture').metadata.userId = 'someone_else';
  assert.deepEqual(lineOf(foreign, await foreign.handler('stripe-portal')(foreign.request())), {
    event: 'billing_failed', fn: 'portal', statusCode: 500, code: 'billing_customer_mismatch', userHash: USER, ...metric('portal'),
  });
});

test('webhook: a delivery that is not applied names the Stripe event, and no user', async () => {
  const applied = { stripeEventId: 'evt_fixture', stripeEventType: 'customer.subscription.updated' };

  const mismatch = createHarness(); const sub = mismatch.seedSubscription();
  mismatch.rows.set('user_fixture', { stripeCustomerId: 'cus_other' });
  assert.deepEqual(lineOf(mismatch, await mismatch.handler('stripe-webhook')(mismatch.webhookEvent('customer.subscription.updated', sub))), {
    event: 'billing_failed', fn: 'webhook', statusCode: 500, code: 'billing_customer_mismatch', ...applied, ...metric('webhook'),
  });

  const busy = createHarness(); const held = busy.seedSubscription(); leaseHeld(busy);
  assert.deepEqual(lineOf(busy, await busy.handler('stripe-webhook')(busy.webhookEvent('customer.subscription.updated', held))), {
    event: 'billing_failed', fn: 'webhook', statusCode: 409, code: 'billing_busy', ...applied,
  });

  const refused = createHarness(); const current = refused.seedSubscription();
  refused.stripe.subscriptions.retrieve = async () => { throw stripeError('StripeAuthenticationError', { code: 'api_key_expired', requestId: 'req_hook' }); };
  assert.deepEqual(lineOf(refused, await refused.handler('stripe-webhook')(refused.webhookEvent('customer.subscription.updated', current))), {
    event: 'billing_failed', fn: 'webhook', statusCode: 500, code: 'billing_unavailable',
    errorName: 'Error', stripeType: 'StripeAuthenticationError', stripeCode: 'api_key_expired', stripeRequestId: 'req_hook', ...applied, ...metric('webhook'),
  });
  for (const h of [mismatch, busy, refused]) assert.ok(!JSON.stringify(h.logs).includes('user_fixture'));

  const unsigned = createHarness();
  const bare = { ...unsigned.webhookEvent('customer.subscription.updated', {}), headers: {} };
  assert.deepEqual(lineOf(unsigned, await unsigned.handler('stripe-webhook')(bare)), { event: 'billing_failed', fn: 'webhook', statusCode: 400, code: 'missing_signature_or_body' });

  const forged = createHarness();
  const changed = forged.webhookEvent('customer.subscription.updated', {}); changed.body += ' ';
  assert.deepEqual(lineOf(forged, await forged.handler('stripe-webhook')(changed)), { event: 'billing_failed', fn: 'webhook', statusCode: 400, code: 'invalid_signature' });
});

// The SDK's own defaults (80 s a call, 2 retries) can never end inside a function that is stopped long before.
test('the Stripe client gives up a call after 8 seconds and retries a failed connection once', async (t) => {
  // The installed SDKs, as the deployed functions load them. Only the read of the secret is replaced: nothing leaves the process.
  const { SecretsManagerClient } = createRequire(import.meta.url)('@aws-sdk/client-secrets-manager');
  t.mock.method(SecretsManagerClient.prototype, 'send', async () => ({ SecretString: JSON.stringify({ apiKey: 'sk_test_synthetic', webhookSecret: 'whsec_synthetic' }) }));
  const { stripe } = await loadTs('lambda/stripe-checkout/billing.ts').loadBilling();
  assert.equal(stripe.getApiField('timeout'), 8000);
  assert.equal(stripe.getMaxNetworkRetries(), 1);
});

test('an answer of 200 leaves no billing_failed line', async () => {
  const h = createHarness(TOPUP_PRICES);
  assert.equal((await h.handler('stripe-checkout')(h.request())).statusCode, 200);
  assert.equal((await h.handler('stripe-checkout', 'topup')(withBody(h, { pack: 50 }))).statusCode, 200);
  assert.equal((await h.handler('stripe-portal')(h.request())).statusCode, 200);
  const hook = createHarness(); const sub = hook.seedSubscription();
  assert.equal((await hook.handler('stripe-webhook')(hook.webhookEvent('customer.subscription.updated', sub))).statusCode, 200);
  assert.deepEqual([...failed(h), ...failed(hook)], []);
});
