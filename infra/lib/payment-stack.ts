import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwv2Integ from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as sm from 'aws-cdk-lib/aws-secretsmanager';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { Construct } from 'constructs';
import * as path from 'path';
import type { AiTables } from './data-stack';

export interface PaymentStackProps extends cdk.StackProps {
  envName: string;
  userMetaTable: ddb.ITable;
  userPool: cognito.IUserPool;
  userPoolClient: cognito.IUserPoolClient;
  aiTables: AiTables;
  /** True only where the AI proxy runs: /me then gives a signed-in user with no grant their one automatic trial. */
  aiAutoTrial?: boolean;
}

export class PaymentStack extends cdk.Stack {
  public readonly webhookUrl: string;

  constructor(scope: Construct, id: string, props: PaymentStackProps) {
    super(scope, id, props);

    const stripeSecrets = new sm.Secret(this, 'StripeSecrets', {
      secretName: `jarvis/${props.envName}/stripe`,
      description: 'Stripe webhook signing secret + restricted API key',
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          webhookSecret: 'PLACEHOLDER_whsec_xxx',
          apiKey: 'PLACEHOLDER_sk_test_xxx',
        }),
        generateStringKey: 'placeholder',
      },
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

    // Free trial length in days for first-time subscribers (Stripe allows 1-730).
    // Changing it is a redeploy of this stack; no app release is needed.
    const trialDays = String(this.node.tryGetContext('trialDays') ?? process.env.TRIAL_DAYS ?? '28').trim();
    if (!/^\d+$/.test(trialDays) || Number(trialDays) < 1 || Number(trialDays) > 730) {
      throw new Error(`trialDays must be a whole number from 1 to 730, got "${trialDays}"`);
    }

    const webhookFn = new nodejs.NodejsFunction(this, 'StripeWebhookFn', {
      functionName: `jarvis-${props.envName}-stripe-webhook`,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(__dirname, '../lambda/stripe-webhook/index.ts'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: {
        STRIPE_SECRET_NAME: stripeSecrets.secretName,
        USER_META_TABLE: props.userMetaTable.tableName,
        ENV: props.envName,
        ...priceEnvironment,
      },
      bundling: { minify: true, sourceMap: true },
    });
    stripeSecrets.grantRead(webhookFn);
    props.userMetaTable.grantReadWriteData(webhookFn);

    const checkoutFn = new nodejs.NodejsFunction(this, 'StripeCheckoutFn', {
      functionName: `jarvis-${props.envName}-stripe-checkout`,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(__dirname, '../lambda/stripe-checkout/index.ts'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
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
    props.userMetaTable.grantReadWriteData(checkoutFn);

    const portalFn = new nodejs.NodejsFunction(this, 'StripePortalFn', {
      functionName: `jarvis-${props.envName}-stripe-portal`,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(__dirname, '../lambda/stripe-portal/index.ts'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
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
    props.userMetaTable.grantReadData(portalFn);

    // Only these three functions may read the Stripe key and signing secret.
    // Anyone else, administrators included, must first change this policy,
    // and CloudTrail records that change.
    const readLock = stripeSecrets.addToResourcePolicy(new iam.PolicyStatement({
      effect: iam.Effect.DENY,
      principals: [new iam.AnyPrincipal()],
      actions: ['secretsmanager:GetSecretValue'],
      resources: ['*'],
      conditions: { ArnNotEquals: { 'aws:PrincipalArn': [webhookFn, checkoutFn, portalFn].map(fn => fn.role!.roleArn) } },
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
      environment: {
        USER_META_TABLE: props.userMetaTable.tableName,
        USER_POOL_ID: props.userPool.userPoolId,
        TRIAL_DAYS: trialDays,
        AI_GRANTS_TABLE: props.aiTables.grants.tableName,
        AI_PERIOD_TABLE: props.aiTables.period.tableName,
        AI_CONFIG_TABLE: props.aiTables.config.tableName,
      },
      bundling: { minify: true, sourceMap: true },
    });
    // Write as well as read: every /me call records lastSeenAt on the user's row.
    props.userMetaTable.grantReadWriteData(meFn);
    props.aiTables.grants.grantReadData(meFn);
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
    }
    props.aiTables.period.grantReadData(meFn);
    props.aiTables.config.grantReadData(meFn);

    const accessRequestFn = new nodejs.NodejsFunction(this, 'AiAccessRequestFn', {
      functionName: `jarvis-${props.envName}-ai-access-request`,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(__dirname, '../lambda/me/access-request.ts'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(5),
      memorySize: 256,
      environment: {
        USER_META_TABLE: props.userMetaTable.tableName,
      },
      bundling: { minify: true, sourceMap: true },
    });
    props.userMetaTable.grantReadWriteData(accessRequestFn);

    // Both look up the signed-in user's email; the access token does not carry it.
    const adminGetUser = new iam.PolicyStatement({
      actions: ['cognito-idp:AdminGetUser'],
      resources: [props.userPool.userPoolArn],
    });
    meFn.addToRolePolicy(adminGetUser);
    checkoutFn.addToRolePolicy(adminGetUser);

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
    httpApi.addRoutes({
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
    httpApi.addRoutes({
      path: '/me',
      methods: [apigwv2.HttpMethod.GET],
      integration: new apigwv2Integ.HttpLambdaIntegration('MeIntegration', meFn),
      ...authorised,
    });
    const accessRequestRoutes = httpApi.addRoutes({
      path: '/me/ai-access-request',
      methods: [apigwv2.HttpMethod.POST],
      integration: new apigwv2Integ.HttpLambdaIntegration('AiAccessRequestIntegration', accessRequestFn),
      ...authorised,
    });

    // POST /checkout, POST /portal, GET /me and POST /me/ai-access-request require a Cognito access token (JWT authorizer
    // above); the Lambdas take the user id from the verified `sub` claim.
    // Throttling stays as a second line: API Gateway throttles per stage and
    // route, so it caps cost, not any one caller.
    const defaultStage = httpApi.defaultStage!.node.defaultChild as apigwv2.CfnStage;
    // RouteSettings uses plain route-key strings, so CloudFormation cannot infer
    // these dependencies. API Gateway rejects stage updates until every named
    // route exists; ordering also keeps routes present during stage rollback.
    for (const route of [...checkoutRoutes, ...portalRoutes, ...accessRequestRoutes]) {
      defaultStage.addDependency(route.node.defaultChild as apigwv2.CfnRoute);
    }
    defaultStage.defaultRouteSettings = {
      throttlingRateLimit: 10,
      throttlingBurstLimit: 20,
    };
    // routeSettings is untyped JSON passed to CloudFormation verbatim, so its keys must be PascalCase.
    defaultStage.routeSettings = {
      // Real usage is single-digit requests per minute: one click per upgrade.
      'POST /portal': {
        ThrottlingRateLimit: 2,
        ThrottlingBurstLimit: 5,
      },
      'POST /checkout': {
        ThrottlingRateLimit: 2,
        ThrottlingBurstLimit: 5,
      },
      'POST /me/ai-access-request': {
        ThrottlingRateLimit: 2,
        ThrottlingBurstLimit: 5,
      },
    };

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
