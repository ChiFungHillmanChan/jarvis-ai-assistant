import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { synthStack } from '../../test-support/stack-template.cjs';
import { paymentTemplate } from '../../test-support/payment-template.cjs';
import { declaredStackDependencies, functionNames } from '../../test-support/app-stacks.cjs';

const observability = (envName: string) => synthStack('lib/observability-stack.ts', 'ObservabilityStack', () => ({
  envName,
  billingAlertEmail: 'alerts@example.test',
  syncBucketName: 'fixture-sync-bucket',
}));

const ofType = (template: any, type: string): any[] =>
  Object.values(template.Resources).filter((r: any) => r.Type === type);

test('GuardDuty findings of medium severity or higher go to the alert topic', () => {
  for (const env of ['sandbox', 'prod']) {
    const template = observability(env);
    const rules = ofType(template, 'AWS::Events::Rule').filter((r: any) => r.Properties.Name === `jarvis-${env}-guardduty-findings`);
    assert.equal(rules.length, 1);
    const rule = rules[0].Properties;
    assert.equal(rule.State, 'ENABLED');
    assert.deepEqual(rule.EventPattern, {
      source: ['aws.guardduty'],
      'detail-type': ['GuardDuty Finding'],
      detail: { severity: [{ numeric: ['>=', 4] }] },
    });
    const topicId = Object.keys(template.Resources).find(k =>
      template.Resources[k].Type === 'AWS::SNS::Topic' && template.Resources[k].Properties.TopicName === `jarvis-${env}-alerts`);
    assert.equal(rule.Targets.length, 1);
    assert.deepEqual(rule.Targets[0].Arn, { Ref: topicId });
  }
});

test('the GuardDuty rule publishes through a role, not a topic policy open to all of EventBridge', () => {
  const template = observability('sandbox');
  // A topic policy for events.amazonaws.com carries no aws:SourceArn, so any rule in any account could use it.
  assert.equal(ofType(template, 'AWS::SNS::TopicPolicy').length, 0);
  const rule = ofType(template, 'AWS::Events::Rule')[0].Properties;
  assert.equal(rule.Targets.length, 1);
  const roleId = rule.Targets[0].RoleArn['Fn::GetAtt'][0];
  const role = template.Resources[roleId];
  assert.deepEqual(role.Properties.AssumeRolePolicyDocument.Statement[0].Principal, { Service: 'events.amazonaws.com' });
  const topicId = Object.keys(template.Resources).find(k =>
    template.Resources[k].Type === 'AWS::SNS::Topic' && template.Resources[k].Properties.TopicName === 'jarvis-sandbox-alerts');
  const publish = ofType(template, 'AWS::IAM::Policy')
    .filter((p: any) => p.Properties.Roles.some((r: any) => r.Ref === roleId))
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement);
  assert.equal(publish.length, 1);
  assert.equal(publish[0].Action, 'sns:Publish');
  assert.equal(publish[0].Effect, 'Allow');
  assert.deepEqual(publish[0].Resource, { Ref: topicId });
});

test('outside prod the monthly budgets are US$25 and US$50; prod keeps US$50, US$100 and US$500', () => {
  // A US$5 budget on the sandbox was permanently in alarm, and its emails buried the real alerts.
  const limits = (env: string) => ofType(observability(env), 'AWS::Budgets::Budget').map((b: any) => [b.Properties.Budget.BudgetName, b.Properties.Budget.BudgetLimit.Amount]);
  for (const env of ['sandbox', 'dev']) assert.deepEqual(limits(env), [25, 50].map(usd => [`jarvis-${env}-budget-${usd}usd`, usd]), env);
  assert.deepEqual(limits('prod'), [50, 100, 500].map(usd => [`jarvis-prod-budget-${usd}usd`, usd]));
});

const STACK_REGION = 'ap-southeast-1';
interface Chart { title: string; row: number; series: string[] }

/**
 * The charts of one env's dashboard, as CloudWatch receives them. Each series reads
 * "<namespace> <metric> [<dimension>=<value>,...] <statistic>/<period in seconds> [@<region, when not the stack's>]",
 * or is a search expression as written.
 */
const charts = (envName: string): Chart[] => {
  const [dashboard] = ofType(observability(envName), 'AWS::CloudWatch::Dashboard');
  assert.equal(dashboard.Properties.DashboardName, `jarvis-${envName}`);
  // Two values are only known at deploy time: the stack's own region and the id of the control-plane HTTP API.
  const body = dashboard.Properties.DashboardBody['Fn::Join'][1].map((part: any) => {
    if (typeof part === 'string') return part;
    if (part.Ref === 'AWS::Region') return STACK_REGION;
    assert.ok(JSON.stringify(part).includes(`"Fn::ImportValue":"Jarvis-${envName}-ApiBaseUrl"`), JSON.stringify(part));
    return 'API_ID';
  }).join('');
  return JSON.parse(body).widgets.map((widget: any): Chart => {
    assert.equal(widget.type, 'metric', 'every widget is a chart');
    return {
      title: widget.properties.title,
      row: widget.y,
      series: widget.properties.metrics.map((metric: any[]) => {
        const options = typeof metric.at(-1) === 'object' ? metric.at(-1) : {};
        if (options.expression) return options.expression;
        const [namespace, name, ...pairs] = metric.filter((part: any) => typeof part === 'string');
        const dimensions = pairs.flatMap((part: string, i: number) => (i % 2 === 0 ? [`${part}=${pairs[i + 1]}`] : []));
        const region = options.region ?? widget.properties.region;
        return [namespace, name, ...(dimensions.length ? [dimensions.join(',')] : []), `${options.stat}/${options.period ?? 300}`, ...(region === STACK_REGION ? [] : [`@${region}`])].join(' ');
      }),
    };
  });
};
const chart = (all: Chart[], title: string): string[] => {
  const found = all.filter(c => c.title === title);
  assert.equal(found.length, 1, title);
  return found[0].series;
};

// The Bedrock models of the catalog and the region each is called in. Direct-provider models are not Bedrock's.
const BEDROCK_MODELS: [string, string][] = Object.entries(JSON.parse(readFileSync(new URL('../../config/jarvis-ai.json', import.meta.url), 'utf8')).catalog as Record<string, { provider?: string; region: string }>)
  .filter(([, model]) => (model.provider ?? 'bedrock') === 'bedrock')
  .map(([id, model]) => [id, model.region]);

test('the dashboard is charts only, in seven rows; the installer downloads row is on the prod dashboard only', () => {
  const titles = (env: string) => {
    const all = charts(env);
    return [...new Set(all.map(c => c.row))].sort((a, b) => a - b).map(row => all.filter(c => c.row === row).map(c => c.title));
  };
  const rows = [
    ['AI requests', 'Refusals by code'],
    ['Automatic trials', 'Edge rejections by code', 'Model fallbacks'],
    ['Billed micro-dollars per hour', 'Daily spend levels reached', 'AI proxy duration', 'AI proxy concurrent executions'],
    ['Lambda errors', 'Lambda throttles', 'Control-plane API'],
    ['Billing failures by function', 'Webhook calls with an invalid signature', 'GET /me failures'],
    ['Bedrock invocations', 'Bedrock throttles'],
  ];
  assert.deepEqual(titles('sandbox'), rows);
  assert.deepEqual(titles('dev'), rows);
  assert.deepEqual(titles('prod'), [...rows, ['Installer and update downloads', 'Installer and update bytes downloaded']]);
});

test('rows 1 to 3 chart what the AI proxy did: requests, refusals by code, trials, fallbacks, spend and its own health', () => {
  for (const env of ['sandbox', 'prod']) {
    const all = charts(env);
    assert.deepEqual(chart(all, 'AI requests'), ['Served', 'Denied', 'HandledErrors'].map(name => `Jarvis/AiProxy ${name}-${env} Sum/300`));
    // The codes are not known here, so every series of the metric is found by name.
    assert.deepEqual(chart(all, 'Refusals by code'), [`SEARCH('{Jarvis/AiProxy,Code} MetricName="DeniedByCode-${env}"', 'Sum', 300)`]);
    assert.deepEqual(chart(all, 'Automatic trials'), ['TrialCreated', 'TrialRefused'].map(name => `Jarvis/AiProxy ${name}-${env} Sum/3600`));
    assert.deepEqual(chart(all, 'Edge rejections by code'), [`SEARCH('{Jarvis/AiProxy,Code} MetricName="EdgeRejected-${env}"', 'Sum', 300)`]);
    assert.deepEqual(chart(all, 'Model fallbacks'), [`Jarvis/AiProxy Fallback-${env} Sum/300`]);
    assert.deepEqual(chart(all, 'Billed micro-dollars per hour'), [`Jarvis/AiProxy BilledMicros-${env} Sum/3600`]);
    assert.deepEqual(chart(all, 'Daily spend levels reached'),
      ['GlobalDailyHalfReached', 'GlobalDaily80Reached', 'GlobalDailyCeilingReached', 'UserDailyHighSpend'].map(name => `Jarvis/AiProxy ${name} Env=${env} Sum/300`));
    assert.deepEqual(chart(all, 'AI proxy duration'), ['p50', 'p95'].map(stat => `AWS/Lambda Duration FunctionName=jarvis-${env}-ai-proxy ${stat}/300`));
    assert.deepEqual(chart(all, 'AI proxy concurrent executions'), [`AWS/Lambda ConcurrentExecutions FunctionName=jarvis-${env}-ai-proxy Maximum/300`]);
  }
});

test('row 4 charts errors and throttles of every function the app names, and the control-plane API', () => {
  for (const env of ['sandbox', 'dev', 'prod']) {
    const all = charts(env);
    const charted = (metric: string) => chart(all, `Lambda ${metric.toLowerCase()}`).map((series) => {
      const match = new RegExp(`^AWS/Lambda ${metric} FunctionName=(jarvis-${env}-[a-z-]+) Sum/300$`).exec(series);
      assert.ok(match, series);
      return match[1];
    });
    // A function added to any stack, or removed from one, must be added to or removed from the dashboard too.
    const named = functionNames(env).sort();
    assert.ok(named.length >= 10 && named.every((name: string) => name.startsWith(`jarvis-${env}-`)), named.join(' '));
    for (const metric of ['Errors', 'Throttles']) assert.deepEqual(charted(metric).sort(), named, `${metric} in ${env}`);
    assert.deepEqual(chart(all, 'Control-plane API'), [
      'AWS/ApiGateway Count ApiId=API_ID Sum/300',
      'AWS/ApiGateway 4xx ApiId=API_ID Sum/300',
      'AWS/ApiGateway 5xx ApiId=API_ID Sum/300',
      `Jarvis/Billing ApiThrottled-${env} Sum/300`,
    ]);
  }
});

test('the dashboard finds the API through the Payment stack\'s export, so its stack is deployed after the Payment stack', () => {
  for (const env of ['sandbox', 'dev', 'prod']) {
    assert.ok(declaredStackDependencies(env)[`Jarvis-${env}-Observability`].includes(`Jarvis-${env}-Payment`), env);
  }
});

test('row 5 charts billing failures by function, bad webhook signatures and GET /me failures', () => {
  for (const env of ['sandbox', 'prod']) {
    const all = charts(env);
    // dev and prod share one account and region, so the search is limited to this env.
    assert.deepEqual(chart(all, 'Billing failures by function'), [`SEARCH('{Jarvis/Billing,Env,Function} MetricName="BillingFailure" Env="${env}"', 'Sum', 300)`]);
    assert.deepEqual(chart(all, 'Webhook calls with an invalid signature'), [`Jarvis/Billing WebhookInvalidSignature Env=${env} Sum/300`]);
    assert.deepEqual(chart(all, 'GET /me failures'), [`Jarvis/AiProxy MeFailed-${env} Sum/300`]);
  }
});

test('row 6 charts Bedrock in the region the catalog calls it in, for the catalog\'s Bedrock models only', () => {
  assert.deepEqual(BEDROCK_MODELS, [['qwen.qwen3-32b-v1:0', 'ap-northeast-1'], ['deepseek.v3.2', 'ap-northeast-1'], ['mistral.mistral-large-3-675b-instruct', 'ap-northeast-1']], 'the catalog this test was written against');
  for (const env of ['sandbox', 'prod']) {
    const all = charts(env);
    assert.deepEqual(chart(all, 'Bedrock invocations'), BEDROCK_MODELS.map(([id, region]) => `AWS/Bedrock Invocations ModelId=${id} Sum/300 @${region}`));
    assert.deepEqual(chart(all, 'Bedrock throttles'), BEDROCK_MODELS.map(([id, region]) => `AWS/Bedrock InvocationThrottles ModelId=${id} Sum/300 @${region}`));
  }
});

test('row 7, prod only, charts installer and update downloads from the releases bucket in ap-east-1', () => {
  const all = charts('prod');
  const filters = ['dmg-downloads', 'app-updates'];
  assert.deepEqual(chart(all, 'Installer and update downloads'), filters.map(id => `AWS/S3 GetRequests BucketName=jarvis-releases,FilterId=${id} Sum/3600 @ap-east-1`));
  assert.deepEqual(chart(all, 'Installer and update bytes downloaded'), filters.map(id => `AWS/S3 BytesDownloaded BucketName=jarvis-releases,FilterId=${id} Sum/3600 @ap-east-1`));
  for (const env of ['sandbox', 'dev']) assert.ok(!JSON.stringify(charts(env)).includes('jarvis-releases'), env);
});

test('every custom metric on the dashboard is one the AI proxy or Payment stack publishes or alarms on, under the same name', () => {
  const env = 'prod';
  const proxy = synthStack('lib/ai-proxy-stack.ts', 'AiProxyStack', (base: any, cdk: any) => ({
    envName: env,
    billingAlertEmail: 'alerts@example.test',
    kmsKey: cdk.aws_kms.Key.fromKeyArn(base, 'Key', 'arn:aws:kms:ap-southeast-1:111111111111:key/fixture'),
    userPool: cdk.aws_cognito.UserPool.fromUserPoolId(base, 'Pool', 'ap-southeast-1_fixture'),
    userPoolClient: cdk.aws_cognito.UserPoolClient.fromUserPoolClientId(base, 'Client', 'fixture-client'),
    userMetaTable: cdk.aws_dynamodb.Table.fromTableName(base, 'Users', 'fixture-users'),
    aiTables: Object.fromEntries(['usage', 'period', 'grants', 'config', 'credits'].map(k => [k, cdk.aws_dynamodb.Table.fromTableName(base, k, `fixture-ai-${k}`)])),
  }));
  const known = new Set<string>();
  for (const template of [proxy, paymentTemplate({}, { envName: env })]) {
    for (const filter of ofType(template, 'AWS::Logs::MetricFilter')) for (const t of filter.Properties.MetricTransformations) known.add(`${t.MetricNamespace} ${t.MetricName}`);
    // An embedded metric has no filter: the alarm is where its stack names it.
    for (const alarm of ofType(template, 'AWS::CloudWatch::Alarm')) known.add(`${alarm.Properties.Namespace} ${alarm.Properties.MetricName}`);
  }
  const custom = charts(env).flatMap(c => c.series).flatMap((series) => {
    const search = /^SEARCH\('\{(Jarvis\/[A-Za-z]+),[^}]*\} MetricName="([^"]+)"/.exec(series);
    if (search) return [`${search[1]} ${search[2]}`];
    return series.startsWith('Jarvis/') ? [series.split(' ').slice(0, 2).join(' ')] : [];
  });
  assert.equal(custom.length, 17);
  for (const name of custom) assert.ok(known.has(name), `${name} is published by another stack`);
});

test('every env has the daily digest function, told its own log groups, the alert topic and its daily ceiling', () => {
  const caps: Record<string, number> = JSON.parse(readFileSync(new URL('../../config/jarvis-ai.json', import.meta.url), 'utf8')).globalDailyCapMicrosByEnv;
  for (const env of ['sandbox', 'dev', 'prod']) {
    const template = observability(env);
    const fns = ofType(template, 'AWS::Lambda::Function').filter((f: any) => f.Properties.FunctionName === `jarvis-${env}-ops-digest`);
    assert.equal(fns.length, 1, env);
    const topicId = Object.keys(template.Resources).find(k =>
      template.Resources[k].Type === 'AWS::SNS::Topic' && template.Resources[k].Properties.TopicName === `jarvis-${env}-alerts`);
    // The names the AI proxy and Payment stacks give their functions: a digest that reads another group reports nothing.
    assert.deepEqual(fns[0].Properties.Environment.Variables, {
      ENV_NAME: env,
      PROXY_LOG_GROUP: `/aws/lambda/jarvis-${env}-ai-proxy`,
      ME_LOG_GROUP: `/aws/lambda/jarvis-${env}-me`,
      BILLING_LOG_GROUPS: ['checkout', 'topup', 'portal', 'webhook'].map(fn => `/aws/lambda/jarvis-${env}-stripe-${fn}`).join(','),
      DIGEST_TOPIC_ARN: { Ref: topicId },
      DAILY_CAP_MICROS: String(caps[env]),
    }, env);
    for (const group of ['ai-proxy', 'me', 'stripe-checkout', 'stripe-topup', 'stripe-portal', 'stripe-webhook']) {
      assert.ok(functionNames(env).includes(`jarvis-${env}-${group}`), `${group} is a function of ${env}`);
    }
  }
});

test('the digest is sent every day in prod only; elsewhere the function is there to be run by hand', () => {
  const schedules = (env: string) => ofType(observability(env), 'AWS::Events::Rule').filter((r: any) => r.Properties.ScheduleExpression).map((r: any) => [r.Properties.Name, r.Properties.ScheduleExpression]);
  assert.deepEqual(schedules('prod'), [['jarvis-prod-ops-digest', 'cron(5 16 * * ? *)']]);
  for (const env of ['sandbox', 'dev']) assert.deepEqual(schedules(env), [], env);
});

test('a digest that could not be sent raises an alarm on the alert topic', () => {
  for (const env of ['sandbox', 'prod']) {
    const template = observability(env);
    const [fnId] = Object.keys(template.Resources).filter(k => template.Resources[k].Properties?.FunctionName === `jarvis-${env}-ops-digest`);
    const topicId = Object.keys(template.Resources).find(k =>
      template.Resources[k].Type === 'AWS::SNS::Topic' && template.Resources[k].Properties.TopicName === `jarvis-${env}-alerts`);
    const alarms = ofType(template, 'AWS::CloudWatch::Alarm').filter((a: any) => a.Properties.AlarmName === `jarvis-${env}-ops-digest-errors`);
    assert.equal(alarms.length, 1, env);
    const a = alarms[0].Properties;
    assert.deepEqual(
      [a.Namespace, a.MetricName, a.Dimensions, a.Statistic, a.Period, a.EvaluationPeriods, a.Threshold, a.ComparisonOperator, a.TreatMissingData, a.AlarmActions],
      ['AWS/Lambda', 'Errors', [{ Name: 'FunctionName', Value: { Ref: fnId } }], 'Sum', 300, 1, 1, 'GreaterThanOrEqualToThreshold', 'notBreaching', [{ Ref: topicId }]],
    );
    assert.ok(a.AlarmDescription);
  }
});
