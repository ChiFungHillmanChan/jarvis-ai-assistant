import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { AdminGetUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { clientInfo, meBody } from './body';
import { readTrialDays, trialDaysFor } from '../stripe-checkout/trial';
import { effectiveConfig } from '../ai-proxy/config';
import { autoTrialPut, autoTrialSlotUpdate, ensureTrial, jarvisAiStatus, noAccess, resolvePlan } from '../ai-proxy/entitlement';
import type { Grant, GrantItem } from '../ai-proxy/entitlement';
import { creditDb } from '../ai-proxy/credit-db';
import { loadState, readNotices } from '../ai-proxy/credit-store';
import { jarvisAiWithCredit, MAX_NOTICES_SHOWN, usagePeriodKey } from '../ai-proxy/credit-view';
import type { JarvisAiWithCredit } from '../ai-proxy/credit-view';
import { userHash } from '../ai-proxy/log';
import { onWaitlist } from '../ai-proxy/waitlist';

const cognito = new CognitoIdentityProviderClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

async function emailFor(username: string): Promise<string | null> {
  const out = await cognito.send(new AdminGetUserCommand({
    UserPoolId: process.env.USER_POOL_ID!,
    Username: username,
  }));
  return out.UserAttributes?.find((a) => a.Name === 'email')?.Value ?? null;
}

/** Same read as the proxy's loadUser, so /me and the proxy agree on the grants. */
async function grantsFor(userId: string, consistent = false): Promise<Grant[]> {
  const items: Grant[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(new QueryCommand({
      TableName: process.env.AI_GRANTS_TABLE!,
      KeyConditionExpression: 'userId = :u',
      ExpressionAttributeValues: { ':u': userId },
      ExclusiveStartKey: startKey,
      ConsistentRead: consistent,
    }));
    items.push(...((page.Items ?? []) as Grant[]));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return items;
}

/** Runs a conditional write: false when its condition failed, any other failure rethrown. */
async function conditional(write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'ConditionalCheckFailedException') return false;
    throw error;
  }
}

/** Same conditional write as the proxy's: false when the trial row already exists. */
const createTrial = (item: GrantItem): Promise<boolean> =>
  conditional(() => ddb.send(new PutCommand(autoTrialPut(process.env.AI_GRANTS_TABLE!, item))));

/** Same day counter as the proxy's: false when the day's automatic trials are all given. */
const reserveTrial = (userId: string, day: string, max: number): Promise<boolean> =>
  conditional(() => ddb.send(new UpdateCommand(autoTrialSlotUpdate(process.env.AI_GRANTS_TABLE!, userId, day, max))));

/** True when the website's waitlist table holds this (normalised) email. Reads the key only. */
const onWaitlistTable = async (key: string): Promise<boolean> =>
  (await ddb.send(new GetCommand({ TableName: process.env.WAITLIST_TABLE!, Key: { email: key }, ProjectionExpression: 'email' }))).Item !== undefined;

/** Record that the user was seen. The write may create the user-meta row; meBody treats a row with no tier as free. */
async function touch(sub: string, headers: Record<string, string | undefined>, now: Date): Promise<void> {
  const { appVersion, mailboxCount } = clientInfo(headers);
  const sets = ['lastSeenAt = :now'];
  const values: Record<string, unknown> = { ':now': now.toISOString() };
  if (appVersion !== null) { sets.push('appVersion = :v'); values[':v'] = appVersion; }
  if (mailboxCount !== null) { sets.push('mailboxCount = :c'); values[':c'] = mailboxCount; }
  try {
    await ddb.send(new UpdateCommand({
      TableName: process.env.USER_META_TABLE!,
      Key: { userId: sub },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeValues: values,
    }));
  } catch {
    console.log(JSON.stringify({ event: 'me_touch_failed' }));
  }
}

/** The one read /me cannot answer without. */
class UserRowUnavailable extends Error {}

const json = (statusCode: number, body: unknown): APIGatewayProxyResultV2 =>
  ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export async function handler(event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyResultV2> {
  const claims = event.requestContext.authorizer.jwt.claims;
  const sub = typeof claims.sub === 'string' ? claims.sub : '';
  const username = typeof claims.username === 'string' ? claims.username : '';
  if (!sub || !username) return { statusCode: 401, body: 'Missing identity' };

  try {
    const body = await status(sub, username, event.headers ?? {});
    // One line per successful call: which accounts are active on which day, and on which app version.
    console.log(JSON.stringify({ event: 'me', userHash: userHash(sub), appVersion: clientInfo(event.headers ?? {}).appVersion }));
    return json(200, body);
  } catch (error) {
    // A code and the error's name only: a message can hold an email address.
    const userRow = error instanceof UserRowUnavailable;
    const name = (error as { name?: unknown } | null)?.name;
    console.log(JSON.stringify({
      event: 'me_failed', code: userRow ? 'user_row' : 'internal',
      ...(!userRow && typeof name === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(name) ? { errorName: name } : {}),
    }));
    return userRow ? json(503, { error: 'unavailable' }) : json(500, { error: 'internal_error' });
  }
}

async function status(sub: string, username: string, headers: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const now = new Date();
  // The AI reads must never take /me down: any failure leaves jarvisAi null and the rest of the response as today.
  const aiReads = Promise.all([
    grantsFor(sub),
    ddb.send(new GetCommand({ TableName: process.env.AI_CONFIG_TABLE!, Key: { config: 'current' } })),
  ]).catch(() => null);
  const [row, email, reads] = await Promise.all([
    ddb.send(new GetCommand({ TableName: process.env.USER_META_TABLE!, Key: { userId: sub } })).catch(() => { throw new UserRowUnavailable(); }),
    emailFor(username),
    aiReads,
    touch(sub, headers, now),
  ]);
  let jarvisAi: JarvisAiWithCredit | null = null;
  try {
    if (!reads) throw new Error('ai reads failed');
    const [stored, configRow] = reads;
    const { config } = effectiveConfig(configRow.Item);
    /** True when this call's automatic trial was refused because the day's limit is reached. */
    let trialDayFull = false;
    // Only where the stack runs the AI proxy: elsewhere a trial would run out before anyone could use it.
    const grants = process.env.AI_AUTO_TRIAL === 'on'
      ? await ensureTrial(sub, row.Item, stored, config, now, {
        reload: () => grantsFor(sub, true), reserve: (day, max) => reserveTrial(sub, day, max), create: createTrial,
        eligible: () => onWaitlist(process.env.WAITLIST_TABLE, { email: async () => email, has: onWaitlistTable }),
        dailyLimit: () => { trialDayFull = true; },
      })
      : stored;
    // The period key comes only from resolvePlan, so /me and the proxy always count the same month.
    const plan = resolvePlan(row.Item, grants, config, now);
    // Top-up credit is read with strong consistency, as the proxy reads it, so a purchase shows as soon as it is recorded.
    const credits = { db: creditDb(ddb), table: process.env.AI_CREDITS_TABLE! };
    const [period, credit, notices] = await Promise.all([
      ddb.send(new GetCommand({ TableName: process.env.AI_PERIOD_TABLE!, Key: { userId: sub, periodKey: usagePeriodKey(plan, now) } })),
      loadState(credits, sub),
      readNotices(credits, sub, MAX_NOTICES_SHOWN),
    ]);
    const used = plan.periodKey ? ((period.Item?.billedMicros as number | undefined) ?? 0) : 0;
    jarvisAi = jarvisAiWithCredit(jarvisAiStatus(plan, used, config.globalPause, row.Item), plan, credit, period.Item, notices, config, now, noAccess(plan, grants, trialDayFull));
  } catch {
    console.log(JSON.stringify({ event: 'me_ai_unavailable' }));
  }
  return {
    // The app's paywall offers Pro only, so this is the Pro offer's trial (none).
    ...meBody(sub, email, row.Item, trialDaysFor('pro', readTrialDays(process.env.TRIAL_DAYS) ?? 0)),
    jarvisAi,
  };
}
