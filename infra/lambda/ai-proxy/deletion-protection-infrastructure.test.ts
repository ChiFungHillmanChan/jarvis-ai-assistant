import test from 'node:test';
import assert from 'node:assert/strict';
import { synthStack } from '../../test-support/stack-template.cjs';

const key = (base: any, cdk: any) => cdk.aws_kms.Key.fromKeyArn(base, 'Key', 'arn:aws:kms:ap-southeast-1:111111111111:key/fixture');

const data = (envName: string) => synthStack('lib/data-stack.ts', 'DataStack', (base: any, cdk: any) => ({ envName, kmsKey: key(base, cdk) }));

const proxy = (envName: string) => synthStack('lib/ai-proxy-stack.ts', 'AiProxyStack', (base: any, cdk: any) => ({
  envName,
  billingAlertEmail: 'alerts@example.test',
  kmsKey: key(base, cdk),
  userPool: cdk.aws_cognito.UserPool.fromUserPoolId(base, 'Pool', 'ap-southeast-1_fixture'),
  userPoolClient: cdk.aws_cognito.UserPoolClient.fromUserPoolClientId(base, 'Client', 'fixture-client'),
  userMetaTable: cdk.aws_dynamodb.Table.fromTableName(base, 'Users', 'fixture-users'),
  aiTables: Object.fromEntries(['usage', 'period', 'grants', 'config', 'credits'].map(k => [k, cdk.aws_dynamodb.Table.fromTableName(base, k, `fixture-ai-${k}`)])),
}));

/** Table name to whether DynamoDB refuses to delete it. */
const protection = (template: any): Record<string, boolean> => Object.fromEntries(
  (Object.values(template.Resources) as any[])
    .filter(r => r.Type === 'AWS::DynamoDB::Table')
    .map(r => [r.Properties.TableName, r.Properties.DeletionProtectionEnabled === true]),
);

const DATA_TABLES = ['user-meta', 'plugins', 'ai-usage', 'ai-period', 'ai-grants', 'ai-config', 'ai-credits'];

test('every prod table refuses deletion: the user rows, the plugin registry, the five AI tables and the proxy limits', () => {
  assert.deepEqual(protection(data('prod')), Object.fromEntries(DATA_TABLES.map(name => [`jarvis-prod-${name}`, true])));
  assert.deepEqual(protection(proxy('prod')), { 'jarvis-prod-ai-limits': true });
});

test('outside prod no table is protected, so a sandbox or dev stack can still be destroyed', () => {
  for (const env of ['sandbox', 'dev']) {
    assert.deepEqual(protection(data(env)), Object.fromEntries(DATA_TABLES.map(name => [`jarvis-${env}-${name}`, false])), env);
    assert.deepEqual(protection(proxy(env)), { [`jarvis-${env}-ai-limits`]: false }, env);
  }
});
