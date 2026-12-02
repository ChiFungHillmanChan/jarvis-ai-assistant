import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentTemplate } from '../../test-support/payment-template.cjs';
import { appStackIds, meFunctionEnvironment } from '../../test-support/app-stacks.cjs';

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
const grantsWrites = (template: any): string[] => {
  const role = meFunction(template).Properties.Role['Fn::GetAtt'][0];
  return ofType(template, 'AWS::IAM::Policy')
    .filter((p: any) => p.Properties.Roles.some((r: any) => r.Ref === role))
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
    .filter((s: any) => JSON.stringify(s.Resource).includes('fixture-ai-grants'))
    .flatMap((s: any) => (Array.isArray(s.Action) ? s.Action : [s.Action]))
    .filter((a: string) => !/^dynamodb:(BatchGet|Get|Query|Scan|ConditionCheck|Describe)/.test(a));
};

test('with automatic trials on, the me function may put a grant and nothing else on the grants table', () => {
  const template = paymentTemplate({}, { aiAutoTrial: true });
  assert.equal(meFunction(template).Properties.Environment.Variables.AI_AUTO_TRIAL, 'on');
  assert.deepEqual(grantsWrites(template), ['dynamodb:PutItem']);
});

test('the trial write also gets the encrypt permissions a customer-key grants table needs', () => {
  // The fixture tables above have no key, so this one is built the way the Data stack builds it.
  const template = paymentTemplate({}, (base: any, cdk: any) => ({
    aiAutoTrial: true,
    aiTables: {
      ...Object.fromEntries(['usage', 'period', 'config'].map(k => [k, cdk.aws_dynamodb.Table.fromTableName(base, `keyed-${k}`, `fixture-ai-${k}`)])),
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
  assert.deepEqual(grantsWrites(template), []);
});

test('automatic trials are on only in the env that runs the AI proxy', () => {
  assert.ok(appStackIds('sandbox').includes('Jarvis-sandbox-AiProxy'));
  assert.equal(meFunctionEnvironment('sandbox').AI_AUTO_TRIAL, 'on');
  for (const env of ['dev', 'prod']) {
    assert.ok(!appStackIds(env).some((id: string) => id.endsWith('-AiProxy')), env);
    assert.equal(meFunctionEnvironment(env).AI_AUTO_TRIAL, undefined, env);
  }
});
