import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { AdminGetUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { accessAlert, accessCutoff, accessRequest } from './access';
import { userHash } from '../ai-proxy/log';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const cognito = new CognitoIdentityProviderClient({});
const sns = new SNSClient({});

/** An AWS error's name when it is a plain identifier, else "Error": never a message, which could hold user data. */
const errorName = (error: unknown): string => {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' && /^[A-Za-z]{1,64}$/.test(name) ? name : 'Error';
};

/**
 * Emails the founder about a newly recorded request (the env's credit-alerts topic). Never throws: the request is
 * already recorded, so a failure only logs one line with the env, a user hash, the step and the error name.
 */
async function alertFounder(sub: string, username: string, requestedAt: string): Promise<void> {
  const env = process.env.ENV_NAME!;
  let email: string | null = null;
  try {
    const out = await cognito.send(new AdminGetUserCommand({ UserPoolId: process.env.USER_POOL_ID!, Username: username }));
    email = out.UserAttributes?.find((a) => a.Name === 'email')?.Value ?? null;
  } catch (error) {
    console.log(JSON.stringify({ event: 'access_request_alert_failed', env, userHash: userHash(sub), step: 'email', error: errorName(error) }));
  }
  try {
    await sns.send(new PublishCommand({ TopicArn: process.env.ACCESS_ALERT_TOPIC_ARN!, ...accessAlert(env, requestedAt, sub, email) }));
  } catch (error) {
    console.log(JSON.stringify({ event: 'access_request_alert_failed', env, userHash: userHash(sub), step: 'publish', error: errorName(error) }));
  }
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
    await alertFounder(sub, username, requestedAt);
    return reply(requestedAt);
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name !== 'ConditionalCheckFailedException') throw error;
  }
  const row = await ddb.send(new GetCommand({ TableName: table, Key: { userId: sub }, ConsistentRead: true }));
  const stored = row.Item?.aiAccessRequestedAt;
  if (typeof stored !== 'string') throw new Error('access request not recorded');
  return reply(stored);
}
