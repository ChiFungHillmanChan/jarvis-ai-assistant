import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentTemplate } from '../../test-support/payment-template.cjs';
import { creditAlertEndpoints } from '../../test-support/app-stacks.cjs';
import { loadTs } from '../../test-support/load-ts.cjs';

const { writeCreditFlagMetric } = loadTs('lambda/ai-proxy/log.ts');

const PRICES = '50=price_fixture50,100=price_fixture100,200=price_fixture200';

/** Synthesises with STRIPE_TOPUP_PRICE_IDS set as given (unset when undefined), then restores it. */
function withPriceEnv<T>(value: string | undefined, run: () => T): T {
  const before = process.env.STRIPE_TOPUP_PRICE_IDS;
  if (value === undefined) delete process.env.STRIPE_TOPUP_PRICE_IDS; else process.env.STRIPE_TOPUP_PRICE_IDS = value;
  try { return run(); } finally {
    if (before === undefined) delete process.env.STRIPE_TOPUP_PRICE_IDS; else process.env.STRIPE_TOPUP_PRICE_IDS = before;
  }
}
const template = (context: Record<string, unknown> = { stripeTopUpPriceIds: PRICES }, props: any = {}) => withPriceEnv(undefined, () => paymentTemplate(context, props));

const entries = (t: any, type: string): [string, any][] => (Object.entries(t.Resources) as [string, any][]).filter(([, r]) => r.Type === type);
const ofType = (t: any, type: string): any[] => entries(t, type).map(([, r]) => r);
const asList = (v: any): any[] => (Array.isArray(v) ? v : [v]);
const fn = (t: any, name: string) => {
  const found = ofType(t, 'AWS::Lambda::Function').find((f: any) => f.Properties.FunctionName === `jarvis-sandbox-${name}`);
  assert.ok(found, `function ${name}`);
  return found;
};
const fnId = (t: any, name: string, env = 'sandbox') => entries(t, 'AWS::Lambda::Function').find(([, f]) => f.Properties.FunctionName === `jarvis-${env}-${name}`)![0];
const statements = (t: any, name: string): any[] => {
  const role = fn(t, name).Properties.Role['Fn::GetAtt'][0];
  return ofType(t, 'AWS::IAM::Policy').filter((p: any) => p.Properties.Roles.some((r: any) => r.Ref === role)).flatMap((p: any) => p.Properties.PolicyDocument.Statement);
};
/** The function a route invokes. */
const routeTarget = (t: any, routeKey: string) => {
  const route = ofType(t, 'AWS::ApiGatewayV2::Route').find((r: any) => r.Properties.RouteKey === routeKey);
  assert.ok(route, routeKey);
  const integration = t.Resources[route.Properties.Target['Fn::Join'][1][1].Ref];
  return { route, functionId: integration.Properties.IntegrationUri['Fn::GetAtt'][0] };
};

test('POST /topup, GET /usage and GET /billing/history need a Cognito access token; /topup has its own throttle, the same as /checkout', () => {
  const t = template();
  const targets: Record<string, string> = { 'POST /topup': 'stripe-topup', 'GET /usage': 'ai-history', 'GET /billing/history': 'ai-history' };
  for (const [routeKey, name] of Object.entries(targets)) {
    const { route, functionId } = routeTarget(t, routeKey);
    assert.equal(route.Properties.AuthorizationType, 'JWT', routeKey);
    assert.deepEqual(route.Properties.AuthorizationScopes, ['openid'], routeKey);
    assert.equal(functionId, fnId(t, name), routeKey);
  }
  const [stageId, stage] = entries(t, 'AWS::ApiGatewayV2::Stage')[0];
  assert.deepEqual(stage.Properties.RouteSettings['POST /topup'], { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 });
  assert.deepEqual(stage.Properties.RouteSettings['POST /topup'], stage.Properties.RouteSettings['POST /checkout']);
  // API Gateway refuses route settings for a route that does not exist yet.
  const topUpRouteId = entries(t, 'AWS::ApiGatewayV2::Route').find(([, r]) => r.Properties.RouteKey === 'POST /topup')![0];
  assert.ok(asList(t.Resources[stageId].DependsOn).includes(topUpRouteId), 'the stage waits for the /topup route');
  // The only route without an authorizer is still the Stripe webhook, which verifies Stripe's signature itself.
  assert.deepEqual(ofType(t, 'AWS::ApiGatewayV2::Route').filter((r: any) => r.Properties.AuthorizationType !== 'JWT').map((r: any) => r.Properties.RouteKey), ['POST /stripe/webhook']);
});

test('the pack Price ids come from deploy configuration and reach the top-up and webhook functions, never the code', () => {
  for (const [name, t] of [
    ['context', template({ stripeTopUpPriceIds: PRICES })],
    ['environment variable', withPriceEnv(PRICES, () => paymentTemplate())],
    ['context with spaces around', template({ stripeTopUpPriceIds: `  ${PRICES} ` })],
  ] as const) {
    for (const f of ['stripe-topup', 'stripe-webhook']) assert.equal(fn(t, f).Properties.Environment.Variables.STRIPE_TOPUP_PRICE_IDS, PRICES, `${name}: ${f}`);
  }
  const context = withPriceEnv('50=price_from_env', () => paymentTemplate({ stripeTopUpPriceIds: PRICES }));
  assert.equal(fn(context, 'stripe-topup').Properties.Environment.Variables.STRIPE_TOPUP_PRICE_IDS, PRICES, 'context wins over the environment');
  // No other function is given them.
  for (const f of ['stripe-checkout', 'stripe-portal', 'me', 'ai-history', 'ai-credit-maintenance', 'ai-access-request']) {
    assert.equal(fn(template(), f).Properties.Environment.Variables.STRIPE_TOPUP_PRICE_IDS, undefined, f);
  }
});

test('without the pack Price ids the stack still synthesises, with an empty setting that makes POST /topup answer 503', () => {
  // lambda/stripe-checkout/topup.test.ts covers the 503 topup_prices_not_configured that an empty value gives.
  for (const context of [{}, { stripeTopUpPriceIds: '' }, { stripeTopUpPriceIds: '   ' }]) {
    const t = template(context);
    for (const f of ['stripe-topup', 'stripe-webhook']) assert.equal(fn(t, f).Properties.Environment.Variables.STRIPE_TOPUP_PRICE_IDS, '', JSON.stringify(context));
  }
  // Nor do they join the three ids a synth must have: a new environment synthesises with none of them.
  const none = { stripeProPriceId: undefined, stripeTeamPriceId: undefined, stripePortalConfigurationId: undefined, allowMissingStripeIds: 'true' };
  assert.equal(fn(template(none), 'stripe-topup').Properties.Environment.Variables.STRIPE_TOPUP_PRICE_IDS, '');
});

test('a pack Price setting that is present but malformed stops the synth', () => {
  // "None" is what a failed lookup prints; a product id or a stray separator must not be deployed as a price either.
  for (const bad of ['None', 'price_fixture50', '50=prod_fixture', '50=price_a;100=price_b', '50=price_a,', '0=price_a', '50 = price_a', '50=price_a,,100=price_b', '50=price_']) {
    assert.throws(() => template({ stripeTopUpPriceIds: bad }), (error: Error) => {
      assert.ok(error.message.includes('stripeTopUpPriceIds (or STRIPE_TOPUP_PRICE_IDS)') && error.message.includes(`got "${bad}"`), error.message);
      return true;
    }, bad);
  }
});

test('the top-up function is wired like /checkout and reads the settings and the ledger', () => {
  const t = template();
  const vars = fn(t, 'stripe-topup').Properties.Environment.Variables;
  assert.deepEqual(Object.keys(vars).sort(), ['AI_CONFIG_TABLE', 'AI_CREDITS_TABLE', 'APP_DOMAIN', 'ENV', 'STRIPE_SECRET_NAME', 'STRIPE_TOPUP_PRICE_IDS', 'USER_META_TABLE', 'USER_POOL_ID']);
  assert.deepEqual([vars.AI_CONFIG_TABLE, vars.AI_CREDITS_TABLE, vars.USER_META_TABLE, vars.ENV, vars.APP_DOMAIN], ['fixture-ai-config', 'fixture-ai-credits', 'fixture-users', 'sandbox', 'jarvis-automation.com']);
  assert.equal(fn(t, 'stripe-topup').Properties.Runtime, 'nodejs24.x');
  const actions = statements(t, 'stripe-topup').flatMap((s: any) => asList(s.Action));
  for (const action of ['secretsmanager:GetSecretValue', 'cognito-idp:AdminGetUser']) assert.ok(actions.includes(action), action);
  for (const [name, table] of [['stripe-webhook', 'fixture-ai-credits'], ['stripe-webhook', 'fixture-ai-config'], ['me', 'fixture-ai-credits'], ['ai-history', 'fixture-ai-usage'], ['ai-history', 'fixture-ai-credits']]) {
    assert.ok(Object.values(fn(t, name).Properties.Environment.Variables).includes(table), `${name} is told where ${table} is`);
  }
  assert.deepEqual(fn(t, 'ai-history').Properties.Environment.Variables, { AI_CREDITS_TABLE: 'fixture-ai-credits', AI_USAGE_TABLE: 'fixture-ai-usage', AI_PERIOD_TABLE: 'fixture-ai-period', AI_CONFIG_TABLE: 'fixture-ai-config' });
  assert.deepEqual(fn(t, 'ai-credit-maintenance').Properties.Environment.Variables, {
    AI_CREDITS_TABLE: 'fixture-ai-credits', AI_USAGE_TABLE: 'fixture-ai-usage', AI_PERIOD_TABLE: 'fixture-ai-period', AI_CONFIG_TABLE: 'fixture-ai-config', ENV: 'sandbox',
  });
});

// Real tables, keyed and indexed as the Data stack builds them, so a grant that reached an index or lacked its
// data key permission would show.
const withRealTables = () => template({ stripeTopUpPriceIds: PRICES }, (base: any, cdk: any) => {
  const ddb = cdk.aws_dynamodb;
  const key = new cdk.aws_kms.Key(base, 'DataKey');
  const table = (id: string, pk: string, sk?: string, index?: [string, string]) => {
    const made = new ddb.Table(base, id, {
      partitionKey: { name: pk, type: ddb.AttributeType.STRING },
      ...(sk ? { sortKey: { name: sk, type: ddb.AttributeType.STRING } } : {}),
      encryption: ddb.TableEncryption.CUSTOMER_MANAGED, encryptionKey: key,
    });
    if (index) made.addGlobalSecondaryIndex({ indexName: index[0], partitionKey: { name: index[1], type: ddb.AttributeType.STRING } });
    return made;
  };
  return {
    userMetaTable: table('TblUsers', 'userId', undefined, ['byStripeCustomer', 'stripeCustomerId']),
    aiTables: {
      usage: table('TblUsage', 'userId', 'sk', ['periodKey-index', 'periodKey']),
      period: table('TblPeriod', 'userId', 'periodKey'),
      grants: table('TblGrants', 'userId', 'grantId'),
      config: table('TblConfig', 'config'),
      credits: table('TblCredits', 'pk', 'sk', ['due-index', 'due']),
    },
  };
});

/** Per table: the DynamoDB actions a function's role is allowed, split into the table itself and its indexes. */
function granted(t: any, name: string): Record<string, string[]> {
  const out: Record<string, Set<string>> = {};
  for (const s of statements(t, name)) {
    const actions = asList(s.Action).filter((a: string) => a.startsWith('dynamodb:'));
    if (actions.length === 0) continue;
    assert.equal(s.Effect, 'Allow');
    for (const resource of asList(s.Resource)) {
      const text = JSON.stringify(resource);
      const table = ['TblUsers', 'TblUsage', 'TblPeriod', 'TblGrants', 'TblConfig', 'TblCredits'].filter(id => text.includes(id));
      assert.equal(table.length, 1, `one table per resource: ${text}`);
      const index = /\/index\/([A-Za-z0-9*-]+)/.exec(text);
      const where = index ? `${table[0]}/index/${index[1]}` : table[0];
      for (const action of actions) (out[where] ??= new Set()).add(action);
    }
  }
  return Object.fromEntries(Object.entries(out).map(([where, actions]) => [where, [...actions].sort()]));
}
const only = (all: Record<string, string[]>, ...tables: string[]) => Object.fromEntries(Object.entries(all).filter(([where]) => tables.some(table => where.startsWith(table))));

test('each function gets exactly the ledger actions its code calls, on table ARNs only', () => {
  const t = withRealTables();
  // credit-store.ts, per caller. The webhook: findLot/readRefund (GetItem), loadState/pendingFor (Query), flags
  // (PutItem), a cleared pending row (DeleteItem), and the "no lot yet" check inside holdPending's transaction.
  assert.deepEqual(only(granted(t, 'stripe-webhook'), 'TblCredits', 'TblConfig', 'TblUsage', 'TblPeriod', 'TblGrants'), {
    TblCredits: ['dynamodb:ConditionCheckItem', 'dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query'],
    TblConfig: ['dynamodb:GetItem'],
  });
  assert.deepEqual(only(granted(t, 'stripe-topup'), 'TblCredits', 'TblConfig', 'TblUsage', 'TblPeriod', 'TblGrants'), { TblCredits: ['dynamodb:Query'], TblConfig: ['dynamodb:GetItem'] });
  // /me and the history routes show the ledger and can never change it.
  assert.deepEqual(only(granted(t, 'me'), 'TblCredits', 'TblUsage'), { TblCredits: ['dynamodb:Query'] });
  // GET /usage also reads the HK$ rate of each row's period, and the settings for a period that has none.
  assert.deepEqual(granted(t, 'ai-history'), { TblCredits: ['dynamodb:Query'], TblUsage: ['dynamodb:Query'], TblPeriod: ['dynamodb:GetItem'], TblConfig: ['dynamodb:GetItem'] });
  // The scheduled jobs: the one index read in the ledger, the transactions on it, and the estimate charged for a stale hold.
  assert.deepEqual(granted(t, 'ai-credit-maintenance'), {
    TblCredits: ['dynamodb:DeleteItem', 'dynamodb:PutItem', 'dynamodb:Query'],
    'TblCredits/index/due-index': ['dynamodb:Query'],
    TblUsage: ['dynamodb:PutItem'],
    TblPeriod: ['dynamodb:UpdateItem'],
    TblConfig: ['dynamodb:GetItem'],
  });
  // Subscriptions, the portal and access requests have nothing to do with the ledger.
  for (const name of ['stripe-checkout', 'stripe-portal']) assert.deepEqual(only(granted(t, name), 'TblCredits', 'TblUsage', 'TblPeriod', 'TblConfig', 'TblGrants'), {}, name);
  // An access request only checks for an active grant, so it may query the grants and nothing else of JARVIS AI.
  assert.deepEqual(only(granted(t, 'ai-access-request'), 'TblCredits', 'TblUsage', 'TblPeriod', 'TblConfig', 'TblGrants'), { TblGrants: ['dynamodb:Query'] });
  // Nobody may scan the ledger or reach it through a wildcard.
  for (const name of ['stripe-webhook', 'stripe-topup', 'me', 'ai-history', 'ai-credit-maintenance']) {
    for (const s of statements(t, name)) {
      const actions = asList(s.Action);
      if (!actions.some((a: string) => a.startsWith('dynamodb:'))) continue;
      assert.ok(!asList(s.Resource).includes('*'), `${name}: no wildcard resource`);
      assert.ok(!actions.includes('dynamodb:*') && !(JSON.stringify(s.Resource).includes('TblCredits') && actions.includes('dynamodb:Scan')), `${name}: no scan of the ledger`);
    }
  }
});

test('a function that writes the encrypted ledger may encrypt with the data key, and one that only reads may not', () => {
  const t = withRealTables();
  const keyActions = (name: string) => [...new Set(statements(t, name).filter((s: any) => JSON.stringify(s.Resource).includes('DataKey')).flatMap((s: any) => asList(s.Action)))].sort();
  const write = ['kms:Decrypt', 'kms:DescribeKey', 'kms:Encrypt', 'kms:GenerateDataKey*', 'kms:ReEncrypt*'];
  assert.deepEqual(keyActions('ai-credit-maintenance'), write);
  assert.deepEqual(keyActions('stripe-webhook'), write);
  assert.deepEqual(keyActions('ai-history'), ['kms:Decrypt', 'kms:DescribeKey']);
});

test('the stale-hold sweep runs every 15 minutes and the expiry job once a day, both on the maintenance function', () => {
  const t = template();
  const maintenance = fnId(t, 'ai-credit-maintenance');
  assert.equal(fn(t, 'ai-credit-maintenance').Properties.Timeout, 300);
  const rules = Object.fromEntries(ofType(t, 'AWS::Events::Rule').map((r: any) => [r.Properties.Name, r.Properties]));
  assert.deepEqual(Object.keys(rules).sort(), ['jarvis-sandbox-ai-credit-expiry', 'jarvis-sandbox-ai-credit-sweep']);
  const sweep = rules['jarvis-sandbox-ai-credit-sweep'];
  assert.deepEqual([sweep.ScheduleExpression, sweep.State, sweep.Targets.length, sweep.Targets[0].Input, sweep.Targets[0].Arn['Fn::GetAtt'][0]], ['rate(15 minutes)', 'ENABLED', 1, '{"job":"sweep"}', maintenance]);
  // 16:10 UTC is 00:10 in Hong Kong.
  const expiry = rules['jarvis-sandbox-ai-credit-expiry'];
  assert.deepEqual([expiry.ScheduleExpression, expiry.State, expiry.Targets.length, expiry.Targets[0].Input, expiry.Targets[0].Arn['Fn::GetAtt'][0]], ['cron(10 16 * * ? *)', 'ENABLED', 1, '{"job":"expiry"}', maintenance]);
  // Only those two rules may invoke it.
  const invokers = ofType(t, 'AWS::Lambda::Permission').filter((p: any) => p.Properties.FunctionName['Fn::GetAtt']?.[0] === maintenance);
  assert.deepEqual(invokers.map((p: any) => p.Properties.Principal), ['events.amazonaws.com', 'events.amazonaws.com']);
});

test('in prod a ledger flag or a failed maintenance run raises an alarm that is emailed', (t) => {
  const tpl = template({ stripeTopUpPriceIds: PRICES }, { envName: 'prod', billingAlertEmail: 'alerts@example.test' });
  const [topicId] = entries(tpl, 'AWS::SNS::Topic').find(([, r]) => r.Properties.TopicName === 'jarvis-prod-credit-alerts')!;
  assert.deepEqual(ofType(tpl, 'AWS::SNS::Subscription').map((s: any) => [s.Properties.Protocol, s.Properties.Endpoint, s.Properties.TopicArn]), [['email', 'alerts@example.test', { Ref: topicId }]]);
  const alarms = Object.fromEntries(ofType(tpl, 'AWS::CloudWatch::Alarm').map((a: any) => [a.Properties.AlarmName, a.Properties]));
  const flagAlarm = alarms['jarvis-prod-credit-flag'];
  assert.deepEqual(
    [flagAlarm.Namespace, flagAlarm.MetricName, flagAlarm.Dimensions, flagAlarm.Statistic, flagAlarm.Period, flagAlarm.Threshold, flagAlarm.ComparisonOperator, flagAlarm.EvaluationPeriods, flagAlarm.TreatMissingData, flagAlarm.AlarmActions],
    ['Jarvis/Credits', 'CreditFlag', [{ Name: 'Env', Value: 'prod' }], 'Sum', 300, 1, 'GreaterThanOrEqualToThreshold', 1, 'notBreaching', [{ Ref: topicId }]],
  );
  // The alarm watches the metric the code writes: same namespace, name and dimension.
  const log = t.mock.method(console, 'log', () => {});
  writeCreditFlagMetric({ kind: 'payment_mismatch', ref: 'cs_1' }, 'prod');
  const line = JSON.parse(log.mock.calls[0].arguments[0]);
  log.mock.restore();
  const [directive] = line._aws.CloudWatchMetrics;
  assert.deepEqual([directive.Namespace, directive.Metrics[0].Name, directive.Dimensions, line.Env], [flagAlarm.Namespace, flagAlarm.MetricName, [flagAlarm.Dimensions.map((d: any) => d.Name)], flagAlarm.Dimensions[0].Value]);

  const failed = alarms['jarvis-prod-credit-maintenance-errors'];
  assert.deepEqual([failed.Namespace, failed.MetricName, failed.Dimensions, failed.Threshold, failed.TreatMissingData, failed.AlarmActions],
    ['AWS/Lambda', 'Errors', [{ Name: 'FunctionName', Value: { Ref: fnId(tpl, 'ai-credit-maintenance', 'prod') } }], 1, 'notBreaching', [{ Ref: topicId }]]);
  // Without an address the alarms still exist; they just email nobody.
  const silent = template({}, { envName: 'prod' });
  assert.deepEqual(ofType(silent, 'AWS::SNS::Subscription'), []);
  assert.equal(ofType(silent, 'AWS::CloudWatch::Alarm').filter((a: any) => /credit/.test(a.Properties.AlarmName)).length, 2);
});

test('the app gives the Payment stack of every env the billing alert address', () => {
  for (const envName of ['sandbox', 'dev', 'prod']) {
    const endpoints = withPriceEnv(undefined, () => creditAlertEndpoints(envName));
    assert.equal(endpoints.length, 1, envName);
    assert.equal(endpoints[0][0], 'email', envName);
    assert.match(endpoints[0][1], /^[^@\s]+@[^@\s]+$/, envName);
  }
});
