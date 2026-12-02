import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { creditDb } from '../ai-proxy/credit-db';
import { readHistory } from '../ai-proxy/credit-store';
import { historyView, usageView } from '../ai-proxy/credit-view';

/**
 * GET /usage and GET /billing/history: the signed-in user's own request log and credit ledger, newest first.
 * Both are read-only and return metadata: times, labels, token counts and amounts. No prompt or reply is stored
 * anywhere these read from.
 *
 * A cursor is the sort key of the last row returned, encoded. The partition key always comes from the verified
 * token, so a cursor can only ever move within the caller's own rows.
 */

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 100;

const json = (statusCode: number, value: object): APIGatewayProxyResultV2 => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
const encode = (sortKey: string | null | undefined): string | null => (sortKey ? Buffer.from(sortKey, 'utf8').toString('base64url') : null);

/** The sort key inside a cursor: null when there is none, false when it is not one this API issued. */
function decode(cursor: string | undefined, shape: RegExp): string | null | false {
  if (cursor === undefined || cursor === '') return null;
  if (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return false;
  const sortKey = Buffer.from(cursor, 'base64url').toString('utf8');
  return shape.test(sortKey) ? sortKey : false;
}

/** 1 to 100, default 50; false for anything else. */
function readLimit(raw: string | undefined): number | false {
  if (raw === undefined || raw === '') return DEFAULT_PAGE;
  if (!/^\d{1,3}$/.test(raw)) return false;
  const limit = Number(raw);
  return limit >= 1 && limit <= MAX_PAGE ? limit : false;
}

const USAGE_KEY = /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z#[0-9A-Za-z-]{1,64}$/;
const HISTORY_KEY = /^h#\d{4}-\d{2}-\d{2}T[0-9:.]+Z#[a-z_]+#[\x21-\x7e]{1,200}$/;

async function usage(userId: string, query: Record<string, string | undefined>): Promise<APIGatewayProxyResultV2> {
  const limit = readLimit(query.limit);
  if (limit === false) return json(400, { error: 'invalid_limit' });
  const after = decode(query.cursor, USAGE_KEY);
  if (after === false) return json(400, { error: 'invalid_cursor' });
  const page = await ddb.send(new QueryCommand({
    TableName: process.env.AI_USAGE_TABLE!,
    KeyConditionExpression: 'userId = :u',
    ExpressionAttributeValues: { ':u': userId },
    ScanIndexForward: false,
    Limit: limit,
    ...(after ? { ExclusiveStartKey: { userId, sk: after } } : {}),
  }));
  return json(200, { items: (page.Items ?? []).map(usageView), next_cursor: encode(page.LastEvaluatedKey?.sk as string | undefined) });
}

async function billingHistory(userId: string, query: Record<string, string | undefined>): Promise<APIGatewayProxyResultV2> {
  const after = decode(query.cursor, HISTORY_KEY);
  if (after === false) return json(400, { error: 'invalid_cursor' });
  const { entries, next } = await readHistory({ db: creditDb(ddb), table: process.env.AI_CREDITS_TABLE! }, userId, DEFAULT_PAGE, after);
  return json(200, { items: entries.map(historyView), next_cursor: encode(next) });
}

export async function handler(event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyResultV2> {
  const claims = event.requestContext.authorizer?.jwt?.claims || {};
  const userId = typeof claims.sub === 'string' ? claims.sub : '';
  if (!userId) return json(401, { error: 'missing_identity' });
  const query = event.queryStringParameters ?? {};
  try {
    if (event.routeKey === 'GET /usage') return await usage(userId, query);
    if (event.routeKey === 'GET /billing/history') return await billingHistory(userId, query);
    return json(404, { error: 'not_found' });
  } catch {
    console.log(JSON.stringify({ event: 'ai_history_unavailable' }));
    return json(500, { error: 'history_unavailable' });
  }
}
