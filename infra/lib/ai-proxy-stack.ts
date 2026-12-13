import * as cdk from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as cw from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubs from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import * as path from 'path';
import type { AiTables } from './data-stack';
import aiConfig from '../config/jarvis-ai.json';

export interface AiProxyStackProps extends cdk.StackProps {
  envName: string;
  kmsKey: kms.IKey;
  userPool: cognito.IUserPool;
  userPoolClient: cognito.IUserPoolClient;
  userMetaTable: ddb.ITable;
  aiTables: AiTables;
  billingAlertEmail: string;
  /**
   * The website's waitlist table (not managed here). When set, an automatic trial goes only to an account whose
   * email has a row in it (lambda/ai-proxy/waitlist.ts); unset, every account stays eligible.
   */
  waitlistTableName?: string;
}

/**
 * Monthly Bedrock budget in whole US$ per env when no `bedrockBudgetUsd` context is given; the kill switch acts at
 * 150% of it. Sandbox keeps the US$100 it was deployed with; prod's is the founder's launch budget (2026-12-02).
 */
export const DEFAULT_BEDROCK_BUDGET_USD: Record<string, number> = { sandbox: 100, dev: 20, prod: 200 };
const MAX_BEDROCK_BUDGET_USD = 10_000;

/** The `bedrockBudgetUsd` context as whole US$, else the env's default; synthesis stops on a value that is not a whole number from 1 to 10,000. */
export function bedrockBudgetUsd(raw: unknown, envName: string): number {
  if (raw === undefined) {
    if (!Object.hasOwn(DEFAULT_BEDROCK_BUDGET_USD, envName)) throw new Error(`no default Bedrock budget for env ${JSON.stringify(envName)}; pass --context bedrockBudgetUsd`);
    return DEFAULT_BEDROCK_BUDGET_USD[envName];
  }
  const value = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > MAX_BEDROCK_BUDGET_USD) {
    throw new Error(`bedrockBudgetUsd must be a whole number of US dollars from 1 to ${MAX_BEDROCK_BUDGET_USD}; got ${JSON.stringify(raw)}`);
  }
  return value as number;
}

/** The Secrets Manager name of a direct provider's API key in one env, e.g. jarvis/dev/anthropic-api-key. */
export const directSecretName = (envName: string, provider: 'anthropic' | 'openai'): string => `jarvis/${envName}/${provider}-api-key`;

export class AiProxyStack extends cdk.Stack {
  public readonly proxyRole: iam.Role;
  public readonly proxyUrl: string;

  constructor(scope: Construct, id: string, props: AiProxyStackProps) {
    super(scope, id, props);

    const isProd = props.envName === 'prod';

    const limitsTable = new ddb.Table(this, 'AiLimitsTable', {
      tableName: `jarvis-${props.envName}-ai-limits`,
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      encryption: ddb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: props.kmsKey,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: isProd },
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
    });

    this.proxyRole = new iam.Role(this, 'AiProxyRole', {
      roleName: `jarvis-${props.envName}-ai-proxy`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')],
    });

    const logGroup = new logs.LogGroup(this, 'AiProxyLogs', {
      logGroupName: `/aws/lambda/jarvis-${props.envName}-ai-proxy`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const proxyFn = new nodejs.NodejsFunction(this, 'AiProxyFn', {
      functionName: `jarvis-${props.envName}-ai-proxy`,
      runtime: lambda.Runtime.NODEJS_24_X,
      entry: path.join(__dirname, '../lambda/ai-proxy/index.ts'),
      handler: 'handler',
      role: this.proxyRole,
      timeout: cdk.Duration.seconds(300),
      memorySize: 512,
      reservedConcurrentExecutions: 50,
      logGroup,
      environment: {
        USER_POOL_ID: props.userPool.userPoolId,
        USER_POOL_CLIENT_ID: props.userPoolClient.userPoolClientId,
        USER_META_TABLE: props.userMetaTable.tableName,
        AI_USAGE_TABLE: props.aiTables.usage.tableName,
        AI_PERIOD_TABLE: props.aiTables.period.tableName,
        AI_GRANTS_TABLE: props.aiTables.grants.tableName,
        AI_CONFIG_TABLE: props.aiTables.config.tableName,
        AI_CREDITS_TABLE: props.aiTables.credits.tableName,
        AI_LIMITS_TABLE: limitsTable.tableName,
        ENV: props.envName,
        // Names only, never values: the proxy reads each key from Secrets Manager once per cold start.
        ANTHROPIC_SECRET_NAME: directSecretName(props.envName, 'anthropic'),
        OPENAI_SECRET_NAME: directSecretName(props.envName, 'openai'),
      },
      bundling: { minify: true, sourceMap: true },
    });

    // Exactly the calls lambda/ai-proxy/store.ts makes, per table. table.grant() would add /index/* on tables that
    // have a secondary index, and the proxy queries no index, so the grant names the table ARN only.
    const allow = (table: ddb.ITable, ...actions: string[]) =>
      iam.Grant.addToPrincipal({ grantee: proxyFn, actions, resourceArns: [table.tableArn] });
    allow(props.aiTables.config, 'dynamodb:GetItem');
    allow(props.userMetaTable, 'dynamodb:GetItem');
    // PutItem is the conditional write of the automatic trial; grants are otherwise written only by the founder's CLI.
    allow(props.aiTables.grants, 'dynamodb:Query', 'dynamodb:PutItem');
    // The day's counter of automatic trials lives in the grants table. UpdateItem reaches that reserved partition
    // only (AUTO_TRIAL_COUNTER_USER in lambda/ai-proxy/entitlement.ts), never a user's grant.
    this.proxyRole.addToPolicy(new iam.PolicyStatement({
      actions: ['dynamodb:UpdateItem'],
      resources: [props.aiTables.grants.tableArn],
      conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['#auto-trial-day'] } },
    }));
    allow(props.aiTables.period, 'dynamodb:GetItem', 'dynamodb:UpdateItem');
    allow(props.aiTables.usage, 'dynamodb:PutItem');
    // Top-up credit: one consistent Query reads a user's lots and holds; a hold is put, then deleted when the
    // request settles, and the lots it spent are put back whole, all inside TransactWriteItems. The proxy reads
    // no index and never touches another table's rows through this grant.
    allow(props.aiTables.credits, 'dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:DeleteItem');
    allow(limitsTable, 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem');
    // Plain table grants carry no key permissions, so the data key keeps the same actions the table read/write grants gave it.
    props.kmsKey.grant(proxyFn, 'kms:Decrypt', 'kms:DescribeKey', 'kms:Encrypt', 'kms:GenerateDataKey*', 'kms:ReEncrypt*');

    if (props.waitlistTableName) {
      // The automatic trial's waitlist check: the account's email from Cognito (the access token does not carry
      // it), then one GetItem on the website's waitlist table. The table uses the AWS owned key: no KMS grant.
      proxyFn.addEnvironment('WAITLIST_TABLE', props.waitlistTableName);
      this.proxyRole.addToPolicy(new iam.PolicyStatement({ actions: ['cognito-idp:AdminGetUser'], resources: [props.userPool.userPoolArn] }));
      this.proxyRole.addToPolicy(new iam.PolicyStatement({
        actions: ['dynamodb:GetItem'],
        resources: [`arn:aws:dynamodb:${this.region}:${this.account}:table/${props.waitlistTableName}`],
      }));
    }

    // Bedrock is called only in the regions and models of the catalog, never '*'. Direct-provider entries
    // (Anthropic, OpenAI) are not Bedrock models and get no Bedrock permission.
    this.proxyRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
      resources: Object.entries(aiConfig.catalog)
        .filter(([, model]) => ((model as { provider?: string }).provider ?? 'bedrock') === 'bedrock')
        .map(([modelId, model]) => `arn:aws:bedrock:${model.region}::foundation-model/${modelId}`),
    }));

    // The founder-only direct-provider test: the proxy may read exactly its env's two API-key secrets (Secrets Manager
    // adds six random characters to a secret's ARN). Neither secret is created here: a missing one leaves those models
    // unavailable and every request on Bedrock. Secrets under the AWS managed key need no KMS grant.
    const secretArn = (name: string) => `arn:aws:secretsmanager:${this.region}:${this.account}:secret:${name}-??????`;
    this.proxyRole.addToPolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: (['anthropic', 'openai'] as const).map(provider => secretArn(directSecretName(props.envName, provider))),
    }));

    // The handler verifies the Cognito access token itself, so the URL is not IAM-gated.
    const url = proxyFn.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
    });
    this.proxyUrl = url.url;

    this.addGuardrails(props, logGroup, proxyFn);

    new cdk.CfnOutput(this, 'AiProxyUrl', {
      value: this.proxyUrl,
      description: 'POST streaming AI requests here with a Cognito access token',
      exportName: `Jarvis-${props.envName}-AiProxyUrl`,
    });
  }

  private addGuardrails(props: AiProxyStackProps, logGroup: logs.ILogGroup, proxyFn: lambda.IFunction): void {
    const alertTopic = new sns.Topic(this, 'AiAlertTopic', {
      topicName: `jarvis-${props.envName}-ai-alerts`,
      displayName: `JARVIS ${props.envName} AI alerts`,
    });
    alertTopic.addSubscription(new snsSubs.EmailSubscription(props.billingAlertEmail));

    // The proxy writes this EMF metric once a user's billed amount passes US$20 in a Hong Kong day.
    new cw.Alarm(this, 'UserDailyOver20Alarm', {
      alarmName: `jarvis-${props.envName}-ai-user-daily-over-20usd`,
      metric: new cw.Metric({
        namespace: 'Jarvis/AiProxy',
        metricName: 'UserDailyBilledOver20',
        dimensionsMap: { Env: props.envName },
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new cwActions.SnsAction(alertTopic));

    // The proxy writes this EMF metric once the billed total across all users reaches globalDailyCapMicros in a Hong Kong day.
    // From then on it pauses every request until the next Hong Kong day.
    new cw.Alarm(this, 'GlobalDailyCeilingAlarm', {
      alarmName: `jarvis-${props.envName}-ai-global-daily-ceiling`,
      metric: new cw.Metric({
        namespace: 'Jarvis/AiProxy',
        metricName: 'GlobalDailyCeilingReached',
        dimensionsMap: { Env: props.envName },
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new cwActions.SnsAction(alertTopic));

    // Detect floods and failures on the proxy itself: its Function URL is public and reserved concurrency is only 50.
    const proxyAlarms = [
      { id: 'ProxyErrorsAlarm', suffix: 'errors', metric: proxyFn.metricErrors, threshold: 5 },
      { id: 'ProxyThrottlesAlarm', suffix: 'throttles', metric: proxyFn.metricThrottles, threshold: 1 },
      { id: 'ProxyInvocationsFloodAlarm', suffix: 'invocations-flood', metric: proxyFn.metricInvocations, threshold: 3000 },
    ];
    for (const a of proxyAlarms) {
      new cw.Alarm(this, a.id, {
        alarmName: `jarvis-${props.envName}-ai-proxy-${a.suffix}`,
        metric: a.metric.call(proxyFn, { statistic: 'Sum', period: cdk.Duration.minutes(5) }),
        threshold: a.threshold,
        evaluationPeriods: 1,
        comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cw.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(new cwActions.SnsAction(alertTopic));
    }

    // A served request whose meter write failed twice is uncounted, so it no longer counts towards the cap.
    // Metric filter dimensions can only come from log fields and the converse log has no env, so the env is in the metric name.
    const meterFailed = new logs.MetricFilter(this, 'MeterFailedFilter', {
      logGroup,
      filterPattern: logs.FilterPattern.all(
        logs.FilterPattern.stringValue('$.event', '=', 'converse'),
        logs.FilterPattern.booleanValue('$.meterFailed', true),
      ),
      metricNamespace: 'Jarvis/AiProxy',
      metricName: `MeterFailed-${props.envName}`,
      metricValue: '1',
      unit: cw.Unit.COUNT,
    });
    new cw.Alarm(this, 'MeterFailedAlarm', {
      alarmName: `jarvis-${props.envName}-ai-meter-failed`,
      metric: meterFailed.metric({ statistic: 'Sum', period: cdk.Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new cwActions.SnsAction(alertTopic));

    // The Errors alarm sees only unhandled errors, but the handler catches everything, so IAM/KMS gaps, Bedrock failures
    // and JWKS outages all become handled 5xx responses. Count them from the log; a bad_request is the client's fault.
    const handledErrors = new logs.MetricFilter(this, 'HandledErrorsFilter', {
      logGroup,
      filterPattern: logs.FilterPattern.any(
        logs.FilterPattern.all(
          logs.FilterPattern.stringValue('$.event', '=', 'converse'),
          logs.FilterPattern.stringValue('$.status', '=', 'error'),
          logs.FilterPattern.stringValue('$.code', '!=', 'bad_request'),
        ),
        logs.FilterPattern.stringValue('$.event', '=', 'jwks_unavailable'),
      ),
      metricNamespace: 'Jarvis/AiProxy',
      metricName: `HandledErrors-${props.envName}`,
      metricValue: '1',
      unit: cw.Unit.COUNT,
    });
    new cw.Alarm(this, 'HandledErrorsAlarm', {
      alarmName: `jarvis-${props.envName}-ai-handled-errors`,
      metric: handledErrors.metric({ statistic: 'Sum', period: cdk.Duration.minutes(5) }),
      threshold: 5,
      evaluationPeriods: 1,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new cwActions.SnsAction(alertTopic));

    // Every env owns its own budget, kill switch and action, and the action attaches the kill switch to this env's
    // proxy role only, so one env's kill switch never stops another. Bedrock spend carries no env, so every budget
    // measures the whole account's Bedrock spend. Sandbox keeps the names it was first deployed with.
    const budgetUsd = bedrockBudgetUsd(this.node.tryGetContext('bedrockBudgetUsd'), props.envName);
    const budgetName = props.envName === 'sandbox' ? 'jarvis-bedrock-monthly' : `jarvis-${props.envName}-bedrock-monthly`;

    const killSwitch = new iam.ManagedPolicy(this, 'BedrockKillSwitch', {
      managedPolicyName: props.envName === 'sandbox' ? 'jarvis-bedrock-kill-switch' : `jarvis-${props.envName}-bedrock-kill-switch`,
      statements: [new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        actions: ['bedrock:InvokeModel*'],
        resources: ['*'],
      })],
    });

    // Budgets assumes this role only for budgets of this account (confused-deputy guard).
    const budgetRole = new iam.Role(this, 'BedrockBudgetActionRole', {
      assumedBy: new iam.PrincipalWithConditions(
        new iam.ServicePrincipal('budgets.amazonaws.com'),
        { StringEquals: { 'aws:SourceAccount': this.account } },
      ),
    });
    budgetRole.addToPolicy(new iam.PolicyStatement({
      actions: ['iam:AttachRolePolicy', 'iam:DetachRolePolicy'],
      resources: [this.proxyRole.roleArn],
      conditions: { ArnEquals: { 'iam:PolicyARN': killSwitch.managedPolicyArn } },
    }));

    const subscribers = [{ subscriptionType: 'EMAIL', address: props.billingAlertEmail }];
    const budget = new budgets.CfnBudget(this, 'BedrockMonthlyBudget', {
      budget: {
        budgetName,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: budgetUsd, unit: 'USD' },
        costFilters: { Service: ['Amazon Bedrock'] },
        // Count real spend only: with credits included, the alerts and the kill switch would fire late.
        costTypes: { includeCredit: false, includeRefund: false },
      },
      notificationsWithSubscribers: [50, 80, 100].map(threshold => ({
        notification: {
          notificationType: 'ACTUAL',
          comparisonOperator: 'GREATER_THAN',
          threshold,
          thresholdType: 'PERCENTAGE',
        },
        subscribers,
      })),
    });

    const action = new budgets.CfnBudgetsAction(this, 'BedrockKillSwitchAction', {
      budgetName,
      notificationType: 'ACTUAL',
      actionType: 'APPLY_IAM_POLICY',
      actionThreshold: { type: 'PERCENTAGE', value: 150 },
      approvalModel: 'AUTOMATIC',
      executionRoleArn: budgetRole.roleArn,
      definition: {
        iamActionDefinition: { policyArn: killSwitch.managedPolicyArn, roles: [this.proxyRole.roleName] },
      },
      subscribers: [{ type: 'EMAIL', address: props.billingAlertEmail }],
    });
    action.addDependency(budget);
    // GetAtt on the role does not wait for its attach/detach policy; Budgets may check it on create.
    action.node.addDependency(budgetRole);
  }
}
