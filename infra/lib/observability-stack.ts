import * as cdk from 'aws-cdk-lib';
import * as cw from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubs from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { AI_PROXY_NAMESPACE, BILLING_NAMESPACE, logMetric } from './metric-names';
import type { AiProxyEmbeddedMetric, BillingEmbeddedMetric, LogMetric } from './metric-names';
import { addOpsDigest } from './ops-digest';
import aiConfig from '../config/jarvis-ai.json';

export interface ObservabilityStackProps extends cdk.StackProps {
  envName: string;
  billingAlertEmail: string;
  syncBucketName: string;
}

export class ObservabilityStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);

    const alertTopic = new sns.Topic(this, 'JarvisAlertTopic', {
      topicName: `jarvis-${props.envName}-alerts`,
      displayName: `JARVIS ${props.envName} alerts`,
    });
    alertTopic.addSubscription(new snsSubs.EmailSubscription(props.billingAlertEmail));

    // GuardDuty findings of medium severity (4.0) or higher. Does nothing until GuardDuty is enabled in the account.
    new events.Rule(this, 'GuardDutyFindingsRule', {
      ruleName: `jarvis-${props.envName}-guardduty-findings`,
      eventPattern: {
        source: ['aws.guardduty'],
        detailType: ['GuardDuty Finding'],
        detail: { severity: [{ numeric: ['>=', 4] }] },
      },
      targets: [new targets.SnsTopic(alertTopic, { authorizeUsingRole: true })],
    });

    // Outside prod nothing below US$25 a month is worth an email: a lower budget is always in alarm.
    const thresholds = props.envName === 'prod' ? [50, 100, 500] : [25, 50];
    for (const limit of thresholds) {
      new budgets.CfnBudget(this, `Budget${limit}USD`, {
        budget: {
          budgetName: `jarvis-${props.envName}-budget-${limit}usd`,
          budgetLimit: { amount: limit, unit: 'USD' },
          timeUnit: 'MONTHLY',
          budgetType: 'COST',
          costFilters: { TagKeyValue: [`user:Project$jarvis`] },
        },
        notificationsWithSubscribers: [
          {
            notification: {
              notificationType: 'ACTUAL',
              comparisonOperator: 'GREATER_THAN',
              threshold: 50,
              thresholdType: 'PERCENTAGE',
            },
            subscribers: [
              {
                subscriptionType: 'EMAIL',
                address: props.billingAlertEmail,
              },
            ],
          },
          {
            notification: {
              notificationType: 'ACTUAL',
              comparisonOperator: 'GREATER_THAN',
              threshold: 100,
              thresholdType: 'PERCENTAGE',
            },
            subscribers: [
              {
                subscriptionType: 'EMAIL',
                address: props.billingAlertEmail,
              },
            ],
          },
          {
            notification: {
              notificationType: 'FORECASTED',
              comparisonOperator: 'GREATER_THAN',
              threshold: 100,
              thresholdType: 'PERCENTAGE',
            },
            subscribers: [
              {
                subscriptionType: 'EMAIL',
                address: props.billingAlertEmail,
              },
            ],
          },
        ],
      });
    }

    const dashboard = new cw.Dashboard(this, 'JarvisDashboard', {
      dashboardName: `jarvis-${props.envName}`,
      defaultInterval: cdk.Duration.hours(6),
    });

    // The daily digest (lambda/ops-digest): one email about the Hong Kong day that has just ended, to the alert
    // topic above. It reads the other stacks' log groups by the names their functions are given; a group that does
    // not exist yet only makes its lines read "not available". Sent every day in prod only: elsewhere the function
    // is there to be run by hand, so a change to it can be tried before it reaches prod.
    const lambdaLogs = (fn: string) => `/aws/lambda/jarvis-${props.envName}-${fn}`;
    const digestFn = addOpsDigest(this, {
      envName: props.envName,
      topic: alertTopic,
      proxyLogGroupName: lambdaLogs('ai-proxy'),
      meLogGroupName: lambdaLogs('me'),
      billingLogGroupNames: ['checkout', 'topup', 'portal', 'webhook'].map(fn => lambdaLogs(`stripe-${fn}`)),
      dailyCapMicros: (aiConfig.globalDailyCapMicrosByEnv as Record<string, number>)[props.envName],
      scheduled: props.envName === 'prod',
    });
    // The function fails only when the email could not be published: without this alarm a missing digest is silence.
    new cw.Alarm(this, 'OpsDigestErrorsAlarm', {
      alarmName: `jarvis-${props.envName}-ops-digest-errors`,
      alarmDescription: 'The daily operations digest failed: no digest email was sent for that day.',
      metric: digestFn.metricErrors({ statistic: 'Sum', period: cdk.Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new cwActions.SnsAction(alertTopic));

    // The AI proxy and Payment stacks are created after this one, so every chart finds its metric by name
    // (lib/metric-names.ts for the custom ones). A chart of a metric nothing has published yet is empty, not an error.
    const env = props.envName;
    const fiveMinutes = cdk.Duration.minutes(5);
    const oneHour = cdk.Duration.hours(1);
    const chart = (title: string, width: number, ...left: cw.IMetric[]) => new cw.GraphWidget({ title, width, height: 6, left });
    // Counted from log lines by a metric filter of another stack: the env is in the metric's name.
    const counted = (name: LogMetric, period = fiveMinutes, namespace = AI_PROXY_NAMESPACE) =>
      new cw.Metric({ namespace, metricName: logMetric(name, env), statistic: 'Sum', period });
    // Written by a function in embedded metric format, with the dimension Env.
    const embedded = (namespace: string, metricName: AiProxyEmbeddedMetric | BillingEmbeddedMetric) =>
      new cw.Metric({ namespace, metricName, dimensionsMap: { Env: env }, statistic: 'Sum', period: fiveMinutes });
    // One line per value of a dimension whose values are not known here (a refusal code, a function).
    const search = (query: string) => new cw.MathExpression({ expression: `SEARCH('${query}', 'Sum', 300)`, label: '' });
    const ofFunction = (fn: string, metricName: string, statistic = 'Sum') =>
      new cw.Metric({ namespace: 'AWS/Lambda', metricName, dimensionsMap: { FunctionName: `jarvis-${env}-${fn}` }, statistic, period: fiveMinutes });

    dashboard.addWidgets(
      chart('AI requests', 12, counted('Served'), counted('Denied'), counted('HandledErrors')),
      chart('Refusals by code', 12, search(`{${AI_PROXY_NAMESPACE},Code} MetricName="${logMetric('DeniedByCode', env)}"`)),
    );
    dashboard.addWidgets(
      chart('Automatic trials', 8, counted('TrialCreated', oneHour), counted('TrialRefused', oneHour)),
      chart('Edge rejections by code', 8, search(`{${AI_PROXY_NAMESPACE},Code} MetricName="${logMetric('EdgeRejected', env)}"`)),
      chart('Model fallbacks', 8, counted('Fallback')),
    );
    dashboard.addWidgets(
      chart('Billed micro-dollars per hour', 6, counted('BilledMicros', oneHour)),
      chart('Daily spend levels reached', 6,
        embedded(AI_PROXY_NAMESPACE, 'GlobalDailyHalfReached'), embedded(AI_PROXY_NAMESPACE, 'GlobalDaily80Reached'),
        embedded(AI_PROXY_NAMESPACE, 'GlobalDailyCeilingReached'), embedded(AI_PROXY_NAMESPACE, 'UserDailyHighSpend')),
      chart('AI proxy duration', 6, ofFunction('ai-proxy', 'Duration', 'p50'), ofFunction('ai-proxy', 'Duration', 'p95')),
      chart('AI proxy concurrent executions', 6, ofFunction('ai-proxy', 'ConcurrentExecutions', 'Maximum')),
    );

    // Every function the app gives a name to; a test compares this list with the app's stacks. The Registry stack,
    // and so its function, is not created in sandbox (bin/jarvis.ts).
    const functions = [
      'ai-proxy', 'me', 'stripe-webhook', 'stripe-checkout', 'stripe-topup', 'stripe-portal', 'ai-history',
      'ai-access-request', 'ai-credit-maintenance', 'account-link', 'ops-digest', ...(env === 'sandbox' ? [] : ['registry-read']),
    ];
    // API Gateway names an HTTP API's metrics by its id alone. The id is read from the Payment stack's ApiBaseUrl
    // export (https://<api-id>.execute-api.<region>.amazonaws.com), as the Registry stack reads it; while this stack
    // exists, CloudFormation refuses to change or delete that export.
    const apiId = cdk.Fn.select(0, cdk.Fn.split('.', cdk.Fn.select(1, cdk.Fn.split('//', cdk.Fn.importValue(`Jarvis-${env}-ApiBaseUrl`)))));
    const ofApi = (metricName: string) =>
      new cw.Metric({ namespace: 'AWS/ApiGateway', metricName, dimensionsMap: { ApiId: apiId }, statistic: 'Sum', period: fiveMinutes });
    dashboard.addWidgets(
      chart('Lambda errors', 8, ...functions.map(fn => ofFunction(fn, 'Errors'))),
      chart('Lambda throttles', 8, ...functions.map(fn => ofFunction(fn, 'Throttles'))),
      chart('Control-plane API', 8, ofApi('Count'), ofApi('4xx'), ofApi('5xx'), counted('ApiThrottled', fiveMinutes, BILLING_NAMESPACE)),
    );
    dashboard.addWidgets(
      // dev and prod share one account and region, so the search names this env.
      chart('Billing failures by function', 8, search(`{${BILLING_NAMESPACE},Env,Function} MetricName="BillingFailure" Env="${env}"`)),
      chart('Webhook calls with an invalid signature', 8, embedded(BILLING_NAMESPACE, 'WebhookInvalidSignature')),
      chart('GET /me failures', 8, counted('MeFailed')),
    );

    // Bedrock publishes its metrics in the region a model is called in, which is not this stack's. Direct-provider
    // entries of the catalog (Anthropic, OpenAI) are not Bedrock models.
    const bedrock = (metricName: string) => Object.entries(aiConfig.catalog)
      .filter(([, model]) => ((model as { provider?: string }).provider ?? 'bedrock') === 'bedrock')
      .map(([modelId, model]) => new cw.Metric({
        namespace: 'AWS/Bedrock', metricName, dimensionsMap: { ModelId: modelId }, statistic: 'Sum', period: fiveMinutes, region: model.region,
      }));
    dashboard.addWidgets(
      chart('Bedrock invocations', 12, ...bedrock('Invocations')),
      chart('Bedrock throttles', 12, ...bedrock('InvocationThrottles')),
    );

    if (env === 'prod') {
      // The releases bucket (jarvis-releases, ap-east-1) is not created by these stacks. Its two request-metrics
      // configurations count downloads of the installer (dmg-downloads) and of in-app updates (app-updates).
      const downloads = (metricName: string) => ['dmg-downloads', 'app-updates'].map(FilterId => new cw.Metric({
        namespace: 'AWS/S3', metricName, dimensionsMap: { BucketName: 'jarvis-releases', FilterId }, statistic: 'Sum', period: oneHour, region: 'ap-east-1',
      }));
      dashboard.addWidgets(
        chart('Installer and update downloads', 12, ...downloads('GetRequests')),
        chart('Installer and update bytes downloaded', 12, ...downloads('BytesDownloaded')),
      );
    }

    // AWS/Billing EstimatedCharges metric is only published in us-east-1.
    // We rely on AWS Budgets (above) for cross-region cost alerts; budgets
    // notify at 50%, 100% actual and 100% forecasted of each threshold.

    new cdk.CfnOutput(this, 'AlertTopicArn', {
      value: alertTopic.topicArn,
      exportName: `Jarvis-${props.envName}-AlertTopicArn`,
    });
    new cdk.CfnOutput(this, 'DashboardName', {
      value: dashboard.dashboardName,
      exportName: `Jarvis-${props.envName}-DashboardName`,
    });
  }
}
