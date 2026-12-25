import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { loadState } from '../ai-proxy/credit-store';
import { formatRate } from '../ai-proxy/credits';
import { appDomain, BillingError, failure, json, loadBilling, userRow, withBillingLock } from './billing';
import type { FailureContext } from './billing';
import { readLocale, readPack } from './body';
import { customerFor } from './index';
import { credits, topUpConfig, topUpPrices } from './topup-config';

/**
 * POST /topup {pack} -> {checkoutUrl}. Starts a one-time Stripe Checkout for one pack of prepaid JARVIS AI credit.
 *
 * Nothing is credited here. The credit is created by the webhook from what Stripe reports as paid; the metadata
 * written below identifies the session as a JARVIS top-up and records the rate shown at the time, for audit only.
 */
export async function handler(event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyResultV2> {
  const claims = event.requestContext.authorizer?.jwt?.claims || {};
  const userId = typeof claims.sub === 'string' ? claims.sub : '';
  const username = typeof claims.username === 'string' ? claims.username : '';
  const context: FailureContext = { fn: 'topup', sub: userId };
  if (!userId || !username) return failure(new BillingError('missing_identity', 401), context);
  const pack = readPack(event.body, event.isBase64Encoded);
  if (pack === null) return failure(new BillingError('invalid_pack', 400), context);
  try {
    const config = await topUpConfig();
    if (!config.topUpPacksHkd.includes(pack)) throw new BillingError('invalid_pack', 400);
    const price = topUpPrices(config.topUpPacksHkd).get(pack)!;
    // No money is taken for a service that is switched off, or from an account that cannot use what it buys.
    if (config.globalPause) throw new BillingError('paused', 503);
    const [row, state] = await Promise.all([userRow(userId), loadState(credits(), userId)]);
    if (row.aiSuspended === true || state.disputes.length > 0) throw new BillingError('suspended', 403);
    const { stripe } = await loadBilling();
    const locale = readLocale(event.body, event.isBase64Encoded);
    return await withBillingLock(userId, async owner => {
      const customer = await customerFor(stripe, userId, username, owner);
      const identity = { project: 'jarvis', kind: 'topup', userId, pack: String(pack) };
      const session = await stripe.checkout.sessions.create({
        mode: 'payment', customer,
        line_items: [{ price, quantity: 1 }],
        client_reference_id: userId,
        invoice_creation: { enabled: true },
        metadata: { ...identity, rate: formatRate(config.hkdPerUsdE4) },
        // Copied by Stripe to the payment and its charge, so a refund or dispute can be traced to JARVIS by hand.
        payment_intent_data: { metadata: identity },
        success_url: `https://${appDomain}/${locale}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `https://${appDomain}/${locale}/payment/cancel`,
        automatic_tax: { enabled: false },
        // JARVIS sells directly, as for subscriptions; the installed SDK's types predate the parameter.
        ...({ managed_payments: { enabled: false } } as object),
        locale,
      });
      if (!session.url) throw new BillingError('billing_checkout_processing', 409);
      return json(200, { checkoutUrl: session.url });
    });
  } catch (error) { return failure(error, context); }
}
