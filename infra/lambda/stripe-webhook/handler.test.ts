import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../../test-support/billing.cjs';

test('signature verification rejects a changed payload without changing billing state', async () => {
  const h=createHarness();const sub=h.seedSubscription();
  const event=h.webhookEvent('customer.subscription.updated',sub);
  event.body+=' ';
  assert.equal((await h.handler('stripe-webhook')(event)).statusCode,400);
  assert.equal(h.rows.get('user_fixture').tier,undefined);
});

// A wrong signing secret shows only here: every delivery is refused before its event is read.
test('a signature that does not verify leaves the webhook_invalid_signature line and its metric; a verified or unsigned request does not', async () => {
  const invalid=(h: any)=>h.logs.map((entry: any[])=>JSON.parse(entry[1])).filter((line: any)=>line.event==='webhook_invalid_signature');
  const h=createHarness();const sub=h.seedSubscription();const handler=h.handler('stripe-webhook');
  const event=h.webhookEvent('customer.subscription.updated',sub);
  event.headers['stripe-signature']=event.headers['stripe-signature'].replace(/v1=[0-9a-f]{8}/,'v1=00000000');
  const response=await handler(event);
  assert.equal(response.statusCode,400);
  assert.deepEqual(JSON.parse(response.body),{error:'invalid_signature'});
  const lines=invalid(h);
  assert.equal(lines.length,1);
  assert.equal(typeof lines[0]._aws.Timestamp,'number');
  assert.deepEqual({...lines[0],_aws:{...lines[0]._aws,Timestamp:0}},{
    event:'webhook_invalid_signature',
    _aws:{Timestamp:0,CloudWatchMetrics:[{Namespace:'Jarvis/Billing',Dimensions:[['Env']],Metrics:[{Name:'WebhookInvalidSignature',Unit:'Count'}]}]},
    Env:'sandbox',WebhookInvalidSignature:1,
  });
  assert.equal((await handler(h.webhookEvent('customer.subscription.updated',sub))).statusCode,200);
  assert.equal((await handler({...h.webhookEvent('customer.subscription.updated',sub),headers:{}})).statusCode,400);
  assert.equal(invalid(h).length,1);
});

test('an old active snapshot cannot restore a currently canceled subscription', async () => {
  const h=createHarness();const sub=h.seedSubscription('canceled');
  const event=h.webhookEvent('customer.subscription.updated',{...sub,status:'active'});
  const handler=h.handler('stripe-webhook');
  assert.equal((await handler(event)).statusCode,200);
  assert.equal((await handler(event)).statusCode,200);
  assert.equal(h.rows.get('user_fixture').tier,'free');
});

test('deletion of an old subscription keeps the currently active replacement', async () => {
  const h=createHarness();const old=h.seedSubscription('canceled','sub_old');
  h.subscriptions.set('sub_new',{...old,id:'sub_new',status:'active',created:2});
  h.invoices.get('in_fixture').subscription='sub_new';
  assert.equal((await h.handler('stripe-webhook')(h.webhookEvent('customer.subscription.deleted',old))).statusCode,200);
  assert.equal(h.rows.get('user_fixture').tier,'pro');
  assert.equal(h.rows.get('user_fixture').stripeSubscriptionId,'sub_new');
});

test('customer ownership mismatches are retriable and never grant a plan', async () => {
  const h=createHarness();const sub=h.seedSubscription();
  h.rows.set('user_fixture',{stripeCustomerId:'cus_other'});
  assert.equal((await h.handler('stripe-webhook')(h.webhookEvent('customer.subscription.updated',sub))).statusCode,500);
  assert.equal(h.rows.get('user_fixture').tier,undefined);
});

test('paid and failed invoices reconcile current state; failed writes are retried', async () => {
  const h=createHarness();const sub=h.seedSubscription();const handler=h.handler('stripe-webhook');
  h.failNextTierUpdate();
  const paid=h.webhookEvent('invoice.paid',h.invoices.get('in_fixture'));
  assert.equal((await handler(paid)).statusCode,500);
  assert.equal((await handler(paid)).statusCode,200);
  assert.equal(h.rows.get('user_fixture').tier,'pro');
  sub.status='unpaid';
  assert.equal((await handler(h.webhookEvent('invoice.payment_failed',h.invoices.get('in_fixture')))).statusCode,200);
  assert.equal(h.rows.get('user_fixture').tier,'free');
});

test('async checkout success reconciles the subscription and unpaid checkout does not grant it', async () => {
  const h=createHarness();const sub=h.seedSubscription();const handler=h.handler('stripe-webhook');
  h.invoices.get('in_fixture').paid=false;
  h.invoices.get('in_fixture').status='open';
  const session={id:'cs_async',mode:'subscription',client_reference_id:'user_fixture',customer:'cus_fixture',subscription:sub.id,payment_status:'unpaid',status:'complete'};
  h.sessions.set(session.id,session);
  assert.equal((await handler(h.webhookEvent('checkout.session.completed',session))).statusCode,200);
  assert.notEqual(h.rows.get('user_fixture').tier,'pro');
  session.payment_status='paid';h.invoices.get('in_fixture').paid=true;h.invoices.get('in_fixture').status='paid';
  assert.equal((await handler(h.webhookEvent('checkout.session.async_payment_succeeded',session))).statusCode,200);
  assert.equal(h.rows.get('user_fixture').tier,'pro');
});

test('unrelated hosted checkout without a client reference is acknowledged without writing user data', async () => {
  const h=createHarness();const sub=h.seedSubscription();sub.metadata={project:'another-product'};
  const session={id:'cs_other',mode:'subscription',customer:'cus_fixture',subscription:sub.id,client_reference_id:null};h.sessions.set(session.id,session);
  assert.equal((await h.handler('stripe-webhook')(h.webhookEvent('checkout.session.completed',session))).statusCode,200);
  assert.equal(h.calls.some(c=>c.kind==='UpdateCommand'),false);
});

test('current configured price determines upgrades and downgrades, regardless of the event snapshot', async () => {
  const h=createHarness({ENV:'prod',STRIPE_PRO_PRICE_ID:'price_pro_configured',STRIPE_TEAM_PRICE_ID:'price_team_configured'});
  const sub=h.seedSubscription('active','sub_fixture','price_pro_configured');
  const old={...sub,items:{data:[{price:{id:'price_team_configured'}}]}};
  const handler=h.handler('stripe-webhook');
  assert.equal((await handler(h.webhookEvent('customer.subscription.updated',old))).statusCode,200);
  assert.equal(h.rows.get('user_fixture').tier,'pro');
  sub.items.data[0].price.id='price_team_configured';
  assert.equal((await handler(h.webhookEvent('customer.subscription.updated',old))).statusCode,200);
  assert.equal(h.rows.get('user_fixture').tier,'team');
});

test('past_due keeps the existing grace policy, while async failure does not grant unpaid access', async () => {
  const h=createHarness();const sub=h.seedSubscription('past_due');const handler=h.handler('stripe-webhook');
  assert.equal((await handler(h.webhookEvent('invoice.payment_failed',h.invoices.get('in_fixture')))).statusCode,200);
  assert.equal(h.rows.get('user_fixture').tier,'pro');
  sub.status='active';h.invoices.get('in_fixture').paid=false;h.invoices.get('in_fixture').status='open';
  const session={id:'cs_failed',mode:'subscription',customer:'cus_fixture',client_reference_id:'user_fixture',subscription:sub.id};h.sessions.set(session.id,session);
  assert.equal((await handler(h.webhookEvent('checkout.session.async_payment_failed',session))).statusCode,200);
  assert.equal(h.rows.get('user_fixture').tier,'free');
});

test('a renewal whose latest invoice is still a draft (or open) keeps Pro; an unpaid first invoice still does not grant it', async () => {
  const h=createHarness();const sub=h.seedSubscription('active');const handler=h.handler('stripe-webhook');
  const start=1796000000;const renewal=start+30*24*60*60;
  Object.assign(sub,{current_period_start:start,current_period_end:renewal});
  h.invoices.get('in_fixture').billing_reason='subscription_create';
  assert.equal((await handler(h.webhookEvent('invoice.paid',h.invoices.get('in_fixture')))).statusCode,200);
  assert.equal(h.rows.get('user_fixture').tier,'pro');
  // Renewal: Stripe advances the period and points latest_invoice at a new draft, charged about an hour later.
  Object.assign(sub,{current_period_start:renewal,current_period_end:renewal+30*24*60*60,latest_invoice:'in_renewal'});
  h.invoices.set('in_renewal',{id:'in_renewal',customer:'cus_fixture',subscription:sub.id,paid:false,status:'draft',billing_reason:'subscription_cycle'});
  assert.equal((await handler(h.webhookEvent('customer.subscription.updated',sub,'evt_renewal'))).statusCode,200);
  let row=h.rows.get('user_fixture');
  assert.deepEqual([row.tier,row.subscriptionStatus,row.periodStartsAt],['pro','active',new Date(renewal*1000).toISOString()]);
  // Finalized but not yet charged: still Pro.
  h.invoices.get('in_renewal').status='open';
  assert.equal((await handler(h.webhookEvent('customer.subscription.updated',sub,'evt_again'))).statusCode,200);
  assert.equal(h.rows.get('user_fixture').tier,'pro');
  // The charge fails: Stripe moves the subscription to past_due, which keeps the existing grace policy.
  sub.status='past_due';
  assert.equal((await handler(h.webhookEvent('invoice.payment_failed',h.invoices.get('in_renewal'),'evt_failed'))).statusCode,200);
  assert.deepEqual([h.rows.get('user_fixture').tier,h.rows.get('user_fixture').subscriptionStatus],['pro','past_due']);
  // A brand-new subscription whose first invoice is unpaid is not Pro, whether its reason is stated or not.
  for (const billing_reason of ['subscription_create',undefined,'manual']) {
    const fresh=createHarness();const s=fresh.seedSubscription('active');
    Object.assign(fresh.invoices.get('in_fixture'),{paid:false,status:'open',billing_reason});
    assert.equal((await fresh.handler('stripe-webhook')(fresh.webhookEvent('customer.subscription.created',s))).statusCode,200);
    assert.equal(fresh.rows.get('user_fixture').tier,'free',String(billing_reason));
  }
});

test('Pro: the webhook stores the Stripe period the allowance is counted in, keeps Pro until a period-end cancellation takes effect, then Free', async () => {
  const h=createHarness();const sub=h.seedSubscription('active');const handler=h.handler('stripe-webhook');
  const start=1796000000;const end=start+30*24*60*60;
  Object.assign(sub,{current_period_start:start,current_period_end:end,cancel_at_period_end:false});
  const session={id:'cs_pro',mode:'subscription',client_reference_id:'user_fixture',customer:'cus_fixture',subscription:sub.id,payment_status:'paid',status:'complete'};
  h.sessions.set(session.id,session);
  assert.equal((await handler(h.webhookEvent('checkout.session.completed',session))).statusCode,200);
  let row=h.rows.get('user_fixture');
  assert.deepEqual([row.tier,row.subscriptionStatus,row.periodStartsAt,row.periodEndsAt,row.cancelAtPeriodEnd],['pro','active',new Date(start*1000).toISOString(),new Date(end*1000).toISOString(),false]);
  // Renewal: invoice.paid moves the period on, so the allowance starts again.
  Object.assign(sub,{current_period_start:end,current_period_end:end+30*24*60*60});
  assert.equal((await handler(h.webhookEvent('invoice.paid',h.invoices.get('in_fixture'),'evt_renew'))).statusCode,200);
  row=h.rows.get('user_fixture');
  assert.equal(row.periodStartsAt,new Date(end*1000).toISOString());
  // Cancelled in the portal at period end: still Pro (and still the same period) until Stripe ends it.
  sub.cancel_at_period_end=true;
  assert.equal((await handler(h.webhookEvent('customer.subscription.updated',sub,'evt_cancel'))).statusCode,200);
  row=h.rows.get('user_fixture');
  assert.deepEqual([row.tier,row.subscriptionStatus,row.cancelAtPeriodEnd],['pro','active',true]);
  // The period ends: Stripe deletes the subscription and the account is Free.
  sub.status='canceled';
  assert.equal((await handler(h.webhookEvent('customer.subscription.deleted',sub,'evt_deleted'))).statusCode,200);
  row=h.rows.get('user_fixture');
  assert.deepEqual([row.tier,row.subscriptionStatus],['free','canceled']);
});

test('the webhook stores when a trial ends and when the plan renews, and clears the trial end afterwards', async () => {
  const h=createHarness();const sub=h.seedSubscription('trialing');const handler=h.handler('stripe-webhook');
  const trialEnd=1792800000;const renewal=trialEnd+30*24*60*60;
  Object.assign(sub,{trial_end:trialEnd,current_period_end:trialEnd,cancel_at_period_end:false});
  assert.equal((await handler(h.webhookEvent('customer.subscription.updated',sub))).statusCode,200);
  let row=h.rows.get('user_fixture');
  assert.equal(row.tier,'pro');
  assert.equal(row.subscriptionStatus,'trialing');
  assert.equal(row.trialEndsAt,new Date(trialEnd*1000).toISOString());
  assert.equal(row.periodEndsAt,new Date(trialEnd*1000).toISOString());
  assert.equal(row.cancelAtPeriodEnd,false);
  Object.assign(sub,{status:'active',current_period_end:renewal,cancel_at_period_end:true});
  assert.equal((await handler(h.webhookEvent('customer.subscription.updated',sub,'evt_second'))).statusCode,200);
  row=h.rows.get('user_fixture');
  assert.equal(row.trialEndsAt,undefined);
  assert.equal(row.periodEndsAt,new Date(renewal*1000).toISOString());
  assert.equal(row.cancelAtPeriodEnd,true);
});
