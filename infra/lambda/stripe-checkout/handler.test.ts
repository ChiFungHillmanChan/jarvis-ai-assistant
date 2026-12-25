import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../../test-support/billing.cjs';

test('configured prices are used and production refuses missing price configuration', async () => {
  const configured = createHarness({ENV:'prod',STRIPE_PRO_PRICE_ID:'price_real_pro',STRIPE_TEAM_PRICE_ID:'price_real_team'});
  assert.equal((await configured.handler('stripe-checkout')(configured.request())).statusCode,200);
  assert.equal(configured.calls.find(c=>c.kind==='checkout.create').input.line_items[0].price,'price_real_pro');
  const missing=createHarness({ENV:'prod'});
  assert.equal((await missing.handler('stripe-checkout')(missing.request())).statusCode,503);
  assert.equal(missing.calls.some(c=>c.kind==='checkout.create'),false);
});

test('concurrent first requests create one customer and one open checkout', async () => {
  const h=createHarness();const handler=h.handler('stripe-checkout');
  const responses=await Promise.all([handler(h.request('pro')),handler(h.request('team'))]);
  assert.equal(responses.filter(r=>r.statusCode===200).length,1);
  assert.equal(responses.filter(r=>r.statusCode===409).length,1);
  assert.equal(h.customers.size,1);
  assert.equal([...h.sessions.values()].filter(s=>s.status==='open').length,1);
  assert.ok(h.calls.find(c=>c.kind==='customer.create').options.idempotencyKey);
});

test('same-tier retry reuses a session; changing tier expires the old session first', async () => {
  const h=createHarness();const handler=h.handler('stripe-checkout');
  const first=JSON.parse((await handler(h.request('pro'))).body);
  const retry=JSON.parse((await handler(h.request('pro'))).body);
  assert.equal(first.session_id,retry.session_id);
  const changed=JSON.parse((await handler(h.request('team'))).body);
  assert.notEqual(changed.session_id,first.session_id);
  assert.equal(h.sessions.get(first.session_id).status,'expired');
  assert.equal([...h.sessions.values()].filter(s=>s.status==='open').length,1);
});

test('a live or past-due subscription goes to the portal without another checkout', async () => {
  for(const status of ['active','past_due','unpaid','paused','incomplete','trialing']) {
    const h=createHarness();h.seedSubscription(status);
    const response=await h.handler('stripe-checkout')(h.request());
    assert.equal(response.statusCode,200);
    assert.equal(JSON.parse(response.body).already_subscribed,true);
    assert.equal(h.sessions.size,0);
  }
});

test('retries recover an ambiguous customer and checkout before changing tier', async () => {
  const h=createHarness();const handler=h.handler('stripe-checkout');
  h.failNextUpdateContaining('SET stripeCustomerId');
  assert.equal((await handler(h.request())).statusCode,500);
  assert.equal(h.customers.size,1);
  h.failNextUpdateContaining('SET checkoutSessionId');
  assert.equal((await handler(h.request())).statusCode,500);
  assert.equal(h.customers.size,1);
  const first=[...h.sessions.values()][0];
  assert.equal((await handler(h.request('team'))).statusCode,200);
  assert.equal(h.customers.size,1);
  assert.equal(h.sessions.get(first.id).status,'expired');
  assert.equal([...h.sessions.values()].filter(s=>s.status==='open').length,1);
});

test('a legacy open session is expired before a new checkout is created', async () => {
  const h=createHarness();h.seedSubscription('canceled');
  h.sessions.set('cs_legacy',{id:'cs_legacy',mode:'subscription',customer:'cus_fixture',client_reference_id:'user_fixture',status:'open'});
  assert.equal((await h.handler('stripe-checkout')(h.request('team'))).statusCode,200);
  assert.equal(h.sessions.get('cs_legacy').status,'expired');
  assert.equal([...h.sessions.values()].filter(s=>s.status==='open').length,1);
});

test('browser completion during expiry blocks the replacement checkout', async () => {
  const h=createHarness();const handler=h.handler('stripe-checkout');
  await handler(h.request());
  h.stripe.checkout.sessions.expire=async id=>{h.sessions.get(id).status='complete';throw new Error('Completed in browser');};
  assert.equal((await handler(h.request('team'))).statusCode,500);
  assert.equal(h.sessions.size,1);
  assert.equal((await handler(h.request('team'))).statusCode,409);
  assert.equal(h.sessions.size,1);
});

test('checkout returns to the selected allowlisted locale and preserves retry parameters', async () => {
  const h=createHarness();const handler=h.handler('stripe-checkout');
  const request=h.request();request.body=JSON.stringify({tier:'pro',locale:'zh-HK'});
  const first=await handler(request);
  assert.equal(first.statusCode,200);
  const session=h.calls.find(c=>c.kind==='checkout.create').input;
  assert.equal(session.locale,'zh-HK');
  assert.equal(session.success_url,'https://example.test/zh-HK/payment/success?session_id={CHECKOUT_SESSION_ID}');
  assert.equal(session.cancel_url,'https://example.test/zh-HK/payment/cancel');
  assert.equal(JSON.parse((await handler(h.request())).body).session_id,JSON.parse(first.body).session_id);
});

test('new checkout page language defaults to English for missing or unsupported locales', async () => {
  for (const locale of [undefined,'en','//evil.test']) {
    const h=createHarness();const request=h.request();request.body=JSON.stringify({tier:'pro',locale});
    assert.equal((await h.handler('stripe-checkout')(request)).statusCode,200);
    assert.equal(h.calls.find(c=>c.kind==='checkout.create').input.locale,'en');
  }
});

test('an ambiguous new checkout keeps its original Stripe locale when the app language changes', async () => {
  const h=createHarness();const handler=h.handler('stripe-checkout');
  const request=h.request();request.body=JSON.stringify({tier:'pro',locale:'zh-HK'});
  h.failNextUpdateContaining('SET checkoutSessionId');
  assert.equal((await handler(request)).statusCode,500);
  assert.equal((await handler(h.request())).statusCode,200);
  const calls=h.calls.filter(c=>c.kind==='checkout.create');
  assert.equal(calls.length,2);
  assert.equal(calls[0].input.locale,'zh-HK');
  assert.deepEqual(calls[1].input,calls[0].input);
  assert.equal(calls[1].options.idempotencyKey,calls[0].options.idempotencyKey);
  assert.equal(h.sessions.size,1);
});

// A Stripe account can default Checkout to Managed Payments, where Stripe is
// the seller; such an account rejects automatic_tax: false. JARVIS sells directly.
test('a new checkout declines Stripe Managed Payments, and its retry sends the same request', async () => {
  const h=createHarness();const handler=h.handler('stripe-checkout');
  const first=JSON.parse((await handler(h.request('pro'))).body);
  const created=h.calls.find(c=>c.kind==='checkout.create');
  assert.deepEqual(created.input.managed_payments,{enabled:false});
  h.rows.get('user_fixture').checkoutSessionId=undefined;
  const retry=JSON.parse((await handler(h.request('pro'))).body);
  assert.equal(retry.session_id,first.session_id);
  assert.deepEqual(h.calls.filter(c=>c.kind==='checkout.create').at(-1).input,created.input);
});

test('a legacy ambiguous checkout recovers without adding a locale to its existing idempotency key', async () => {
  const h=createHarness();h.seedSubscription('canceled');
  const input={
    mode:'subscription',customer:'cus_fixture',
    line_items:[{price:'price_1TUsAuJCG4qg3rNcZVpOopcD',quantity:1}],
    client_reference_id:'user_fixture',
    subscription_data:{metadata:{userId:'user_fixture',tier:'pro',project:'jarvis'}},
    success_url:'https://example.test/zh-HK/payment/success?session_id={CHECKOUT_SESSION_ID}',
    cancel_url:'https://example.test/zh-HK/payment/cancel',
    automatic_tax:{enabled:false},allow_promotion_codes:true,
  };
  const original=await h.stripe.checkout.sessions.create(input,{idempotencyKey:'checkout:sandbox:user_fixture:legacy-attempt'});
  h.rows.set('user_fixture',{
    stripeCustomerId:'cus_fixture',checkoutAttemptId:'legacy-attempt',checkoutAttemptAt:Date.now(),
    checkoutTier:'pro',checkoutPriceId:input.line_items[0].price,checkoutLocale:'zh-HK',
  });
  const response=await h.handler('stripe-checkout')(h.request());
  assert.equal(response.statusCode,200);
  assert.equal(JSON.parse(response.body).session_id,original.id);
  const retry=h.calls.filter(c=>c.kind==='checkout.create').at(-1);
  assert.deepEqual(retry.input,input);
  assert.equal(Object.hasOwn(retry.input,'locale'),false);
  assert.equal(h.sessions.size,1);
});

test('a canceled completed subscription can be purchased again', async () => {
  const h=createHarness();const handler=h.handler('stripe-checkout');
  const first=JSON.parse((await handler(h.request())).body);
  const session=h.sessions.get(first.session_id);
  session.status='complete';session.subscription='sub_canceled';
  h.subscriptions.set('sub_canceled',{id:'sub_canceled',customer:session.customer,status:'canceled',metadata:{userId:'user_fixture',project:'jarvis'}});
  const next=await handler(h.request());
  assert.equal(next.statusCode,200);
  assert.notEqual(JSON.parse(next.body).session_id,first.session_id);
});

test('a subscription completed between the initial list and session check prevents a new checkout', async () => {
  const h=createHarness();h.seedSubscription('canceled');
  const original=h.stripe.checkout.sessions.list;
  h.stripe.checkout.sessions.list=async input=>{h.subscriptions.get('sub_fixture').status='active';return original(input);};
  const response=await h.handler('stripe-checkout')(h.request());
  assert.equal(response.statusCode,409);
  assert.equal(h.sessions.size,0);
});

test('a first Team checkout offers the configured trial and still collects a card', async () => {
  for (const [configured, expected] of [[undefined, 28], ['61', 61]] as const) {
    const h=createHarness(configured ? {TRIAL_DAYS:configured} : {});
    assert.equal((await h.handler('stripe-checkout')(h.request('team'))).statusCode,200);
    const input=h.calls.find(c=>c.kind==='checkout.create').input;
    assert.equal(input.subscription_data.trial_period_days,expected);
    assert.equal(Object.hasOwn(input,'payment_method_collection'),false,'Stripe default: always collect a card');
    assert.equal(input.allow_promotion_codes,true);
  }
});

test('Pro has no free trial: a first Pro checkout is billed at once, collects a card and still accepts codes', async () => {
  for (const configured of [undefined, '61']) {
    const h=createHarness(configured ? {TRIAL_DAYS:configured} : {});
    assert.equal((await h.handler('stripe-checkout')(h.request('pro'))).statusCode,200);
    const input=h.calls.find(c=>c.kind==='checkout.create').input;
    assert.equal(Object.hasOwn(input.subscription_data,'trial_period_days'),false);
    assert.equal(input.line_items[0].price,'price_1TUsAuJCG4qg3rNcZVpOopcD','the Pro price of this env');
    assert.equal(Object.hasOwn(input,'payment_method_collection'),false,'Stripe default: always collect a card');
    assert.equal(input.allow_promotion_codes,true);
    assert.equal(h.rows.get('user_fixture').checkoutTrialDays,0);
  }
});

test('an open Pro checkout made with a trial is replaced by one without', async () => {
  const h=createHarness();const handler=h.handler('stripe-checkout');
  const old=JSON.parse((await handler(h.request('pro'))).body);
  // An attempt written before Pro lost its trial.
  h.rows.get('user_fixture').checkoutTrialDays=28;
  const fresh=JSON.parse((await handler(h.request('pro'))).body);
  assert.notEqual(fresh.session_id,old.session_id);
  assert.equal(h.sessions.get(old.session_id).status,'expired');
  assert.equal(Object.hasOwn(h.calls.filter(c=>c.kind==='checkout.create').at(-1).input.subscription_data,'trial_period_days'),false);
});

test('an account that has subscribed before gets no second trial', async () => {
  const h=createHarness();h.seedSubscription('canceled');
  assert.equal((await h.handler('stripe-checkout')(h.request('team'))).statusCode,200);
  assert.equal(Object.hasOwn(h.calls.find(c=>c.kind==='checkout.create').input.subscription_data,'trial_period_days'),false);
});

test('a subscription that never started does not use up the trial', async () => {
  const h=createHarness();h.seedSubscription('incomplete_expired');
  assert.equal((await h.handler('stripe-checkout')(h.request('team'))).statusCode,200);
  assert.equal(h.calls.find(c=>c.kind==='checkout.create').input.subscription_data.trial_period_days,28);
});

test('a misconfigured trial length refuses checkout before touching Stripe', async () => {
  const h=createHarness({TRIAL_DAYS:'0'});
  const response=await h.handler('stripe-checkout')(h.request());
  assert.equal(response.statusCode,503);
  assert.equal(JSON.parse(response.body).error,'billing_trial_not_configured');
  assert.equal(h.customers.size,0);
});

const withBody=(h: any, body: object)=>{const request=h.request();request.body=JSON.stringify(body);return request;};
const pilotCode=(h: any)=>h.promotionCodes.set('promo_pilot',{id:'promo_pilot',code:'PILOT100',active:true});

test('an unknown or inactive code is rejected before any checkout exists', async () => {
  const h=createHarness();h.promotionCodes.set('promo_old',{id:'promo_old',code:'OLD',active:false});const handler=h.handler('stripe-checkout');
  for (const code of ['NOPE','OLD']) {
    const response=await handler(withBody(h,{tier:'pro',code}));
    assert.equal(response.statusCode,400);
    assert.equal(JSON.parse(response.body).error,'invalid_code');
  }
  assert.equal(h.calls.some(c=>c.kind==='checkout.create'),false);
});

test('an oversized code is refused without calling Stripe at all', async () => {
  const h=createHarness();
  const response=await h.handler('stripe-checkout')(withBody(h,{tier:'pro',code:'x'.repeat(65)}));
  assert.equal(response.statusCode,400);
  assert.equal(JSON.parse(response.body).error,'invalid_code');
  assert.equal(h.calls.some(c=>c.kind==='promotionCodes.list'||c.kind==='customer.create'),false);
});

test('a valid code, in any case and with spaces, applies the discount with no trial and no forced card', async () => {
  const h=createHarness();pilotCode(h);
  assert.equal((await h.handler('stripe-checkout')(withBody(h,{tier:'pro',code:' pilot100 '}))).statusCode,200);
  const input=h.calls.find(c=>c.kind==='checkout.create').input;
  assert.deepEqual(input.discounts,[{promotion_code:'promo_pilot'}]);
  assert.equal(input.payment_method_collection,'if_required');
  assert.equal(Object.hasOwn(input,'allow_promotion_codes'),false,'Stripe rejects it alongside discounts');
  assert.equal(Object.hasOwn(input.subscription_data,'trial_period_days'),false);
});

test('switching between no code and a code replaces the open session; the same code reuses it', async () => {
  const h=createHarness();pilotCode(h);const handler=h.handler('stripe-checkout');
  const trial=JSON.parse((await handler(h.request())).body);
  const coded=JSON.parse((await handler(withBody(h,{tier:'pro',code:'PILOT100'}))).body);
  assert.notEqual(coded.session_id,trial.session_id);
  assert.equal(h.sessions.get(trial.session_id).status,'expired');
  const again=JSON.parse((await handler(withBody(h,{tier:'pro',code:'PILOT100'}))).body);
  assert.equal(again.session_id,coded.session_id);
  assert.equal([...h.sessions.values()].filter(s=>s.status==='open').length,1);
});

test('an ambiguous code checkout replays the same discount under the same idempotency key', async () => {
  const h=createHarness();pilotCode(h);const handler=h.handler('stripe-checkout');
  h.failNextUpdateContaining('SET checkoutSessionId');
  assert.equal((await handler(withBody(h,{tier:'pro',code:'PILOT100'}))).statusCode,500);
  assert.equal((await handler(withBody(h,{tier:'pro',code:'PILOT100'}))).statusCode,200);
  const creates=h.calls.filter(c=>c.kind==='checkout.create');
  assert.equal(creates.length,2);
  assert.deepEqual(creates[1].input,creates[0].input);
  assert.equal(creates[1].options.idempotencyKey,creates[0].options.idempotencyKey);
  assert.equal(h.sessions.size,1);
});

test('a code Stripe refuses at checkout clears the attempt so the next request starts clean', async () => {
  const h=createHarness();pilotCode(h);const handler=h.handler('stripe-checkout');
  const original=h.stripe.checkout.sessions.create;
  h.stripe.checkout.sessions.create=async()=>{const error: any=new Error('This promotion code cannot be redeemed');error.type='StripeInvalidRequestError';throw error;};
  const refused=await handler(withBody(h,{tier:'pro',code:'PILOT100'}));
  assert.equal(refused.statusCode,400);
  assert.equal(JSON.parse(refused.body).error,'invalid_code');
  assert.equal(h.rows.get('user_fixture').checkoutAttemptId,undefined);
  h.stripe.checkout.sessions.create=original;
  assert.equal((await handler(h.request('team'))).statusCode,200);
  assert.equal(h.calls.filter(c=>c.kind==='checkout.create').at(-1).input.subscription_data.trial_period_days,28);
});

// One failed Stripe call must not lock an account out of paying. Stripe answering "no" created nothing, so the
// attempt is dropped; an attempt older than the recovery window is reconciled instead of refused.
const DAY=24*60*60*1000;
const REFUSALS=['StripeAuthenticationError','StripePermissionError','StripeInvalidRequestError','StripeRateLimitError'];
// Not an answer that nothing was created: a key conflict (another request with the key is still running), a lost connection, a Stripe fault, a timeout.
const UNKNOWN_OUTCOMES: [string|undefined,number|undefined][]=[['StripeIdempotencyError',400],['StripeInvalidRequestError',409],['StripeConnectionError',undefined],['StripeAPIError',500],[undefined,undefined]];
const stripeError=(type?: string,statusCode?: number)=>Object.assign(new Error('Stripe said no to buyer@example.test'),type?{type,statusCode}:{});
const stripeTypeLogged=(h: any)=>h.logs.map((entry: any[])=>entry[1]).filter((text: any)=>typeof text==='string'&&text.startsWith('{')).map((text: string)=>JSON.parse(text)).filter((line: any)=>line.event==='billing_failed').at(-1)?.stripeType;
const removal=(h: any,fields: string)=>h.calls.filter(c=>c.kind==='UpdateCommand'&&c.input.UpdateExpression===`REMOVE ${fields}`);
const CHECKOUT_ATTEMPT='checkoutAttemptId, checkoutAttemptAt, checkoutTier, checkoutPriceId, checkoutLocale, checkoutStripeLocale, checkoutTrialDays, checkoutPromotionCodeId, checkoutSelfBilled, checkoutSessionId';
// The harness has no customers.list: Stripe's, filtered by exact email, newest first.
const listCustomersByEmail=(h: any)=>{h.stripe.customers.list=async (input: any)=>{h.calls.push({kind:'customer.list',input});return {data:[...h.customers.values()].filter((c: any)=>c.email===input.email).reverse(),has_more:false};};};

test('a definite Stripe refusal of the customer create clears the attempt under the lease, and the account pays once Stripe accepts', async () => {
  for (const type of REFUSALS) {
    const h=createHarness();const handler=h.handler('stripe-checkout');
    const create=h.stripe.customers.create;
    h.stripe.customers.create=async()=>{throw stripeError(type,type==='StripeRateLimitError'?429:401);};
    const refused=await handler(h.request());
    assert.equal(refused.statusCode,500,type);
    assert.equal(JSON.parse(refused.body).error,'billing_unavailable',type);
    assert.equal(stripeTypeLogged(h),type,'Stripe\'s own error is the one answered and logged');
    const row=h.rows.get('user_fixture');
    assert.deepEqual([row.customerAttemptAt,row.customerAttemptEmail,row.billingLockOwner],[undefined,undefined,undefined],type);
    const [cleared]=removal(h,'customerAttemptAt, customerAttemptEmail');
    assert.equal(cleared.input.ConditionExpression,'billingLockOwner = :owner',type);
    h.stripe.customers.create=create;
    assert.equal((await handler(h.request())).statusCode,200,type);
    assert.equal(h.customers.size,1,type);
  }
});

test('when the refused attempt cannot be cleared, Stripe\'s answer is still the one given and the next request recovers', async () => {
  const h=createHarness();const handler=h.handler('stripe-checkout');
  const create=h.stripe.customers.create;
  h.stripe.customers.create=async()=>{throw stripeError('StripeAuthenticationError',401);};
  h.failNextUpdateContaining('REMOVE customerAttemptAt');
  assert.equal((await handler(h.request())).statusCode,500);
  assert.equal(stripeTypeLogged(h),'StripeAuthenticationError');
  assert.equal(typeof h.rows.get('user_fixture').customerAttemptAt,'number');
  h.stripe.customers.create=create;
  assert.equal((await handler(h.request())).statusCode,200);
  assert.equal(h.customers.size,1);
});

test('a customer create whose outcome is unknown keeps its attempt, and the retry repeats it under the same idempotency key', async () => {
  for (const [type,status] of UNKNOWN_OUTCOMES) {
    const h=createHarness();const handler=h.handler('stripe-checkout');
    const create=h.stripe.customers.create;
    h.stripe.customers.create=async()=>{throw stripeError(type,status);};
    assert.equal((await handler(h.request())).statusCode,500,String(type));
    const row=h.rows.get('user_fixture');
    assert.deepEqual([typeof row.customerAttemptAt,row.customerAttemptEmail],['number','buyer@example.test'],String(type));
    assert.deepEqual(removal(h,'customerAttemptAt, customerAttemptEmail'),[],String(type));
    h.stripe.customers.create=create;
    assert.equal((await handler(h.request())).statusCode,200,String(type));
    assert.equal(h.calls.find(c=>c.kind==='customer.create').options.idempotencyKey,'customer:sandbox:user_fixture');
    assert.equal(h.calls.filter(c=>c.kind==='UpdateCommand'&&c.input.UpdateExpression.startsWith('SET customerAttemptAt')).length,1,'the same attempt is reused');
  }
});

test('a definite Stripe refusal of the session create clears the checkout attempt, so a corrected price is used at once', async () => {
  for (const type of REFUSALS) {
    const h=createHarness({ENV:'prod',STRIPE_PRO_PRICE_ID:'price_wrong',STRIPE_TEAM_PRICE_ID:'price_team'});const handler=h.handler('stripe-checkout');
    const create=h.stripe.checkout.sessions.create;
    h.stripe.checkout.sessions.create=async (input: any,options: any)=>{if(input.line_items[0].price==='price_wrong')throw stripeError(type,400);return create(input,options);};
    const refused=await handler(h.request('pro'));
    assert.equal(refused.statusCode,500,type);
    assert.equal(JSON.parse(refused.body).error,'billing_unavailable',type);
    assert.equal(stripeTypeLogged(h),type,'Stripe\'s own error is the one answered and logged');
    const row=h.rows.get('user_fixture');
    assert.deepEqual([row.checkoutAttemptId,row.checkoutAttemptAt,row.checkoutPriceId,row.billingLockOwner],[undefined,undefined,undefined,undefined],type);
    assert.equal(removal(h,CHECKOUT_ATTEMPT)[0].input.ConditionExpression,'billingLockOwner = :owner',type);
    h.env.STRIPE_PRO_PRICE_ID='price_right';
    const next=await handler(h.request('pro'));
    assert.equal(next.statusCode,200,type);
    assert.equal(h.calls.filter(c=>c.kind==='checkout.create').at(-1).input.line_items[0].price,'price_right',type);
    assert.equal(h.sessions.size,1,type);
  }
});

test('a session create whose outcome is unknown keeps its attempt, and the retry repeats it under the same idempotency key', async () => {
  for (const [type,status] of UNKNOWN_OUTCOMES) {
    const h=createHarness();const handler=h.handler('stripe-checkout');
    const create=h.stripe.checkout.sessions.create;
    const keys: string[]=[];
    h.stripe.checkout.sessions.create=async (input: any,options: any)=>{keys.push(options.idempotencyKey);if(keys.length===1)throw stripeError(type,status);return create(input,options);};
    assert.equal((await handler(h.request('pro'))).statusCode,500,String(type));
    const attempt=h.rows.get('user_fixture').checkoutAttemptId;
    assert.equal(typeof attempt,'string',String(type));
    assert.equal((await handler(h.request('team'))).statusCode,200,String(type));
    assert.deepEqual(keys.slice(0,2),[`checkout:sandbox:user_fixture:${attempt}`,`checkout:sandbox:user_fixture:${attempt}`],String(type));
  }
});

test('a customer attempt past the recovery window adopts the customer that attempt left in Stripe', async () => {
  const h=createHarness();listCustomersByEmail(h);
  // The Stripe account is shared: the same email under another product, or another account's id, is not this account's customer.
  h.customers.set('cus_other_product',{id:'cus_other_product',email:'buyer@example.test',metadata:{userId:'user_fixture',project:'another-product'}});
  h.customers.set('cus_left',{id:'cus_left',email:'buyer@example.test',metadata:{userId:'user_fixture',project:'jarvis'}});
  h.customers.set('cus_someone',{id:'cus_someone',email:'buyer@example.test',metadata:{userId:'someone_else',project:'jarvis'}});
  h.rows.set('user_fixture',{customerAttemptAt:Date.now()-DAY,customerAttemptEmail:'buyer@example.test'});
  const response=await h.handler('stripe-checkout')(h.request());
  assert.equal(response.statusCode,200);
  const row=h.rows.get('user_fixture');
  assert.deepEqual([row.stripeCustomerId,row.email,row.customerAttemptAt,row.customerAttemptEmail],['cus_left','buyer@example.test',undefined,undefined]);
  assert.equal(h.calls.find(c=>c.kind==='customer.list').input.email,'buyer@example.test');
  assert.equal(h.calls.some(c=>c.kind==='customer.create'),false);
  assert.equal(h.calls.find(c=>c.kind==='checkout.create').input.customer,'cus_left');
  assert.equal(h.calls.find(c=>c.kind==='UpdateCommand'&&c.input.UpdateExpression.startsWith('SET stripeCustomerId')).input.ConditionExpression,'billingLockOwner = :owner');
});

test('a customer attempt past the recovery window that left no customer starts a new attempt, for checkout and for top-up', async () => {
  for (const entry of ['index','topup']) {
    const h=createHarness({STRIPE_TOPUP_PRICE_IDS:'50=price_t50,100=price_t100,200=price_t200'});listCustomersByEmail(h);
    h.customers.set('cus_other_product',{id:'cus_other_product',email:'old@example.test',metadata:{userId:'user_fixture',project:'another-product'}});
    const staleAt=Date.now()-DAY;
    h.rows.set('user_fixture',{customerAttemptAt:staleAt,customerAttemptEmail:'old@example.test'});
    const request=h.request();if(entry==='topup')request.body=JSON.stringify({pack:50});
    assert.equal((await h.handler('stripe-checkout',entry)(request)).statusCode,200,entry);
    // Looked for by the email the old attempt used; created again with the account's email as it is now.
    assert.equal(h.calls.find(c=>c.kind==='customer.list').input.email,'old@example.test',entry);
    const attempt=h.calls.findIndex(c=>c.kind==='UpdateCommand'&&c.input.UpdateExpression.startsWith('SET customerAttemptAt'));
    const created=h.calls.findIndex(c=>c.kind==='customer.create');
    assert.ok(attempt>=0&&attempt<created,'the new attempt is recorded before Stripe is asked');
    assert.ok(h.calls[attempt].input.ExpressionAttributeValues[':at']>staleAt,entry);
    assert.deepEqual([h.calls[created].input.email,h.calls[created].options.idempotencyKey],['buyer@example.test','customer:sandbox:user_fixture'],entry);
    const fresh=[...h.customers.values()].filter((c: any)=>c.metadata.project==='jarvis');
    assert.deepEqual(fresh.map((c: any)=>c.metadata.userId),['user_fixture'],entry);
    const row=h.rows.get('user_fixture');
    assert.deepEqual([row.stripeCustomerId,row.email,row.customerAttemptAt,row.customerAttemptEmail],[fresh[0].id,'buyer@example.test',undefined,undefined],entry);
  }
});

test('a checkout attempt past the recovery window that recorded no session is cleared and a new checkout is created', async () => {
  const h=createHarness();h.seedSubscription('canceled');
  // The old create may have reached Stripe. Its session was never recorded and its URL never returned to anyone.
  h.sessions.set('cs_unrecorded',{id:'cs_unrecorded',mode:'subscription',customer:'cus_fixture',client_reference_id:'user_fixture',status:'open'});
  h.rows.set('user_fixture',{stripeCustomerId:'cus_fixture',checkoutAttemptId:'stale-attempt',checkoutAttemptAt:Date.now()-DAY,checkoutTier:'pro',checkoutPriceId:'price_retired',checkoutLocale:'en',checkoutStripeLocale:'en',checkoutTrialDays:0,checkoutSelfBilled:true});
  const response=await h.handler('stripe-checkout')(h.request('team'));
  assert.equal(response.statusCode,200);
  const creates=h.calls.filter(c=>c.kind==='checkout.create');
  assert.equal(creates.length,1);
  assert.equal(creates[0].options.idempotencyKey.includes('stale-attempt'),false);
  assert.equal(creates[0].input.line_items[0].price,'price_1TUsAwJCG4qg3rNcPY3YJiOB','the Team price in force now');
  assert.equal(h.sessions.get('cs_unrecorded').status,'expired');
  assert.equal([...h.sessions.values()].filter(s=>s.status==='open').length,1);
  const row=h.rows.get('user_fixture');
  assert.notEqual(row.checkoutAttemptId,'stale-attempt');
  assert.equal(row.checkoutSessionId,JSON.parse(response.body).session_id);
  assert.equal(removal(h,CHECKOUT_ATTEMPT)[0].input.ConditionExpression,'billingLockOwner = :owner');
});

test('a checkout attempt past the recovery window whose session was recorded is still answered from that session', async () => {
  const h=createHarness();const handler=h.handler('stripe-checkout');
  const first=JSON.parse((await handler(h.request('pro'))).body);
  h.rows.get('user_fixture').checkoutAttemptAt=Date.now()-DAY;
  assert.equal(JSON.parse((await handler(h.request('pro'))).body).session_id,first.session_id);
  assert.equal(h.calls.filter(c=>c.kind==='checkout.create').length,1);
});
