import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const cdk = require('aws-cdk-lib');
const { Template } = require('aws-cdk-lib/assertions');

const TOPIC_ARN = 'arn:aws:sns:ap-southeast-1:111111111111:jarvis-sandbox-alerts';
const PROXY = '/aws/lambda/jarvis-sandbox-ai-proxy';
const ME = '/aws/lambda/jarvis-sandbox-me';
const BILLING = ['checkout', 'topup', 'portal', 'webhook'].map(fn => `/aws/lambda/jarvis-sandbox-stripe-${fn}`);

// lib/ops-digest.ts exports a function, not a stack class, so test-support/stack-template.cjs cannot build it.
// The same in-memory transpile is done here and the function is called inside a throwaway stack. The handler is
// really bundled (by the local esbuild); no AWS lookup, credential provider or deployment runs.
function build(props: Record<string, unknown> = {}): { template: any; fn: any } {
  const file = path.resolve(import.meta.dirname, '../../lib/ops-digest.ts');
  const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const loaded = new Module(file);
  loaded.filename = file;
  loaded.paths = Module._nodeModulePaths(path.dirname(file));
  loaded._compile(source, file);
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ops-digest-test-'));
  try {
    const app = new cdk.App({ outdir });
    const stack = new cdk.Stack(app, 'FixtureOpsDigest', { env: { account: '111111111111', region: 'ap-southeast-1' } });
    const fn = loaded.exports.addOpsDigest(stack, {
      envName: 'sandbox',
      topic: cdk.aws_sns.Topic.fromTopicArn(stack, 'Topic', TOPIC_ARN),
      proxyLogGroupName: PROXY,
      meLogGroupName: ME,
      billingLogGroupNames: BILLING,
      dailyCapMicros: 10_000_000,
      scheduled: true,
      ...props,
    });
    return { template: Template.fromStack(stack).toJSON(), fn };
  } finally {
    fs.rmSync(outdir, { recursive: true, force: true });
  }
}

const { template, fn: digestFn } = build();

const ofType = (type: string, from: any = template): any[] =>
  Object.entries(from.Resources).filter(([, r]: any) => r.Type === type).map(([id, r]: any) => ({ id, ...r.Properties }));

test('it adds one function, its log group, its role and policy, and one schedule: nothing else', () => {
  const counts: Record<string, number> = {};
  for (const r of Object.values(template.Resources) as any[]) counts[r.Type] = (counts[r.Type] ?? 0) + 1;
  assert.deepEqual(counts, {
    'AWS::Lambda::Function': 1, 'AWS::Logs::LogGroup': 1, 'AWS::IAM::Role': 1, 'AWS::IAM::Policy': 1,
    'AWS::Events::Rule': 1, 'AWS::Lambda::Permission': 1,
  });
});

test('the function is Node.js 24 with 256 MB and a 2-minute timeout, and is told its log groups and its topic', () => {
  const [fn] = ofType('AWS::Lambda::Function');
  assert.deepEqual([fn.FunctionName, fn.Runtime, fn.MemorySize, fn.Timeout, fn.Handler], ['jarvis-sandbox-ops-digest', 'nodejs24.x', 256, 120, 'index.handler']);
  assert.deepEqual(fn.Environment.Variables, {
    ENV_NAME: 'sandbox',
    PROXY_LOG_GROUP: PROXY,
    ME_LOG_GROUP: ME,
    BILLING_LOG_GROUPS: BILLING.join(','),
    DIGEST_TOPIC_ARN: TOPIC_ARN,
    DAILY_CAP_MICROS: '10000000',
  });
  // What addOpsDigest returns is the function, so the stack that calls it can alarm on its errors.
  assert.equal(cdk.Stack.of(digestFn).resolve(digestFn.functionName).Ref, fn.id);
});

test('without a daily ceiling the function is not given one', () => {
  const [fn] = ofType('AWS::Lambda::Function', build({ dailyCapMicros: undefined }).template);
  assert.ok(!('DAILY_CAP_MICROS' in fn.Environment.Variables));
  assert.equal(fn.Environment.Variables.ENV_NAME, 'sandbox');
});

test('its own log is kept for 30 days', () => {
  const [group] = ofType('AWS::Logs::LogGroup');
  assert.deepEqual([group.LogGroupName, group.RetentionInDays], ['/aws/lambda/jarvis-sandbox-ops-digest', 30]);
  assert.deepEqual(ofType('AWS::Lambda::Function')[0].LoggingConfig, { LogGroup: { Ref: group.id } });
});

test('it runs once a day at 16:05 UTC, which is 00:05 in Hong Kong', () => {
  const [rule] = ofType('AWS::Events::Rule');
  const [fn] = ofType('AWS::Lambda::Function');
  assert.deepEqual([rule.Name, rule.ScheduleExpression, rule.State], ['jarvis-sandbox-ops-digest', 'cron(5 16 * * ? *)', 'ENABLED']);
  assert.equal(rule.Targets.length, 1);
  assert.deepEqual(rule.Targets[0].Arn, { 'Fn::GetAtt': [fn.id, 'Arn'] });
  // The target passes the scheduled event through: the handler reads its time.
  assert.ok(!('Input' in rule.Targets[0]) && !('InputTransformer' in rule.Targets[0]));
  // Only that rule may invoke the function.
  const [permission] = ofType('AWS::Lambda::Permission');
  assert.deepEqual([permission.Action, permission.Principal, permission.SourceArn], ['lambda:InvokeFunction', 'events.amazonaws.com', { 'Fn::GetAtt': [rule.id, 'Arn'] }]);
});

test('it may start queries on the named log groups only, read and stop queries, and publish to the one topic: nothing more', () => {
  const [role] = ofType('AWS::IAM::Role');
  assert.deepEqual(ofType('AWS::Lambda::Function')[0].Role, { 'Fn::GetAtt': [role.id, 'Arn'] });
  // Writing its own log is all the managed policy gives.
  assert.deepEqual(role.ManagedPolicyArns, [{ 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':iam::aws:policy/service-role/AWSLambdaBasicExecutionRole']] }]);
  assert.equal(role.Policies, undefined);
  const [policy] = ofType('AWS::IAM::Policy');
  assert.deepEqual(policy.Roles, [{ Ref: role.id }]);
  const groupArn = (name: string) => ({ 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, `:logs:ap-southeast-1:111111111111:log-group:${name}:*`]] });
  assert.deepEqual(policy.PolicyDocument.Statement, [
    { Action: 'logs:StartQuery', Effect: 'Allow', Resource: [PROXY, ME, ...BILLING].map(groupArn) },
    // These two take no resource in IAM: a query id is not one.
    { Action: ['logs:GetQueryResults', 'logs:StopQuery'], Effect: 'Allow', Resource: '*' },
    { Action: 'sns:Publish', Effect: 'Allow', Resource: TOPIC_ARN },
  ]);
});

test('where it is not scheduled there is no rule, and nothing may invoke the function', () => {
  const { template: unscheduled } = build({ scheduled: false });
  assert.deepEqual(ofType('AWS::Events::Rule', unscheduled), []);
  assert.deepEqual(ofType('AWS::Lambda::Permission', unscheduled), []);
  assert.equal(ofType('AWS::Lambda::Function', unscheduled).length, 1);
});
