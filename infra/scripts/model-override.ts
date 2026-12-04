// Founder CLI for the per-user model override of the JARVIS AI proxy (a founder-only test of direct providers).
// Reads and writes one row of the jarvis-<env>-ai-config table: { config: "model-overrides", users: { <sub>: {...} } }.
//
//   node scripts/model-override.ts set   <email-or-userId> --model claude-haiku-5-5|gpt-6-luna --env sandbox|dev|prod
//   node scripts/model-override.ts clear <email-or-userId> --env sandbox|dev|prod
//   node scripts/model-override.ts list  --env sandbox|dev|prod
//   Option: --profile <aws profile> (default jarvis-deploy). --env is required: there is no default.
//
// Run from infra/ with Node 24, after `npm ci` in lambda/me (the AWS SDK is loaded from there).
// A listed user is served by that model (Anthropic or OpenAI, with JARVIS's own key) for every workload, billed at
// the model's own price and multiplier; everyone else is untouched. The proxy re-reads the row within 30 seconds.
// A write is shown first and happens only after typing "yes" (for --env prod: the word "prod"). The row holds
// Cognito user ids and model ids only: an email is used to find the user and is never stored.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { createInterface } from 'node:readline';

export const USAGE = `Usage:
  node scripts/model-override.ts set   <email-or-userId> --model claude-haiku-5-5|gpt-6-luna --env sandbox|dev|prod
  node scripts/model-override.ts clear <email-or-userId> --env sandbox|dev|prod
  node scripts/model-override.ts list  --env sandbox|dev|prod
Options:
  --env sandbox|dev|prod   required
  --profile <aws profile>  default jarvis-deploy
A write asks for the word yes first; with --env prod it asks for the word prod.`;

const ENVS = ['sandbox', 'dev', 'prod'];
/** The direct-provider models of the catalog; a test checks this equals lambda/ai-proxy's list. */
export const MODELS = ['claude-haiku-5-5', 'gpt-6-luna'];
/** The row's key in the ai-config table; a test checks it equals lambda/ai-proxy/overrides.ts. */
export const OVERRIDES_KEY = 'model-overrides';
export const SET_BY = 'founder-cli';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s"\\@]+@[^\s"\\@]+\.[^\s"\\@]+$/;

export type Args =
  | { command: 'set'; target: string; model: string; env: string; profile: string }
  | { command: 'clear'; target: string; env: string; profile: string }
  | { command: 'list'; env: string; profile: string }
  | { error: string };

export function parseArgs(argv: string[]): Args {
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const name = arg.slice(2);
    if (!['env', 'profile', 'model'].includes(name)) return { error: `Unknown option ${arg}` };
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a value` };
    flags[name] = value;
  }
  const [command, target, ...rest] = positional;
  if (command !== 'set' && command !== 'clear' && command !== 'list') return { error: 'The command must be set, clear or list' };
  if (flags.env === undefined) return { error: '--env is required (sandbox, dev or prod); there is no default' };
  if (!ENVS.includes(flags.env)) return { error: `--env must be one of ${ENVS.join(', ')}` };
  const common = { env: flags.env, profile: flags.profile ?? 'jarvis-deploy' };
  if (command !== 'set' && 'model' in flags) return { error: '--model is only for set' };
  if (command === 'list') {
    if (positional.length > 1) return { error: 'list takes no user' };
    return { command, ...common };
  }
  if (target === undefined || !(EMAIL.test(target) || UUID.test(target)) || rest.length > 0) return { error: 'Give one user, as an email address or a Cognito user id' };
  if (command === 'clear') return { command, target, ...common };
  if (!MODELS.includes(flags.model)) return { error: `--model must be one of ${MODELS.join(', ')}` };
  return { command, target, model: flags.model, ...common };
}

export interface OverrideEntry { model: string; setAt: string; setBy: string }
export interface OverridesRow { config: string; users: Record<string, OverrideEntry>; version: number; updatedAt: string }

export interface FoundUser { userId: string; email: string | null; status: string | null; enabled: boolean }

/** Everything the commands touch. The real one talks to AWS; tests pass a fake. */
export interface Io {
  /** Cognito ListUsers in the env's user pool. */
  users(filter: string): Promise<FoundUser[]>;
  get(input: Record<string, unknown>): Promise<Record<string, unknown> | undefined>;
  put(input: Record<string, unknown>): Promise<void>;
  /** The line the person typed at the question, or null when stdin closed before an answer. */
  ask(question: string): Promise<string | null>;
  print(line: string): void;
  now(): Date;
}

async function confirmed(io: Io, env: string, question: string): Promise<boolean> {
  const word = env === 'prod' ? 'prod' : 'yes';
  const answer = await io.ask(`${question} Type ${word} to continue: `);
  if (answer !== null && answer.trim() === word) return true;
  io.print('Nothing was written.');
  return false;
}

async function resolveUser(target: string, io: Io): Promise<FoundUser | null> {
  const found = await io.users(target.includes('@') ? `email = "${target}"` : `sub = "${target}"`);
  if (found.length === 1) return found[0];
  io.print(found.length === 0 ? `No user matches ${target} in this env's user pool.` : `More than one user matches ${target}. Run again with one of these user ids:`);
  for (const user of found) io.print(`  ${user.userId}  ${user.email ?? ''}`);
  return null;
}

const usersOf = (row: Record<string, unknown> | undefined): Record<string, OverrideEntry> =>
  row && typeof row.users === 'object' && row.users !== null && !Array.isArray(row.users) ? { ...(row.users as Record<string, OverrideEntry>) } : {};

/** Runs one command and returns the exit code: 0 done, 1 refused or not written, 2 usage error. */
export async function run(args: Args, io: Io): Promise<number> {
  if ('error' in args) {
    io.print(args.error);
    io.print(USAGE);
    return 2;
  }
  const table = `jarvis-${args.env}-ai-config`;
  const key = { config: OVERRIDES_KEY };
  const row = await io.get({ TableName: table, Key: key, ConsistentRead: true });
  const users = usersOf(row);

  if (args.command === 'list') {
    const ids = Object.keys(users).sort();
    if (ids.length === 0) io.print(`No model overrides in ${args.env}: every user is on Bedrock.`);
    for (const id of ids) {
      const [user] = await io.users(`sub = "${id}"`);
      io.print(`  ${id}  ${user?.email ?? '(no account)'}  ${users[id].model}  set ${users[id].setAt}`);
    }
    return 0;
  }

  const user = await resolveUser(args.target, io);
  if (!user) return 1;
  io.print(`User ${user.userId}${user.email ? ` (${user.email})` : ''}, env ${args.env}, table ${table}`);
  io.print(`Cognito account: status ${user.status ?? 'unknown'}, enabled ${user.enabled ? 'yes' : 'NO'}`);
  const current = users[user.userId];
  io.print(current ? `Current override: ${current.model} (set ${current.setAt})` : 'Current override: none (Bedrock)');

  if (args.command === 'clear') {
    if (!current) { io.print('This user has no override. Nothing was written.'); return 1; }
    delete users[user.userId];
    io.print('After this, the user is back on the Bedrock models within 30 seconds.');
  } else {
    if (!user.enabled) { io.print('This Cognito account is disabled, so it is not given an override. Nothing was written.'); return 1; }
    if (current?.model === args.model) { io.print(`Already ${args.model}. Nothing was written.`); return 1; }
    users[user.userId] = { model: args.model, setAt: io.now().toISOString(), setBy: SET_BY };
    io.print(`After this, every workload of this user tries ${args.model} first (falling back to Bedrock), billed at its own price and multiplier, within 30 seconds.`);
    io.print(`It needs the secret jarvis/${args.env}/${args.model.startsWith('claude') ? 'anthropic' : 'openai'}-api-key; without it the user stays on Bedrock.`);
  }

  const version = typeof row?.version === 'number' ? row.version : 0;
  const item: OverridesRow = { config: OVERRIDES_KEY, users, version: version + 1, updatedAt: io.now().toISOString() };
  io.print(`This row will be written to ${table}:`);
  io.print(JSON.stringify(item, null, 2));
  if (!(await confirmed(io, args.env, `Write this row to ${table}?`))) return 1;
  // Fails if someone else wrote the row since it was read: run again.
  await io.put({
    TableName: table, Item: item,
    ConditionExpression: row ? '#v = :v' : 'attribute_not_exists(#c)',
    ExpressionAttributeNames: row ? { '#v': 'version' } : { '#c': 'config' },
    ...(row ? { ExpressionAttributeValues: { ':v': version } } : {}),
  });
  io.print(args.command === 'clear' ? `Cleared the override of ${user.userId}.` : `Set ${user.userId} to ${args.model}.`);
  return 0;
}

export function askLine(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, prompt: string): Promise<string | null> {
  return new Promise(resolve => {
    const rl = createInterface({ input, output });
    let answer: string | null = null;
    rl.once('close', () => resolve(answer));
    rl.question(prompt, line => { answer = line; rl.close(); });
  });
}

/** The real client. Uses only the named profile: credentials in environment variables are ignored. */
function awsIo(args: { env: string; profile: string }): Io {
  for (const name of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']) delete process.env[name];
  process.env.AWS_PROFILE = args.profile;
  const infra = path.resolve(path.dirname(process.argv[1]), '..');
  const region: string = JSON.parse(readFileSync(path.join(infra, 'cdk.json'), 'utf8')).context.jarvis.primaryRegion;
  const load = createRequire(path.join(infra, 'lambda/me/package.json'));
  const cognitoSdk = load('@aws-sdk/client-cognito-identity-provider');
  const { DynamoDBClient } = load('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, GetCommand, PutCommand } = load('@aws-sdk/lib-dynamodb');
  const cognito = new cognitoSdk.CognitoIdentityProviderClient({ region });
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const poolName = `jarvis-${args.env}-users`;
  let poolId: string | undefined;

  const userPoolId = async (): Promise<string> => {
    let token: string | undefined;
    do {
      const page = await cognito.send(new cognitoSdk.ListUserPoolsCommand({ MaxResults: 60, NextToken: token }));
      poolId = page.UserPools?.find((pool: { Name?: string }) => pool.Name === poolName)?.Id;
      token = page.NextToken;
    } while (!poolId && token);
    if (!poolId) throw new Error(`No user pool named ${poolName} for profile ${args.profile} in ${region}`);
    return poolId;
  };

  return {
    async users(filter) {
      const out = await cognito.send(new cognitoSdk.ListUsersCommand({ UserPoolId: poolId ?? await userPoolId(), Filter: filter, Limit: 10 }));
      const attribute = (user: { Attributes?: { Name?: string; Value?: string }[] }, name: string) => user.Attributes?.find(a => a.Name === name)?.Value;
      return (out.Users ?? []).map((user: any) => ({
        userId: attribute(user, 'sub') ?? '', email: attribute(user, 'email') ?? null, status: user.UserStatus ?? null, enabled: user.Enabled === true,
      }));
    },
    get: async input => (await ddb.send(new GetCommand(input))).Item,
    put: async input => { await ddb.send(new PutCommand(input)); },
    ask: question => askLine(process.stdin, process.stdout, question),
    print: line => console.log(line),
    now: () => new Date(),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if ('error' in args) {
    console.error(args.error);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  try {
    process.exitCode = await run(args, awsIo(args));
  } catch (error) {
    // The error name and message come from AWS or from this file; the row holds no user content.
    console.error(error instanceof Error ? `${error.name}: ${error.message}` : 'Unexpected error');
    process.exitCode = 1;
  }
}

// Only when run as a script, never when a test imports this file.
if (/[\\/]model-override\.ts$/.test(process.argv[1] ?? '')) void main();
