import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { synthStack } from '../../test-support/stack-template.cjs';
import { functionNames } from '../../test-support/app-stacks.cjs';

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

test('a prod digest that could not be sent raises an alarm on the alert topic', () => {
  for (const env of ['prod']) {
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
