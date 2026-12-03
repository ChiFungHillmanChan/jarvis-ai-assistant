// Founder CLI for JARVIS AI grants. Reads and writes the jarvis-<env>-ai-grants table.
//
//   node scripts/grant.ts list   <email-or-userId>
//   node scripts/grant.ts create <email-or-userId> --type trial|complimentary_pro --usd <billed dollars> --days <n>
//   node scripts/grant.ts revoke <email-or-userId> <grantId>
//   node scripts/grant.ts pending      (read-only: access requests not yet answered by a grant)
//   Options: --env sandbox|dev|prod (default sandbox), --profile <aws profile> (default jarvis-deploy)
//
// Run from infra/ with Node 24, after `npm ci` in lambda/me (the AWS SDK is loaded from there).
// A write is always shown first, with the state of the Cognito account, and happens only after typing
// "yes" (for --env prod: the word "prod"). Any other answer, or a closed stdin, writes nothing and exits 1.
// A disabled account is never given a grant. A grant row holds the Cognito user id and grant facts only:
// the email is used to find the user and is never stored.

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { createInterface } from 'node:readline';

export const USAGE = `Usage:
  node scripts/grant.ts list   <email-or-userId>
  node scripts/grant.ts create <email-or-userId> --type trial|complimentary_pro --usd <billed dollars> --days <n>
  node scripts/grant.ts revoke <email-or-userId> <grantId>
  node scripts/grant.ts pending
Options:
  --env sandbox|dev|prod   default sandbox
  --profile <aws profile>  default jarvis-deploy
--usd is billed US dollars, above 0 and at most 100, with up to 6 decimals. --days is 1 to 366.
A write asks for the word yes first; with --env prod it asks for the word prod.`;

const ENVS = ['sandbox', 'dev', 'prod'];
const TYPES = ['trial', 'complimentary_pro'];
const MAX_CREDIT_MICROS = 100_000_000;
const MAX_DAYS = 366;
/** Marks a grant made by a person with this CLI, as opposed to the server's 'auto-trial'. */
export const CREATED_BY = 'founder-cli';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s"\\@]+@[^\s"\\@]+\.[^\s"\\@]+$/;
const GRANT_ID = /^[A-Za-z0-9._-]{1,64}$/;

interface Common { target: string; env: string; profile: string }
export type Args =
  | ({ command: 'list' } & Common)
  | ({ command: 'create'; type: string; creditMicros: number; days: number } & Common)
  | ({ command: 'revoke'; grantId: string } & Common)
  | { command: 'pending'; env: string; profile: string }
  | { error: string };

/** Billed dollars as whole micro-dollars, from the digits themselves so 0.1 is exactly 100000. Null when outside the contract. */
function usdToMicros(text: string): number | null {
  const match = /^(\d{1,3})(?:\.(\d{1,6}))?$/.exec(text);
  if (!match) return null;
  const micros = Number(match[1]) * 1_000_000 + Number((match[2] ?? '').padEnd(6, '0'));
  return micros > 0 && micros <= MAX_CREDIT_MICROS ? micros : null;
}

export function parseArgs(argv: string[]): Args {
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const name = arg.slice(2);
    if (!['env', 'profile', 'type', 'usd', 'days'].includes(name)) return { error: `Unknown option ${arg}` };
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a value` };
    flags[name] = value;
  }

  const [command, target, ...rest] = positional;
  if (command === 'pending') {
    const env = flags.env ?? 'sandbox';
    if (!ENVS.includes(env)) return { error: `--env must be one of ${ENVS.join(', ')}` };
    if (positional.length > 1 || ['type', 'usd', 'days'].some(name => name in flags)) return { error: 'pending takes no user and only --env and --profile' };
    return { command, env, profile: flags.profile ?? 'jarvis-deploy' };
  }
  if (command !== 'list' && command !== 'create' && command !== 'revoke') return { error: 'The command must be list, create, revoke or pending' };
  if (target === undefined || !(EMAIL.test(target) || UUID.test(target))) return { error: 'Give the user as an email address or a Cognito user id' };
  const env = flags.env ?? 'sandbox';
  if (!ENVS.includes(env)) return { error: `--env must be one of ${ENVS.join(', ')}` };
  const common: Common = { target, env, profile: flags.profile ?? 'jarvis-deploy' };

  const createFlags = ['type', 'usd', 'days'].filter(name => name in flags);
  if (command !== 'create' && createFlags.length > 0) return { error: `--${createFlags[0]} is only for create` };

  if (command === 'list') {
    if (rest.length > 0) return { error: 'list takes one user and nothing else' };
    return { command, ...common };
  }
  if (command === 'revoke') {
    if (rest.length !== 1 || !GRANT_ID.test(rest[0])) return { error: 'revoke takes one user and one grant id' };
    return { command, ...common, grantId: rest[0] };
  }
  if (rest.length > 0) return { error: 'create takes one user and the options --type, --usd and --days' };
  if (!TYPES.includes(flags.type)) return { error: `--type must be one of ${TYPES.join(', ')}` };
  const creditMicros = usdToMicros(flags.usd ?? '');
  if (creditMicros === null) return { error: '--usd must be billed dollars above 0 and at most 100, with up to 6 decimals' };
  const days = /^\d{1,3}$/.test(flags.days ?? '') ? Number(flags.days) : 0;
  if (days < 1 || days > MAX_DAYS) return { error: `--days must be a whole number from 1 to ${MAX_DAYS}` };
  return { command, ...common, type: flags.type, creditMicros, days };
}

export interface GrantRow {
  userId: string;
  grantId: string;
  type: string;
  creditMicros: number;
  validFrom: string;
  validUntil: string;
  createdAt: string;
  createdBy?: string;
  revokedAt?: string;
}

/** The row `create` writes: the same shape the proxy and /me read. `suffix` keeps two grants made in the same second apart. */
export function grantItem(userId: string, grant: { type: string; creditMicros: number; days: number }, now: Date, suffix: string): GrantRow {
  const at = now.toISOString();
  const stamp = at.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return {
    userId, grantId: `g-${stamp}-${suffix}`, type: grant.type, creditMicros: grant.creditMicros,
    validFrom: at, validUntil: new Date(now.getTime() + grant.days * 86_400_000).toISOString(), createdAt: at, createdBy: CREATED_BY,
  };
}

export interface FoundUser {
  userId: string;
  email: string | null;
  username?: string;
  /** Cognito UserStatus, e.g. CONFIRMED or EXTERNAL_PROVIDER. */
  status: string | null;
  enabled: boolean;
  /** Provider names from the account's identities attribute, e.g. Google. */
  providers: string[];
}

/** Everything the commands touch. The real one talks to AWS; tests pass a fake. */
export interface Io {
  /** Cognito ListUsers in the env's user pool. */
  users(filter: string): Promise<FoundUser[]>;
  query(input: Record<string, unknown>): Promise<GrantRow[]>;
  /** Every user-meta row with an access request: its user id and request time only. */
  accessRequests(table: string): Promise<{ userId: string; aiAccessRequestedAt: string }[]>;
  get(input: Record<string, unknown>): Promise<GrantRow | undefined>;
  put(input: Record<string, unknown>): Promise<void>;
  update(input: Record<string, unknown>): Promise<void>;
  /** The line the person typed at the question, or null when stdin closed before an answer. */
  ask(question: string): Promise<string | null>;
  print(line: string): void;
  now(): Date;
  id(): string;
}

const usd = (micros: number): string => `US$${(micros / 1_000_000).toFixed(2)}`;

function stateOf(grant: GrantRow, now: Date): string {
  if (grant.revokedAt) return 'revoked';
  const t = now.getTime();
  if (t < Date.parse(grant.validFrom)) return 'not yet valid';
  if (!(t < Date.parse(grant.validUntil))) return 'expired';
  return 'active';
}

const describe = (grant: GrantRow, now: Date): string =>
  `  ${grant.grantId}  ${stateOf(grant, now)}  ${grant.type}  ${usd(grant.creditMicros)}  ${grant.validFrom} to ${grant.validUntil}  made by ${grant.createdBy ?? 'unknown'}${grant.revokedAt ? `  revoked ${grant.revokedAt}` : ''}`;

/** An account that signs in only through an outside provider (Google) has the status EXTERNAL_PROVIDER. */
function account(user: FoundUser): string {
  const external = user.status === 'EXTERNAL_PROVIDER';
  const providers = user.providers.length > 0 ? ` (${external ? '' : 'linked sign-in: '}${user.providers.join(', ')})` : '';
  return `status ${user.status ?? 'unknown'}, enabled ${user.enabled ? 'yes' : 'NO'}, external-provider identity ${external ? 'yes' : 'no'}${providers}`;
}

/** A write happens only on the exact word: yes, or the env's own name for prod so a prod write is never a reflex. */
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
  if (found.length === 0) {
    io.print(`No user matches ${target} in this env's user pool.`);
  } else {
    io.print(`More than one user matches ${target}. Run again with one of these user ids:`);
    for (const user of found) io.print(`  ${user.userId}  ${user.username ?? ''}  ${account(user)}`);
  }
  return null;
}

/** Runs one command and returns the exit code: 0 done, 1 refused or not written, 2 usage error. */
export async function run(args: Args, io: Io): Promise<number> {
  if ('error' in args) {
    io.print(args.error);
    io.print(USAGE);
    return 2;
  }
  const table = `jarvis-${args.env}-ai-grants`;
  if (args.command === 'pending') return pending(args.env, table, io);
  const user = await resolveUser(args.target, io);
  if (!user) return 1;
  const now = io.now();
  io.print(`User ${user.userId}${user.email ? ` (${user.email})` : ''}, env ${args.env}, table ${table}`);
  io.print(`Cognito account: ${account(user)}`);

  if (args.command === 'revoke') {
    const key = { userId: user.userId, grantId: args.grantId };
    const grant = await io.get({ TableName: table, Key: key, ConsistentRead: true });
    if (!grant) { io.print(`No grant ${args.grantId} for this user.`); return 1; }
    if (grant.revokedAt) { io.print(`Grant ${args.grantId} was already revoked at ${grant.revokedAt}.`); return 1; }
    io.print('This grant will be marked revoked (the row is kept, so the user never gets another automatic trial):');
    io.print(describe(grant, now));
    if (!(await confirmed(io, args.env, `Revoke ${args.grantId} in ${table}?`))) return 1;
    await io.update({
      TableName: table,
      Key: key,
      UpdateExpression: 'SET revokedAt = :now, revokedBy = :by',
      ConditionExpression: 'attribute_exists(userId) AND attribute_not_exists(revokedAt)',
      ExpressionAttributeValues: { ':now': now.toISOString(), ':by': CREATED_BY },
    });
    io.print(`Revoked ${args.grantId}.`);
    return 0;
  }

  const grants = await io.query({ TableName: table, KeyConditionExpression: 'userId = :u', ExpressionAttributeValues: { ':u': user.userId }, ConsistentRead: true });

  if (args.command === 'list') {
    if (grants.length === 0) io.print('No grants.');
    for (const grant of grants) io.print(describe(grant, now));
    return 0;
  }

  if (!user.enabled) {
    io.print('This Cognito account is disabled, so it cannot sign in and is not given a grant. Nothing was written.');
    return 1;
  }
  const item = grantItem(user.userId, args, now, io.id());
  for (const grant of grants.filter(g => stateOf(g, now) === 'active')) {
    io.print(`Note: this user has an active grant, and the newest grant wins, so the new one will take over from it:`);
    io.print(describe(grant, now));
  }
  io.print(`This row will be written to ${table} (${usd(item.creditMicros)} of billed usage, ${args.days} days):`);
  io.print(JSON.stringify(item, null, 2));
  if (!(await confirmed(io, args.env, `Write this grant to ${table}?`))) return 1;
  await io.put({ TableName: table, Item: item, ConditionExpression: 'attribute_not_exists(userId)' });
  io.print(`Created ${item.grantId}.`);
  return 0;
}

/** The approve command for one user: US$20 of billed usage for 30 days (the same one the access-request email gives). */
export const approveCommand = (env: string, userId: string): string =>
  `node infra/scripts/grant.ts create ${userId} --type trial --usd 20 --days 30 --env ${env}`;

/**
 * Read-only: users who asked for access and have no active grant made since, oldest request first, each with its
 * approve command. A user who asked again while holding an in-date grant is listed with a note.
 */
async function pending(env: string, table: string, io: Io): Promise<number> {
  const now = io.now();
  const requests = (await io.accessRequests(`jarvis-${env}-user-meta`)).sort((a, b) => a.aiAccessRequestedAt.localeCompare(b.aiAccessRequestedAt));
  let shown = 0;
  for (const request of requests) {
    const grants = await io.query({ TableName: table, KeyConditionExpression: 'userId = :u', ExpressionAttributeValues: { ':u': request.userId }, ConsistentRead: true });
    // A request made before the user's in-date grant was answered by it; one made after it means they want more.
    const active = grants.filter(g => stateOf(g, now) === 'active');
    if (active.some(g => g.createdAt >= request.aiAccessRequestedAt)) continue;
    const [user] = await io.users(`sub = "${request.userId}"`);
    io.print(`${request.aiAccessRequestedAt}  ${request.userId}  ${user?.email ?? '(no account)'}${user && !user.enabled ? '  DISABLED' : ''}`);
    for (const g of active) io.print(`  asked again while holding an in-date ${g.type} grant (until ${g.validUntil}); it may be used up`);
    io.print(`  ${approveCommand(env, request.userId)}`);
    shown++;
  }
  io.print(shown === 0 ? `No pending access requests in ${env}.` : `${shown} pending access request(s) in ${env}. Nothing was written.`);
  return 0;
}

/**
 * Shows the prompt and resolves with the line typed, or with null when the input closes first (stdin closed,
 * or piped from something that ended). Without this a closed stdin would end the process silently with exit 0.
 */
export function askLine(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, prompt: string): Promise<string | null> {
  return new Promise(resolve => {
    const rl = createInterface({ input, output });
    let answer: string | null = null;
    rl.once('close', () => resolve(answer));
    rl.question(prompt, line => { answer = line; rl.close(); });
  });
}

/** Provider names of a Cognito identities attribute (a JSON array); none when it is absent or unreadable. */
function providersOf(identities: string | undefined): string[] {
  try {
    const list: unknown = JSON.parse(identities ?? '[]');
    return Array.isArray(list) ? list.map(entry => String((entry as { providerName?: unknown } | null)?.providerName ?? 'unknown')) : [];
  } catch {
    return ['unreadable'];
  }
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
  const { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand } = load('@aws-sdk/lib-dynamodb');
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
        userId: attribute(user, 'sub') ?? '', email: attribute(user, 'email') ?? null, username: user.Username,
        // Anything but an explicit true counts as disabled.
        status: user.UserStatus ?? null, enabled: user.Enabled === true, providers: providersOf(attribute(user, 'identities')),
      }));
    },
    async query(input) {
      const items: GrantRow[] = [];
      let startKey: Record<string, unknown> | undefined;
      do {
        const page = await ddb.send(new QueryCommand({ ...input, ExclusiveStartKey: startKey }));
        items.push(...(page.Items ?? []));
        startKey = page.LastEvaluatedKey;
      } while (startKey);
      return items;
    },
    async accessRequests(table) {
      const items: { userId: string; aiAccessRequestedAt: string }[] = [];
      let startKey: Record<string, unknown> | undefined;
      do {
        const page = await ddb.send(new ScanCommand({
          TableName: table, FilterExpression: 'attribute_exists(aiAccessRequestedAt)',
          ProjectionExpression: 'userId, aiAccessRequestedAt', ExclusiveStartKey: startKey,
        }));
        items.push(...(page.Items ?? []).filter((i: any) => typeof i.userId === 'string' && typeof i.aiAccessRequestedAt === 'string'));
        startKey = page.LastEvaluatedKey;
      } while (startKey);
      return items;
    },
    get: async input => (await ddb.send(new GetCommand(input))).Item,
    put: async input => { await ddb.send(new PutCommand(input)); },
    update: async input => { await ddb.send(new UpdateCommand(input)); },
    ask: question => askLine(process.stdin, process.stdout, question),
    print: line => console.log(line),
    now: () => new Date(),
    id: () => randomBytes(2).toString('hex'),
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
    // The error name and message come from AWS or from this file; a grant holds no user content.
    console.error(error instanceof Error ? `${error.name}: ${error.message}` : 'Unexpected error');
    process.exitCode = 1;
  }
}

// Only when run as a script, never when a test imports this file.
if (/[\\/]grant\.ts$/.test(process.argv[1] ?? '')) void main();
