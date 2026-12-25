#!/usr/bin/env bash
# Resume JARVIS sandbox after pause.
# Re-deploys all 5 CDK stacks, re-registers Stripe webhook, refreshes Secrets Manager.
# Idempotent -- safe to re-run.
#
# Usage: STRIPE_ACCOUNT_ID=acct_... STRIPE_PRO_PRICE_ID=... STRIPE_TEAM_PRICE_ID=... STRIPE_PORTAL_CONFIGURATION_ID=... ./resume.sh
#
# STRIPE_ACCOUNT_ID names the Stripe account the sandbox belongs to. The script acts through the Stripe CLI,
# which may be logged into another business's account: it compares the two before step 1 and stops, with
# nothing deployed or changed, when they differ. STRIPE_PROFILE picks the CLI profile (default: default).
#
# The three Stripe ids must be exported: the Payment stack refuses to synthesise without them, so step 1
# stops here instead of deploying empty ids over the live ones. Nothing after step 1 runs when it fails.
set -euo pipefail

PROFILE=jarvis-deploy
REGION=ap-southeast-1
STRIPE_PROFILE="${STRIPE_PROFILE:-default}"

echo "=========================================="
echo "JARVIS AWS sandbox -- RESUME"
echo "=========================================="
echo ""

cd "$(dirname "$0")/.."

# One value of the chosen profile's section of `stripe config --list`.
stripe_setting() {
  stripe config --list 2>&1 | awk -v section="[$STRIPE_PROFILE]" -v key="$1" '$0 == section {flag=1; next} /^\[/ {flag=0} flag && $1 == key {print $3; exit}' | tr -d "'"
}

echo "[0/6] Check the Stripe account..."
CLI_ACCOUNT=$(stripe_setting account_id)
echo "  Stripe CLI profile '$STRIPE_PROFILE' is logged into: ${CLI_ACCOUNT:-<unknown>}"
if [ -z "${STRIPE_ACCOUNT_ID:-}" ] || [ "$CLI_ACCOUNT" != "$STRIPE_ACCOUNT_ID" ]; then
  echo "  STOP: STRIPE_ACCOUNT_ID must be set to the sandbox's Stripe account and match the account above." >&2
  echo "  Nothing was deployed or changed." >&2
  exit 1
fi

echo ""
echo "[1/6] Deploy all CDK stacks..."
CDK_DEFAULT_ACCOUNT=759626151650 CDK_DEFAULT_REGION=$REGION \
  npx cdk deploy --all --profile $PROFILE --context env=sandbox --require-approval never

echo ""
echo "[2/6] Read CDK outputs..."
WEBHOOK_URL=$(aws cloudformation describe-stacks \
  --stack-name Jarvis-sandbox-Payment \
  --profile $PROFILE --region $REGION \
  --query 'Stacks[0].Outputs[?OutputKey==`StripeWebhookUrl`].OutputValue' --output text)
CHECKOUT_URL=$(aws cloudformation describe-stacks \
  --stack-name Jarvis-sandbox-Payment \
  --profile $PROFILE --region $REGION \
  --query 'Stacks[0].Outputs[?OutputKey==`CheckoutUrl`].OutputValue' --output text)
echo "  Webhook:  $WEBHOOK_URL"
echo "  Checkout: $CHECKOUT_URL"

echo ""
echo "[3/6] Register Stripe webhook (replacing only the endpoint at the URL above)..."
# Only an endpoint at this exact URL is this environment's. Other endpoints in the account, such as the dev
# environment's, are left alone.
EXISTING=$(stripe webhook_endpoints list --limit 100 --project-name "$STRIPE_PROFILE" | WEBHOOK_URL="$WEBHOOK_URL" python3 -c "
import os, sys, json
for w in json.load(sys.stdin).get('data', []):
    if w.get('url') == os.environ['WEBHOOK_URL']:
        print(w['id'])
")
for w in $EXISTING; do
  stripe webhook_endpoints delete "$w" --confirm --project-name "$STRIPE_PROFILE" >/dev/null
done

# Every event lambda/stripe-webhook handles (README, "付款設定與 sandbox 驗證" and "增值額度").
WEBHOOK=$(stripe webhook_endpoints create \
  --project-name "$STRIPE_PROFILE" \
  --url="$WEBHOOK_URL" \
  --description="JARVIS sandbox" \
  -d "enabled_events[]=checkout.session.completed" \
  -d "enabled_events[]=checkout.session.async_payment_succeeded" \
  -d "enabled_events[]=checkout.session.async_payment_failed" \
  -d "enabled_events[]=customer.subscription.created" \
  -d "enabled_events[]=customer.subscription.updated" \
  -d "enabled_events[]=customer.subscription.deleted" \
  -d "enabled_events[]=customer.subscription.paused" \
  -d "enabled_events[]=customer.subscription.resumed" \
  -d "enabled_events[]=invoice.paid" \
  -d "enabled_events[]=invoice.payment_failed" \
  -d "enabled_events[]=refund.created" \
  -d "enabled_events[]=refund.updated" \
  -d "enabled_events[]=refund.failed" \
  -d "enabled_events[]=charge.dispute.created" \
  -d "enabled_events[]=charge.dispute.closed")
WHSEC=$(echo "$WEBHOOK" | python3 -c "import sys,json;print(json.load(sys.stdin)['secret'])")
WID=$(echo "$WEBHOOK" | python3 -c "import sys,json;print(json.load(sys.stdin)['id'])")
echo "  Webhook ID: $WID"

echo ""
echo "[4/6] Read Stripe API key..."
API_KEY=$(stripe_setting test_mode_api_key)
if [ -z "$API_KEY" ]; then
  echo "  STOP: the Stripe CLI profile '$STRIPE_PROFILE' has no test mode API key." >&2
  exit 1
fi

echo ""
echo "[5/6] Update Secrets Manager..."
# The key and the signing secret travel in a file only this user can read, never on a command line (which
# other processes on the machine can see) and never to the terminal. The file is removed whatever happens next.
SECRET_FILE=$(umask 077 && mktemp "${TMPDIR:-/tmp}/jarvis-resume-secret.XXXXXX")
trap 'rm -f "$SECRET_FILE"' EXIT
WHSEC="$WHSEC" API_KEY="$API_KEY" WID="$WID" node -e '
  console.log(JSON.stringify({
    webhookSecret: process.env.WHSEC, apiKey: process.env.API_KEY, webhookEndpointId: process.env.WID,
    priceProMonthlyHkd: "price_1TUsAuJCG4qg3rNcZVpOopcD", priceTeamMonthlyHkd: "price_1TUsAwJCG4qg3rNcPY3YJiOB",
  }));
' > "$SECRET_FILE"
aws secretsmanager update-secret \
  --secret-id jarvis/sandbox/stripe \
  --secret-string "file://$SECRET_FILE" \
  --profile $PROFILE --region $REGION --query VersionId --output text
rm -f "$SECRET_FILE"

echo ""
echo "[6/6] Force Lambda cold start..."
TS=$(date +%s)
# update-function-configuration replaces the whole environment, so the variables the deploy just set (Stripe
# ids, trial days, table names) are read back and sent again with only SECRET_VERSION changed.
force_cold_start() {
  local current merged
  current=$(aws lambda get-function-configuration \
    --function-name "$1" \
    --profile $PROFILE --region $REGION --query 'Environment.Variables' --output json)
  merged=$(CURRENT="$current" SECRET_VERSION="$TS" node -e '
    const variables = JSON.parse(process.env.CURRENT);
    if (variables === null || typeof variables !== "object" || Array.isArray(variables)) throw new Error("the function has no readable environment");
    console.log(JSON.stringify({ Variables: { ...variables, SECRET_VERSION: process.env.SECRET_VERSION } }));
  ')
  aws lambda update-function-configuration \
    --function-name "$1" \
    --environment "$merged" \
    --profile $PROFILE --region $REGION --query LastModified --output text >/dev/null
}
# All four functions keep the secret for the life of their container.
force_cold_start jarvis-sandbox-stripe-webhook
force_cold_start jarvis-sandbox-stripe-checkout
force_cold_start jarvis-sandbox-stripe-topup
force_cold_start jarvis-sandbox-stripe-portal

bash "$(dirname "$0")/sync-cdk-outputs.sh" sandbox

echo ""
echo "=========================================="
echo "RESUMED. Verify with:"
echo "  curl -X POST $CHECKOUT_URL -H 'Content-Type: application/json' \\"
echo "    -d '{\"tier\":\"pro\",\"user_id\":\"resume-test\",\"email\":\"hillmanchan709@gmail.com\"}'"
echo ""
echo "Don't forget: re-confirm SNS email subscription if you receive one."
echo "=========================================="
