import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadTs } from '../../test-support/load-ts.cjs';

// The handler builds its token verifier and deps when it loads, so stub them first. No AWS call is made.
const { CognitoJwtVerifier } = createRequire(import.meta.url)('aws-jwt-verify');
const jwtErrors = createRequire(import.meta.url)('aws-jwt-verify/error');
let verifyImpl: () => Promise<{ sub: string; username?: string }> = async () => ({ sub: 'u1', username: 'google_123' });
CognitoJwtVerifier.create = () => ({ verify: () => verifyImpl() });
const responses: { status: number; body: string }[] = [];
let failWrites = false;
(globalThis as any).awslambda = {
  streamifyResponse: (handler: any) => handler,
  HttpResponseStream: {
    from: (_stream: any, meta: { statusCode: number }) => {
      const response = { status: meta.statusCode, body: '' };
      responses.push(response);
      return {
        write(chunk: string, done?: (error?: Error | null) => void) { if (failWrites) { done?.(new Error('closed')); return; } response.body += chunk; },
        end() {}, on() {},
      };
    },
  },
};
process.env.USER_POOL_ID = 'ap-southeast-1_fixture';
process.env.USER_POOL_CLIENT_ID = 'fixture-client';

const callers: any[] = [];
// The time each request was told to be finished by.
const finishBys: any[] = [];
// Stands in for the request handler; a test may drive the response sink through `script`.
let script: ((sink: any) => void | Promise<void>) | null = null;
loadTs('lambda/ai-proxy/converse.ts').converse = async (_deps: any, caller: any, _raw: string, sink: any, finishBy: any) => { callers.push(caller); finishBys.push(finishBy); await script?.(sink); };
const { handler } = loadTs('lambda/ai-proxy/index.ts');
// The Lambda context, as the runtime passes it: the function's limit is 300 seconds.
let remainingMs = 300_000;
const context = { getRemainingTimeInMillis: () => remainingMs };

const event = (version?: string) => ({
  requestContext: { http: { method: 'POST' } },
  rawPath: '/v1/converse',
  body: '{}',
  isBase64Encoded: false,
  headers: { authorization: 'Bearer t', ...(version === undefined ? {} : { 'x-jarvis-app-version': version }) },
});

test('the proxy keeps only an app version that /me would also accept', async () => {
  const cases: [string | undefined, string | null][] = [
    ['0.6.0', '0.6.0'],
    ['0.6.0-beta.1', '0.6.0-beta.1'],
    ['hello world', null],
    ['me@example.com', null],
    ['1.2', null],
    ['', null],
    [`1.2.3-${'a'.repeat(21)}`, null],
    [undefined, null],
  ];
  for (const [header, expected] of cases) {
    callers.length = 0;
    await handler(event(header), {}, context);
    assert.deepEqual(callers, [{ userId: 'u1', username: 'google_123', appVersion: expected }], String(header));
  }
});

test('the caller carries the token\'s Cognito username (the AdminGetUser key for the waitlist check), empty when absent', async () => {
  const verify = verifyImpl;
  verifyImpl = async () => ({ sub: 'u1' });
  try {
    callers.length = 0;
    await handler(event('0.6.0'), {}, context);
    assert.deepEqual(callers, [{ userId: 'u1', username: '', appVersion: '0.6.0' }]);
  } finally {
    verifyImpl = verify;
  }
});

test('the request is told to finish 10 seconds before the Lambda limit, whatever time is left when it arrives', async () => {
  for (const left of [300_000, 42_000]) {
    remainingMs = left;
    finishBys.length = 0;
    const before = Date.now();
    await handler(event(), {}, context);
    const after = Date.now();
    assert.equal(finishBys.length, 1);
    assert.ok(finishBys[0] >= before + left - 10_000 && finishBys[0] <= after + left - 10_000, `${left} ms left: finish by ${finishBys[0] - before} ms from now`);
  }
  remainingMs = 300_000;
});

async function denied(): Promise<{ status: number; body: unknown }> {
  responses.length = 0;
  callers.length = 0;
  await handler(event(), {}, context);
  assert.deepEqual(callers, [], 'the request must not reach converse');
  assert.equal(responses.length, 1);
  return { status: responses[0].status, body: JSON.parse(responses[0].body) };
}

test('signing keys that cannot be fetched are a 503, not a 401', async () => {
  const fetchFailures = [
    new jwtErrors.FetchError('https://cognito-idp.example/jwks.json', 'Response time-out'),
    new jwtErrors.NonRetryableFetchError('https://cognito-idp.example/jwks.json', 'Status code is 403, expected 200'),
    new jwtErrors.JwksNotAvailableInCacheError('JWKS not yet available in cache'),
  ];
  for (const error of fetchFailures) {
    verifyImpl = async () => { throw error; };
    assert.deepEqual(await denied(), { status: 503, body: { error: 'upstream_error' } }, error.constructor.name);
  }
});

test('a bad token stays a 401', async () => {
  const badTokens = [
    new jwtErrors.JwtParseError('not a jwt'),
    new jwtErrors.JwtInvalidSignatureError('bad signature'),
    new jwtErrors.JwtExpiredError('expired', 0),
    new jwtErrors.CognitoJwtInvalidClientIdError('wrong client', 'x', 'y'),
    new jwtErrors.CognitoJwtInvalidTokenUseError('wrong token_use', 'id', ['access']),
    new jwtErrors.KidNotFoundInJwksError('unknown kid'),
    new Error('anything else'),
  ];
  for (const error of badTokens) {
    verifyImpl = async () => { throw error; };
    assert.deepEqual(await denied(), { status: 401, body: { error: 'unauthenticated' } }, error.constructor.name);
  }
  verifyImpl = async () => ({ sub: 'u1' });
});

test('a request that ends before converse runs leaves one edge line holding its code and nothing else', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  /** Runs one request and returns its response and the lines it logged. */
  const run = async (request: any) => {
    responses.length = 0; callers.length = 0; log.mock.resetCalls();
    await handler(request, {}, context);
    assert.equal(responses.length, 1);
    return { status: responses[0].status, body: JSON.parse(responses[0].body), lines: log.mock.calls.map(call => call.arguments[0]), reached: callers.length };
  };
  try {
    // 404: any other path or method.
    for (const request of [{ ...event(), rawPath: '/v1/other' }, { ...event(), requestContext: { http: { method: 'GET' } } }]) {
      assert.deepEqual(await run(request), { status: 404, body: { error: 'not_found' }, lines: ['{"event":"edge","code":"not_found"}'], reached: 0 });
    }
    // 401: a missing or bad token.
    verifyImpl = async () => { throw new jwtErrors.JwtExpiredError('expired', 0); };
    assert.deepEqual(await run(event()), { status: 401, body: { error: 'unauthenticated' }, lines: ['{"event":"edge","code":"unauthenticated"}'], reached: 0 });
    // Signing keys that cannot be fetched keep their own line and get no edge line.
    verifyImpl = async () => { throw new jwtErrors.JwksNotAvailableInCacheError('JWKS not yet available in cache'); };
    assert.deepEqual(await run(event()), { status: 503, body: { error: 'upstream_error' }, lines: ['{"event":"jwks_unavailable"}'], reached: 0 });
    // 500: a failure nothing else answered. The error text (here a secret) is not logged.
    verifyImpl = async () => ({ sub: 'u1', username: 'google_123' });
    script = () => { throw new Error('SECRET-FAILURE'); };
    assert.deepEqual(await run(event()), { status: 500, body: { error: 'upstream_error' }, lines: ['{"event":"edge","code":"internal_error"}'], reached: 1 });
    // A request that converse answered has its own converse line: the handler adds none.
    script = (sink) => { sink.fail(402, { error: 'not_entitled' }); };
    assert.deepEqual(await run(event()), { status: 402, body: { error: 'not_entitled' }, lines: [], reached: 1 });
  } finally {
    script = null;
    verifyImpl = async () => ({ sub: 'u1', username: 'google_123' });
  }
});

test('a keep-alive is the SSE comment line ": keep-alive" and a blank line, written only while the stream is open', async (t) => {
  const printed: unknown[][] = [];
  for (const method of ['log', 'info', 'warn', 'error'] as const) t.mock.method(console, method, (...args: unknown[]) => { printed.push(args); });
  const results: boolean[] = [];
  let sinkAfter: any;
  responses.length = 0;
  script = (sink) => {
    sinkAfter = sink;
    results.push(sink.keepAlive());               // before the stream opens: nothing to write to
    sink.start();
    results.push(sink.keepAlive());
    sink.send({ type: 'delta', text: 'hi' });
    results.push(sink.keepAlive());
    sink.send({ type: 'error', code: 'upstream_error' });
    sink.end();
    results.push(sink.keepAlive());               // after the end
  };
  await handler(event(), {}, context);
  results.push(sinkAfter.keepAlive());            // after the handler returned
  script = null;
  assert.deepEqual(results, [false, true, true, false, false]);
  assert.deepEqual(printed, [], 'writing a keep-alive logs nothing');
  assert.equal(responses.length, 1);
  assert.equal(responses[0].status, 200);
  assert.equal(responses[0].body,
    ': keep-alive\n\n'
    + 'data: {"type":"delta","text":"hi"}\n\n'
    + ': keep-alive\n\n'
    + 'data: {"type":"error","code":"upstream_error"}\n\n');
  // A comment line is not an event: every line that starts with "data:" is still a proxy event.
  const data = responses[0].body.split('\n').filter(line => line.startsWith('data: '));
  assert.deepEqual(data.map(line => JSON.parse(line.slice(6)).type), ['delta', 'error']);
});

test('a keep-alive on a stream that no longer accepts writes reports it, so the caller stops', async () => {
  const results: boolean[] = [];
  responses.length = 0;
  script = (sink) => {
    sink.start();
    results.push(sink.keepAlive());
    failWrites = true;
    results.push(sink.keepAlive());               // this write fails
    results.push(sink.keepAlive());               // and from then on it is not tried
    failWrites = false;
    results.push(sink.keepAlive());
  };
  await handler(event(), {}, context);
  script = null; failWrites = false;
  assert.deepEqual(results, [true, false, false, false]);
  assert.equal(responses[0].body, ': keep-alive\n\n');
});
