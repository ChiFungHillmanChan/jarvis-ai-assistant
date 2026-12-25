import test from 'node:test';
import assert from 'node:assert/strict';
import { synthStack } from '../../test-support/stack-template.cjs';

const ENVS = ['sandbox', 'dev', 'prod'];

const templates = new Map<string, any>();
/** The AI proxy stack of one env, synthesised once. */
const proxy = (envName: string): any => {
  if (!templates.has(envName)) {
    templates.set(envName, synthStack('lib/ai-proxy-stack.ts', 'AiProxyStack', (base: any, cdk: any) => ({
      envName,
      billingAlertEmail: 'alerts@example.test',
      kmsKey: cdk.aws_kms.Key.fromKeyArn(base, 'Key', 'arn:aws:kms:ap-southeast-1:111111111111:key/fixture'),
      userPool: cdk.aws_cognito.UserPool.fromUserPoolId(base, 'Pool', 'ap-southeast-1_fixture'),
      userPoolClient: cdk.aws_cognito.UserPoolClient.fromUserPoolClientId(base, 'Client', 'fixture-client'),
      userMetaTable: cdk.aws_dynamodb.Table.fromTableName(base, 'Users', 'fixture-users'),
      aiTables: Object.fromEntries(['usage', 'period', 'grants', 'config', 'credits'].map(k => [k, cdk.aws_dynamodb.Table.fromTableName(base, k, `fixture-ai-${k}`)])),
    })));
  }
  return templates.get(envName);
};

const entries = (template: any, type: string): [string, any][] =>
  (Object.entries(template.Resources) as [string, any][]).filter(([, r]) => r.Type === type);
const ofType = (template: any, type: string): any[] => entries(template, type).map(([, r]) => r);

const COUNT = { MetricValue: '1', Unit: 'Count' };
const CONVERSE = '$.event = "converse"';
/** Contract E: per metric, the lines it counts and what it publishes besides its namespace and name. */
const FILTERS: Record<string, { pattern: string; publishes: Record<string, unknown> }> = {
  Served: { pattern: `{ (${CONVERSE}) && ($.status = "ok") }`, publishes: COUNT },
  Denied: { pattern: `{ (${CONVERSE}) && ($.status = "denied") }`, publishes: COUNT },
  // The same lines as Denied, split by the refusal code.
  DeniedByCode: { pattern: `{ (${CONVERSE}) && ($.status = "denied") }`, publishes: { ...COUNT, Dimensions: [{ Key: 'Code', Value: '$.code' }] } },
  TrialCreated: { pattern: '{ $.event = "auto_trial_created" }', publishes: COUNT },
  TrialRefused: { pattern: '{ $.event = "auto_trial_refused" }', publishes: COUNT },
  ConfigInvalid: { pattern: '{ $.event = "config_invalid" }', publishes: COUNT },
  // fallbackFrom is written only when an earlier candidate model failed to open and a later one served the request.
  Fallback: { pattern: `{ (${CONVERSE}) && ($.fallbackFrom = "*") }`, publishes: COUNT },
  EdgeRejected: { pattern: '{ $.event = "edge" }', publishes: { ...COUNT, Dimensions: [{ Key: 'Code', Value: '$.code' }] } },
  // The amount itself, so a Sum over an hour is the micro-dollars billed in it.
  BilledMicros: { pattern: `{ ${CONVERSE} }`, publishes: { MetricValue: '$.billedMicros' } },
};

test('the proxy log group feeds every metric filter of the monitoring contract, with the env in the metric name', () => {
  for (const env of ENVS) {
    const template = proxy(env);
    const [logGroupId] = entries(template, 'AWS::Logs::LogGroup').find(([, l]) => l.Properties.LogGroupName === `/aws/lambda/jarvis-${env}-ai-proxy`)!;
    const filters = ofType(template, 'AWS::Logs::MetricFilter');
    for (const [name, expected] of Object.entries(FILTERS)) {
      const found = filters.filter((f: any) => f.Properties.MetricTransformations[0].MetricName === `${name}-${env}`);
      assert.equal(found.length, 1, `${name}-${env}`);
      const f = found[0].Properties;
      assert.deepEqual(f.LogGroupName, { Ref: logGroupId }, name);
      assert.equal(f.FilterPattern, expected.pattern, name);
      assert.deepEqual(f.MetricTransformations, [{ MetricNamespace: 'Jarvis/AiProxy', MetricName: `${name}-${env}`, ...expected.publishes }], name);
    }
    // Those, and the two that were already there.
    assert.deepEqual(
      filters.map((f: any) => f.Properties.MetricTransformations[0].MetricName).sort(),
      [...Object.keys(FILTERS), 'HandledErrors', 'MeterFailed'].map(name => `${name}-${env}`).sort(),
    );
  }
});

const ENV_DIMENSION = (env: string) => [{ Name: 'Env', Value: env }];
/** Per alarm: its name after jarvis-<env>-ai-, the metric it watches, and the Sum over `period` seconds that fires it. */
const ALARMS: { suffix: string; metric: (env: string) => string; dimensions?: (env: string) => unknown; period: number; threshold: number }[] = [
  // Many users refused at once.
  { suffix: 'denied', metric: env => `Denied-${env}`, period: 900, threshold: 5 },
  { suffix: 'trial-refused', metric: env => `TrialRefused-${env}`, period: 300, threshold: 1 },
  // An early sign of trial farming.
  { suffix: 'trial-created-surge', metric: env => `TrialCreated-${env}`, period: 3600, threshold: 25 },
  { suffix: 'config-invalid', metric: env => `ConfigInvalid-${env}`, period: 300, threshold: 1 },
  { suffix: 'fallback', metric: env => `Fallback-${env}`, period: 900, threshold: 3 },
  { suffix: 'edge-internal-error', metric: env => `EdgeRejected-${env}`, dimensions: () => [{ Name: 'Code', Value: 'internal_error' }], period: 300, threshold: 1 },
  // The proxy's own embedded metrics.
  { suffix: 'global-daily-half', metric: () => 'GlobalDailyHalfReached', dimensions: ENV_DIMENSION, period: 300, threshold: 1 },
  { suffix: 'global-daily-80', metric: () => 'GlobalDaily80Reached', dimensions: ENV_DIMENSION, period: 300, threshold: 1 },
  { suffix: 'user-daily-high-spend', metric: () => 'UserDailyHighSpend', dimensions: ENV_DIMENSION, period: 300, threshold: 1 },
];

test('every env alarms on refusals, trials, a bad config row, fallbacks, edge failures and the daily spend levels', () => {
  for (const env of ENVS) {
    const template = proxy(env);
    // The one topic the stack already had: its email subscription is confirmed, a new topic's would not be.
    const topics = entries(template, 'AWS::SNS::Topic');
    assert.deepEqual(topics.map(([, t]) => t.Properties.TopicName), [`jarvis-${env}-ai-alerts`]);
    const alarms = ofType(template, 'AWS::CloudWatch::Alarm');
    for (const expected of ALARMS) {
      const found = alarms.filter((a: any) => a.Properties.AlarmName === `jarvis-${env}-ai-${expected.suffix}`);
      assert.equal(found.length, 1, `${env} ${expected.suffix}`);
      const a = found[0].Properties;
      assert.deepEqual(
        [a.Namespace, a.MetricName, a.Dimensions, a.Statistic, a.Period, a.EvaluationPeriods, a.Threshold, a.ComparisonOperator, a.TreatMissingData, a.AlarmActions],
        ['Jarvis/AiProxy', expected.metric(env), expected.dimensions?.(env), 'Sum', expected.period, 1, expected.threshold, 'GreaterThanOrEqualToThreshold', 'notBreaching', [{ Ref: topics[0][0] }]],
        `${env} ${expected.suffix}`,
      );
      assert.ok(a.AlarmDescription, `${env} ${expected.suffix} says what fired it`);
    }
    // Every alarm of the stack, old and new, emails through that topic.
    for (const a of alarms) assert.deepEqual(a.Properties.AlarmActions, [{ Ref: topics[0][0] }], a.Properties.AlarmName);
  }
});

test('the per-user alarm watches UserDailyHighSpend only: nothing is left watching UserDailyBilledOver20', () => {
  for (const env of ENVS) {
    const alarms = ofType(proxy(env), 'AWS::CloudWatch::Alarm');
    assert.deepEqual(alarms.filter((a: any) => /over-20usd/.test(a.Properties.AlarmName)), []);
    assert.ok(!JSON.stringify(proxy(env)).includes('UserDailyBilledOver20'), env);
  }
});
