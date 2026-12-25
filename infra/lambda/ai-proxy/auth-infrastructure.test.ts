import test from 'node:test';
import assert from 'node:assert/strict';
import { synthStack } from '../../test-support/stack-template.cjs';

const auth = (envName = 'sandbox') => synthStack('lib/auth-stack.ts', 'AuthStack', () => ({
  envName,
  appDomain: 'example.test',
}));

const appClients = (template: any): [string, any][] =>
  Object.entries(template.Resources).filter(([, r]: [string, any]) => r.Type === 'AWS::Cognito::UserPoolClient') as [string, any][];

test('the app client signs in only through the hosted UI, refreshing with its token', () => {
  const [[, client]] = appClients(auth());
  assert.deepEqual([...client.Properties.ExplicitAuthFlows].sort(), ['ALLOW_REFRESH_TOKEN_AUTH']);
  assert.ok(!client.Properties.ExplicitAuthFlows.includes('ALLOW_USER_SRP_AUTH'));
});

test('the app client keeps default write attributes and cannot reach UpdateUserAttributes', () => {
  const [[, client]] = appClients(auth());
  assert.equal(client.Properties.WriteAttributes, undefined);
  const scopes: string[] = client.Properties.AllowedOAuthScopes;
  assert.ok(!scopes.includes('aws.cognito.signin.user.admin'));
  assert.deepEqual([...scopes].sort(), ['email', 'openid', 'profile']);
});

test('the app client is updated in place, not replaced', () => {
  const clients = appClients(auth());
  assert.equal(clients.length, 1);
  assert.equal(clients[0][0], 'JarvisUserPoolV2JarvisAppClientFC5DE69D');
  assert.equal(clients[0][1].Properties.ClientName, 'jarvis-sandbox-app');
  assert.equal(clients[0][1].Properties.GenerateSecret, undefined);
});

test('a signed-in user stays signed in for a year, not for the 30 days a trial lasts', () => {
  for (const env of ['sandbox', 'prod']) {
    const [[, client]] = appClients(auth(env));
    const minutes = { minutes: 1, hours: 60, days: 24 * 60 }[client.Properties.TokenValidityUnits.RefreshToken as string]!;
    assert.equal(client.Properties.RefreshTokenValidity * minutes, 365 * 24 * 60, env);
    // The tokens the app sends with each request stay short-lived.
    assert.equal(client.Properties.AccessTokenValidity * { minutes: 1, hours: 60, days: 24 * 60 }[client.Properties.TokenValidityUnits.AccessToken as string]!, 60, env);
  }
});

test('the prod user pool cannot be deleted while deletion protection is on; the other envs stay disposable', () => {
  const pool = (env: string) => (Object.values(auth(env).Resources) as any[]).find(r => r.Type === 'AWS::Cognito::UserPool');
  assert.equal(pool('prod').Properties.DeletionProtection, 'ACTIVE');
  assert.equal(pool('prod').DeletionPolicy, 'Retain');
  for (const env of ['sandbox', 'dev']) {
    assert.notEqual(pool(env).Properties.DeletionProtection, 'ACTIVE', env);
    assert.equal(pool(env).DeletionPolicy, 'Delete', env);
  }
});
