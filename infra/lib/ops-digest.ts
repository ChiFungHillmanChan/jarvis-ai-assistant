import * as cdk from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import * as path from 'path';

export interface OpsDigestProps {
  envName: string;
  /** Where the digest is published: whoever is subscribed to this topic receives the email. */
  topic: sns.ITopic;
  /** The log groups the digest reads. Each must exist in the stack's account and region, or its queries fail. */
  proxyLogGroupName: string;
  meLogGroupName: string;
  /** The checkout, top-up, portal and webhook functions' log groups. */
  billingLogGroupNames: string[];
  /** The env's global daily ceiling in micro-dollars. When given, the digest shows the day's billed total as a share of it. */
  dailyCapMicros?: number;
  /** True where the digest is sent every day. Where it is false the function exists and is only run by hand. */
  scheduled: boolean;
}

/**
 * The daily operations digest (lambda/ops-digest): one function, its log group and, where it is scheduled, one
 * schedule, added to the stack `scope` belongs to. Returns the function, so that the caller can alarm on its errors: a digest that could
 * not be published fails the invocation.
 */
export function addOpsDigest(scope: Construct, props: OpsDigestProps): lambda.Function {
  const logGroup = new logs.LogGroup(scope, 'OpsDigestLogs', {
    logGroupName: `/aws/lambda/jarvis-${props.envName}-ops-digest`,
    retention: logs.RetentionDays.ONE_MONTH,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const fn = new nodejs.NodejsFunction(scope, 'OpsDigestFn', {
    functionName: `jarvis-${props.envName}-ops-digest`,
    runtime: lambda.Runtime.NODEJS_24_X,
    entry: path.join(__dirname, '../lambda/ops-digest/index.ts'),
    handler: 'handler',
    // Fifteen queries, started and polled four calls a second, with at most 60 s of polling (lambda/ops-digest/index.ts).
    timeout: cdk.Duration.minutes(2),
    memorySize: 256,
    logGroup,
    environment: {
      ENV_NAME: props.envName,
      PROXY_LOG_GROUP: props.proxyLogGroupName,
      ME_LOG_GROUP: props.meLogGroupName,
      BILLING_LOG_GROUPS: props.billingLogGroupNames.join(','),
      DIGEST_TOPIC_ARN: props.topic.topicArn,
      ...(props.dailyCapMicros === undefined ? {} : { DAILY_CAP_MICROS: String(props.dailyCapMicros) }),
    },
    bundling: { minify: true, sourceMap: true },
  });

  // Exactly the calls lambda/ops-digest/index.ts makes. A query may be started on the named log groups only.
  const stack = cdk.Stack.of(scope);
  fn.addToRolePolicy(new iam.PolicyStatement({
    actions: ['logs:StartQuery'],
    resources: [props.proxyLogGroupName, props.meLogGroupName, ...props.billingLogGroupNames].map(name =>
      stack.formatArn({ service: 'logs', resource: 'log-group', resourceName: `${name}:*`, arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME })),
  }));
  // logs:GetQueryResults and logs:StopQuery do not support resource-level permissions (a query id is not a
  // resource in IAM), so "*" is the only resource they can be granted on. Neither reads a log group by name:
  // both act on a query id, which this function only gets from a StartQuery it was allowed to make.
  fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['logs:GetQueryResults', 'logs:StopQuery'], resources: ['*'] }));
  fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['sns:Publish'], resources: [props.topic.topicArn] }));

  // 00:05 Hong Kong time: five minutes for the last lines of the day to reach CloudWatch Logs. The scheduled
  // event is passed through as it is: the handler reads its time to find the day.
  if (props.scheduled) {
    new events.Rule(scope, 'OpsDigestSchedule', {
      ruleName: `jarvis-${props.envName}-ops-digest`,
      schedule: events.Schedule.cron({ minute: '5', hour: '16' }),
      targets: [new targets.LambdaFunction(fn, { retryAttempts: 2 })],
    });
  }

  return fn;
}
