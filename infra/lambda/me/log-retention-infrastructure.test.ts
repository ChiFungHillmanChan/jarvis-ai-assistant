import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentTemplate } from '../../test-support/payment-template.cjs';
import { registryTemplate } from '../../test-support/registry-template.cjs';
import { synthStack } from '../../test-support/stack-template.cjs';

const entries = (template: any, type: string): [string, any][] =>
  (Object.entries(template.Resources) as [string, any][]).filter(([, r]) => r.Type === type);

// The privacy policy promises that request logs are deleted after 30 days. These functions have run in production,
// so their log groups already exist: a declared AWS::Logs::LogGroup of the same name would fail the deployment with
// "already exists". The retention is therefore set by the custom resource that works on an existing group.
function assertThirtyDays(template: any, functionNames: string[]) {
  const functions = entries(template, 'AWS::Lambda::Function').filter(([, f]) => typeof f.Properties.FunctionName === 'string');
  assert.deepEqual(functions.map(([, f]) => f.Properties.FunctionName).sort(), [...functionNames].sort(), 'every named function of the stack is listed');
  const retentions = entries(template, 'Custom::LogRetention').map(([, r]) => r.Properties);
  for (const [id, fn] of functions) {
    const own = retentions.filter(r => JSON.stringify(r.LogGroupName) === JSON.stringify({ 'Fn::Join': ['', ['/aws/lambda/', { Ref: id }]] }));
    assert.equal(own.length, 1, `${fn.Properties.FunctionName} has one retention setting`);
    assert.equal(own[0].RetentionInDays, 30, fn.Properties.FunctionName);
  }
  assert.equal(retentions.length, functions.length, 'and there is no other');
  const declared = entries(template, 'AWS::Logs::LogGroup').map(([, l]) => JSON.stringify(l.Properties.LogGroupName ?? ''));
  assert.deepEqual(declared.filter(name => name.includes('/aws/lambda/')), [], 'no Lambda log group is declared as a resource');
}

test('every Payment function keeps its logs for 30 days, set on the log group that already exists', () => {
  for (const env of ['sandbox', 'prod']) {
    assertThirtyDays(paymentTemplate({}, { envName: env }), [
      'stripe-webhook', 'stripe-checkout', 'stripe-topup', 'stripe-portal', 'me', 'ai-history', 'ai-credit-maintenance', 'ai-access-request',
    ].map(name => `jarvis-${env}-${name}`));
  }
});

test('the account-link function keeps its logs for 30 days', () => {
  for (const env of ['sandbox', 'prod']) {
    assertThirtyDays(synthStack('lib/auth-stack.ts', 'AuthStack', () => ({ envName: env, appDomain: 'example.test' })), [`jarvis-${env}-account-link`]);
  }
});

test('the registry read function keeps its logs for 30 days', () => {
  for (const env of ['dev', 'prod']) assertThirtyDays(registryTemplate(env), [`jarvis-${env}-registry-read`]);
});
