#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { AuthStack } from '../lib/auth-stack';
import { DataStack } from '../lib/data-stack';
import { ObservabilityStack } from '../lib/observability-stack';
import { PaymentStack } from '../lib/payment-stack';
import { AuditStack } from '../lib/audit-stack';
import { RegistryStack } from '../lib/registry-stack';
import { AiProxyStack } from '../lib/ai-proxy-stack';

const app = new cdk.App();

const env = (app.node.tryGetContext('env') as string | undefined) ?? 'sandbox';
const validEnvs = ['sandbox', 'dev', 'prod'];
if (!validEnvs.includes(env)) {
  throw new Error(`Invalid env "${env}". Must be one of: ${validEnvs.join(', ')}`);
}

const ctx = app.node.tryGetContext('jarvis');
const account = process.env.CDK_DEFAULT_ACCOUNT ?? '759626151650';
const region = ctx.primaryRegion as string;

const stackProps: cdk.StackProps = {
  env: { account, region },
  tags: {
    Project: 'jarvis',
    Env: env,
    ManagedBy: 'cdk',
    Owner: 'hillmanchan709@gmail.com',
  },
};

const auth = new AuthStack(app, `Jarvis-${env}-Auth`, {
  ...stackProps,
  envName: env,
  appDomain: ctx.appDomain,
});

const data = new DataStack(app, `Jarvis-${env}-Data`, {
  ...stackProps,
  envName: env,
  kmsKey: auth.dataKey,
});

new ObservabilityStack(app, `Jarvis-${env}-Observability`, {
  ...stackProps,
  envName: env,
  billingAlertEmail: ctx.billingAlertEmail,
  syncBucketName: data.syncBucketName,
});

// prod's automatic trial goes only to accounts on the website's waitlist (founder decision 2026-12-13). The table
// belongs to the website (jarvis-official-website) and is not managed by CDK. Other envs have no waitlist check.
const waitlistTableName = env === 'prod' ? 'jarvis-website-beta-production' : undefined;

const payment = new PaymentStack(app, `Jarvis-${env}-Payment`, {
  ...stackProps,
  envName: env,
  userMetaTable: data.userMetaTable,
  userPool: auth.userPool,
  userPoolClient: auth.userPoolClient,
  // Only lets /me write an automatic trial. Trials stay off until a stored config row turns them on
  // (autoTrialCreditMicros is 0 in the shipped config), so this alone gives no one free credit.
  aiAutoTrial: true,
  waitlistTableName,
  aiTables: data.aiTables,
  billingAlertEmail: ctx.billingAlertEmail,
});

new AuditStack(app, `Jarvis-${env}-Audit`, {
  ...stackProps,
  envName: env,
  kmsKey: auth.dataKey,
});

// GET /v1/registry is a route on the Payment stack's HTTP API, found through
// that stack's ApiBaseUrl export. dev and prod only: no registry is published
// to sandbox, and infra/scripts/resume.sh deploys every sandbox stack without
// approval.
if (env !== 'sandbox') {
  const registry = new RegistryStack(app, `Jarvis-${env}-Registry`, {
    ...stackProps,
    envName: env,
    githubRepo: ctx.githubRepo,
  });
  registry.addDependency(payment);
}

// Each env has its own Bedrock budget and kill switch (lib/ai-proxy-stack.ts); `--context bedrockBudgetUsd=<US$>` sets the budget.
new AiProxyStack(app, `Jarvis-${env}-AiProxy`, { ...stackProps, envName: env, kmsKey: auth.dataKey, userPool: auth.userPool, userPoolClient: auth.userPoolClient, userMetaTable: data.userMetaTable, aiTables: data.aiTables, billingAlertEmail: ctx.billingAlertEmail, waitlistTableName });
