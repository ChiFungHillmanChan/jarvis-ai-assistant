import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../test-support/load-ts.cjs';
import { parseArgs, run, MODELS, OVERRIDES_KEY, SET_BY } from './model-override.ts';

const { CATALOG, isDirect } = loadTs('lambda/ai-proxy/config.ts');
const overrides = loadTs('lambda/ai-proxy/overrides.ts');

const NOW = new Date('2026-12-03T09:30:00.000Z');
const SUB = '1b4e28ba-2fa1-4d2b-a5e7-2c0d6f8b9a01';
const OTHER = '2b4e28ba-2fa1-4d2b-a5e7-2c0d6f8b9a02';
const EMAIL = 'tester@example.com';
const args = (line: string) => parseArgs(line.split(' ').filter(Boolean));

function fakeIo(row?: Record<string, unknown>, answer: string | null = 'yes', user: Record<string, unknown> = {}) {
  const calls: any = { gets: [], puts: [], filters: [], printed: [] };
  const io = {
    users: async (filter: string) => { calls.filters.push(filter); return [{ userId: SUB, email: EMAIL, status: 'CONFIRMED', enabled: true, ...user }]; },
    get: async (input: any) => { calls.gets.push(input); return row; },
    put: async (input: any) => { calls.puts.push(input); },
    ask: async () => answer,
    print: (line: string) => { calls.printed.push(line); },
    now: () => NOW,
  };
  return { io, calls };
}

test('the script and the proxy agree on the row key and the allowed models', () => {
  assert.equal(OVERRIDES_KEY, overrides.OVERRIDES_KEY);
  assert.deepEqual(MODELS, Object.keys(CATALOG).filter(isDirect));
});

test('--env is required, with no default, for every command', () => {
  for (const line of [`set ${EMAIL} --model gpt-6-luna`, `clear ${EMAIL}`, 'list']) {
    assert.match((args(line) as any).error, /--env is required/, line);
  }
  assert.match((args('list --env staging') as any).error, /--env must be one of/);
});

test('arguments parse; only the two direct models can be set', () => {
  assert.deepEqual(args(`set ${EMAIL} --model claude-haiku-5-5 --env dev`), { command: 'set', target: EMAIL, model: 'claude-haiku-5-5', env: 'dev', profile: 'jarvis-deploy' });
  assert.deepEqual(args(`clear ${SUB} --env prod --profile other`), { command: 'clear', target: SUB, env: 'prod', profile: 'other' });
  assert.deepEqual(args('list --env dev'), { command: 'list', env: 'dev', profile: 'jarvis-deploy' });
  for (const model of ['qwen.qwen3-32b-v1:0', 'claude-opus-5-5', '']) assert.match((args(`set ${EMAIL} --model ${model} --env dev`) as any).error ?? 'needs a value', /--model must be one of|needs a value/);
  assert.match((args(`set ${EMAIL} --env dev`) as any).error, /--model must be one of/);
  assert.match((args(`clear ${EMAIL} --model gpt-6-luna --env dev`) as any).error, /only for set/);
  assert.match((args('set not-a-user --model gpt-6-luna --env dev') as any).error, /email address or a Cognito user id/);
  assert.match((args(`list ${EMAIL} --env dev`) as any).error, /no user/);
  assert.match((args('grant x --env dev') as any).error, /set, clear or list/);
});

test('set writes the user into a new row only after yes, and stores ids, never the email', async () => {
  const { io, calls } = fakeIo(undefined);
  assert.equal(await run(args(`set ${EMAIL} --model gpt-6-luna --env dev`), io), 0);
  assert.deepEqual(calls.filters, [`email = "${EMAIL}"`]);
  assert.deepEqual(calls.gets, [{ TableName: 'jarvis-dev-ai-config', Key: { config: 'model-overrides' }, ConsistentRead: true }]);
  assert.deepEqual(calls.puts, [{
    TableName: 'jarvis-dev-ai-config',
    Item: { config: 'model-overrides', users: { [SUB]: { model: 'gpt-6-luna', setAt: NOW.toISOString(), setBy: SET_BY } }, version: 1, updatedAt: NOW.toISOString() },
    ConditionExpression: 'attribute_not_exists(#c)', ExpressionAttributeNames: { '#c': 'config' },
  }]);
  assert.equal(JSON.stringify(calls.puts).includes(EMAIL), false);
  // What the proxy reads back from that row.
  assert.deepEqual([...overrides.parseOverrides(calls.puts[0].Item).entries()], [[SUB, 'gpt-6-luna']]);
});

test('set and clear keep the other users and are conditional on the version read', async () => {
  const row = { config: OVERRIDES_KEY, version: 4, users: { [OTHER]: { model: 'claude-haiku-5-5', setAt: 'x', setBy: SET_BY } } };
  const set = fakeIo(row);
  assert.equal(await run(args(`set ${SUB} --model claude-haiku-5-5 --env dev`), set.io), 0);
  assert.deepEqual(set.calls.filters, [`sub = "${SUB}"`]);
  const put = set.calls.puts[0];
  assert.deepEqual(Object.keys(put.Item.users).sort(), [SUB, OTHER].sort());
  assert.deepEqual([put.ConditionExpression, put.ExpressionAttributeNames, put.ExpressionAttributeValues, put.Item.version], ['#v = :v', { '#v': 'version' }, { ':v': 4 }, 5]);

  const both = { ...row, users: { ...row.users, [SUB]: { model: 'gpt-6-luna', setAt: 'y', setBy: SET_BY } } };
  const clear = fakeIo(both);
  assert.equal(await run(args(`clear ${EMAIL} --env dev`), clear.io), 0);
  assert.deepEqual(Object.keys(clear.calls.puts[0].Item.users), [OTHER]);
});

test('nothing is written without the exact word: yes, or prod for prod', async () => {
  for (const [env, answer] of [['dev', 'no'], ['dev', null], ['prod', 'yes'], ['dev', 'prod']] as const) {
    const { io, calls } = fakeIo(undefined, answer);
    assert.equal(await run(args(`set ${EMAIL} --model gpt-6-luna --env ${env}`), io), 1, `${env} ${answer}`);
    assert.deepEqual(calls.puts, []);
    assert.ok(calls.printed.includes('Nothing was written.'));
  }
  const { io, calls } = fakeIo(undefined, 'prod');
  assert.equal(await run(args(`set ${EMAIL} --model gpt-6-luna --env prod`), io), 0);
  assert.equal(calls.puts[0].TableName, 'jarvis-prod-ai-config');
});

test('a disabled account gets no override, a user with none cannot be cleared, and setting the same model writes nothing', async () => {
  const disabled = fakeIo(undefined, 'yes', { enabled: false });
  assert.equal(await run(args(`set ${EMAIL} --model gpt-6-luna --env dev`), disabled.io), 1);
  assert.deepEqual(disabled.calls.puts, []);
  const none = fakeIo({ config: OVERRIDES_KEY, version: 1, users: {} });
  assert.equal(await run(args(`clear ${EMAIL} --env dev`), none.io), 1);
  assert.deepEqual(none.calls.puts, []);
  const same = fakeIo({ config: OVERRIDES_KEY, version: 1, users: { [SUB]: { model: 'gpt-6-luna', setAt: 'x', setBy: SET_BY } } });
  assert.equal(await run(args(`set ${EMAIL} --model gpt-6-luna --env dev`), same.io), 1);
  assert.deepEqual(same.calls.puts, []);
});

test('list is read-only and names each user with an override', async () => {
  const { io, calls } = fakeIo({ config: OVERRIDES_KEY, version: 2, users: { [SUB]: { model: 'claude-haiku-5-5', setAt: 'when', setBy: SET_BY } } });
  assert.equal(await run(args('list --env dev'), io), 0);
  assert.deepEqual(calls.puts, []);
  assert.ok(calls.printed.some((line: string) => line.includes(SUB) && line.includes(EMAIL) && line.includes('claude-haiku-5-5')));
  const empty = fakeIo(undefined);
  assert.equal(await run(args('list --env prod'), empty.io), 0);
  assert.ok(empty.calls.printed.some((line: string) => /every user is on Bedrock/.test(line)));
});

test('a usage error prints the usage and exits 2 without touching AWS', async () => {
  const { io, calls } = fakeIo();
  assert.equal(await run(args('list'), io), 2);
  assert.deepEqual([calls.gets, calls.filters], [[], []]);
});
