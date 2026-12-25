// Shared billing boundaries live alongside the existing Stripe/AWS dependencies.
import { randomUUID } from 'node:crypto';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import Stripe from 'stripe';
import { userHash } from '../ai-proxy/log';

export type Tier = 'free' | 'pro' | 'team';
export type PaidTier = Exclude<Tier, 'free'>;
export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sm = new SecretsManagerClient({});
let cached: { stripe: Stripe; webhookSecret: string } | undefined;
export const appDomain = process.env.APP_DOMAIN || 'jarvis-automation.com';

export class BillingError extends Error {
  constructor(public readonly code: string, public readonly statusCode = 500) { super(code); }
}
export function json(statusCode: number, value: object) {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) };
}
/** Which function is answering, and the ids its failure line may carry. The user id is logged only as a hash. */
export interface FailureContext {
  fn: 'checkout' | 'topup' | 'portal' | 'webhook';
  sub?: string;
  stripeEventId?: string;
  stripeEventType?: string;
}
/** A value read off an unknown error, kept only when it is a plain identifier: a message or an email address cannot pass. */
const ident = (value: unknown) => (typeof value === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : undefined);
/**
 * Every non-2xx answer of the billing functions is made here and leaves one JSON line: the function, the status,
 * the code and ids only (a user hash, the error's name, Stripe's error type, code and request id, the Stripe
 * event). Never the error's message, which can hold an email address. From 500 up the same line is an EMF line,
 * so CloudWatch counts it as Jarvis/Billing BillingFailure for the env and for the function; "paused" is a
 * deliberate 503 and is not counted.
 */
export function failure(error: unknown, context: FailureContext) {
  const known = error instanceof BillingError;
  const statusCode = known ? error.statusCode : 500;
  const code = known ? error.code : 'billing_unavailable';
  const cause = (known ? null : error) as { name?: unknown; type?: unknown; code?: unknown; requestId?: unknown } | null;
  const fromStripe = typeof cause?.type === 'string' && cause.type.startsWith('Stripe');
  console.log(JSON.stringify({
    event: 'billing_failed', fn: context.fn, statusCode, code,
    userHash: context.sub ? userHash(context.sub) : undefined,
    errorName: ident(cause?.name),
    ...(fromStripe ? { stripeType: ident(cause?.type), stripeCode: ident(cause?.code), stripeRequestId: ident(cause?.requestId) } : {}),
    stripeEventId: context.stripeEventId, stripeEventType: context.stripeEventType,
    ...(statusCode >= 500 && code !== 'paused' ? {
      _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: 'Jarvis/Billing', Dimensions: [['Env'], ['Env', 'Function']], Metrics: [{ Name: 'BillingFailure', Unit: 'Count' }] }] },
      Env: process.env.ENV, Function: context.fn, BillingFailure: 1,
    } : {}),
  }));
  return json(statusCode, { error: code });
}
export function prices(): Record<PaidTier, string> {
  const sandbox = process.env.ENV === 'sandbox';
  const pro = process.env.STRIPE_PRO_PRICE_ID || (sandbox ? 'price_1TUsAuJCG4qg3rNcZVpOopcD' : '');
  const team = process.env.STRIPE_TEAM_PRICE_ID || (sandbox ? 'price_1TUsAwJCG4qg3rNcPY3YJiOB' : '');
  if (!pro.startsWith('price_') || !team.startsWith('price_') || pro === team) {
    throw new BillingError('billing_prices_not_configured', 503);
  }
  return { pro, team };
}
export async function loadBilling() {
  if (cached) return cached;
  const out = await sm.send(new GetSecretValueCommand({ SecretId: process.env.STRIPE_SECRET_NAME! }));
  const secret = JSON.parse(out.SecretString!);
  // The SDK's defaults (80 s a call, 2 retries) outlast the function, so a stalled call could only end in a
  // kill that leaves the lease held. 8 s and one retry end in an error the handler answers and logs.
  cached = { stripe: new Stripe(secret.apiKey, { apiVersion: '2025-02-24.acacia', timeout: 8_000, maxNetworkRetries: 1 }), webhookSecret: secret.webhookSecret };
  return cached;
}
export async function userRow(userId: string): Promise<Record<string, any>> {
  const out = await ddb.send(new GetCommand({ TableName: process.env.USER_META_TABLE!, Key: { userId }, ConsistentRead: true }));
  return out.Item || {};
}
export async function updateUser(userId: string, expression: string, values: Record<string, unknown>, owner: string) {
  await ddb.send(new UpdateCommand({
    TableName: process.env.USER_META_TABLE!, Key: { userId }, UpdateExpression: expression,
    ConditionExpression: 'billingLockOwner = :owner', ExpressionAttributeValues: { ...values, ':owner': owner },
  }));
}
// The lease exceeds the Lambda's timeout, so two live invocations cannot mutate
// the same account. A killed invocation leaves a short, recoverable lease.
export async function withBillingLock<T>(userId: string, work: (owner: string) => Promise<T>): Promise<T> {
  const owner = randomUUID();
  const now = Date.now();
  try {
    await ddb.send(new UpdateCommand({
      TableName: process.env.USER_META_TABLE!, Key: { userId },
      UpdateExpression: 'SET billingLockOwner = :owner, billingLockUntil = :until',
      ConditionExpression: 'attribute_not_exists(billingLockUntil) OR billingLockUntil < :now',
      ExpressionAttributeValues: { ':owner': owner, ':until': now + 120_000, ':now': now },
    }));
  } catch (error) {
    if ((error as Error).name === 'ConditionalCheckFailedException') throw new BillingError('billing_busy', 409);
    throw error;
  }
  try { return await work(owner); }
  finally {
    // A failed release must not hide the original result; the lease expires.
    try { await updateUser(userId, 'REMOVE billingLockOwner, billingLockUntil', {}, owner); }
    catch { console.warn('Billing lease release failed; awaiting expiry'); }
  }
}
export function objectId(value: string | { id: string } | null | undefined): string | null {
  return typeof value === 'string' ? value : value?.id || null;
}
export async function verifyCustomer(stripe: Stripe, customerId: string, userId: string) {
  const customer = await stripe.customers.retrieve(customerId);
  if (customer.deleted || customer.metadata.userId !== userId || customer.metadata.project !== 'jarvis') {
    throw new BillingError('billing_customer_mismatch');
  }
}
export function isLiveSubscriptionStatus(status: Stripe.Subscription.Status): boolean {
  return status !== 'canceled' && status !== 'incomplete_expired';
}
export async function subscriptionsFor(stripe: Stripe, customer: string) {
  const subscriptions: Stripe.Subscription[] = [];
  let after: string | undefined;
  do {
    const page = await stripe.subscriptions.list({ customer, status: 'all', limit: 100, ...(after ? { starting_after: after } : {}) });
    subscriptions.push(...page.data);
    after = page.has_more ? page.data.at(-1)?.id : undefined;
    if (page.has_more && !after) throw new BillingError('billing_subscription_page_invalid');
  } while (after);
  return subscriptions;
}
export async function portalSession(stripe: Stripe, customer: string, locale: 'en' | 'zh-HK' = 'en') {
  const configuration = process.env.STRIPE_PORTAL_CONFIGURATION_ID;
  if (!configuration && process.env.ENV !== 'sandbox') throw new BillingError('billing_portal_not_configured', 503);
  return stripe.billingPortal.sessions.create({ customer, locale, return_url: `https://${appDomain}/${locale}/`, ...(configuration ? { configuration } : {}) });
}
