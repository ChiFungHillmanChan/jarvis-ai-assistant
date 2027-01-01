import * as cdk from 'aws-cdk-lib';
import * as cw from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubs from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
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
    // Prod only, where the digest is scheduled: the account has 10 free alarms and prod uses all of them (README, 警報).
    if (props.envName === 'prod') {
      new cw.Alarm(this, 'OpsDigestErrorsAlarm', {
        alarmName: `jarvis-${props.envName}-ops-digest-errors`,
        alarmDescription: 'The daily operations digest failed: no digest email was sent for that day.',
        metric: digestFn.metricErrors({ statistic: 'Sum', period: cdk.Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cw.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(new cwActions.SnsAction(alertTopic));
    }

    // AWS/Billing EstimatedCharges metric is only published in us-east-1.
    // We rely on AWS Budgets (above) for cross-region cost alerts; budgets
    // notify at 50%, 100% actual and 100% forecasted of each threshold.

    new cdk.CfnOutput(this, 'AlertTopicArn', {
      value: alertTopic.topicArn,
      exportName: `Jarvis-${props.envName}-AlertTopicArn`,
    });
  }
}
