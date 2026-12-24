import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { FetchError, JwksNotAvailableInCacheError } from 'aws-jwt-verify/error';
import { clientInfo } from '../me/body';
import { converse } from './converse';
import type { Sink } from './converse';
import { writeEdgeLog } from './log';
import { createDeps } from './store';

declare const awslambda: {
  streamifyResponse(handler: (event: any, responseStream: any, context: any) => Promise<void>): unknown;
  HttpResponseStream: { from(stream: any, meta: { statusCode: number; headers: Record<string, string> }): any };
};

const verifier = CognitoJwtVerifier.create({
  userPoolId: process.env.USER_POOL_ID!,
  tokenUse: 'access',
  clientId: process.env.USER_POOL_CLIENT_ID!,
});
const deps = createDeps(process.env);
/**
 * A request ends by itself this long before the Lambda limit, which would kill it without a log line, a usage row
 * or the release of its in-flight slot. The margin is the time left for the billing writes that follow.
 */
const DEADLINE_MARGIN_MS = 10_000;

/** Never logs the token, the request body, or error text: any of them can contain user content. */
export const handler = awslambda.streamifyResponse(async (event, responseStream, context) => {
  let out: any = null;
  let writable = true;
  let ended = false;
  const open = (statusCode: number, headers: Record<string, string>) => {
    out = awslambda.HttpResponseStream.from(responseStream, { statusCode, headers });
    out.on?.('error', () => { writable = false; });
  };
  const end = () => {
    if (ended) return;
    ended = true;
    try { out?.end(); } catch { /* already closed */ }
  };
  const fail = (status: number, body: Record<string, unknown>) => {
    open(status, { 'content-type': 'application/json' });
    out.write(JSON.stringify(body));
    end();
  };

  try {
    if (event.requestContext?.http?.method !== 'POST' || event.rawPath !== '/v1/converse') {
      writeEdgeLog('not_found');
      return fail(404, { error: 'not_found' });
    }

    const authorization: unknown = event.headers?.authorization;
    const token = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    let userId = '';
    let username = '';
    try {
      const payload = await verifier.verify(token);
      userId = payload.sub;
      // Cognito's username: the key for AdminGetUser (for a Google sign-in it is not the sub).
      username = typeof payload.username === 'string' ? payload.username : '';
    } catch (error) {
      // Signing keys that cannot be fetched are our upstream failing, not a bad token: the client may retry.
      // FetchError also covers NonRetryableFetchError. Every other failure (signature, expiry, client, token_use, unknown kid) is a 401.
      if (error instanceof FetchError || error instanceof JwksNotAvailableInCacheError) {
        console.log(JSON.stringify({ event: 'jwks_unavailable' }));
        return fail(503, { error: 'upstream_error' });
      }
      writeEdgeLog('unauthenticated');
      return fail(401, { error: 'unauthenticated' });
    }

    const raw: string = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : '';
    // The same check as /me, so only a version label, never free text, reaches ai-usage.
    const { appVersion } = clientInfo(event.headers ?? {});

    const sink: Sink = {
      fail,
      start: () => open(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }),
      send: e => {
        if (!writable) return;
        try {
          out.write(`data: ${JSON.stringify(e)}\n\n`, (err?: Error | null) => { if (err) writable = false; });
        } catch {
          writable = false;
        }
      },
      keepAlive: () => {
        if (!out || ended || !writable) return false;
        try {
          out.write(': keep-alive\n\n', (err?: Error | null) => { if (err) writable = false; });
        } catch {
          writable = false;
        }
        return writable;
      },
      end,
    };
    await converse(deps, { userId, username, appVersion }, raw, sink, Date.now() + context.getRemainingTimeInMillis() - DEADLINE_MARGIN_MS);
  } catch {
    if (!out) {
      writeEdgeLog('internal_error');
      fail(500, { error: 'upstream_error' });
    }
  } finally {
    end();
  }
});
