import test from 'node:test';
import assert from 'node:assert/strict';
import { appStackIds, resourcesOfType } from '../../test-support/app-stacks.cjs';

// dev, sandbox and prod share one AWS account. CloudWatch gives the account 10 alarms free and charges US$0.10 a
// month for each further one, in any env; a dashboard of more than 50 metrics is US$3 a month.
const PROD_ALARMS = [
  'jarvis-prod-ai-global-daily-ceiling',
  'jarvis-prod-ai-handled-errors',
  'jarvis-prod-ai-meter-failed',
  'jarvis-prod-ai-proxy-errors',
  'jarvis-prod-api-5xx',
  'jarvis-prod-billing-failure',
  'jarvis-prod-credit-flag',
  'jarvis-prod-credit-maintenance-errors',
  'jarvis-prod-ops-digest-errors',
  'jarvis-prod-webhook-invalid-signature',
];

test('the account stays within its 10 free alarms: prod has these 10, the other envs have none', () => {
  assert.equal(PROD_ALARMS.length, 10);
  const alarms = (env: string) => resourcesOfType(env, 'AWS::CloudWatch::Alarm').map((a: any) => a.AlarmName).sort();
  assert.deepEqual(alarms('prod'), PROD_ALARMS);
  for (const env of ['sandbox', 'dev']) assert.deepEqual(alarms(env), [], env);
});

test('no env has a dashboard', () => {
  for (const env of ['sandbox', 'dev', 'prod']) assert.deepEqual(resourcesOfType(env, 'AWS::CloudWatch::Dashboard'), [], env);
});

test('a log metric exists only where something reads it: an alarm, or the usage watchdog (MeterFailed)', () => {
  for (const env of ['sandbox', 'dev', 'prod']) {
    const names = resourcesOfType(env, 'AWS::Logs::MetricFilter').map((f: any) => f.MetricTransformations[0].MetricName).sort();
    assert.deepEqual(names, [`HandledErrors-${env}`, `MeterFailed-${env}`], env);
  }
});

test('one trail records the whole account: prod has the Audit stack and no other env does', () => {
  const trails = (env: string) => resourcesOfType(env, 'AWS::CloudTrail::Trail');
  assert.deepEqual(trails('prod').map((t: any) => [t.TrailName, t.IsMultiRegionTrail, t.IncludeGlobalServiceEvents]), [['jarvis-prod-trail', true, true]]);
  for (const env of ['sandbox', 'dev']) {
    assert.deepEqual(trails(env), [], env);
    assert.ok(!appStackIds(env).includes(`Jarvis-${env}-Audit`), env);
  }
});
