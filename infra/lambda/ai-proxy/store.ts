import Anthropic from '@anthropic-ai/sdk';
import { BedrockRuntimeClient, ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import { AdminGetUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import OpenAI from 'openai';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { effectiveConfig } from './config';
import type { AiConfig, CatalogEntry, Workload } from './config';
import { MAX_IN_FLIGHT } from './converse';
import type { BedrockInput, Deps, UsageRecord } from './converse';
import { creditStore } from './credit-db';
import { keepKnownCost, loadState, releaseCredit, reserveCredit, settleCredit } from './credit-store';
import type { TransactItem } from './credit-store';
import type { KnownCost, Split } from './credits';
import { autoTrialPut, autoTrialSlotUpdate } from './entitlement';
import type { Grant, GrantItem } from './entitlement';
import { writeDailyAlarmMetric, writeGlobalCeilingMetric, writeGlobalLevelMetric, writeLog } from './log';
import { cachedOverrides, OVERRIDES_KEY } from './overrides';
import { anthropicRequest, fromAnthropic, fromOpenAi, openAiRequest } from './providers';
import { onWaitlist } from './waitlist';

/** A leased in-flight slot outlives the 300 s Lambda timeout, so an expired lease can never still be running. */
export const LEASE_SECONDS = 360;
const USAGE_TTL_DAYS = 400;
const HK_OFFSET_MS = 8 * 3_600_000;
/** Times the allowance meter sends its transaction while DynamoDB keeps reporting a conflict: about 0.4 s of waiting at most. */
export const METER_ATTEMPTS = 7;

type Send = (cmd: any) => Promise<any>;

const isConditionFailed = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'ConditionalCheckFailedException';

/** DynamoDB's reason code for each write of a cancelled transaction, in the order sent; null when the error is not a cancelled transaction. */
function cancellationCodes(error: unknown): string[] | null {
  if (typeof error !== 'object' || error === null || (error as { name?: unknown }).name !== 'TransactionCanceledException') return null;
  const reasons = (error as { CancellationReasons?: unknown }).CancellationReasons;
  return Array.isArray(reasons) ? reasons.map(reason => String((reason as { Code?: unknown } | null)?.Code ?? 'None')) : [];
}

const epochSeconds = (now: Date): number => Math.floor(now.getTime() / 1000);

export async function acquireLease(send: Send, table: string, userId: string, now: Date): Promise<boolean> {
  const key = { pk: `inflight#${userId}` };
  const seconds = epochSeconds(now);
  const exp = seconds + LEASE_SECONDS;
  const take = async (): Promise<boolean> => {
    try {
      await send(new UpdateCommand({
        TableName: table,
        Key: key,
        UpdateExpression: 'ADD n :one SET expiresAt = :exp',
        ConditionExpression: 'attribute_not_exists(n) OR (n < :max AND expiresAt >= :now)',
        ExpressionAttributeValues: { ':one': 1, ':max': MAX_IN_FLIGHT, ':now': seconds, ':exp': exp },
      }));
      return true;
    } catch (error) {
      if (isConditionFailed(error)) return false;
      throw error;
    }
  };
  if (await take()) return true;
  // Full or expired. With no acquire in the last LEASE_SECONDS nothing can still be running, so reset the count.
  try {
    await send(new UpdateCommand({
      TableName: table,
      Key: key,
      UpdateExpression: 'SET n = :one, expiresAt = :exp',
      ConditionExpression: 'expiresAt < :now',
      ExpressionAttributeValues: { ':one': 1, ':now': seconds, ':exp': exp },
    }));
    return true;
  } catch (error) {
    if (!isConditionFailed(error)) throw error;
  }
  // A parallel request may have just won the reset and refreshed the lease, so try the normal acquire once more.
  return take();
}

/** Every grant row of one user. Grants are never deleted, so an empty result means the user never had one. */
export async function queryGrants(send: Send, table: string, userId: string, consistent: boolean): Promise<Grant[]> {
  const items: Grant[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await send(new QueryCommand({
      TableName: table,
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

/** Writes the automatic trial. False when the row already exists: a parallel request won, or the user had their trial before. */
export async function putTrial(send: Send, table: string, item: GrantItem): Promise<boolean> {
  try {
    await send(new PutCommand(autoTrialPut(table, item)));
    return true;
  } catch (error) {
    if (isConditionFailed(error)) return false;
    throw error;
  }
}

export function cachedConfig(
  read: () => Promise<Record<string, unknown> | undefined>,
  clock: () => number,
  ttlMs = 30_000,
  env?: string,
): () => Promise<AiConfig> {
  let value: AiConfig | null = null;
  let readAt = 0;
  return async () => {
    const t = clock();
    if (value && t - readAt <= ttlMs) return value;
    value = effectiveConfig(await read(), env).config;
    readAt = t;
    return value;
  };
}

/** Metadata only: no prompt, reply or tool data ever reaches the table. The app version is a short client label, not content. */
export function usageItem(record: UsageRecord): Record<string, unknown> {
  return {
    userId: record.userId,
    sk: `${record.ts}#${record.requestId}`,
    requestId: record.requestId,
    ts: record.ts,
    periodKey: record.periodKey,
    workload: record.workload,
    modelId: record.modelId,
    region: record.region,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    costMicros: record.costMicros,
    billedMicros: record.billedMicros,
    status: record.status,
    latencyMs: record.latencyMs,
    appVersion: record.appVersion,
    expiresAt: Math.floor(Date.parse(record.ts) / 1000) + USAGE_TTL_DAYS * 86_400,
  };
}

/** What is kept of a usage record when its settlement could not be written: the fields its hold does not have already. */
export function knownCost(record: UsageRecord): KnownCost {
  return {
    modelId: record.modelId, region: record.region, inputTokens: record.inputTokens, outputTokens: record.outputTokens,
    costMicros: record.costMicros, billedMicros: record.billedMicros, status: record.status, latencyMs: record.latencyMs,
  };
}

/**
 * The usage row and the period counters of a request that held top-up credit, written in the transaction that
 * debits the lots. `billedMicros` on the period stays what the allowance paid, so the allowance check is unchanged;
 * the per-feature counters are totals. `estimate` is given for a row the sweep wrote for a request that never
 * settled: the row is marked `estimated` and carries the most JARVIS may have absorbed by charging only that.
 * `unfundedMicros` is what JARVIS absorbed for certain: billed cost beyond what was held, which nobody is charged.
 * `debtMicros` is held cost that no lot could pay because a refund took the credit meanwhile: the user owes it.
 * The four parts always add up to `billedMicros`.
 *
 * `creditCentsE8` is the HK$ value of the top-up and debt parts, each at its own lot's rate (see centsE8). It is
 * kept on the row, and added up per feature on the period beside the micros it stands for, so that the HK$ shown
 * for a request or a feature is exact: the rest of the cost is valued at the period's rate when it is read.
 */
export function fundedWrites(tables: { usage: string; period: string }, record: UsageRecord, split: Split, creditCentsE8: number, hkdPerUsdE4: number, estimate: { absorbedMaxMicros: number } | null): TransactItem[] {
  const creditMicros = split.topupMicros + split.debtMicros;
  return [
    {
      Put: {
        TableName: tables.usage,
        Item: { ...usageItem(record), allowanceMicros: split.allowanceMicros, topupMicros: split.topupMicros, unfundedMicros: split.unfundedMicros, debtMicros: split.debtMicros, creditCentsE8, estimated: estimate !== null, ...(estimate ? { absorbedMaxMicros: estimate.absorbedMaxMicros } : {}) },
        ConditionExpression: 'attribute_not_exists(sk)',
      },
    },
    {
      Update: {
        TableName: tables.period,
        Key: { userId: record.userId, periodKey: record.periodKey },
        UpdateExpression: 'ADD billedMicros :a, topupMicros :t, unfundedMicros :u, debtMicros :d, costMicros :c, requests :one, #wb :b, #wr :one, #wk :k, #we :e SET updatedAt = :ts, hkdRateE4 = if_not_exists(hkdRateE4, :rate)',
        ExpressionAttributeNames: { '#wb': `billed_${record.workload}`, '#wr': `requests_${record.workload}`, '#wk': `credit_${record.workload}`, '#we': `creditCentsE8_${record.workload}` },
        ExpressionAttributeValues: {
          ':k': creditMicros, ':e': creditCentsE8,
          ':a': split.allowanceMicros, ':t': split.topupMicros, ':u': split.unfundedMicros, ':d': split.debtMicros, ':b': record.billedMicros,
          ':c': record.costMicros, ':one': 1, ':ts': record.ts, ':rate': hkdPerUsdE4,
        },
      },
    },
  ];
}

const hkDay = (now: Date): string => new Date(now.getTime() + HK_OFFSET_MS).toISOString().slice(0, 10);
const globalDayKey = (now: Date) => ({ pk: `day#global#${hkDay(now)}` });

/** Strongly consistent: the ceiling check must see the latest served request. */
export async function readGlobalDaily(send: Send, table: string, now: Date): Promise<number> {
  const out = await send(new GetCommand({ TableName: table, Key: globalDayKey(now), ConsistentRead: true }));
  return (out.Item?.billedMicros as number | undefined) ?? 0;
}

export async function addGlobalDailyTotal(send: Send, table: string, billedMicros: number, now: Date): Promise<number> {
  const out = await send(new UpdateCommand({
    TableName: table,
    Key: globalDayKey(now),
    UpdateExpression: 'ADD billedMicros :b SET expiresAt = :exp',
    ExpressionAttributeValues: { ':b': billedMicros, ':exp': epochSeconds(now) + 2 * 86_400 },
    ReturnValues: 'UPDATED_NEW',
  }));
  return out.Attributes.billedMicros as number;
}

/** One of the day's automatic trials: true when the user is counted (now or already), false when the day is full. */
export async function reserveTrialSlot(send: Send, table: string, userId: string, day: string, max: number): Promise<boolean> {
  try {
    await send(new UpdateCommand(autoTrialSlotUpdate(table, userId, day, max)));
    return true;
  } catch (error) {
    if (isConditionFailed(error)) return false;
    throw error;
  }
}

/**
 * A provider API key, read from Secrets Manager once per container and kept in memory only. A secret that does not
 * exist (or is empty) is remembered as missing: that provider's models are then unavailable and the request falls back
 * to Bedrock. Any other failure is tried again on the next request. The value is never logged.
 */
export function cachedSecret(read: () => Promise<string | undefined>): () => Promise<string | null> {
  let value: string | null | undefined;
  return async () => {
    if (value !== undefined) return value;
    try {
      const text = (await read())?.trim();
      value = text ? text : null;
      return value;
    } catch (error) {
      if (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'ResourceNotFoundException') value = null;
      return null;
    }
  };
}

/** Thrown, by name only, when a direct provider has no key: converse falls back to Bedrock. */
const keyMissing = () => Object.assign(new Error('provider key unavailable'), { name: 'ResourceNotFoundException' });

/** `sleep` is the meter's wait between attempts; replaced in tests. */
export function createDeps(env: Record<string, string | undefined>, sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))): Deps {
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const send: Send = cmd => ddb.send(cmd);
  const limitsTable = env.AI_LIMITS_TABLE!;
  const usageTable = env.AI_USAGE_TABLE!;
  const periodTable = env.AI_PERIOD_TABLE!;
  const grantsTable = env.AI_GRANTS_TABLE!;
  const configTable = env.AI_CONFIG_TABLE!;
  const userMetaTable = env.USER_META_TABLE!;
  const alarmEnv = env.ENV ?? 'unknown';
  const credits = creditStore(ddb, env.AI_CREDITS_TABLE!, alarmEnv);
  const usageTables = { usage: usageTable, period: periodTable };
  const cognito = new CognitoIdentityProviderClient({});

  const bedrock = new Map<string, BedrockRuntimeClient>();
  const config = cachedConfig(async () => {
    const out = await ddb.send(new GetCommand({ TableName: configTable, Key: { config: 'current' } }));
    // Written at every read that finds the row invalid (at most one per 30 seconds per container), so the metric
    // on this line keeps counting for as long as the service is paused by a bad row.
    if (effectiveConfig(out.Item).invalid) console.log(JSON.stringify({ event: 'config_invalid' }));
    return out.Item;
  }, Date.now, undefined, env.ENV);
  const overrides = cachedOverrides(async () => (await ddb.send(new GetCommand({ TableName: configTable, Key: { config: OVERRIDES_KEY } }))).Item, Date.now);

  // Direct providers: a key per provider, read once; the client is built on first use and reused.
  const secrets = new SecretsManagerClient({});
  const secret = (name: string | undefined) => cachedSecret(async () =>
    name ? (await secrets.send(new GetSecretValueCommand({ SecretId: name }))).SecretString : undefined);
  const anthropicKey = secret(env.ANTHROPIC_SECRET_NAME);
  const openAiKey = secret(env.OPENAI_SECRET_NAME);
  let anthropic: Anthropic | null = null;
  let openai: OpenAI | null = null;
  // 25 seconds for the provider to start answering and no retry by the SDK: the candidate loop in converse is the
  // retry, and a provider that hangs must fail while the Bedrock models still have time inside the Lambda limit.
  // The SDKs' own logging is off: their debug output could include request content.
  const clientOptions = { maxRetries: 0, timeout: 25_000, logLevel: 'off' as const };

  return {
    now: () => new Date(),
    async loadUser(userId) {
      const [meta, grants] = await Promise.all([
        ddb.send(new GetCommand({ TableName: userMetaTable, Key: { userId } })),
        queryGrants(send, grantsTable, userId, false),
      ]);
      return { meta: meta.Item, grants };
    },
    loadConfig: config,
    loadGrants: userId => queryGrants(send, grantsTable, userId, true),
    createTrial: item => putTrial(send, grantsTable, item),
    reserveTrial: (userId, day, max) => reserveTrialSlot(send, grantsTable, userId, day, max),
    // Asked only for a signed-in user with no grant row of any kind, just before an automatic trial would be written.
    trialEligible: username => onWaitlist(env.WAITLIST_TABLE, {
      email: async () => (await cognito.send(new AdminGetUserCommand({ UserPoolId: env.USER_POOL_ID!, Username: username })))
        .UserAttributes?.find(a => a.Name === 'email')?.Value ?? null,
      has: async key => (await ddb.send(new GetCommand({ TableName: env.WAITLIST_TABLE!, Key: { email: key }, ProjectionExpression: 'email' }))).Item !== undefined,
    }),
    // Strongly consistent: the allowance check must see the meter write of the request that finished a moment ago.
    async periodUsed(userId, periodKey) {
      const out = await ddb.send(new GetCommand({ TableName: periodTable, Key: { userId, periodKey }, ConsistentRead: true }));
      return (out.Item?.billedMicros as number | undefined) ?? 0;
    },
    limits: {
      async hit(userId, workload: Workload, perMinute, now) {
        try {
          await send(new UpdateCommand({
            TableName: limitsTable,
            Key: { pk: `rate#${userId}#${workload}#${Math.floor(now.getTime() / 60_000)}` },
            UpdateExpression: 'ADD n :one SET expiresAt = :exp',
            ConditionExpression: 'attribute_not_exists(n) OR n < :limit',
            ExpressionAttributeValues: { ':one': 1, ':limit': perMinute, ':exp': epochSeconds(now) + 120 },
          }));
          return true;
        } catch (error) {
          if (isConditionFailed(error)) return false;
          throw error;
        }
      },
      acquire: (userId, now) => acquireLease(send, limitsTable, userId, now),
      async release(userId) {
        try {
          await send(new UpdateCommand({
            TableName: limitsTable,
            Key: { pk: `inflight#${userId}` },
            UpdateExpression: 'ADD n :minus',
            ConditionExpression: 'n > :zero',
            ExpressionAttributeValues: { ':minus': -1, ':zero': 0 },
          }));
        } catch (error) {
          if (!isConditionFailed(error)) throw error;
        }
      },
      async claim(userId, requestId, now) {
        const seconds = epochSeconds(now);
        try {
          await send(new PutCommand({
            TableName: limitsTable,
            Item: { pk: `req#${userId}#${requestId}`, expiresAt: seconds + 86_400 },
            ConditionExpression: 'attribute_not_exists(pk) OR expiresAt < :now',
            ExpressionAttributeValues: { ':now': seconds },
          }));
          return true;
        } catch (error) {
          if (isConditionFailed(error)) return false;
          throw error;
        }
      },
      async addDaily(userId, billedMicros, now) {
        const out = await send(new UpdateCommand({
          TableName: limitsTable,
          Key: { pk: `day#${userId}#${hkDay(now)}` },
          UpdateExpression: 'ADD billedMicros :b SET expiresAt = :exp',
          ExpressionAttributeValues: { ':b': billedMicros, ':exp': epochSeconds(now) + 2 * 86_400 },
          ReturnValues: 'UPDATED_NEW',
        }));
        return out.Attributes.billedMicros as number;
      },
      globalDaily: now => readGlobalDaily(send, limitsTable, now),
      addGlobalDaily: (billedMicros, now) => addGlobalDailyTotal(send, limitsTable, billedMicros, now),
    },
    loadOverride: overrides,
    async openStream(entry: CatalogEntry, input: BedrockInput) {
      // Each provider's call returns once the response has started, so a refused request throws here, before any
      // output, and converse moves on to the workload's Bedrock primary.
      if (entry.provider === 'anthropic') {
        const key = await anthropicKey();
        if (!key) throw keyMissing();
        anthropic ??= new Anthropic({ apiKey: key, ...clientOptions });
        return fromAnthropic(await anthropic.messages.create(anthropicRequest(input)));
      }
      if (entry.provider === 'openai') {
        const key = await openAiKey();
        if (!key) throw keyMissing();
        openai ??= new OpenAI({ apiKey: key, ...clientOptions });
        return fromOpenAi(await openai.chat.completions.create(openAiRequest(input)));
      }
      let client = bedrock.get(entry.region);
      if (!client) {
        client = new BedrockRuntimeClient({ region: entry.region });
        bedrock.set(entry.region, client);
      }
      const out = await client.send(new ConverseStreamCommand(input as any));
      return out.stream as AsyncIterable<Record<string, any>>;
    },
    async meter(record) {
      // The period keeps the HK$ rate in effect when it was first used: the allowance is shown at that rate.
      const { hkdPerUsdE4 } = await config();
      // The Put is conditional so the same record sent again (below, or by converse's one retry) cannot count the period twice.
      const write = () => send(new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName: usageTable, Item: usageItem(record), ConditionExpression: 'attribute_not_exists(sk)' } },
          {
            Update: {
              TableName: periodTable,
              Key: { userId: record.userId, periodKey: record.periodKey },
              UpdateExpression: 'ADD billedMicros :b, costMicros :c, requests :one, #wb :b, #wr :one SET updatedAt = :ts, hkdRateE4 = if_not_exists(hkdRateE4, :rate)',
              ExpressionAttributeNames: { '#wb': `billed_${record.workload}`, '#wr': `requests_${record.workload}` },
              ExpressionAttributeValues: { ':b': record.billedMicros, ':c': record.costMicros, ':one': 1, ':ts': record.ts, ':rate': hkdPerUsdE4 },
            },
          },
        ],
      }));
      // Two of a user's requests that finish together write the same period row, and DynamoDB cancels one of the
      // transactions with TransactionConflict. The SDK does not send a cancelled transaction again, so it is done here.
      for (let attempt = 1; ; attempt++) {
        try {
          await write();
          return;
        } catch (error) {
          const codes = cancellationCodes(error);
          // The usage row (the first write) is already there: an earlier attempt was applied, so the request is recorded.
          if (codes?.[0] === 'ConditionalCheckFailed') return;
          if (!codes?.includes('TransactionConflict') || attempt === METER_ATTEMPTS) throw error;
        }
        // A short random wait, as mutate() in the credit code, keeps the two writers from colliding again.
        await sleep(Math.floor(Math.random() * 20 * Math.min(attempt, 5)));
      }
    },
    credits: {
      load: userId => loadState(credits, userId),
      reserve: (userId, request, now) => reserveCredit(credits, userId, request, now),
      settle: (record, hkdPerUsdE4, now) => settleCredit(credits, record.userId, record.requestId, record.billedMicros, now,
        (split, creditCentsE8) => fundedWrites(usageTables, record, split, creditCentsE8, hkdPerUsdE4, null)),
      release: (userId, requestId, now) => releaseCredit(credits, userId, requestId, now),
      keepCost: async (reservation, record) => { await keepKnownCost(credits, record.userId, reservation, knownCost(record)); },
    },
    log: writeLog,
    dailyAlarm: userHash => writeDailyAlarmMetric(userHash, alarmEnv),
    globalLevelAlarm: metric => writeGlobalLevelMetric(metric, alarmEnv),
    globalCeilingAlarm: () => writeGlobalCeilingMetric(alarmEnv),
  };
}
