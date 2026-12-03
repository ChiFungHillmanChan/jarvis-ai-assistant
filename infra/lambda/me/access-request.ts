import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { AdminGetUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { accessAlert, accessCutoff, accessRequest } from './access';
import { activeGrant } from '../ai-proxy/entitlement';
import type { Grant } from '../ai-proxy/entitlement';
import { userHash } from '../ai-proxy/log';

/** The alert's SNS publish: at most one retry, each attempt given up after 1.5 s without an answer. */
export const ALERT_CLIENT_CONFIG = { maxAttempts: 2, requestHandler: { requestTimeout: 1_500 } };
/** The email lookup gets one attempt only, so a hung Cognito call still leaves time for the publish. */
export const EMAIL_LOOKUP_CONFIG = { maxAttempts: 1, requestHandler: { requestTimeout: 1_000 } };
/** The whole alert gives up after this, so the 5 s function always answers once the request is recorded. */
export const ALERT_DEADLINE_MS = 3_000;

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const cognito = new CognitoIdentityProviderClient(EMAIL_LOOKUP_CONFIG);
const sns = new SNSClient(ALERT_CLIENT_CONFIG);

/** An AWS error's name when it is a plain identifier, else "Error": never a message, which could hold user data. */
const errorName = (error: unknown): string => {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' && /^[A-Za-z]{1,64}$/.test(name) ? name : 'Error';
};

/**
 * One line per failed step: the env, a user hash, the step and the error name, never an email. It is also an EMF
 * line, so CloudWatch counts it as Jarvis/AccessRequests AlertFailed, which the env's alarm watches.
 */
function alertFailed(sub: string, step: 'email' | 'publish' | 'deadline', error: string): void {
  const env = process.env.ENV_NAME!;
  console.log(JSON.stringify({
    event: 'access_request_alert_failed', env, userHash: userHash(sub), step, error,
    _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: 'Jarvis/AccessRequests', Dimensions: [['Env']], Metrics: [{ Name: 'AlertFailed', Unit: 'Count' }] }] },
    Env: env,
    AlertFailed: 1,
  }));
}

/** The user's in-date grant, if any. A failed read answers null: the email then simply leaves that line out. */
async function currentGrant(sub: string): Promise<Grant | null> {
  try {
    const out = await ddb.send(new QueryCommand({ TableName: process.env.AI_GRANTS_TABLE!, KeyConditionExpression: 'userId = :u', ExpressionAttributeValues: { ':u': sub } }));
    return activeGrant((out.Items ?? []) as Grant[], new Date());
  } catch {
    return null;
  }
}

/**
 * Emails the founder about a newly recorded request (the env's credit-alerts topic). A user who already holds an
 * in-date grant is still announced (they may have used it up), with a line saying so. Never throws: the request is
 * already recorded, so a failure only logs (see alertFailed).
 */
async function alertFounder(sub: string, username: string, requestedAt: string): Promise<void> {
  const grant = await currentGrant(sub);
  const env = process.env.ENV_NAME!;
  let email: string | null = null;
  try {
    const out = await cognito.send(new AdminGetUserCommand({ UserPoolId: process.env.USER_POOL_ID!, Username: username }));
    email = out.UserAttributes?.find((a) => a.Name === 'email')?.Value ?? null;
  } catch (error) {
    alertFailed(sub, 'email', errorName(error));
  }
  try {
    await sns.send(new PublishCommand({ TopicArn: process.env.ACCESS_ALERT_TOPIC_ARN!, ...accessAlert(env, requestedAt, sub, email, grant) }));
  } catch (error) {
    alertFailed(sub, 'publish', errorName(error));
  }
}

/** alertFounder, given up after ALERT_DEADLINE_MS (logged as the step "deadline"). */
async function alertWithin(sub: string, username: string, requestedAt: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), ALERT_DEADLINE_MS); });
  const outcome = await Promise.race([alertFounder(sub, username, requestedAt).then(() => 'done' as const), late]);
  clearTimeout(timer);
  if (outcome === 'late') alertFailed(sub, 'deadline', 'Timeout');
}

const reply = (requestedAt: string): APIGatewayProxyResultV2 => ({
  statusCode: 200,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ requestedAt }),
});

export async function handler(event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyResultV2> {
  const claims = event.requestContext.authorizer.jwt.claims;
  const sub = typeof claims.sub === 'string' ? claims.sub : '';
  if (!sub) return { statusCode: 401, body: 'Missing identity' };
  const username = typeof claims.username === 'string' ? claims.username : sub;

  const table = process.env.USER_META_TABLE!;
  const now = new Date();
  const { requestedAt } = accessRequest(undefined, now);
  try {
    // The condition makes this atomic: a second request inside 24 h cannot overwrite the first.
    await ddb.send(new UpdateCommand({
      TableName: table,
      Key: { userId: sub },
      UpdateExpression: 'SET aiAccessRequestedAt = :now REMOVE aiAccessRequestDismissedAt',
      ConditionExpression: 'attribute_not_exists(aiAccessRequestedAt) OR aiAccessRequestedAt < :cutoff',
      ExpressionAttributeValues: { ':now': requestedAt, ':cutoff': accessCutoff(now) },
    }));
    // Only a newly recorded request is announced; a repeat within 24 h is answered below without one.
    await alertWithin(sub, username, requestedAt);
    return reply(requestedAt);
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name !== 'ConditionalCheckFailedException') throw error;
  }
  const row = await ddb.send(new GetCommand({ TableName: table, Key: { userId: sub }, ConsistentRead: true }));
  const stored = row.Item?.aiAccessRequestedAt;
  if (typeof stored !== 'string') throw new Error('access request not recorded');
  return reply(stored);
}
