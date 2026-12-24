import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwv2Integ from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cw from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sm from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { Construct } from 'constructs';
import * as path from 'path';
import type { AiTables } from './data-stack';
import { AI_PROXY_NAMESPACE, BILLING_NAMESPACE, logMetric } from './metric-names';
import type { BillingEmbeddedMetric, LogMetric } from './metric-names';

export interface PaymentStackProps extends cdk.StackProps {
  envName: string;
  userMetaTable: ddb.ITable;
  userPool: cognito.IUserPool;
  userPoolClient: cognito.IUserPoolClient;
  aiTables: AiTables;
  /** True only where the AI proxy runs: /me then gives a signed-in user with no grant their one automatic trial. */
  aiAutoTrial?: boolean;
  /** The website's waitlist table: when set, /me gives an automatic trial only to an account on it (lambda/ai-proxy/waitlist.ts). */
  waitlistTableName?: string;
  /** Where the top-up alarms are sent. Without it the alarms exist but email nobody. */
  billingAlertEmail?: string;
}

export class PaymentStack extends cdk.Stack {
  public readonly webhookUrl: string;

  constructor(scope: Construct, id: string, props: PaymentStackProps) {
    super(scope, id, props);

    const stripeSecrets = new sm.Secret(this, 'StripeSecrets', {
      secretName: `jarvis/${props.envName}/stripe`,
      description: 'Stripe webhook signing secret + restricted API key',
      // DO NOT EDIT generateSecretString, in any env (audit id DATA-08). The real Stripe key and signing secret are
      // written into this secret by hand after the first deploy. Any change to this block makes CloudFormation
      // generate the secret value again, which overwrites them with the placeholder below and stops checkout, the
      // portal and the webhook. lambda/stripe-webhook/monitoring-infrastructure.test.ts pins the block.
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          webhookSecret: 'PLACEHOLDER_whsec_xxx',
          apiKey: 'PLACEHOLDER_sk_test_xxx',
        }),
        generateStringKey: 'placeholder',
      },
      // The prod secret holds the live key: it stays when the stack is deleted or CloudFormation replaces the resource.
      removalPolicy: props.envName === 'prod' ? cdk.RemovalPolicy.RETAIN : undefined,
    });

    // Supply the independent Stripe account's real price IDs at synth time.
    // Only ENV=sandbox permits the legacy test-price fallback in the handlers.
    // Every synth builds this stack, and a deploy writes exactly what was given here: a missing id would replace
    // the live value with an empty one (checkout and the portal then refuse outside sandbox). So a missing id
    // stops the synth, unless the caller states that this environment has no Stripe ids yet.
    const stripeIds = ([
      ['stripeProPriceId', 'STRIPE_PRO_PRICE_ID', 'price_'],
      ['stripeTeamPriceId', 'STRIPE_TEAM_PRICE_ID', 'price_'],
      ['stripePortalConfigurationId', 'STRIPE_PORTAL_CONFIGURATION_ID', 'bpc_'],
    ] as const).map(([context, variable, prefix]) => ({
      context, variable, prefix, value: String(this.node.tryGetContext(context) || process.env[variable] || '').trim(),
    }));
    // A value copied from a failed lookup ("None", "null", an error line) must not be deployed as an id either.
    const malformed = stripeIds.filter(id => id.value !== '' && !new RegExp(`^${id.prefix}[A-Za-z0-9_]+$`).test(id.value));
    if (malformed.length > 0) {
      throw new Error(
        `Jarvis-${props.envName}-Payment: not a Stripe id: `
        + `${malformed.map(id => `${id.context} (or ${id.variable}) must start with ${id.prefix}, got "${id.value}"`).join('; ')}.`,
      );
    }
    const missing = stripeIds.filter(id => id.value === '');
    const allowMissing = String(this.node.tryGetContext('allowMissingStripeIds')) === 'true';
    if (missing.length > 0 && !allowMissing) {
      throw new Error(
        `Jarvis-${props.envName}-Payment cannot be synthesised without its Stripe ids. `
        + `Missing: ${missing.map(id => `${id.context} (or ${id.variable})`).join(', ')}. `
        + 'Deploying without them would blank the ids on the live checkout, webhook and portal functions. '
        + `Pass each as --context <name>=<value> or export the environment variable, using the values this env already runs with. `
        + 'Only for a new environment that has no Stripe ids yet: --context allowMissingStripeIds=true.',
      );
    }
    const [proPrice, teamPrice, portal] = stripeIds.map(id => id.value);
    const priceEnvironment = { STRIPE_PRO_PRICE_ID: proPrice, STRIPE_TEAM_PRICE_ID: teamPrice };

    const portalConfiguration = portal;

    // The Stripe Price of each one-time top-up pack, as "<HK$>=<price id>" pairs: "50=price_a,100=price_b,200=price_c".
    // Unlike the ids above, a missing value does not stop the synth: POST /topup then answers 503
    // topup_prices_not_configured and sells nothing, and the webhook answers non-2xx to a paid top-up so that
    // Stripe keeps re-sending it until the ids are deployed. A value that is present but malformed does stop it.
    const topUpPriceIds = String(this.node.tryGetContext('stripeTopUpPriceIds') || process.env.STRIPE_TOPUP_PRICE_IDS || '').trim();
    if (topUpPriceIds !== '' && !/^[1-9]\d{0,5}=price_[A-Za-z0-9_]+(,[1-9]\d{0,5}=price_[A-Za-z0-9_]+)*$/.test(topUpPriceIds)) {
      throw new Error(
        `Jarvis-${props.envName}-Payment: stripeTopUpPriceIds (or STRIPE_TOPUP_PRICE_IDS) must look like `
        + `"50=price_a,100=price_b,200=price_c", got "${topUpPriceIds}".`,
      );
    }

    // Exactly the calls a function makes on a table, on the table ARN only (never /index/*), with the data key
    // permissions those calls need: a plain statement carries none.
    const KEY_READ = ['kms:Decrypt', 'kms:DescribeKey'];
    const KEY_WRITE = [...KEY_READ, 'kms:Encrypt', 'kms:GenerateDataKey*', 'kms:ReEncrypt*'];
    const WRITES = ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'];
    const allow = (fn: lambda.IFunction, table: ddb.ITable, ...actions: string[]) => {
      iam.Grant.addToPrincipal({ grantee: fn, actions, resourceArns: [table.tableArn] });
      table.encryptionKey?.grant(fn, ...(actions.some(action => WRITES.includes(action)) ? KEY_WRITE : KEY_READ));
    };
    const { credits, config: aiConfigTable, usage, period } = props.aiTables;
    // The only calls any function makes on the user table (audit id IAM-06): one row read (userRow in
    // lambda/stripe-checkout/billing.ts, and /me) and one row changed (the billing lock, updateUser, lastSeenAt,
    // the access request). Nothing queries the byStripeCustomer index, scans, puts or deletes.
    const USER_ROW = ['dynamodb:GetItem', 'dynamodb:UpdateItem'];

    // Free trial length in days for first-time subscribers (Stripe allows 1-730).
    // Changing it is a redeploy of this stack; no app release is needed.
    const trialDays = String(this.node.tryGetContext('trialDays') ?? process.env.TRIAL_DAYS ?? '28').trim();
    if (!/^\d+$/.test(trialDays) || Number(trialDays) < 1 || Number(trialDays) > 730) {
      throw new Error(`trialDays must be a whole number from 1 to 730, got "${trialDays}"`);
    }

    // Logs are kept 30 days, as the privacy policy promises. Every function of this stack sets logRetention and not
    // a logs.LogGroup: the functions have run in production, so their log groups exist, and declaring a group of
    // the same name fails the deployment with "already exists". logRetention is a custom resource that sets the
    // retention on the existing group, and creates the group where it is missing.
    const logRetention = logs.RetentionDays.ONE_MONTH;
    // The four functions that call Stripe: a slow Stripe answer must not end the invocation half way through a
    // change. 25 seconds stays below API Gateway's 30 second limit and far below the 120 second billing lock.
    const stripeTimeout = cdk.Duration.seconds(25);

    const webhookFn = new nodejs.NodejsFunction(this, 'StripeWebhookFn', {
      functionName: `jarvis-${props.envName}-stripe-webhook`,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(__dirname, '../lambda/stripe-webhook/index.ts'),
      handler: 'handler',
      timeout: stripeTimeout,
      memorySize: 256,
      logRetention,
      environment: {
        STRIPE_SECRET_NAME: stripeSecrets.secretName,
        USER_META_TABLE: props.userMetaTable.tableName,
        ENV: props.envName,
        ...priceEnvironment,
        STRIPE_TOPUP_PRICE_IDS: topUpPriceIds,
        AI_CONFIG_TABLE: aiConfigTable.tableName,
        AI_CREDITS_TABLE: credits.tableName,
      },
      bundling: { minify: true, sourceMap: true },
    });
    stripeSecrets.grantRead(webhookFn);
    allow(webhookFn, props.userMetaTable, ...USER_ROW);
    // Top-up events (lambda/stripe-webhook/topup-events.ts): the rate and packs are read from the config row; a
    // purchase, refund or dispute is one transaction on the ledger. ConditionCheckItem is the "no lot yet" check
    // made when a refund arrives before its purchase.
    allow(webhookFn, aiConfigTable, 'dynamodb:GetItem');
    allow(webhookFn, credits, 'dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:ConditionCheckItem');

    const checkoutFn = new nodejs.NodejsFunction(this, 'StripeCheckoutFn', {
      functionName: `jarvis-${props.envName}-stripe-checkout`,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(__dirname, '../lambda/stripe-checkout/index.ts'),
      handler: 'handler',
      timeout: stripeTimeout,
      memorySize: 256,
      logRetention,
      environment: {
        STRIPE_SECRET_NAME: stripeSecrets.secretName,
        USER_META_TABLE: props.userMetaTable.tableName,
        ENV: props.envName,
        ...priceEnvironment,
        APP_DOMAIN: 'jarvis-automation.com',
        STRIPE_PORTAL_CONFIGURATION_ID: portalConfiguration,
        USER_POOL_ID: props.userPool.userPoolId,
        TRIAL_DAYS: trialDays,
      },
      bundling: { minify: true, sourceMap: true },
    });
    stripeSecrets.grantRead(checkoutFn);
    allow(checkoutFn, props.userMetaTable, ...USER_ROW);

    // POST /topup: a one-time Checkout session for one pack. It creates no credit; only the webhook does.
    const topUpFn = new nodejs.NodejsFunction(this, 'StripeTopUpFn', {
      functionName: `jarvis-${props.envName}-stripe-topup`,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(__dirname, '../lambda/stripe-checkout/topup.ts'),
      handler: 'handler',
      timeout: stripeTimeout,
      memorySize: 256,
      logRetention,
      environment: {
        STRIPE_SECRET_NAME: stripeSecrets.secretName,
        USER_META_TABLE: props.userMetaTable.tableName,
        ENV: props.envName,
        APP_DOMAIN: 'jarvis-automation.com',
        USER_POOL_ID: props.userPool.userPoolId,
        STRIPE_TOPUP_PRICE_IDS: topUpPriceIds,
        AI_CONFIG_TABLE: aiConfigTable.tableName,
        AI_CREDITS_TABLE: credits.tableName,
      },
      bundling: { minify: true, sourceMap: true },
    });
    stripeSecrets.grantRead(topUpFn);
    // The Stripe customer id and the billing lock live on the user's row, as for /checkout.
    allow(topUpFn, props.userMetaTable, ...USER_ROW);
    allow(topUpFn, aiConfigTable, 'dynamodb:GetItem');
    // Read only: an open dispute refuses a new purchase.
    allow(topUpFn, credits, 'dynamodb:Query');

    const portalFn = new nodejs.NodejsFunction(this, 'StripePortalFn', {
      functionName: `jarvis-${props.envName}-stripe-portal`,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(__dirname, '../lambda/stripe-portal/index.ts'),
      handler: 'handler',
      timeout: stripeTimeout,
      memorySize: 256,
      logRetention,
      environment: {
        STRIPE_SECRET_NAME: stripeSecrets.secretName,
        USER_META_TABLE: props.userMetaTable.tableName,
        ENV: props.envName,
        APP_DOMAIN: 'jarvis-automation.com',
        STRIPE_PORTAL_CONFIGURATION_ID: portalConfiguration,
      },
      bundling: { minify: true, sourceMap: true },
    });
    stripeSecrets.grantRead(portalFn);
    // The portal only reads the user's Stripe customer id.
    allow(portalFn, props.userMetaTable, 'dynamodb:GetItem');

    // Only these four functions may read the Stripe key and signing secret.
    // Anyone else, administrators included, must first change this policy,
    // and CloudTrail records that change.
    const readLock = stripeSecrets.addToResourcePolicy(new iam.PolicyStatement({
      effect: iam.Effect.DENY,
      principals: [new iam.AnyPrincipal()],
      actions: ['secretsmanager:GetSecretValue'],
      resources: ['*'],
      conditions: { ArnNotEquals: { 'aws:PrincipalArn': [webhookFn, checkoutFn, portalFn, topUpFn].map(fn => fn.role!.roleArn) } },
    }));
    // Secrets Manager refuses any later policy that would open the secret to other accounts.
    ((readLock.policyDependable as sm.ResourcePolicy).node.defaultChild as sm.CfnResourcePolicy).blockPublicPolicy = true;

    const meFn = new nodejs.NodejsFunction(this, 'MeFn', {
      functionName: `jarvis-${props.envName}-me`,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(__dirname, '../lambda/me/index.ts'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(5),
      memorySize: 256,
      logRetention,
      environment: {
        USER_META_TABLE: props.userMetaTable.tableName,
        USER_POOL_ID: props.userPool.userPoolId,
        TRIAL_DAYS: trialDays,
        AI_GRANTS_TABLE: props.aiTables.grants.tableName,
        AI_PERIOD_TABLE: props.aiTables.period.tableName,
        AI_CONFIG_TABLE: props.aiTables.config.tableName,
        AI_CREDITS_TABLE: credits.tableName,
      },
      bundling: { minify: true, sourceMap: true },
    });
    // Write as well as read: every /me call records lastSeenAt on the user's row.
    allow(meFn, props.userMetaTable, ...USER_ROW);
    // The user's grants, read the way the proxy reads them.
    allow(meFn, props.aiTables.grants, 'dynamodb:Query');
    if (props.aiAutoTrial) {
      meFn.addEnvironment('AI_AUTO_TRIAL', 'on');
      // The one write is the conditional put of the trial row; the read grant above carries no encrypt permission.
      props.aiTables.grants.grant(meFn, 'dynamodb:PutItem');
      // The day's counter of automatic trials: UpdateItem on its reserved partition only, never on a user's grant.
      meFn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['dynamodb:UpdateItem'],
        resources: [props.aiTables.grants.tableArn],
        conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['#auto-trial-day'] } },
      }));
      props.aiTables.grants.encryptionKey?.grant(meFn, 'kms:Encrypt', 'kms:GenerateDataKey*');
      if (props.waitlistTableName) {
        // One GetItem on the website's waitlist table (AWS owned key: no KMS grant). AdminGetUser is granted below.
        meFn.addEnvironment('WAITLIST_TABLE', props.waitlistTableName);
        meFn.addToRolePolicy(new iam.PolicyStatement({
          actions: ['dynamodb:GetItem'],
          resources: [`arn:aws:dynamodb:${this.region}:${this.account}:table/${props.waitlistTableName}`],
        }));
      }
    }
    // One row of each: this period's usage counter, and the settings.
    allow(meFn, period, 'dynamodb:GetItem');
    allow(meFn, aiConfigTable, 'dynamodb:GetItem');
    // The user's lots, debt and notices, for display. /me never writes the ledger.
    allow(meFn, credits, 'dynamodb:Query');

    // GET /usage and GET /billing/history: the caller's own request log and credit ledger, read-only.
    const historyFn = new nodejs.NodejsFunction(this, 'AiHistoryFn', {
      functionName: `jarvis-${props.envName}-ai-history`,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(__dirname, '../lambda/me/history.ts'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(5),
      memorySize: 256,
      logRetention,
      environment: {
        AI_USAGE_TABLE: usage.tableName,
        AI_CREDITS_TABLE: credits.tableName,
        AI_PERIOD_TABLE: period.tableName,
        AI_CONFIG_TABLE: aiConfigTable.tableName,
      },
      bundling: { minify: true, sourceMap: true },
    });
    allow(historyFn, usage, 'dynamodb:Query');
    allow(historyFn, credits, 'dynamodb:Query');
    // The HK$ rate of each period a usage row belongs to, and the rate in the settings for a period that has none.
    allow(historyFn, period, 'dynamodb:GetItem');
    allow(historyFn, aiConfigTable, 'dynamodb:GetItem');

    // The scheduled work on the ledger (lambda/ai-proxy/maintenance.ts). It lives here and not with the proxy
    // because credit can be bought, and so can expire, in every environment this stack is deployed to.
    const maintenanceFn = new nodejs.NodejsFunction(this, 'CreditMaintenanceFn', {
      functionName: `jarvis-${props.envName}-ai-credit-maintenance`,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(__dirname, '../lambda/ai-proxy/maintenance.ts'),
      handler: 'handler',
      timeout: cdk.Duration.minutes(5),
      memorySize: 256,
      logRetention,
      environment: {
        AI_CREDITS_TABLE: credits.tableName,
        AI_USAGE_TABLE: usage.tableName,
        AI_PERIOD_TABLE: period.tableName,
        AI_CONFIG_TABLE: aiConfigTable.tableName,
        ENV: props.envName,
      },
      bundling: { minify: true, sourceMap: true },
    });
    allow(maintenanceFn, credits, 'dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:DeleteItem');
    // The one index read in the ledger: which lots have expired and which holds are stale.
    iam.Grant.addToPrincipal({ grantee: maintenanceFn, actions: ['dynamodb:Query'], resourceArns: [`${credits.tableArn}/index/due-index`] });
    // A hold whose request never settled is charged an estimate: one usage row and the period counters, as the proxy writes them.
    allow(maintenanceFn, usage, 'dynamodb:PutItem');
    allow(maintenanceFn, period, 'dynamodb:UpdateItem');
    allow(maintenanceFn, aiConfigTable, 'dynamodb:GetItem');
    // A hold is stale after 15 minutes, so it is resolved at most 30 minutes after its request began.
    new events.Rule(this, 'CreditSweepSchedule', {
      ruleName: `jarvis-${props.envName}-ai-credit-sweep`,
      schedule: events.Schedule.rate(cdk.Duration.minutes(15)),
      targets: [new targets.LambdaFunction(maintenanceFn, { event: events.RuleTargetInput.fromObject({ job: 'sweep' }), retryAttempts: 2 })],
    });
    // 00:10 Hong Kong time. Expired credit already counts as nothing from its expiry time on, wherever it is
    // read; this run only writes that down (the ledger line and the notice).
    new events.Rule(this, 'CreditExpirySchedule', {
      ruleName: `jarvis-${props.envName}-ai-credit-expiry`,
      schedule: events.Schedule.cron({ minute: '10', hour: '16' }),
      targets: [new targets.LambdaFunction(maintenanceFn, { event: events.RuleTargetInput.fromObject({ job: 'expiry' }), retryAttempts: 2 })],
    });

    const creditAlerts = new sns.Topic(this, 'CreditAlertTopic', {
      topicName: `jarvis-${props.envName}-credit-alerts`,
      displayName: `JARVIS ${props.envName} credit alerts`,
    });
    if (props.billingAlertEmail) creditAlerts.addSubscription(new snsSubs.EmailSubscription(props.billingAlertEmail));
    // Every function that touches the ledger writes this metric when something needs the founder: a dispute, a
    // debt, a payment that matches no pack, a hold charged by estimate (lambda/ai-proxy/log.ts, kinds in credits.ts).
    new cw.Alarm(this, 'CreditFlagAlarm', {
      alarmName: `jarvis-${props.envName}-credit-flag`,
      alarmDescription: 'A top-up credit event needs a person to look: see the #flag rows of the ai-credits table.',
      metric: new cw.Metric({
        namespace: 'Jarvis/Credits',
        metricName: 'CreditFlag',
        dimensionsMap: { Env: props.envName },
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new cwActions.SnsAction(creditAlerts));
    new cw.Alarm(this, 'CreditMaintenanceErrorsAlarm', {
      alarmName: `jarvis-${props.envName}-credit-maintenance-errors`,
      alarmDescription: 'The credit expiry or stale-hold job failed or left work undone.',
      metric: maintenanceFn.metricErrors({ statistic: 'Sum', period: cdk.Duration.minutes(15) }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new cwActions.SnsAction(creditAlerts));

    const accessRequestFn = new nodejs.NodejsFunction(this, 'AiAccessRequestFn', {
      functionName: `jarvis-${props.envName}-ai-access-request`,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(__dirname, '../lambda/me/access-request.ts'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(5),
      memorySize: 256,
      logRetention,
      environment: {
        USER_META_TABLE: props.userMetaTable.tableName,
        ENV_NAME: props.envName,
        USER_POOL_ID: props.userPool.userPoolId,
        ACCESS_ALERT_TOPIC_ARN: creditAlerts.topicArn,
        AI_GRANTS_TABLE: props.aiTables.grants.tableName,
      },
      bundling: { minify: true, sourceMap: true },
    });
    allow(accessRequestFn, props.userMetaTable, ...USER_ROW);
    // A new request emails the founder (with the requester's email address) through this env's credit-alerts topic.
    accessRequestFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['sns:Publish'], resources: [creditAlerts.topicArn] }));
    // A user who already has an active grant is not announced again: one Query of the user's grants, nothing else.
    props.aiTables.grants.grant(accessRequestFn, 'dynamodb:Query');
    props.aiTables.grants.encryptionKey?.grant(accessRequestFn, 'kms:Decrypt');
    // An alert that could not be sent (failed or too slow) is counted from its log line (EMF), so it is not lost silently.
    new cw.Alarm(this, 'AccessRequestAlertFailedAlarm', {
      alarmName: `jarvis-${props.envName}-access-request-alert-failed`,
      alarmDescription: 'An access request was recorded but its email to the founder failed: run grant.ts pending.',
      metric: new cw.Metric({
        namespace: 'Jarvis/AccessRequests',
        metricName: 'AlertFailed',
        dimensionsMap: { Env: props.envName },
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new cwActions.SnsAction(creditAlerts));

    // These look up the signed-in user's email; the access token does not carry it.
    const adminGetUser = new iam.PolicyStatement({
      actions: ['cognito-idp:AdminGetUser'],
      resources: [props.userPool.userPoolArn],
    });
    meFn.addToRolePolicy(adminGetUser);
    checkoutFn.addToRolePolicy(adminGetUser);
    topUpFn.addToRolePolicy(adminGetUser);
    accessRequestFn.addToRolePolicy(adminGetUser);

    const authorizer = new HttpJwtAuthorizer(
      'CognitoAuthorizer',
      `https://cognito-idp.${this.region}.amazonaws.com/${props.userPool.userPoolId}`,
      {
        jwtAudience: [props.userPoolClient.userPoolClientId],
        identitySource: ['$request.header.Authorization'],
      },
    );
    // Cognito access tokens carry a scope claim and ID tokens do not, so
    // requiring `openid` stops an ID token being used as an access token.
    const authorised = { authorizer, authorizationScopes: ['openid'] };

    const httpApi = new apigwv2.HttpApi(this, 'PaymentApi', {
      apiName: `jarvis-${props.envName}-payments`,
      description: 'JARVIS control-plane API (payments, account)',
      corsPreflight: undefined,
    });
    const webhookRoutes = httpApi.addRoutes({
      path: '/stripe/webhook',
      methods: [apigwv2.HttpMethod.POST],
      integration: new apigwv2Integ.HttpLambdaIntegration('WebhookIntegration', webhookFn),
    });
    const checkoutRoutes = httpApi.addRoutes({
      path: '/checkout',
      methods: [apigwv2.HttpMethod.POST],
      integration: new apigwv2Integ.HttpLambdaIntegration('CheckoutIntegration', checkoutFn),
      ...authorised,
    });
    const portalRoutes = httpApi.addRoutes({
      path: '/portal',
      methods: [apigwv2.HttpMethod.POST],
      integration: new apigwv2Integ.HttpLambdaIntegration('PortalIntegration', portalFn),
      ...authorised,
    });
    const meRoutes = httpApi.addRoutes({
      path: '/me',
      methods: [apigwv2.HttpMethod.GET],
      integration: new apigwv2Integ.HttpLambdaIntegration('MeIntegration', meFn),
      ...authorised,
    });
    const topUpRoutes = httpApi.addRoutes({
      path: '/topup',
      methods: [apigwv2.HttpMethod.POST],
      integration: new apigwv2Integ.HttpLambdaIntegration('TopUpIntegration', topUpFn),
      ...authorised,
    });
    const historyIntegration = new apigwv2Integ.HttpLambdaIntegration('AiHistoryIntegration', historyFn);
    const historyRoutes = ['/usage', '/billing/history'].flatMap(historyPath =>
      httpApi.addRoutes({ path: historyPath, methods: [apigwv2.HttpMethod.GET], integration: historyIntegration, ...authorised }));
    const accessRequestRoutes = httpApi.addRoutes({
      path: '/me/ai-access-request',
      methods: [apigwv2.HttpMethod.POST],
      integration: new apigwv2Integ.HttpLambdaIntegration('AiAccessRequestIntegration', accessRequestFn),
      ...authorised,
    });

    // Every route but the Stripe webhook requires a Cognito access token (JWT authorizer above); the Lambdas take
    // the user id from the verified `sub` claim.
    // Throttling stays as a second line: API Gateway throttles per stage and
    // route, so it caps cost, not any one caller.
    const defaultStage = httpApi.defaultStage!.node.defaultChild as apigwv2.CfnStage;
    // RouteSettings uses plain route-key strings, so CloudFormation cannot infer
    // these dependencies. API Gateway rejects stage updates until every named
    // route exists; ordering also keeps routes present during stage rollback.
    for (const route of [...webhookRoutes, ...checkoutRoutes, ...portalRoutes, ...meRoutes, ...topUpRoutes, ...historyRoutes, ...accessRequestRoutes]) {
      defaultStage.addDependency(route.node.defaultChild as apigwv2.CfnRoute);
    }
    // What a route with no entry below gets: today only GET /v1/registry, which the Registry stack adds to this API.
    defaultStage.defaultRouteSettings = {
      throttlingRateLimit: 10,
      throttlingBurstLimit: 20,
    };
    // A route's bucket is shared by all its callers, so each route has its own, large enough that one caller cannot
    // empty it and lock everyone else out (audit id shared-route-throttle-lockout).
    const read = { ThrottlingRateLimit: 50, ThrottlingBurstLimit: 100 };
    const toStripe = { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 };
    // routeSettings is untyped JSON passed to CloudFormation verbatim, so its keys must be PascalCase.
    defaultStage.routeSettings = {
      'GET /me': read,
      'GET /usage': read,
      'GET /billing/history': read,
      // Each of these calls Stripe.
      'POST /checkout': toStripe,
      'POST /portal': toStripe,
      'POST /topup': toStripe,
      // Its own bucket: Stripe's events are never refused because app users emptied another route's.
      'POST /stripe/webhook': read,
      // Unchanged: neither a read nor a call to Stripe, and a user asks for access at most once a day.
      'POST /me/ai-access-request': {
        ThrottlingRateLimit: 2,
        ThrottlingBurstLimit: 5,
      },
    };

    // The access log says which route was called, what it answered and how long it took, and nothing that
    // identifies a person: no source IP, no user agent, no authorizer claim. Every value is quoted because a
    // variable with no value prints as "-", and the line must stay valid JSON for the metric filter below.
    const accessLogs = new logs.LogGroup(this, 'PaymentApiAccessLogs', {
      logGroupName: `/aws/vendedlogs/apigateway/jarvis-${props.envName}-payments`,
      retention: logRetention,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    defaultStage.accessLogSettings = {
      destinationArn: accessLogs.logGroupArn,
      format: JSON.stringify({
        requestId: '$context.requestId',
        routeKey: '$context.routeKey',
        status: '$context.status',
        responseLatency: '$context.responseLatency',
        integrationStatus: '$context.integrationStatus',
      }),
    };

    // Every alarm below emails the credit-alerts topic above, whose subscription is already confirmed. Each fires
    // when its metric, summed over five minutes, reaches the threshold.
    const fiveMinutes = { statistic: 'Sum', period: cdk.Duration.minutes(5) };
    const alarm = (id: string, name: string, alarmDescription: string, metric: cw.IMetric, threshold = 1) =>
      new cw.Alarm(this, id, {
        alarmName: `jarvis-${props.envName}-${name}`,
        alarmDescription,
        metric,
        threshold,
        evaluationPeriods: 1,
        comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cw.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(new cwActions.SnsAction(creditAlerts));

    for (const [id, name, fn] of [
      ['Me', 'me', meFn],
      ['StripeWebhook', 'stripe-webhook', webhookFn],
      ['StripeCheckout', 'stripe-checkout', checkoutFn],
      ['StripeTopUp', 'stripe-topup', topUpFn],
      ['StripePortal', 'stripe-portal', portalFn],
      ['AiAccessRequest', 'ai-access-request', accessRequestFn],
      ['AiHistory', 'ai-history', historyFn],
    ] as const) {
      alarm(`${id}ErrorsAlarm`, `${name}-errors`, `An invocation of jarvis-${props.envName}-${name} ended in an unhandled error: a crash or a timeout.`, fn.metricErrors(fiveMinutes));
    }
    alarm('Api5xxAlarm', 'api-5xx', 'The control-plane HTTP API answered a request with 5xx.', httpApi.metricServerError(fiveMinutes));

    // The billing functions write these two as embedded metrics: BillingFailure for an answer of 500 or above
    // (also per function, which the dashboard charts), WebhookInvalidSignature for a webhook call that Stripe did
    // not sign with the secret this env holds.
    const billing = (metricName: BillingEmbeddedMetric) =>
      new cw.Metric({ namespace: BILLING_NAMESPACE, metricName, dimensionsMap: { Env: props.envName }, ...fiveMinutes });
    alarm('BillingFailureAlarm', 'billing-failure', 'Checkout, top-up, the portal or the Stripe webhook answered 5xx: see the billing_failed line in that function\'s log.', billing('BillingFailure'));
    alarm('WebhookInvalidSignatureAlarm', 'webhook-invalid-signature',
      'A call to the Stripe webhook had an invalid signature: the signing secret is wrong (after a rotation or a new endpoint), or someone else is calling the URL.',
      billing('WebhookInvalidSignature'));

    const counted = (id: string, name: LogMetric, namespace: string, logGroup: logs.ILogGroup, field: string, value: string) =>
      new logs.MetricFilter(this, id, {
        logGroup,
        filterPattern: logs.FilterPattern.stringValue(field, '=', value),
        metricNamespace: namespace,
        metricName: logMetric(name, props.envName),
        metricValue: '1',
        unit: cw.Unit.COUNT,
      });
    // A request that a route throttle refused never reaches a function, so it is counted from the access log.
    alarm('ApiThrottledAlarm', 'api-throttled', '20 or more requests were refused by a route throttle (HTTP 429) in 5 minutes.',
      counted('ApiThrottledFilter', 'ApiThrottled', BILLING_NAMESPACE, accessLogs, '$.status', '429').metric(fiveMinutes), 20);
    // GET /me gives automatic trials as the proxy does and writes the same two log lines, so they count into the
    // proxy's metrics; the AI proxy stack alarms on created trials. meFn.logGroup comes from the retention custom
    // resource, so each filter is created after the log group exists.
    counted('MeTrialCreatedFilter', 'TrialCreated', AI_PROXY_NAMESPACE, meFn.logGroup, '$.event', 'auto_trial_created');
    alarm('MeTrialRefusedAlarm', 'me-trial-refused', 'An automatic trial was refused, by GET /me or by the AI proxy (both count into this metric): the day\'s limit is reached or the account is not eligible.',
      counted('MeTrialRefusedFilter', 'TrialRefused', AI_PROXY_NAMESPACE, meFn.logGroup, '$.event', 'auto_trial_refused').metric(fiveMinutes));
    alarm('MeFailedAlarm', 'me-failed', 'GET /me answered 5xx: the app cannot load the account of a signed-in user.',
      counted('MeFailedFilter', 'MeFailed', AI_PROXY_NAMESPACE, meFn.logGroup, '$.event', 'me_failed').metric(fiveMinutes));

    this.webhookUrl = `${httpApi.apiEndpoint}/stripe/webhook`;
    const checkoutUrl = `${httpApi.apiEndpoint}/checkout`;

    new cdk.CfnOutput(this, 'StripeWebhookUrl', {
      value: this.webhookUrl,
      description: 'Configure this URL in Stripe Dashboard -> Developers -> Webhooks',
      exportName: `Jarvis-${props.envName}-StripeWebhookUrl`,
    });
    new cdk.CfnOutput(this, 'CheckoutUrl', {
      value: checkoutUrl,
      description: 'POST {tier} here with a Cognito access token to start a Stripe Checkout',
      exportName: `Jarvis-${props.envName}-CheckoutUrl`,
    });
    new cdk.CfnOutput(this, 'StripeSecretArn', {
      value: stripeSecrets.secretArn,
      exportName: `Jarvis-${props.envName}-StripeSecretArn`,
    });
    new cdk.CfnOutput(this, 'ApiBaseUrl', {
      value: httpApi.apiEndpoint,
      exportName: `Jarvis-${props.envName}-ApiBaseUrl`,
    });
  }
}
