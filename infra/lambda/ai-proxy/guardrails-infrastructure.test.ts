import test from 'node:test';
import assert from 'node:assert/strict';
import { synthStack } from '../../test-support/stack-template.cjs';
import { loadTs } from '../../test-support/load-ts.cjs';

const { bedrockBudgetUsd } = loadTs('lib/ai-proxy-stack.ts');

const proxy = (envName: string, context: Record<string, unknown> = {}) => synthStack('lib/ai-proxy-stack.ts', 'AiProxyStack', (base: any, cdk: any) => ({
  envName,
  billingAlertEmail: 'alerts@example.test',
  kmsKey: cdk.aws_kms.Key.fromKeyArn(base, 'Key', 'arn:aws:kms:ap-southeast-1:111111111111:key/fixture'),
  userPool: cdk.aws_cognito.UserPool.fromUserPoolId(base, 'Pool', 'ap-southeast-1_fixture'),
  userPoolClient: cdk.aws_cognito.UserPoolClient.fromUserPoolClientId(base, 'Client', 'fixture-client'),
  userMetaTable: cdk.aws_dynamodb.Table.fromTableName(base, 'Users', 'fixture-users'),
  aiTables: Object.fromEntries(['usage', 'period', 'grants', 'config', 'credits'].map(k => [k, cdk.aws_dynamodb.Table.fromTableName(base, k, `fixture-ai-${k}`)])),
}), context);

const ofType = (template: any, type: string): any[] =>
  Object.values(template.Resources).filter((r: any) => r.Type === type);

const asList = (v: any): any[] => (Array.isArray(v) ? v : [v]);

const proxyRoleLogicalId = (template: any, env = 'sandbox'): string => {
  const found = Object.entries(template.Resources).filter(([, r]: any) =>
    r.Type === 'AWS::IAM::Role' && r.Properties.RoleName === `jarvis-${env}-ai-proxy`);
  assert.equal(found.length, 1);
  return found[0][0];
};

test('sandbox owns the Bedrock-only budget with alerts at 50, 80 and 100 percent', () => {
  const budgets = ofType(proxy('sandbox'), 'AWS::Budgets::Budget');
  assert.equal(budgets.length, 1);
  const { Budget, NotificationsWithSubscribers } = budgets[0].Properties;
  assert.equal(Budget.BudgetName, 'jarvis-bedrock-monthly');
  assert.equal(Budget.BudgetType, 'COST');
  assert.equal(Budget.TimeUnit, 'MONTHLY');
  assert.deepEqual(Budget.BudgetLimit, { Amount: 100, Unit: 'USD' });
  assert.deepEqual(Budget.CostFilters, { Service: ['Amazon Bedrock'] });
  // Credits and refunds would hide real Bedrock spend, so the alerts and the kill switch count only real cost.
  assert.equal(Budget.CostTypes.IncludeCredit, false);
  assert.equal(Budget.CostTypes.IncludeRefund, false);
  assert.deepEqual(NotificationsWithSubscribers.map((n: any) => n.Notification.Threshold), [50, 80, 100]);
  for (const n of NotificationsWithSubscribers) {
    assert.equal(n.Notification.NotificationType, 'ACTUAL');
    assert.equal(n.Notification.ThresholdType, 'PERCENTAGE');
    assert.equal(n.Notification.ComparisonOperator, 'GREATER_THAN');
    assert.deepEqual(n.Subscribers, [{ SubscriptionType: 'EMAIL', Address: 'alerts@example.test' }]);
  }
});

test('the 150 percent action applies the kill switch to the proxy role automatically', () => {
  const template = proxy('sandbox');
  const actions = ofType(template, 'AWS::Budgets::BudgetsAction');
  assert.equal(actions.length, 1);
  const a = actions[0].Properties;
  assert.equal(a.NotificationType, 'ACTUAL');
  assert.equal(a.ActionType, 'APPLY_IAM_POLICY');
  assert.deepEqual(a.ActionThreshold, { Type: 'PERCENTAGE', Value: 150 });
  assert.equal(a.ApprovalModel, 'AUTOMATIC');
  assert.deepEqual(a.Subscribers, [{ Type: 'EMAIL', Address: 'alerts@example.test' }]);
  assert.deepEqual(a.Definition.IamActionDefinition.Roles, [{ Ref: proxyRoleLogicalId(template) }]);
  const policies = ofType(template, 'AWS::IAM::ManagedPolicy').filter((p: any) => p.Properties.ManagedPolicyName === 'jarvis-bedrock-kill-switch');
  assert.equal(policies.length, 1);
  const killSwitchId = Object.keys(template.Resources).find(k => template.Resources[k] === policies[0]);
  assert.deepEqual(a.Definition.IamActionDefinition.PolicyArn, { Ref: killSwitchId });

  // The action hangs off the budget it names and cannot be created before it.
  const budgetId = Object.keys(template.Resources).find(k => template.Resources[k].Type === 'AWS::Budgets::Budget');
  assert.deepEqual(a.BudgetName, 'jarvis-bedrock-monthly');
  assert.ok(asList(actions[0].DependsOn).includes(budgetId), 'action depends on the budget');

  // Budgets may attach and detach only the kill switch, only on the proxy role.
  const roles = ofType(template, 'AWS::IAM::Role').filter((r: any) =>
    JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes('budgets.amazonaws.com'));
  assert.equal(roles.length, 1);
  assert.equal(a.ExecutionRoleArn['Fn::GetAtt'][0], Object.keys(template.Resources).find(k => template.Resources[k] === roles[0]));
  const budgetRoleId = a.ExecutionRoleArn['Fn::GetAtt'][0];
  const defaultPolicyId = Object.keys(template.Resources).find(k =>
    template.Resources[k].Type === 'AWS::IAM::Policy' && template.Resources[k].Properties.Roles.some((r: any) => r.Ref === budgetRoleId));
  assert.ok(defaultPolicyId, 'the budgets role has a policy');
  assert.ok(asList(actions[0].DependsOn).includes(defaultPolicyId), 'action waits for the role policy');
  const attached = ofType(template, 'AWS::IAM::Policy').filter((p: any) =>
    p.Properties.Roles.some((r: any) => r.Ref === a.ExecutionRoleArn['Fn::GetAtt'][0]));
  const stmts = attached.flatMap((p: any) => p.Properties.PolicyDocument.Statement);
  assert.equal(stmts.length, 1);
  assert.deepEqual(asList(stmts[0].Action).sort(), ['iam:AttachRolePolicy', 'iam:DetachRolePolicy']);
  assert.deepEqual(stmts[0].Resource, { 'Fn::GetAtt': [proxyRoleLogicalId(template), 'Arn'] });
  assert.deepEqual(stmts[0].Condition, { ArnEquals: { 'iam:PolicyARN': { Ref: killSwitchId } } });
});

test('the kill switch denies all Bedrock invocation and is not attached', () => {
  const template = proxy('sandbox');
  const policies = ofType(template, 'AWS::IAM::ManagedPolicy').filter((p: any) => p.Properties.ManagedPolicyName === 'jarvis-bedrock-kill-switch');
  assert.equal(policies.length, 1);
  const p = policies[0].Properties;
  assert.deepEqual(p.PolicyDocument.Statement.length, 1);
  const s = p.PolicyDocument.Statement[0];
  assert.equal(s.Effect, 'Deny');
  assert.equal(s.Action, 'bedrock:InvokeModel*');
  assert.equal(s.Resource, '*');
  for (const k of ['Roles', 'Users', 'Groups']) assert.equal(p[k], undefined, `${k} is not set`);
});

test('dev and prod each own a Bedrock budget and kill switch under their own names, acting on their own proxy role only', () => {
  const names = new Set<string>();
  for (const env of ['dev', 'prod']) {
    const template = proxy(env);
    const idOf = (resource: any) => Object.keys(template.Resources).find(k => template.Resources[k] === resource);
    const budgets = ofType(template, 'AWS::Budgets::Budget');
    assert.equal(budgets.length, 1, env);
    const { Budget, NotificationsWithSubscribers } = budgets[0].Properties;
    assert.equal(Budget.BudgetName, `jarvis-${env}-bedrock-monthly`);
    assert.equal(Budget.BudgetType, 'COST');
    assert.equal(Budget.TimeUnit, 'MONTHLY');
    // Without the context: prod's launch budget is US$200 (kill switch at US$300), dev's is US$20.
    assert.deepEqual(Budget.BudgetLimit, { Amount: env === 'prod' ? 200 : 20, Unit: 'USD' });
    // Bedrock spend carries no env, so this measures the whole account's Bedrock spend (infra/README.md says so).
    assert.deepEqual(Budget.CostFilters, { Service: ['Amazon Bedrock'] });
    assert.deepEqual([Budget.CostTypes.IncludeCredit, Budget.CostTypes.IncludeRefund], [false, false]);
    assert.deepEqual(NotificationsWithSubscribers.map((n: any) => [n.Notification.NotificationType, n.Notification.Threshold, n.Subscribers]),
      [50, 80, 100].map(t => ['ACTUAL', t, [{ SubscriptionType: 'EMAIL', Address: 'alerts@example.test' }]]));

    const policies = ofType(template, 'AWS::IAM::ManagedPolicy');
    assert.equal(policies.length, 1, env);
    assert.equal(policies[0].Properties.ManagedPolicyName, `jarvis-${env}-bedrock-kill-switch`);
    assert.deepEqual(policies[0].Properties.PolicyDocument.Statement, [{ Effect: 'Deny', Action: 'bedrock:InvokeModel*', Resource: '*' }]);
    for (const k of ['Roles', 'Users', 'Groups']) assert.equal(policies[0].Properties[k], undefined, `${env} ${k} is not set`);

    const actions = ofType(template, 'AWS::Budgets::BudgetsAction');
    assert.equal(actions.length, 1, env);
    const a = actions[0].Properties;
    assert.equal(a.BudgetName, `jarvis-${env}-bedrock-monthly`);
    assert.deepEqual([a.NotificationType, a.ActionType, a.ApprovalModel], ['ACTUAL', 'APPLY_IAM_POLICY', 'AUTOMATIC']);
    assert.deepEqual(a.ActionThreshold, { Type: 'PERCENTAGE', Value: 150 });
    assert.deepEqual(a.Subscribers, [{ Type: 'EMAIL', Address: 'alerts@example.test' }]);
    assert.deepEqual(a.Definition.IamActionDefinition, { PolicyArn: { Ref: idOf(policies[0]) }, Roles: [{ Ref: proxyRoleLogicalId(template, env) }] });
    assert.ok(asList(actions[0].DependsOn).includes(idOf(ofType(template, 'AWS::Budgets::Budget')[0])), 'action depends on the budget');

    // Budgets may attach and detach only this env's kill switch, only on this env's proxy role.
    const budgetRoleId = a.ExecutionRoleArn['Fn::GetAtt'][0];
    const stmts = ofType(template, 'AWS::IAM::Policy')
      .filter((p: any) => p.Properties.Roles.some((r: any) => r.Ref === budgetRoleId))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement);
    assert.equal(stmts.length, 1);
    assert.deepEqual(asList(stmts[0].Action).sort(), ['iam:AttachRolePolicy', 'iam:DetachRolePolicy']);
    assert.deepEqual(stmts[0].Resource, { 'Fn::GetAtt': [proxyRoleLogicalId(template, env), 'Arn'] });
    assert.deepEqual(stmts[0].Condition, { ArnEquals: { 'iam:PolicyARN': { Ref: idOf(policies[0]) } } });

    for (const name of [Budget.BudgetName, policies[0].Properties.ManagedPolicyName]) {
      assert.ok(!names.has(name), `${name} is used by one env only`);
      names.add(name);
    }
  }
  // Sandbox keeps the account-unique names it was deployed with, and no other env takes them.
  assert.ok(!names.has('jarvis-bedrock-monthly') && !names.has('jarvis-bedrock-kill-switch'));
});

test('the bedrockBudgetUsd context sets the budget of the env being synthesized; a wrong value stops synthesis', () => {
  for (const env of ['sandbox', 'dev', 'prod']) {
    for (const [given, amount] of [[250, 250], ['40', 40], [1, 1], [10_000, 10_000]] as const) {
      const template = proxy(env, { bedrockBudgetUsd: given });
      assert.deepEqual(ofType(template, 'AWS::Budgets::Budget')[0].Properties.Budget.BudgetLimit, { Amount: amount, Unit: 'USD' }, `${env} ${given}`);
      // The alerts and the kill switch stay percentages of whatever the budget is.
      assert.deepEqual(ofType(template, 'AWS::Budgets::BudgetsAction')[0].Properties.ActionThreshold, { Type: 'PERCENTAGE', Value: 150 });
    }
  }
  for (const odd of [0, -5, 1.5, 10_001, '', 'abc', '100usd', '1e3', true, null]) {
    assert.throws(() => proxy('prod', { bedrockBudgetUsd: odd }), /bedrockBudgetUsd must be a whole number of US dollars from 1 to 10000/, JSON.stringify(odd));
  }
});

test('each env has its own default Bedrock budget: sandbox US$100 as deployed, dev US$20, prod US$200', () => {
  const amount = (env: string) => ofType(proxy(env), 'AWS::Budgets::Budget')[0].Properties.Budget.BudgetLimit;
  assert.deepEqual(['sandbox', 'dev', 'prod'].map(amount), [100, 20, 200].map(Amount => ({ Amount, Unit: 'USD' })));
  assert.equal(bedrockBudgetUsd(undefined, 'prod'), 200);
  // An env with no default must be given a budget; it never gets another env's.
  assert.throws(() => bedrockBudgetUsd(undefined, 'staging'), /no default Bedrock budget for env "staging"/);
  assert.throws(() => bedrockBudgetUsd(undefined, 'constructor'), /no default Bedrock budget/);
  assert.equal(bedrockBudgetUsd(75, 'staging'), 75);
});

test('every env alarms on the per-user daily metric and notifies the AI alerts topic', () => {
  for (const env of ['sandbox', 'dev', 'prod']) {
    const template = proxy(env);
    const topics = ofType(template, 'AWS::SNS::Topic').filter((t: any) => t.Properties.TopicName === `jarvis-${env}-ai-alerts`);
    assert.equal(topics.length, 1);
    const topicId = Object.keys(template.Resources).find(k => template.Resources[k] === topics[0]);
    const subs = ofType(template, 'AWS::SNS::Subscription');
    assert.equal(subs.length, 1);
    assert.equal(subs[0].Properties.Protocol, 'email');
    assert.equal(subs[0].Properties.Endpoint, 'alerts@example.test');
    assert.deepEqual(subs[0].Properties.TopicArn, { Ref: topicId });
    const daily = ofType(template, 'AWS::CloudWatch::Alarm').filter((x: any) => x.Properties.AlarmName === `jarvis-${env}-ai-user-daily-high-spend`);
    assert.equal(daily.length, 1);
    const a = daily[0].Properties;
    assert.equal(a.Namespace, 'Jarvis/AiProxy');
    assert.equal(a.MetricName, 'UserDailyHighSpend');
    assert.deepEqual(a.Dimensions, [{ Name: 'Env', Value: env }]);
    assert.equal(a.Statistic, 'Sum');
    assert.equal(a.Period, 300);
    assert.equal(a.EvaluationPeriods, 1);
    assert.equal(a.Threshold, 1);
    assert.equal(a.ComparisonOperator, 'GreaterThanOrEqualToThreshold');
    assert.equal(a.TreatMissingData, 'notBreaching');
    assert.deepEqual(a.AlarmActions, [{ Ref: topicId }]);
  }
});

test('every env alarms when a served request could not be metered', () => {
  for (const env of ['sandbox', 'dev', 'prod']) {
    const template = proxy(env);
    const idOf = (resource: any) => Object.keys(template.Resources).find(k => template.Resources[k] === resource);
    const logGroups = ofType(template, 'AWS::Logs::LogGroup').filter((l: any) => l.Properties.LogGroupName === `/aws/lambda/jarvis-${env}-ai-proxy`);
    assert.equal(logGroups.length, 1);
    const filters = ofType(template, 'AWS::Logs::MetricFilter').filter((x: any) => x.Properties.MetricTransformations[0].MetricName === `MeterFailed-${env}`);
    assert.equal(filters.length, 1);
    const f = filters[0].Properties;
    assert.deepEqual(f.LogGroupName, { Ref: idOf(logGroups[0]) });
    assert.equal(f.FilterPattern, '{ ($.event = "converse") && ($.meterFailed IS TRUE) }');
    // The converse log has no env field, so the env is in the metric name; the filter reads only this env's log group.
    assert.deepEqual(f.MetricTransformations, [{ MetricNamespace: 'Jarvis/AiProxy', MetricName: `MeterFailed-${env}`, MetricValue: '1', Unit: 'Count' }]);

    const topic = ofType(template, 'AWS::SNS::Topic').find((t: any) => t.Properties.TopicName === `jarvis-${env}-ai-alerts`);
    const alarms = ofType(template, 'AWS::CloudWatch::Alarm').filter((a: any) => a.Properties.AlarmName === `jarvis-${env}-ai-meter-failed`);
    assert.equal(alarms.length, 1);
    const a = alarms[0].Properties;
    assert.equal(a.Namespace, 'Jarvis/AiProxy');
    assert.equal(a.MetricName, `MeterFailed-${env}`);
    assert.equal(a.Dimensions, undefined);
    assert.equal(a.Statistic, 'Sum');
    assert.equal(a.Period, 300);
    assert.equal(a.EvaluationPeriods, 1);
    assert.equal(a.Threshold, 1);
    assert.equal(a.ComparisonOperator, 'GreaterThanOrEqualToThreshold');
    assert.equal(a.TreatMissingData, 'notBreaching');
    assert.deepEqual(a.AlarmActions, [{ Ref: idOf(topic) }]);
  }
});

test('every env alarms on handled errors, which the Lambda Errors alarm cannot see', () => {
  for (const env of ['sandbox', 'dev', 'prod']) {
    const template = proxy(env);
    const idOf = (resource: any) => Object.keys(template.Resources).find(k => template.Resources[k] === resource);
    const logGroup = ofType(template, 'AWS::Logs::LogGroup').find((l: any) => l.Properties.LogGroupName === `/aws/lambda/jarvis-${env}-ai-proxy`);
    const filters = ofType(template, 'AWS::Logs::MetricFilter').filter((x: any) => x.Properties.MetricTransformations[0].MetricName === `HandledErrors-${env}`);
    assert.equal(filters.length, 1);
    const f = filters[0].Properties;
    assert.deepEqual(f.LogGroupName, { Ref: idOf(logGroup) });
    // A bad request is logged with status error too, but it is the client's fault and must not page.
    assert.ok(f.FilterPattern.includes('($.event = "converse") && ($.status = "error") && ($.code != "bad_request")'), f.FilterPattern);
    assert.ok(f.FilterPattern.includes('($.event = "jwks_unavailable")'), f.FilterPattern);
    assert.deepEqual(f.MetricTransformations, [{ MetricNamespace: 'Jarvis/AiProxy', MetricName: `HandledErrors-${env}`, MetricValue: '1', Unit: 'Count' }]);

    const topic = ofType(template, 'AWS::SNS::Topic').find((t: any) => t.Properties.TopicName === `jarvis-${env}-ai-alerts`);
    const alarms = ofType(template, 'AWS::CloudWatch::Alarm').filter((a: any) => a.Properties.AlarmName === `jarvis-${env}-ai-handled-errors`);
    assert.equal(alarms.length, 1);
    const a = alarms[0].Properties;
    assert.equal(a.Namespace, 'Jarvis/AiProxy');
    assert.equal(a.MetricName, `HandledErrors-${env}`);
    assert.equal(a.Dimensions, undefined);
    assert.equal(a.Statistic, 'Sum');
    assert.equal(a.Period, 300);
    assert.equal(a.EvaluationPeriods, 1);
    // Two in five minutes: one handled error can be a single user's bad moment, a second is a pattern.
    assert.equal(a.Threshold, 2);
    assert.equal(a.ComparisonOperator, 'GreaterThanOrEqualToThreshold');
    assert.equal(a.TreatMissingData, 'notBreaching');
    assert.deepEqual(a.AlarmActions, [{ Ref: idOf(topic) }]);
  }
});

test('every env alarms when the real-time global daily ceiling is reached', () => {
  for (const env of ['sandbox', 'dev', 'prod']) {
    const template = proxy(env);
    const topic = ofType(template, 'AWS::SNS::Topic').find((t: any) => t.Properties.TopicName === `jarvis-${env}-ai-alerts`);
    const topicId = Object.keys(template.Resources).find(k => template.Resources[k] === topic);
    const alarms = ofType(template, 'AWS::CloudWatch::Alarm').filter((x: any) => x.Properties.AlarmName === `jarvis-${env}-ai-global-daily-ceiling`);
    assert.equal(alarms.length, 1);
    const a = alarms[0].Properties;
    assert.equal(a.Namespace, 'Jarvis/AiProxy');
    assert.equal(a.MetricName, 'GlobalDailyCeilingReached');
    assert.deepEqual(a.Dimensions, [{ Name: 'Env', Value: env }]);
    assert.equal(a.Statistic, 'Sum');
    assert.equal(a.Period, 300);
    assert.equal(a.EvaluationPeriods, 1);
    assert.equal(a.Threshold, 1);
    assert.equal(a.ComparisonOperator, 'GreaterThanOrEqualToThreshold');
    assert.equal(a.TreatMissingData, 'notBreaching');
    assert.deepEqual(a.AlarmActions, [{ Ref: topicId }]);
  }
});

test('the proxy role still has no wildcard Bedrock Allow', () => {
  const template = proxy('sandbox');
  const bedrockAllows = ofType(template, 'AWS::IAM::Policy')
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
    .filter((s: any) => s.Effect === 'Allow' && asList(s.Action).some((a: string) => a.startsWith('bedrock:')));
  assert.ok(bedrockAllows.length > 0);
  for (const s of bedrockAllows) assert.ok(!asList(s.Resource).includes('*'), 'no wildcard resource');
  // The Deny lives only in the unattached kill-switch policy.
  const attachedDeny = ofType(template, 'AWS::IAM::Policy')
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
    .filter((s: any) => s.Effect === 'Deny');
  assert.deepEqual(attachedDeny, []);
});

test('every env alarms on proxy errors, throttles and invocation floods', () => {
  const expected = [
    // The handler catches everything, so one unhandled error is already a crash, a timeout or a broken deploy.
    { suffix: 'errors', metric: 'Errors', threshold: 1 },
    { suffix: 'throttles', metric: 'Throttles', threshold: 1 },
    { suffix: 'invocations-flood', metric: 'Invocations', threshold: 3000 },
  ];
  for (const env of ['sandbox', 'dev', 'prod']) {
    const template = proxy(env);
    const topicId = Object.keys(template.Resources).find(k =>
      template.Resources[k].Type === 'AWS::SNS::Topic' && template.Resources[k].Properties.TopicName === `jarvis-${env}-ai-alerts`);
    const fnId = Object.keys(template.Resources).find(k =>
      template.Resources[k].Type === 'AWS::Lambda::Function' && template.Resources[k].Properties.FunctionName === `jarvis-${env}-ai-proxy`);
    for (const e of expected) {
      const found = ofType(template, 'AWS::CloudWatch::Alarm').filter((x: any) => x.Properties.AlarmName === `jarvis-${env}-ai-proxy-${e.suffix}`);
      assert.equal(found.length, 1, e.suffix);
      const a = found[0].Properties;
      assert.equal(a.Namespace, 'AWS/Lambda');
      assert.equal(a.MetricName, e.metric);
      assert.deepEqual(a.Dimensions, [{ Name: 'FunctionName', Value: { Ref: fnId } }]);
      assert.equal(a.Statistic, 'Sum');
      assert.equal(a.Period, 300);
      assert.equal(a.EvaluationPeriods, 1);
      assert.equal(a.Threshold, e.threshold);
      assert.equal(a.ComparisonOperator, 'GreaterThanOrEqualToThreshold');
      assert.equal(a.TreatMissingData, 'notBreaching');
      assert.deepEqual(a.AlarmActions, [{ Ref: topicId }]);
    }
  }
});

test('the budget action role trusts Budgets only for this account', () => {
  const roles = ofType(proxy('sandbox'), 'AWS::IAM::Role').filter((r: any) =>
    JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes('budgets.amazonaws.com'));
  assert.equal(roles.length, 1);
  const statements = roles[0].Properties.AssumeRolePolicyDocument.Statement;
  assert.equal(statements.length, 1);
  assert.deepEqual(statements[0].Principal, { Service: 'budgets.amazonaws.com' });
  assert.equal(statements[0].Action, 'sts:AssumeRole');
  assert.deepEqual(statements[0].Condition, { StringEquals: { 'aws:SourceAccount': '111111111111' } });
});

test('in every env the kill switch acts at 150% of actual spend and can stop only that env\'s proxy', () => {
  const ENVS = ['sandbox', 'dev', 'prod'];
  // The names each env deploys under: sandbox keeps its first, unprefixed budget and policy names.
  const ownNames = (env: string) => env === 'sandbox'
    ? ['jarvis-sandbox-', 'jarvis-bedrock-monthly', 'jarvis-bedrock-kill-switch']
    : [`jarvis-${env}-`];
  for (const env of ENVS) {
    const template = proxy(env);
    const resources = template.Resources;
    const idOf = (resource: any) => Object.keys(resources).find(k => resources[k] === resource);

    // The action: one, automatic, at 150 percent of actual spend, applying an IAM policy.
    const actions = ofType(template, 'AWS::Budgets::BudgetsAction');
    assert.equal(actions.length, 1, env);
    const a = actions[0].Properties;
    assert.deepEqual([a.NotificationType, a.ActionType, a.ApprovalModel], ['ACTUAL', 'APPLY_IAM_POLICY', 'AUTOMATIC'], env);
    assert.deepEqual(a.ActionThreshold, { Type: 'PERCENTAGE', Value: 150 }, env);
    assert.equal(a.BudgetName, env === 'sandbox' ? 'jarvis-bedrock-monthly' : `jarvis-${env}-bedrock-monthly`);

    // Its target: exactly one role, no users or groups, and that role is the one this env's proxy Lambda runs as.
    const definition = a.Definition;
    assert.deepEqual(Object.keys(definition), ['IamActionDefinition'], env);
    assert.deepEqual(Object.keys(definition.IamActionDefinition).sort(), ['PolicyArn', 'Roles'], env);
    const roleId = proxyRoleLogicalId(template, env);
    assert.deepEqual(definition.IamActionDefinition.Roles, [{ Ref: roleId }], env);
    const proxyFns = ofType(template, 'AWS::Lambda::Function').filter((f: any) => f.Properties.Role?.['Fn::GetAtt']?.[0] === roleId);
    assert.deepEqual(proxyFns.map((f: any) => f.Properties.FunctionName), [`jarvis-${env}-ai-proxy`], env);

    // What it attaches: a Deny on Bedrock invocation only, defined in this template and attached to nothing at deploy.
    const killId = definition.IamActionDefinition.PolicyArn.Ref;
    const kill = resources[killId];
    assert.equal(kill?.Type, 'AWS::IAM::ManagedPolicy', env);
    assert.deepEqual(kill.Properties.PolicyDocument.Statement, [{ Effect: 'Deny', Action: 'bedrock:InvokeModel*', Resource: '*' }], env);
    for (const k of ['Roles', 'Users', 'Groups']) assert.equal(kill.Properties[k], undefined, `${env} ${k}`);

    // Who can apply it: Budgets, through a role whose only permission is attach/detach of that policy on that role.
    const execId = a.ExecutionRoleArn['Fn::GetAtt'][0];
    const execStatements = ofType(template, 'AWS::IAM::Policy')
      .filter((p: any) => p.Properties.Roles.some((r: any) => r.Ref === execId))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement);
    assert.deepEqual(execStatements, [{
      Effect: 'Allow',
      Action: ['iam:AttachRolePolicy', 'iam:DetachRolePolicy'],
      Resource: { 'Fn::GetAtt': [roleId, 'Arn'] },
      Condition: { ArnEquals: { 'iam:PolicyARN': { Ref: killId } } },
    }], env);
    // No other statement anywhere in the stack can attach or detach a role policy.
    const attachers = ofType(template, 'AWS::IAM::Policy')
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
      .filter((st: any) => asList(st.Action).some((x: string) => /^iam:(Attach|Detach|Put|Delete)Role/.test(x)));
    assert.equal(attachers.length, 1, env);

    // Everything the action, the kill switch and the execution role point at lives in this template: no imports,
    // no literal ARNs, so no other env's role or policy can be named.
    const pieces = JSON.stringify([actions[0], kill, resources[execId], ...ofType(template, 'AWS::IAM::Policy').filter((p: any) => p.Properties.Roles.some((r: any) => r.Ref === execId))]);
    assert.ok(!pieces.includes('Fn::ImportValue'), env);
    assert.ok(!/"arn:/.test(pieces), env);
    for (const [, ref] of pieces.matchAll(/"Ref":"([^"]+)"/g)) assert.ok(ref.startsWith('AWS::') || ref in resources, `${env} ${ref}`);
    for (const [, ref] of pieces.matchAll(/"Fn::GetAtt":\["([^"]+)"/g)) assert.ok(ref in resources, `${env} ${ref}`);

    // And no other env's names appear anywhere in this env's stack.
    const whole = JSON.stringify(template);
    for (const other of ENVS.filter(e => e !== env)) {
      for (const name of ownNames(other)) assert.ok(!whole.includes(name), `${env} template mentions ${name}`);
    }
  }
});
