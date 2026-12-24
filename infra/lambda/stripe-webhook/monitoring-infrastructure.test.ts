import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentTemplate } from '../../test-support/payment-template.cjs';

const ENVS = ['sandbox', 'dev', 'prod'];

const templates = new Map<string, any>();
/** The Payment stack of one env, synthesised once. */
const payment = (envName: string): any => {
  if (!templates.has(envName)) templates.set(envName, paymentTemplate({}, { envName, billingAlertEmail: 'alerts@example.test', aiAutoTrial: true }));
  return templates.get(envName);
};

const entries = (template: any, type: string): [string, any][] =>
  (Object.entries(template.Resources) as [string, any][]).filter(([, r]) => r.Type === type);
const ofType = (template: any, type: string): any[] => entries(template, type).map(([, r]) => r);
const functionId = (template: any, name: string): string => {
  const found = entries(template, 'AWS::Lambda::Function').find(([, f]) => f.Properties.FunctionName === name);
  assert.ok(found, name);
  return found[0];
};
const topicId = (template: any, env: string): string => {
  // The one topic the stack already had: its email subscription is confirmed, a new topic's would not be.
  const topics = entries(template, 'AWS::SNS::Topic');
  assert.deepEqual(topics.map(([, t]) => t.Properties.TopicName), [`jarvis-${env}-credit-alerts`]);
  return topics[0][0];
};
const alarm = (template: any, name: string): any => {
  const found = ofType(template, 'AWS::CloudWatch::Alarm').filter((a: any) => a.Properties.AlarmName === name);
  assert.equal(found.length, 1, name);
  return found[0].Properties;
};
/** What every alarm here shares: a Sum over one period at or above the threshold, quiet without data, emailed through the topic. */
const fires = (a: any) => [a.Statistic, a.Period, a.EvaluationPeriods, a.Threshold, a.ComparisonOperator, a.TreatMissingData];
const AT = (threshold: number, period = 300) => ['Sum', period, 1, threshold, 'GreaterThanOrEqualToThreshold', 'notBreaching'];

test('GET /me counts created trials, refused trials and its own 5xx answers from its log group', () => {
  for (const env of ENVS) {
    const template = payment(env);
    const me = functionId(template, `jarvis-${env}-me`);
    // The log group is the one the retention custom resource reports, so each filter is created after the group exists.
    const [retentionId] = entries(template, 'Custom::LogRetention').find(([, r]) => JSON.stringify(r.Properties.LogGroupName).includes(`"Ref":"${me}"`))!;
    const filters = Object.fromEntries(ofType(template, 'AWS::Logs::MetricFilter').map((f: any) => [f.Properties.MetricTransformations[0].MetricName, f.Properties]));
    for (const [name, pattern] of [
      ['TrialCreated', '{ $.event = "auto_trial_created" }'],
      ['TrialRefused', '{ $.event = "auto_trial_refused" }'],
      ['MeFailed', '{ $.event = "me_failed" }'],
    ]) {
      const f = filters[`${name}-${env}`];
      assert.ok(f, `${name}-${env}`);
      assert.equal(f.FilterPattern, pattern, name);
      // The same namespace and names as the proxy's filters, so a trial counts once whichever function gave it.
      assert.deepEqual(f.MetricTransformations, [{ MetricNamespace: 'Jarvis/AiProxy', MetricName: `${name}-${env}`, MetricValue: '1', Unit: 'Count' }], name);
      assert.ok(JSON.stringify(f.LogGroupName).includes(`"Fn::GetAtt":["${retentionId}","LogGroupName"]`), `${name} reads the /me log group`);
    }
    const topic = topicId(template, env);
    for (const [suffix, metric] of [['me-failed', `MeFailed-${env}`]]) {
      const a = alarm(template, `jarvis-${env}-${suffix}`);
      assert.deepEqual([a.Namespace, a.MetricName, a.Dimensions, ...fires(a), a.AlarmActions], ['Jarvis/AiProxy', metric, undefined, ...AT(1), [{ Ref: topic }]], suffix);
      assert.ok(a.AlarmDescription, suffix);
    }
    // Trials are alarmed on by the AI proxy stack only: a second alarm here on the same metric would send every email twice.
    for (const name of ['TrialCreated', 'TrialRefused']) {
      assert.deepEqual(ofType(template, 'AWS::CloudWatch::Alarm').filter((a: any) => a.Properties.MetricName === `${name}-${env}`), [], name);
    }
  }
});

test('an unhandled error in any function behind the API raises an alarm', () => {
  for (const env of ENVS) {
    const template = payment(env);
    const topic = topicId(template, env);
    for (const name of ['me', 'stripe-webhook', 'stripe-checkout', 'stripe-topup', 'stripe-portal', 'ai-access-request', 'ai-history']) {
      const a = alarm(template, `jarvis-${env}-${name}-errors`);
      assert.deepEqual(
        [a.Namespace, a.MetricName, a.Dimensions, ...fires(a), a.AlarmActions],
        ['AWS/Lambda', 'Errors', [{ Name: 'FunctionName', Value: { Ref: functionId(template, `jarvis-${env}-${name}`) } }], ...AT(1), [{ Ref: topic }]],
        name,
      );
    }
  }
});

test('a billing failure and a webhook with a bad signature raise an alarm from the metrics the functions write', () => {
  for (const env of ENVS) {
    const template = payment(env);
    const topic = topicId(template, env);
    for (const [suffix, metric] of [['billing-failure', 'BillingFailure'], ['webhook-invalid-signature', 'WebhookInvalidSignature']]) {
      const a = alarm(template, `jarvis-${env}-${suffix}`);
      // Env only: the functions also write BillingFailure per function, which is for the dashboard.
      assert.deepEqual([a.Namespace, a.MetricName, a.Dimensions, ...fires(a), a.AlarmActions], ['Jarvis/Billing', metric, [{ Name: 'Env', Value: env }], ...AT(1), [{ Ref: topic }]], suffix);
      assert.ok(a.AlarmDescription, suffix);
    }
  }
});

test('a 5xx answer from the HTTP API raises an alarm', () => {
  for (const env of ENVS) {
    const template = payment(env);
    const [[apiId]] = entries(template, 'AWS::ApiGatewayV2::Api');
    const a = alarm(template, `jarvis-${env}-api-5xx`);
    assert.deepEqual([a.Namespace, a.MetricName, a.Dimensions, ...fires(a), a.AlarmActions], ['AWS/ApiGateway', '5xx', [{ Name: 'ApiId', Value: { Ref: apiId } }], ...AT(1), [{ Ref: topicId(template, env) }]]);
  }
});

test('the API stage writes an access log that identifies nobody, kept 30 days', () => {
  for (const env of ENVS) {
    const template = payment(env);
    const groups = entries(template, 'AWS::Logs::LogGroup');
    assert.equal(groups.length, 1, 'the access log is the only log group the stack declares');
    const [groupId, group] = groups[0];
    assert.equal(group.Properties.LogGroupName, `/aws/vendedlogs/apigateway/jarvis-${env}-payments`);
    assert.equal(group.Properties.RetentionInDays, 30);
    const [[, stage]] = entries(template, 'AWS::ApiGatewayV2::Stage');
    assert.deepEqual(stage.Properties.AccessLogSettings.DestinationArn, { 'Fn::GetAtt': [groupId, 'Arn'] });
    const format = stage.Properties.AccessLogSettings.Format;
    // One JSON object per line, every value quoted: a variable with no value prints "-", which must stay valid JSON.
    assert.deepEqual(JSON.parse(format), {
      requestId: '$context.requestId',
      routeKey: '$context.routeKey',
      status: '$context.status',
      responseLatency: '$context.responseLatency',
      integrationStatus: '$context.integrationStatus',
    });
    // No source IP, no user agent, no authorizer claim, no path or query string: nothing about the caller.
    assert.deepEqual(format.match(/\$context\.[A-Za-z.]+/g).sort(), ['$context.integrationStatus', '$context.requestId', '$context.responseLatency', '$context.routeKey', '$context.status']);
    assert.ok(!/identity|sourceIp|userAgent|authorizer|path|domain|\$request/i.test(format), format);
  }
});

test('requests refused by a throttle are counted from the access log and alarm at 20 in five minutes', () => {
  for (const env of ENVS) {
    const template = payment(env);
    const [[groupId]] = entries(template, 'AWS::Logs::LogGroup');
    const filters = ofType(template, 'AWS::Logs::MetricFilter').filter((f: any) => f.Properties.MetricTransformations[0].MetricName === `ApiThrottled-${env}`);
    assert.equal(filters.length, 1);
    assert.deepEqual(filters[0].Properties.LogGroupName, { Ref: groupId });
    // The access log writes status as a string (see the format above).
    assert.equal(filters[0].Properties.FilterPattern, '{ $.status = "429" }');
    assert.deepEqual(filters[0].Properties.MetricTransformations, [{ MetricNamespace: 'Jarvis/Billing', MetricName: `ApiThrottled-${env}`, MetricValue: '1', Unit: 'Count' }]);
    const a = alarm(template, `jarvis-${env}-api-throttled`);
    assert.deepEqual([a.Namespace, a.MetricName, a.Dimensions, ...fires(a), a.AlarmActions], ['Jarvis/Billing', `ApiThrottled-${env}`, undefined, ...AT(20), [{ Ref: topicId(template, env) }]]);
  }
});

test('each route has its own throttle, so one caller cannot empty a bucket the other routes share', () => {
  // Audit id shared-route-throttle-lockout.
  const READ = { ThrottlingRateLimit: 50, ThrottlingBurstLimit: 100 };
  const TO_STRIPE = { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 };
  for (const env of ENVS) {
    const template = payment(env);
    const [[stageId, stage]] = entries(template, 'AWS::ApiGatewayV2::Stage');
    assert.deepEqual(stage.Properties.RouteSettings, {
      'GET /me': READ,
      'GET /usage': READ,
      'GET /billing/history': READ,
      'POST /checkout': TO_STRIPE,
      'POST /portal': TO_STRIPE,
      'POST /topup': TO_STRIPE,
      // Its own bucket: Stripe's events are never refused because app users emptied another route's.
      'POST /stripe/webhook': READ,
      // Not a read and not a call to Stripe: one request per user per day, unchanged.
      'POST /me/ai-access-request': { ThrottlingRateLimit: 2, ThrottlingBurstLimit: 5 },
    });
    // Every route this stack declares is named, and the stage waits for each: API Gateway refuses a setting for a route that does not exist yet.
    const routes = entries(template, 'AWS::ApiGatewayV2::Route');
    assert.deepEqual(routes.map(([, r]) => r.Properties.RouteKey).sort(), Object.keys(stage.Properties.RouteSettings).sort());
    for (const [routeId, route] of routes) assert.ok(template.Resources[stageId].DependsOn.includes(routeId), route.Properties.RouteKey);
    // What a route added elsewhere inherits (GET /v1/registry of the Registry stack) stays as it was.
    assert.deepEqual(stage.Properties.DefaultRouteSettings, { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 });
  }
});

test('the four functions that call Stripe may run for 25 seconds; the others keep their timeouts', () => {
  const template = payment('prod');
  const timeout = (name: string) => template.Resources[functionId(template, `jarvis-prod-${name}`)].Properties.Timeout;
  for (const name of ['stripe-webhook', 'stripe-checkout', 'stripe-topup', 'stripe-portal']) assert.equal(timeout(name), 25, name);
  // Below API Gateway's 30 second limit for an integration, and far below the 120 second billing lock.
  assert.deepEqual(['me', 'ai-history', 'ai-access-request', 'ai-credit-maintenance'].map(timeout), [5, 5, 5, 300]);
});

test('the prod Stripe secret outlives the stack, and its generated placeholder is never edited', () => {
  for (const env of ENVS) {
    const [[, secret]] = entries(payment(env), 'AWS::SecretsManager::Secret');
    const kept = env === 'prod' ? 'Retain' : 'Delete';
    assert.deepEqual([secret.DeletionPolicy, secret.UpdateReplacePolicy], [kept, kept], env);
    assert.equal(secret.Properties.Name, `jarvis/${env}/stripe`);
    // Audit id DATA-08. This block is pinned, byte for byte. The real key and signing secret are written into the
    // secret by hand after the first deploy; any change to GenerateSecretString makes CloudFormation generate the
    // value again and overwrite them with this placeholder, which stops checkout, the portal and the webhook.
    assert.deepEqual(secret.Properties.GenerateSecretString, {
      GenerateStringKey: 'placeholder',
      SecretStringTemplate: '{"webhookSecret":"PLACEHOLDER_whsec_xxx","apiKey":"PLACEHOLDER_sk_test_xxx"}',
    }, env);
    assert.deepEqual(Object.keys(secret.Properties).sort(), ['Description', 'GenerateSecretString', 'Name'], env);
  }
});
