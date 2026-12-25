import test from 'node:test';
import assert from 'node:assert/strict';
import { synthStack } from '../../test-support/stack-template.cjs';

const proxy = (extra: Record<string, unknown> = {}) => synthStack('lib/ai-proxy-stack.ts', 'AiProxyStack', (base: any, cdk: any) => ({
  ...extra,
  envName: 'sandbox',
  billingAlertEmail: 'alerts@example.test',
  kmsKey: cdk.aws_kms.Key.fromKeyArn(base, 'Key', 'arn:aws:kms:ap-southeast-1:111111111111:key/fixture'),
  userPool: cdk.aws_cognito.UserPool.fromUserPoolId(base, 'Pool', 'ap-southeast-1_fixture'),
  userPoolClient: cdk.aws_cognito.UserPoolClient.fromUserPoolClientId(base, 'Client', 'fixture-client'),
  userMetaTable: cdk.aws_dynamodb.Table.fromTableName(base, 'Users', 'fixture-users'),
  aiTables: Object.fromEntries(['usage', 'period', 'grants', 'config', 'credits'].map(k => [k, cdk.aws_dynamodb.Table.fromTableName(base, k, `fixture-ai-${k}`)])),
}));

const data = () => synthStack('lib/data-stack.ts', 'DataStack', (base: any, cdk: any) => ({
  envName: 'sandbox',
  kmsKey: cdk.aws_kms.Key.fromKeyArn(base, 'Key', 'arn:aws:kms:ap-southeast-1:111111111111:key/fixture'),
}));

const ofType = (template: any, type: string): any[] =>
  Object.values(template.Resources).filter((r: any) => r.Type === type);

const allowStatements = (template: any): any[] =>
  ofType(template, 'AWS::IAM::Policy')
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
    .filter((s: any) => s.Effect === 'Allow');

const asList = (v: any): any[] => (Array.isArray(v) ? v : [v]);

test('the proxy streams through a Function URL with the spec limits', () => {
  const template = proxy();
  const fns = ofType(template, 'AWS::Lambda::Function').filter((f: any) => f.Properties.FunctionName === 'jarvis-sandbox-ai-proxy');
  assert.equal(fns.length, 1);
  const fn = fns[0].Properties;
  assert.equal(fn.Runtime, 'nodejs24.x');
  assert.equal(fn.Timeout, 300);
  assert.equal(fn.MemorySize, 512);
  assert.equal(fn.ReservedConcurrentExecutions, 50);
  const vars = fn.Environment.Variables;
  assert.equal(vars.USER_POOL_CLIENT_ID, 'fixture-client');
  assert.equal(vars.USER_POOL_ID, 'ap-southeast-1_fixture');
  assert.equal(vars.ENV, 'sandbox');
  assert.equal(vars.USER_META_TABLE, 'fixture-users');
  for (const [name, table] of [['AI_USAGE_TABLE', 'usage'], ['AI_PERIOD_TABLE', 'period'], ['AI_GRANTS_TABLE', 'grants'], ['AI_CONFIG_TABLE', 'config'], ['AI_CREDITS_TABLE', 'credits']]) {
    assert.equal(vars[name], `fixture-ai-${table}`, name);
  }
  assert.ok(vars.AI_LIMITS_TABLE, 'AI_LIMITS_TABLE is set');
  const urls = ofType(template, 'AWS::Lambda::Url');
  assert.equal(urls.length, 1);
  assert.equal(urls[0].Properties.AuthType, 'NONE');
  assert.equal(urls[0].Properties.InvokeMode, 'RESPONSE_STREAM');
  assert.equal(template.Outputs.AiProxyUrl.Export.Name, 'Jarvis-sandbox-AiProxyUrl');
});

test('the proxy role may invoke only the catalog models', () => {
  const template = proxy();
  const expected = [
    'arn:aws:bedrock:ap-northeast-1::foundation-model/qwen.qwen3-32b-v1:0',
    'arn:aws:bedrock:ap-northeast-1::foundation-model/deepseek.v3.2',
    'arn:aws:bedrock:ap-northeast-1::foundation-model/mistral.mistral-large-3-675b-instruct',
  ];
  const bedrock = allowStatements(template).filter((s: any) => asList(s.Action).some((a: string) => a.startsWith('bedrock:')));
  assert.ok(bedrock.length > 0, 'a bedrock statement exists');
  for (const s of bedrock) assert.deepEqual(asList(s.Resource), expected);
  assert.deepEqual(asList(bedrock[0].Action).sort(), ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream']);
  const wildcard = allowStatements(template).filter((s: any) => asList(s.Resource).includes('*') && asList(s.Action).some((a: string) => a.startsWith('bedrock:')));
  assert.deepEqual(wildcard, []);
  const roles = ofType(template, 'AWS::IAM::Role').filter((r: any) => r.Properties.RoleName === 'jarvis-sandbox-ai-proxy');
  assert.equal(roles.length, 1);
});

test('the proxy may read only its own env\'s two provider-key secrets, by name, and is told the names only', () => {
  const template = proxy();
  const fn = ofType(template, 'AWS::Lambda::Function').find((f: any) => f.Properties.FunctionName === 'jarvis-sandbox-ai-proxy').Properties;
  assert.equal(fn.Environment.Variables.ANTHROPIC_SECRET_NAME, 'jarvis/sandbox/anthropic-api-key');
  assert.equal(fn.Environment.Variables.OPENAI_SECRET_NAME, 'jarvis/sandbox/openai-api-key');
  const statements = allowStatements(template).filter((s: any) => asList(s.Action).some((a: string) => a.startsWith('secretsmanager:')));
  assert.equal(statements.length, 1);
  assert.deepEqual(asList(statements[0].Action), ['secretsmanager:GetSecretValue']);
  assert.deepEqual(asList(statements[0].Resource), [
    'arn:aws:secretsmanager:ap-southeast-1:111111111111:secret:jarvis/sandbox/anthropic-api-key-??????',
    'arn:aws:secretsmanager:ap-southeast-1:111111111111:secret:jarvis/sandbox/openai-api-key-??????',
  ]);
  // The stack creates no secret: the key values never pass through CloudFormation.
  assert.deepEqual(ofType(template, 'AWS::SecretsManager::Secret'), []);
});

test('limits table expires counters and proxy logs keep 30 days', () => {
  const template = proxy();
  const tables = ofType(template, 'AWS::DynamoDB::Table').filter((t: any) => t.Properties.TableName === 'jarvis-sandbox-ai-limits');
  assert.equal(tables.length, 1);
  const t = tables[0].Properties;
  assert.deepEqual(t.KeySchema, [{ AttributeName: 'pk', KeyType: 'HASH' }]);
  assert.equal(t.BillingMode, 'PAY_PER_REQUEST');
  assert.deepEqual(t.SSESpecification, { SSEEnabled: true, SSEType: 'KMS', KMSMasterKeyId: 'arn:aws:kms:ap-southeast-1:111111111111:key/fixture' });
  assert.deepEqual(t.TimeToLiveSpecification, { AttributeName: 'expiresAt', Enabled: true });
  assert.equal(t.PointInTimeRecoverySpecification.PointInTimeRecoveryEnabled, false);
  const logs = ofType(template, 'AWS::Logs::LogGroup').filter((l: any) => l.Properties.LogGroupName === '/aws/lambda/jarvis-sandbox-ai-proxy');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].Properties.RetentionInDays, 30);
});

test('the AI tables are on-demand, KMS-encrypted and keyed as the spec says', () => {
  const template = data();
  const table = (name: string) => {
    const found = ofType(template, 'AWS::DynamoDB::Table').filter((t: any) => t.Properties.TableName === `jarvis-sandbox-ai-${name}`);
    assert.equal(found.length, 1, `jarvis-sandbox-ai-${name} exists once`);
    return found[0].Properties;
  };
  const keys: Record<string, any[]> = {
    usage: [{ AttributeName: 'userId', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
    period: [{ AttributeName: 'userId', KeyType: 'HASH' }, { AttributeName: 'periodKey', KeyType: 'RANGE' }],
    grants: [{ AttributeName: 'userId', KeyType: 'HASH' }, { AttributeName: 'grantId', KeyType: 'RANGE' }],
    config: [{ AttributeName: 'config', KeyType: 'HASH' }],
    credits: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
  };
  for (const [name, schema] of Object.entries(keys)) {
    const t = table(name);
    assert.deepEqual(t.KeySchema, schema, `${name} key schema`);
    assert.equal(t.BillingMode, 'PAY_PER_REQUEST', `${name} billing`);
    assert.equal(t.SSESpecification.SSEEnabled, true, `${name} SSE`);
    assert.equal(t.SSESpecification.SSEType, 'KMS', `${name} SSE type`);
    assert.equal(t.PointInTimeRecoverySpecification.PointInTimeRecoveryEnabled, false, `${name} PITR off outside prod`);
    for (const a of t.AttributeDefinitions) assert.equal(a.AttributeType, 'S', `${name}.${a.AttributeName} is a string`);
  }
  const usage = table('usage');
  assert.deepEqual(usage.TimeToLiveSpecification, { AttributeName: 'expiresAt', Enabled: true });
  // A trial's whole-life counter (period) and the once-only trial row (grants) must never expire on their own.
  for (const name of ['period', 'grants', 'config']) assert.equal(table(name).TimeToLiveSpecification, undefined, `${name} has no TTL`);
  assert.equal(ofType(template, 'AWS::DynamoDB::Table').filter((t: any) => /-ai-/.test(t.Properties.TableName)).length, Object.keys(keys).length, 'every AI table is listed above');
  assert.equal(usage.GlobalSecondaryIndexes.length, 1);
  const gsi = usage.GlobalSecondaryIndexes[0];
  assert.equal(gsi.IndexName, 'periodKey-index');
  assert.deepEqual(gsi.KeySchema, [{ AttributeName: 'periodKey', KeyType: 'HASH' }, { AttributeName: 'ts', KeyType: 'RANGE' }]);
  assert.deepEqual(gsi.Projection, { ProjectionType: 'ALL' });
});

test('the credit ledger table keeps its money rows for good and indexes only what the scheduled jobs look for', () => {
  const template = data();
  const [credits] = ofType(template, 'AWS::DynamoDB::Table').filter((t: any) => t.Properties.TableName === 'jarvis-sandbox-ai-credits');
  // `purgeAt` is written only on a refund or dispute waiting for its purchase (credit-store.test.ts asserts no
  // other row carries it), so a lot, a ledger line or a refund record can never expire by itself.
  assert.deepEqual(credits.Properties.TimeToLiveSpecification, { AttributeName: 'purgeAt', Enabled: true });
  assert.deepEqual(credits.Properties.GlobalSecondaryIndexes, [{
    IndexName: 'due-index',
    KeySchema: [{ AttributeName: 'due', KeyType: 'HASH' }, { AttributeName: 'dueAt', KeyType: 'RANGE' }],
    Projection: { ProjectionType: 'KEYS_ONLY' },
  }]);
  assert.equal(credits.DeletionPolicy, 'Delete', 'sandbox tables are disposable');
  const prod = synthStack('lib/data-stack.ts', 'DataStack', (base: any, cdk: any) => ({
    envName: 'prod',
    kmsKey: cdk.aws_kms.Key.fromKeyArn(base, 'Key', 'arn:aws:kms:ap-southeast-1:111111111111:key/fixture'),
  }));
  const [live] = ofType(prod, 'AWS::DynamoDB::Table').filter((t: any) => t.Properties.TableName === 'jarvis-prod-ai-credits');
  assert.equal(live.DeletionPolicy, 'Retain');
  assert.equal(live.Properties.PointInTimeRecoverySpecification.PointInTimeRecoveryEnabled, true);
  assert.equal(live.Properties.SSESpecification.SSEType, 'KMS');
});

// Real tables with the same secondary indexes as the data stack, so a grant that reaches /index/* would show.
const proxyWithRealTables = () => synthStack('lib/ai-proxy-stack.ts', 'AiProxyStack', (base: any, cdk: any) => {
  const ddb = cdk.aws_dynamodb;
  const key = new cdk.aws_kms.Key(base, 'DataKey');
  const table = (id: string, pk: string, sk?: string, index?: string) => {
    const t = new ddb.Table(base, id, {
      partitionKey: { name: pk, type: ddb.AttributeType.STRING },
      ...(sk ? { sortKey: { name: sk, type: ddb.AttributeType.STRING } } : {}),
      encryption: ddb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: key,
    });
    if (index) t.addGlobalSecondaryIndex({ indexName: 'by-other', partitionKey: { name: index, type: ddb.AttributeType.STRING } });
    return t;
  };
  return {
    envName: 'sandbox',
    billingAlertEmail: 'alerts@example.test',
    kmsKey: key,
    userPool: cdk.aws_cognito.UserPool.fromUserPoolId(base, 'Pool', 'ap-southeast-1_fixture'),
    userPoolClient: cdk.aws_cognito.UserPoolClient.fromUserPoolClientId(base, 'Client', 'fixture-client'),
    userMetaTable: table('TblUsers', 'userId', undefined, 'email'),
    aiTables: {
      usage: table('TblUsage', 'userId', 'sk', 'periodKey'),
      period: table('TblPeriod', 'userId', 'periodKey'),
      grants: table('TblGrants', 'userId', 'grantId'),
      config: table('TblConfig', 'config'),
      credits: table('TblCredits', 'pk', 'sk', 'due'),
    },
  };
});

test('the proxy role gets exactly the DynamoDB actions store.ts calls, on table ARNs only', () => {
  // Derived from every send(new XCommand) in lambda/ai-proxy/store.ts, per table.
  const expected: Record<string, string[]> = {
    TblConfig: ['dynamodb:GetItem'],
    TblUsers: ['dynamodb:GetItem'],
    // PutItem is the conditional write of the automatic trial, the only grant the request path may create.
    // UpdateItem is the day's counter of automatic trials, limited to its reserved row below.
    TblGrants: ['dynamodb:PutItem', 'dynamodb:Query', 'dynamodb:UpdateItem'],
    TblPeriod: ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
    TblUsage: ['dynamodb:PutItem'],
    // Top-up credit (credit-store.ts): one Query reads a user's lots and holds; the hold is put and later deleted,
    // and the account and lot rows are put back, inside transactions. No GetItem, no UpdateItem, no index.
    TblCredits: ['dynamodb:DeleteItem', 'dynamodb:PutItem', 'dynamodb:Query'],
    AiLimitsTable: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
  };
  const template = proxyWithRealTables();
  const granted: Record<string, Set<string>> = Object.fromEntries(Object.keys(expected).map(k => [k, new Set<string>()]));
  const ddbStatements = allowStatements(template).filter((s: any) => asList(s.Action).some((a: string) => a.startsWith('dynamodb:')));
  for (const s of ddbStatements) {
    for (const resource of asList(s.Resource)) {
      const text = JSON.stringify(resource);
      assert.ok(!text.includes('/index/'), `no index resource: ${text}`);
      const matches = Object.keys(expected).filter(name => text.includes(name));
      assert.equal(matches.length, 1, `resource maps to one table: ${text}`);
      for (const a of asList(s.Action)) granted[matches[0]].add(a);
    }
  }
  for (const [name, actions] of Object.entries(expected)) {
    assert.deepEqual([...granted[name]].sort(), actions, name);
  }
  // On the grants table UpdateItem reaches only the reserved counter partition, never a user's grant.
  const grantUpdates = ddbStatements.filter((s: any) => JSON.stringify(s.Resource).includes('TblGrants') && asList(s.Action).includes('dynamodb:UpdateItem'));
  assert.equal(grantUpdates.length, 1);
  assert.deepEqual(asList(grantUpdates[0].Action), ['dynamodb:UpdateItem']);
  assert.deepEqual(grantUpdates[0].Condition, { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['#auto-trial-day'] } });
});

test('the proxy role keeps its data key permissions', () => {
  const kms = allowStatements(proxyWithRealTables()).filter((s: any) => asList(s.Action).some((a: string) => a.startsWith('kms:')));
  assert.ok(kms.length > 0, 'a key statement exists');
  for (const s of kms) {
    assert.deepEqual(asList(s.Action).sort(), ['kms:Decrypt', 'kms:DescribeKey', 'kms:Encrypt', 'kms:GenerateDataKey*', 'kms:ReEncrypt*']);
  }
});

test('with a waitlist table, the proxy may read one item of it and look up the caller\'s email, nothing more', () => {
  const template = proxy({ waitlistTableName: 'fixture-waitlist' });
  const fn = ofType(template, 'AWS::Lambda::Function').find((f: any) => f.Properties.FunctionName === 'jarvis-sandbox-ai-proxy');
  assert.equal(fn.Properties.Environment.Variables.WAITLIST_TABLE, 'fixture-waitlist');
  const onWaitlist = allowStatements(template).filter((st: any) => JSON.stringify(st.Resource).includes('fixture-waitlist'));
  assert.deepEqual(onWaitlist.map((st: any) => st.Action), ['dynamodb:GetItem']);
  const cognito = allowStatements(template).filter((st: any) => JSON.stringify(st.Action).includes('cognito-idp:'));
  assert.deepEqual(cognito.map((st: any) => st.Action), ['cognito-idp:AdminGetUser']);
  assert.ok(JSON.stringify(cognito[0].Resource).includes('userpool/ap-southeast-1_fixture'));
});

test('without a waitlist table, the proxy has no Cognito or waitlist access', () => {
  const template = proxy();
  const fn = ofType(template, 'AWS::Lambda::Function').find((f: any) => f.Properties.FunctionName === 'jarvis-sandbox-ai-proxy');
  assert.equal(fn.Properties.Environment.Variables.WAITLIST_TABLE, undefined);
  assert.deepEqual(allowStatements(template).filter((st: any) => JSON.stringify(st.Action).includes('cognito-idp:')), []);
});
