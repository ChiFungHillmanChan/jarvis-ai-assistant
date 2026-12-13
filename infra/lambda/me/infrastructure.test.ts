import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentTemplate } from '../../test-support/payment-template.cjs';
import { appStackIds, meFunctionEnvironment, proxyFunctionEnvironment } from '../../test-support/app-stacks.cjs';

const ofType = (template: any, type: string): any[] =>
  Object.values(template.Resources).filter((r: any) => r.Type === type);

test('POST /me/ai-access-request needs a Cognito access token and is throttled', () => {
  const template = paymentTemplate();
  const routes = ofType(template, 'AWS::ApiGatewayV2::Route').filter((r: any) => r.Properties.RouteKey === 'POST /me/ai-access-request');
  assert.equal(routes.length, 1);
  assert.equal(routes[0].Properties.AuthorizationType, 'JWT');
  assert.deepEqual(routes[0].Properties.AuthorizationScopes, ['openid']);
  const stage = ofType(template, 'AWS::ApiGatewayV2::Stage')[0];
  assert.deepEqual(stage.Properties.RouteSettings['POST /me/ai-access-request'], { ThrottlingRateLimit: 2, ThrottlingBurstLimit: 5 });
});

test('a new access request may publish to its env\'s credit-alerts topic only, and look up the requester\'s email', () => {
  const template = paymentTemplate();
  const topics = Object.entries(template.Resources).filter(([, r]: any) => r.Type === 'AWS::SNS::Topic' && r.Properties.TopicName === 'jarvis-sandbox-credit-alerts');
  assert.equal(topics.length, 1);
  const [topicId] = topics[0];
  const fn = ofType(template, 'AWS::Lambda::Function').find((f: any) => f.Properties.FunctionName === 'jarvis-sandbox-ai-access-request');
  const vars = fn.Properties.Environment.Variables;
  assert.deepEqual([vars.ENV_NAME, vars.ACCESS_ALERT_TOPIC_ARN, vars.USER_POOL_ID], ['sandbox', { Ref: topicId }, 'ap-southeast-1_fixture']);
  const role = fn.Properties.Role['Fn::GetAtt'][0];
  const statements = ofType(template, 'AWS::IAM::Policy')
    .filter((p: any) => p.Properties.Roles.some((r: any) => r.Ref === role))
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement);
  const publish = statements.filter((st: any) => JSON.stringify(st.Action).includes('sns:'));
  assert.deepEqual(publish, [{ Action: 'sns:Publish', Effect: 'Allow', Resource: { Ref: topicId } }]);
  const cognito = statements.filter((st: any) => JSON.stringify(st.Action).includes('cognito-idp:'));
  // AdminGetUser only, and only on this env's user pool.
  assert.deepEqual(cognito.map((st: any) => [st.Action, st.Resource]), [['cognito-idp:AdminGetUser',
    { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':cognito-idp:ap-southeast-1:111111111111:userpool/ap-southeast-1_fixture']] }]]);
  // It reads the grants table (to skip users who already have access) and writes nothing there.
  assert.equal(vars.AI_GRANTS_TABLE, 'fixture-ai-grants');
  const grantsArn = { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':dynamodb:ap-southeast-1:111111111111:table/fixture-ai-grants']] };
  const onGrants = statements.filter((st: any) => JSON.stringify(st.Resource) === JSON.stringify([grantsArn]) || JSON.stringify(st.Resource) === JSON.stringify(grantsArn));
  assert.ok(onGrants.length > 0);
  assert.deepEqual(onGrants.flatMap((st: any) => [].concat(st.Action)), ['dynamodb:Query']);
  // A failed or late alert is counted from its EMF log line and alarms on the same topic.
  const alarms = ofType(template, 'AWS::CloudWatch::Alarm').filter((al: any) => al.Properties.AlarmName === 'jarvis-sandbox-access-request-alert-failed');
  assert.equal(alarms.length, 1);
  const al = alarms[0].Properties;
  assert.deepEqual([al.Namespace, al.MetricName, al.Dimensions, al.Statistic, al.Period, al.Threshold, al.ComparisonOperator, al.EvaluationPeriods, al.TreatMissingData, al.AlarmActions],
    ['Jarvis/AccessRequests', 'AlertFailed', [{ Name: 'Env', Value: 'sandbox' }], 'Sum', 300, 1, 'GreaterThanOrEqualToThreshold', 1, 'notBreaching', [{ Ref: topicId }]]);
  // The topic emails the founder, who is its only subscriber when billingAlertEmail is set.
  const subs = ofType(template, 'AWS::SNS::Subscription').filter((sub: any) => sub.Properties.TopicArn?.Ref === topicId);
  assert.ok(subs.every((sub: any) => sub.Properties.Protocol === 'email'));
});

test('the me function reads the AI tables and may write user-meta', () => {
  const template = paymentTemplate();
  const me = ofType(template, 'AWS::Lambda::Function').find((f: any) => f.Properties.FunctionName === 'jarvis-sandbox-me');
  assert.ok(me, 'me function exists');
  const vars = me.Properties.Environment.Variables;
  assert.equal(vars.AI_GRANTS_TABLE, 'fixture-ai-grants');
  assert.equal(vars.AI_PERIOD_TABLE, 'fixture-ai-period');
  assert.equal(vars.AI_CONFIG_TABLE, 'fixture-ai-config');
  const role = me.Properties.Role['Fn::GetAtt'][0];
  const policy = ofType(template, 'AWS::IAM::Policy').find((p: any) => p.Properties.Roles.some((r: any) => r.Ref === role));
  assert.ok(policy, 'me role has a policy');
  const actions = policy.Properties.PolicyDocument.Statement.flatMap((s: any) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
  assert.ok(actions.includes('dynamodb:UpdateItem'));
});

test('the access-request function exists and may write user-meta', () => {
  const template = paymentTemplate();
  const fn = ofType(template, 'AWS::Lambda::Function').find((f: any) => f.Properties.FunctionName === 'jarvis-sandbox-ai-access-request');
  assert.ok(fn, 'access-request function exists');
  assert.equal(fn.Properties.Environment.Variables.USER_META_TABLE, 'fixture-users');
  const role = fn.Properties.Role['Fn::GetAtt'][0];
  const policy = ofType(template, 'AWS::IAM::Policy').find((p: any) => p.Properties.Roles.some((r: any) => r.Ref === role));
  const actions = policy.Properties.PolicyDocument.Statement.flatMap((s: any) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
  assert.ok(actions.includes('dynamodb:UpdateItem'));
  assert.ok(actions.includes('dynamodb:GetItem'));
});

const meFunction = (template: any) => ofType(template, 'AWS::Lambda::Function').find((f: any) => f.Properties.FunctionName === 'jarvis-sandbox-me');
const meStatements = (template: any, table: string): any[] => {
  const role = meFunction(template).Properties.Role['Fn::GetAtt'][0];
  return ofType(template, 'AWS::IAM::Policy')
    .filter((p: any) => p.Properties.Roles.some((r: any) => r.Ref === role))
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
    .filter((s: any) => JSON.stringify(s.Resource).includes(table));
};
const READS = /^dynamodb:(BatchGet|Get|Query|Scan|ConditionCheck|Describe)/;
/** Every action on the table that is not a read, each with the condition its statement carries. */
const writes = (template: any, table: string): [string, unknown][] =>
  meStatements(template, table)
    .flatMap((s: any) => (Array.isArray(s.Action) ? s.Action : [s.Action]).map((a: string): [string, unknown] => [a, s.Condition ?? null]))
    .filter(([a]) => !READS.test(a));

test('with automatic trials on, the me function may put a grant and update only the day counter row of the grants table', () => {
  const template = paymentTemplate({}, { aiAutoTrial: true });
  assert.equal(meFunction(template).Properties.Environment.Variables.AI_AUTO_TRIAL, 'on');
  assert.deepEqual(writes(template, 'fixture-ai-grants'), [
    ['dynamodb:PutItem', null],
    // UpdateItem reaches no user's grant: only the reserved partition that counts a day's automatic trials.
    ['dynamodb:UpdateItem', { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['#auto-trial-day'] } }],
  ]);
});

test('the me function can never write the usage counters: it only reads the period table', () => {
  // /me reports usage; only the proxy may change it. A write permission here would let a status read alter billing.
  for (const props of [{}, { aiAutoTrial: true }]) {
    const template = paymentTemplate({}, props);
    const period = meStatements(template, 'fixture-ai-period');
    assert.ok(period.length > 0, 'the read grant exists');
    assert.deepEqual(writes(template, 'fixture-ai-period'), [], JSON.stringify(props));
    assert.deepEqual(writes(template, 'fixture-ai-config'), [], JSON.stringify(props));
    assert.deepEqual(meStatements(template, 'fixture-ai-usage'), [], 'and it has no access to the usage table at all');
    for (const s of period) assert.equal(s.Effect, 'Allow');
  }
});

test('the trial write also gets the encrypt permissions a customer-key grants table needs', () => {
  // The fixture tables above have no key, so this one is built the way the Data stack builds it.
  const template = paymentTemplate({}, (base: any, cdk: any) => ({
    aiAutoTrial: true,
    aiTables: {
      ...Object.fromEntries(['usage', 'period', 'config', 'credits'].map(k => [k, cdk.aws_dynamodb.Table.fromTableName(base, `keyed-${k}`, `fixture-ai-${k}`)])),
      grants: new cdk.aws_dynamodb.Table(base, 'KeyedGrants', {
        partitionKey: { name: 'userId', type: cdk.aws_dynamodb.AttributeType.STRING },
        sortKey: { name: 'grantId', type: cdk.aws_dynamodb.AttributeType.STRING },
        encryption: cdk.aws_dynamodb.TableEncryption.CUSTOMER_MANAGED,
        encryptionKey: cdk.aws_kms.Key.fromKeyArn(base, 'GrantsKey', 'arn:aws:kms:ap-southeast-1:111111111111:key/fixture-grants'),
      }),
    },
  }));
  const role = meFunction(template).Properties.Role['Fn::GetAtt'][0];
  const kmsActions = ofType(template, 'AWS::IAM::Policy')
    .filter((p: any) => p.Properties.Roles.some((r: any) => r.Ref === role))
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
    .filter((s: any) => JSON.stringify(s.Resource).includes('key/fixture-grants'))
    .flatMap((s: any) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
  for (const action of ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey*']) assert.ok(kmsActions.includes(action), `${action} in ${kmsActions.join(' ')}`);
});

test('without automatic trials the me function cannot write the grants table', () => {
  const template = paymentTemplate();
  assert.equal(meFunction(template).Properties.Environment.Variables.AI_AUTO_TRIAL, undefined);
  assert.deepEqual(writes(template, 'fixture-ai-grants'), []);
});

test('every env runs the AI proxy, and with it the automatic trial', () => {
  for (const env of ['sandbox', 'dev', 'prod']) {
    assert.ok(appStackIds(env).includes(`Jarvis-${env}-AiProxy`), env);
    assert.equal(meFunctionEnvironment(env).AI_AUTO_TRIAL, 'on', env);
  }
});

test('only prod limits the automatic trial to the website\'s waitlist, in /me and in the proxy alike', () => {
  for (const env of ['sandbox', 'dev']) {
    assert.equal(meFunctionEnvironment(env).WAITLIST_TABLE, undefined, env);
    assert.equal(proxyFunctionEnvironment(env).WAITLIST_TABLE, undefined, env);
  }
  assert.equal(meFunctionEnvironment('prod').WAITLIST_TABLE, 'jarvis-website-beta-production');
  assert.equal(proxyFunctionEnvironment('prod').WAITLIST_TABLE, 'jarvis-website-beta-production');
});

test('with a waitlist table, the me function may only read one item of it', () => {
  const template = paymentTemplate({}, { aiAutoTrial: true, waitlistTableName: 'fixture-waitlist' });
  assert.equal(meFunction(template).Properties.Environment.Variables.WAITLIST_TABLE, 'fixture-waitlist');
  assert.deepEqual(meStatements(template, 'fixture-waitlist').map((st: any) => [st.Effect, st.Action]), [['Allow', 'dynamodb:GetItem']]);
  // Without one, /me has no access to it.
  const plain = paymentTemplate({}, { aiAutoTrial: true });
  assert.equal(meFunction(plain).Properties.Environment.Variables.WAITLIST_TABLE, undefined);
  assert.deepEqual(meStatements(plain, 'waitlist'), []);
});
