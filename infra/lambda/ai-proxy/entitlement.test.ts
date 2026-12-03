import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../../test-support/load-ts.cjs';

const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');
const { resolvePlan, activeGrant, hkMonth, denial, jarvisAiStatus, autoTrialGrant, autoTrialPut, autoTrialSlotUpdate, ensureTrial, AUTO_TRIAL_GRANT_ID, AUTO_TRIAL_COUNTER_USER, AUTO_TRIAL_TOTAL_SLOT } = loadTs('lambda/ai-proxy/entitlement.ts');
const { userHash } = loadTs('lambda/ai-proxy/log.ts');

const now = new Date('2026-11-15T04:00:00Z');
const grant = (over = {}) => ({ grantId: 'g1', type: 'trial', creditMicros: 20_000_000, validFrom: '2026-11-01T00:00:00Z', validUntil: '2026-12-31T00:00:00Z', createdAt: '2026-11-01T00:00:00Z', ...over });
const NONE = { entitled: false, source: null, state: 'none', periodKey: null, periodEndsAt: null, includedMicros: 0, capMicros: 0, hardStop: true, meterToStripe: false };
const pro = { tier: 'pro', subscriptionStatus: 'active', periodStartsAt: '2026-11-03T00:00:00.000Z', periodEndsAt: '2026-12-03T00:00:00.000Z' };
// Subscriptions entitle only when the config turns them on; the shipped default is off.
const SUBS = { ...DEFAULT_CONFIG, subscriptionAccess: true };

test('no row and no grant is not entitled', () => assert.deepEqual(resolvePlan(undefined, [], DEFAULT_CONFIG, now), NONE));

test('active Pro uses the Stripe period with HK$100 included, US$60 cap and billed overage', () =>
  assert.deepEqual(resolvePlan(pro, [], SUBS, now), { entitled: true, source: 'subscription', state: 'pro', periodKey: 's2026-11-03T00:00:00.000Z', periodEndsAt: '2026-12-03T00:00:00.000Z', includedMicros: 12_820_512, capMicros: 60_000_000, hardStop: false, meterToStripe: true }));

test('a Stripe trial stops hard at the trial credit and is never metered', () => {
  const p = resolvePlan({ ...pro, subscriptionStatus: 'trialing' }, [], SUBS, now);
  assert.deepEqual([p.state, p.capMicros, p.hardStop, p.meterToStripe], ['trial', 20_000_000, true, false]);
});

test('a subscriber without periodStartsAt falls back to the Hong Kong month', () => {
  const p = resolvePlan({ tier: 'pro', subscriptionStatus: 'active' }, [], SUBS, now);
  assert.deepEqual([p.periodKey, p.periodEndsAt], ['m2026-11', '2026-11-30T16:00:00.000Z']);
});

test('past_due, team and unknown tiers are not entitled', () => {
  for (const meta of [{ ...pro, subscriptionStatus: 'past_due' }, { ...pro, tier: 'team' }, { tier: 'platinum', subscriptionStatus: 'active' }])
    assert.deepEqual(resolvePlan(meta, [], SUBS, now), NONE);
});

test('a complimentary grant gives its monthly credit as a hard stop', () => {
  assert.deepEqual(resolvePlan(undefined, [grant({ type: 'complimentary_pro' })], DEFAULT_CONFIG, now), { entitled: true, source: 'grant', state: 'complimentary', periodKey: 'm2026-11', periodEndsAt: '2026-11-30T16:00:00.000Z', includedMicros: 20_000_000, capMicros: 20_000_000, hardStop: true, meterToStripe: false });
});

test('a trial grant is one credit for its whole life: it never refills at the start of a month', () => {
  const plan = resolvePlan(undefined, [grant()], DEFAULT_CONFIG, now);
  assert.deepEqual(plan, { entitled: true, source: 'grant', state: 'grant_trial', periodKey: 'gg1', periodEndsAt: '2026-12-31T00:00:00.000Z', includedMicros: 20_000_000, capMicros: 20_000_000, hardStop: true, meterToStripe: false });
  // The same grant in the next Hong Kong month counts against the same period row.
  assert.equal(resolvePlan(undefined, [grant()], DEFAULT_CONFIG, new Date('2026-12-15T04:00:00Z')).periodKey, plan.periodKey);
  // Two trial grants never share a counter.
  assert.equal(resolvePlan(undefined, [grant({ grantId: 'g2' })], DEFAULT_CONFIG, now).periodKey, 'gg2');
});

test('a complimentary grant wins over an active subscription', () => {
  const p = resolvePlan(pro, [grant({ type: 'complimentary_pro' })], SUBS, now);
  assert.deepEqual([p.source, p.state, p.periodKey, p.meterToStripe, p.hardStop], ['grant', 'complimentary', 'm2026-11', false, true]);
});

test('a subscription wins over a trial grant, so a paying user is never held to a trial credit', () => {
  // Latent while subscriptionAccess is off: with it on, a subscriber who still has an active trial gets the paid plan.
  const paid = resolvePlan(pro, [], SUBS, now);
  assert.deepEqual(resolvePlan(pro, [grant()], SUBS, now), paid);
  assert.deepEqual([paid.source, paid.state, paid.capMicros, paid.meterToStripe], ['subscription', 'pro', 60_000_000, true]);
  const automatic = autoTrialGrant('u1', DEFAULT_CONFIG, new Date(now.getTime() - 1000));
  assert.deepEqual(resolvePlan(pro, [automatic], SUBS, now), paid);
  // A Stripe trial counts as a subscription here too.
  const trialing = { ...pro, subscriptionStatus: 'trialing' };
  assert.deepEqual(resolvePlan(trialing, [grant()], SUBS, now), resolvePlan(trialing, [], SUBS, now));
  assert.equal(resolvePlan(trialing, [grant()], SUBS, now).source, 'subscription');
  // A subscription that does not entitle changes nothing: the trial grant still applies.
  for (const meta of [{ ...pro, subscriptionStatus: 'past_due' }, { ...pro, tier: 'team' }]) assert.equal(resolvePlan(meta, [grant()], SUBS, now).state, 'grant_trial');
  assert.equal(resolvePlan(pro, [grant()], DEFAULT_CONFIG, now).state, 'grant_trial', 'subscriptionAccess off');
  // An expired or revoked trial never blocks the subscription either.
  assert.deepEqual(resolvePlan(pro, [grant({ validUntil: '2026-11-02T00:00:00Z' })], SUBS, now), paid);
});

test('aiCapMicros overrides the cap for Pro and grants; grants stay a hard stop', () => {
  assert.equal(resolvePlan({ ...pro, aiCapMicros: 5_000_000 }, [], SUBS, now).capMicros, 5_000_000);
  const g = resolvePlan({ aiCapMicros: 90_000_000 }, [grant()], DEFAULT_CONFIG, now);
  assert.deepEqual([g.capMicros, g.hardStop], [90_000_000, true]);
  for (const odd of [1.5, '5000000', -1, 0]) assert.equal(resolvePlan({ ...pro, aiCapMicros: odd }, [], SUBS, now).capMicros, 60_000_000);
});

test('while subscriptionAccess is off a subscription never entitles', () => {
  for (const meta of [pro, { ...pro, subscriptionStatus: 'trialing' }, { tier: 'pro', subscriptionStatus: 'active' }, { ...pro, aiCapMicros: 5_000_000 }])
    assert.deepEqual(resolvePlan(meta, [], DEFAULT_CONFIG, now), NONE, JSON.stringify(meta));
  assert.equal(denial(resolvePlan(pro, [], DEFAULT_CONFIG, now), 0, false), 'not_entitled');
  // /me reports the same state as a user with no subscription, so the access request stays available.
  const requested = { ...pro, aiAccessRequestedAt: '2026-11-14T00:00:00.000Z' };
  const s = jarvisAiStatus(resolvePlan(requested, [], DEFAULT_CONFIG, now), 5_000_000, false, requested);
  assert.deepEqual(s, { entitled: false, source: null, state: 'none', periodKey: null, periodEndsAt: null, usedMicros: 0, includedMicros: 0, capMicros: 0, hardStop: true, paused: false, accessRequestedAt: '2026-11-14T00:00:00.000Z' });
});

test('while subscriptionAccess is off a grant still entitles and suspension still wins', () => {
  assert.deepEqual(resolvePlan(pro, [grant()], DEFAULT_CONFIG, now), resolvePlan(undefined, [grant()], SUBS, now));
  assert.equal(resolvePlan(pro, [grant()], DEFAULT_CONFIG, now).state, 'grant_trial');
  assert.deepEqual(resolvePlan({ ...pro, aiSuspended: true }, [grant()], DEFAULT_CONFIG, now), { ...NONE, state: 'suspended' });
  assert.deepEqual(resolvePlan({ ...pro, aiSuspended: true }, [], SUBS, now), { ...NONE, state: 'suspended' });
});

test('a suspended user is never entitled, even with a grant', () =>
  assert.deepEqual(resolvePlan({ aiSuspended: true }, [grant()], DEFAULT_CONFIG, now), { ...NONE, state: 'suspended' }));

test('activeGrant ignores revoked, expired and future grants and picks the newest', () => {
  assert.equal(activeGrant([grant({ revokedAt: '2026-11-02T00:00:00Z' })], now), null);
  assert.equal(activeGrant([grant({ validUntil: '2026-11-15T04:00:00Z' })], now), null); // validUntil is exclusive
  assert.equal(activeGrant([grant({ validFrom: '2026-11-16T00:00:00Z' })], now), null);
  assert.equal(activeGrant([grant(), grant({ grantId: 'g2', createdAt: '2026-11-10T00:00:00Z' })], now).grantId, 'g2');
});

test('a grant without a valid creditMicros is not active, so the user is not entitled', () => {
  const { creditMicros, ...missing } = grant();
  for (const g of [missing, grant({ creditMicros: 0 }), grant({ creditMicros: 1.5 }), grant({ creditMicros: '20000000' })]) {
    assert.equal(activeGrant([g], now), null, JSON.stringify(g));
    assert.deepEqual(resolvePlan(undefined, [g], DEFAULT_CONFIG, now), NONE);
  }
});

test('hkMonth uses Hong Kong time at the month boundary', () => {
  assert.deepEqual(hkMonth(new Date('2026-10-31T15:59:59Z')), { key: 'm2026-10', endsAt: '2026-10-31T16:00:00.000Z' });
  assert.deepEqual(hkMonth(new Date('2026-10-31T16:00:00Z')), { key: 'm2026-11', endsAt: '2026-11-30T16:00:00.000Z' });
  assert.deepEqual(hkMonth(new Date('2026-12-31T16:30:00Z')), { key: 'm2027-01', endsAt: '2027-01-31T16:00:00.000Z' });
});

test('denial codes and their order', () => {
  const g = resolvePlan(undefined, [grant()], DEFAULT_CONFIG, now);
  assert.equal(denial(resolvePlan({ aiSuspended: true }, [grant()], DEFAULT_CONFIG, now), 0, true), 'suspended');
  assert.equal(denial(NONE, 0, true), 'not_entitled');
  assert.equal(denial(g, 0, true), 'paused');
  assert.equal(denial(g, 19_999_999, false), null);
  assert.equal(denial(g, 20_000_000, false), 'trial_credit_used');
  assert.equal(denial(resolvePlan(undefined, [grant({ type: 'complimentary_pro' })], DEFAULT_CONFIG, now), 20_000_000, false), 'cap_reached');
  assert.equal(denial(resolvePlan({ ...pro, subscriptionStatus: 'trialing' }, [], SUBS, now), 20_000_000, false), 'trial_credit_used');
  assert.equal(denial(resolvePlan(pro, [], SUBS, now), 60_000_000, false), 'cap_reached');
});

test('jarvisAiStatus reports usage, pause and the pending access request', () => {
  const s = jarvisAiStatus(resolvePlan(undefined, [grant()], DEFAULT_CONFIG, now), 1_234, true, { aiAccessRequestedAt: '2026-11-14T00:00:00.000Z' });
  assert.deepEqual([s.usedMicros, s.paused, s.accessRequestedAt, s.state], [1_234, true, '2026-11-14T00:00:00.000Z', 'grant_trial']);
  assert.equal(jarvisAiStatus(NONE, 999, false, undefined).usedMicros, 0);
});

// ---- automatic trial ----

const day = 86_400_000;

test('the automatic trial is US$20 of billed usage for 30 days, marked as made by the server', () => {
  assert.deepEqual(autoTrialGrant('u1', DEFAULT_CONFIG, now), {
    userId: 'u1', grantId: 'auto-trial', type: 'trial', creditMicros: 20_000_000,
    validFrom: '2026-11-15T03:59:00.000Z', validUntil: '2026-12-15T04:00:00.000Z', createdAt: '2026-11-15T04:00:00.000Z', createdBy: 'auto-trial',
  });
  assert.equal(AUTO_TRIAL_GRANT_ID, 'auto-trial');
  const custom = autoTrialGrant('u1', { ...DEFAULT_CONFIG, autoTrialCreditMicros: 250_000, autoTrialDays: 7 }, now);
  assert.deepEqual([custom.creditMicros, custom.validUntil], [250_000, '2026-11-22T04:00:00.000Z']);
});

test('a credit of 0, or a daily limit of 0, turns automatic trials off', () => {
  assert.equal(autoTrialGrant('u1', { ...DEFAULT_CONFIG, autoTrialCreditMicros: 0 }, now), null);
  assert.equal(autoTrialGrant('u1', { ...DEFAULT_CONFIG, autoTrialMaxPerDay: 0 }, now), null);
});

test('the trial write is conditional on the row not existing, so it can succeed once per user', () => {
  const item = autoTrialGrant('u1', DEFAULT_CONFIG, now);
  assert.deepEqual(autoTrialPut('grants', item), { TableName: 'grants', Item: item, ConditionExpression: 'attribute_not_exists(userId)' });
});

// Every line the trial code logs in this file, parsed.
const logged: any[] = [];
console.log = (line: string) => { logged.push(JSON.parse(line)); };

/**
 * A grants table with DynamoDB's conditional behaviour: a second put of the same key is refused, and a counter
 * row (a day's, or the total's) takes a user once and refuses a new user when it is full. `calls.reserve` and
 * `days` are the day counters; `totalCalls` and `total` are the total's.
 */
function fakeGrants(rows: any[] = [], days: Record<string, Set<string>> = {}, total: Set<string> = new Set()) {
  const calls = { reload: 0, reserve: 0, create: 0 };
  const totalCalls = { reserve: 0 };
  const take = (users: Set<string>, userId: string, max: number) => {
    if (!users.has(userId) && users.size >= max) return false;
    users.add(userId);
    return true;
  };
  const ioFor = (userId: string) => ({
    reload: async () => { calls.reload++; await null; return rows.filter(r => r.userId === userId).map(r => ({ ...r })); },
    reserve: async (slot: string, max: number) => {
      await null;
      if (slot === AUTO_TRIAL_TOTAL_SLOT) { totalCalls.reserve++; return take(total, userId, max); }
      calls.reserve++;
      return take((days[slot] ??= new Set()), userId, max);
    },
    create: async (item: any) => {
      calls.create++;
      await null;
      if (rows.some(r => r.userId === item.userId && r.grantId === item.grantId)) return false;
      rows.push({ ...item });
      return true;
    },
  });
  return { rows, days, total, calls, totalCalls, io: ioFor('u1'), ioFor };
}
const stored = (over = {}) => ({ userId: 'u1', ...grant(over) });

test('a user with no grant of any kind gets one trial, and the trial entitles them', async () => {
  const t = fakeGrants();
  const grants = await ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, t.io);
  assert.deepEqual(grants, [autoTrialGrant('u1', DEFAULT_CONFIG, now)]);
  assert.deepEqual(t.rows, grants);
  const plan = resolvePlan(undefined, grants, DEFAULT_CONFIG, now);
  assert.deepEqual(plan, { entitled: true, source: 'grant', state: 'grant_trial', periodKey: 'gauto-trial', periodEndsAt: '2026-12-15T04:00:00.000Z', includedMicros: 20_000_000, capMicros: 20_000_000, hardStop: true, meterToStripe: false });
  assert.equal(denial(plan, 19_999_999, false), null);
  assert.equal(denial(plan, 20_000_000, false), 'trial_credit_used');
});

test('two first requests at the same moment create one trial, and both see it', async () => {
  const t = fakeGrants();
  const [a, b] = await Promise.all([
    ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, t.io),
    ensureTrial('u1', undefined, [], DEFAULT_CONFIG, new Date(now.getTime() + 5), t.io),
  ]);
  assert.equal(t.calls.create, 2, 'both tried');
  assert.equal(t.rows.length, 1, 'one row');
  assert.deepEqual(t.days, { '2026-11-15': new Set(['u1']) }, 'and one of the day\'s trials, not two');
  assert.deepEqual(a, t.rows);
  assert.deepEqual(b, t.rows);
});

test('the request that loses the write is still entitled, even when its clock reads earlier than the winner\'s', async () => {
  // Two Lambdas never agree on the time to the millisecond: the winner here stamps the row 250 ms "after" the loser's now.
  const t = fakeGrants();
  const later = new Date(now.getTime() + 250);
  const winner = await ensureTrial('u1', undefined, [], DEFAULT_CONFIG, later, t.io);
  const loser = await ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, t.io);
  assert.equal(t.rows.length, 1);
  assert.deepEqual(loser, winner);
  for (const at of [later, now]) {
    const plan = resolvePlan(undefined, loser, DEFAULT_CONFIG, at);
    assert.deepEqual([plan.entitled, plan.state, plan.capMicros], [true, 'grant_trial', 20_000_000], at.toISOString());
  }
  // The margin covers clock differences only: the trial still ends 30 days after it was created.
  assert.equal(Date.parse(t.rows[0].validUntil) - Date.parse(t.rows[0].createdAt), 30 * day);
  assert.equal(Date.parse(t.rows[0].createdAt) - Date.parse(t.rows[0].validFrom), 60_000);
});

test('any earlier grant, even revoked or expired, means no automatic trial ever', async () => {
  for (const earlier of [stored(), stored({ revokedAt: '2026-11-02T00:00:00Z' }), stored({ validUntil: '2026-11-02T00:00:00Z' }), stored({ type: 'complimentary_pro' }),
    { ...autoTrialGrant('u1', DEFAULT_CONFIG, new Date(now.getTime() - 40 * day)) }]) {
    const t = fakeGrants([earlier]);
    const grants = await ensureTrial('u1', undefined, [earlier], DEFAULT_CONFIG, now, t.io);
    assert.deepEqual(grants, [earlier]);
    assert.deepEqual(t.calls, { reload: 0, reserve: 0, create: 0 }, JSON.stringify(earlier));
  }
});

test('an expired automatic trial is not entitled and is never replaced', async () => {
  const expired = autoTrialGrant('u1', DEFAULT_CONFIG, new Date(now.getTime() - 31 * day));
  const t = fakeGrants([expired]);
  // Even a caller that wrongly believes there are no grants cannot create a second one.
  const grants = await ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, t.io);
  assert.deepEqual(grants, [expired]);
  assert.equal(t.rows.length, 1);
  assert.equal(denial(resolvePlan(undefined, grants, DEFAULT_CONFIG, now), 0, false), 'not_entitled');
});

test('a grant the first read missed is found by the strongly consistent re-read, and no trial is written', async () => {
  const founder = stored({ type: 'complimentary_pro', grantId: 'g-founder' });
  const t = fakeGrants([founder]);
  assert.deepEqual(await ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, t.io), [founder]);
  assert.deepEqual(t.calls, { reload: 1, reserve: 0, create: 0 });
  assert.deepEqual(t.days, {}, 'a user who has a grant row never takes one of the day\'s trials');
});

test('no trial is created while trials are off, the service is paused, the user is suspended or a subscription already entitles them', async () => {
  const cases: [any, any][] = [
    [undefined, { ...DEFAULT_CONFIG, autoTrialCreditMicros: 0 }],
    [undefined, { ...DEFAULT_CONFIG, autoTrialMaxPerDay: 0 }],
    [undefined, { ...DEFAULT_CONFIG, globalPause: true }],
    [{ aiSuspended: true }, DEFAULT_CONFIG],
    // Once subscriptions give access, a subscriber keeps their allowance: a trial grant would outrank it.
    [pro, SUBS],
  ];
  for (const [meta, config] of cases) {
    const t = fakeGrants();
    assert.deepEqual(await ensureTrial('u1', meta, [], config, now, t.io), []);
    assert.deepEqual(t.calls, { reload: 0, reserve: 0, create: 0 });
  }
});

test('a trial row holds grant facts only: no email, name or content', () => {
  assert.deepEqual(Object.keys(autoTrialGrant('u1', DEFAULT_CONFIG, now)).sort(), ['createdAt', 'createdBy', 'creditMicros', 'grantId', 'type', 'userId', 'validFrom', 'validUntil']);
});

test('GET /me reports an automatic trial like any other grant', async () => {
  const grants = await ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, fakeGrants().io);
  assert.deepEqual(jarvisAiStatus(resolvePlan(undefined, grants, DEFAULT_CONFIG, now), 250_000, false, undefined), {
    entitled: true, source: 'grant', state: 'grant_trial', periodKey: 'gauto-trial', periodEndsAt: '2026-12-15T04:00:00.000Z',
    usedMicros: 250_000, includedMicros: 20_000_000, capMicros: 20_000_000, hardStop: true, paused: false, accessRequestedAt: null,
  });
});

test('a trial that is both used up and expired answers not_entitled, the same as any expired trial', () => {
  const trial = autoTrialGrant('u1', DEFAULT_CONFIG, now);
  const lastMoment = new Date(Date.parse(trial.validUntil) - 1);
  const expired = new Date(Date.parse(trial.validUntil));
  // Used up while still valid: the trial code.
  assert.equal(denial(resolvePlan(undefined, [trial], DEFAULT_CONFIG, lastMoment), 20_000_000, false), 'trial_credit_used');
  // From the expiry instant on, usage no longer matters: under, at and far over the cap all answer the same.
  for (const used of [0, 19_999_999, 20_000_000, 100_000_000]) {
    const plan = resolvePlan(undefined, [trial], DEFAULT_CONFIG, expired);
    assert.equal(denial(plan, used, false), 'not_entitled', String(used));
    assert.deepEqual(jarvisAiStatus(plan, used, false, undefined), { entitled: false, source: null, state: 'none', periodKey: null, periodEndsAt: null, usedMicros: 0, includedMicros: 0, capMicros: 0, hardStop: true, paused: false, accessRequestedAt: null });
  }
  // A revoked trial is the same, used up or not.
  const revoked = { ...trial, revokedAt: now.toISOString() };
  for (const used of [0, 20_000_000]) assert.equal(denial(resolvePlan(undefined, [revoked], DEFAULT_CONFIG, lastMoment), used, false), 'not_entitled');
});

test('the whole-life counter belongs to the grant id: a grant re-created under the same id keeps its usage', () => {
  const first = autoTrialGrant('u1', DEFAULT_CONFIG, now);
  // The same id written again later, as if the row had been removed by hand and re-created with new dates.
  const again = autoTrialGrant('u1', DEFAULT_CONFIG, new Date(now.getTime() + 10 * day));
  const at = new Date(now.getTime() + 11 * day);
  const [before, after] = [resolvePlan(undefined, [first], DEFAULT_CONFIG, at), resolvePlan(undefined, [again], DEFAULT_CONFIG, at)];
  assert.equal(after.periodKey, before.periodKey);
  assert.equal(after.periodKey, 'gauto-trial');
  // The usage is stored under that key, not on the grant row, so what was used before still counts.
  assert.equal(denial(after, 20_000_000, false), 'trial_credit_used');
  // Nothing about the row other than its id feeds the key.
  for (const over of [{ createdAt: '2027-01-01T00:00:00.000Z' }, { creditMicros: 9_000_000 }, { createdBy: 'founder-cli' }, { validUntil: '2027-06-01T00:00:00.000Z' }]) {
    assert.equal(resolvePlan(undefined, [{ ...first, ...over }], DEFAULT_CONFIG, at).periodKey, 'gauto-trial', JSON.stringify(over));
  }
});

// ---- daily limit on automatic trials ----

const LIMIT_2 = { ...DEFAULT_CONFIG, autoTrialMaxPerDay: 2 };

test('the day\'s counter is one conditional update on a reserved row of the grants table, safe to repeat for the same user', () => {
  assert.deepEqual(autoTrialSlotUpdate('grants', 'u1', '2026-11-15', 5), {
    TableName: 'grants',
    Key: { userId: AUTO_TRIAL_COUNTER_USER, grantId: '2026-11-15' },
    UpdateExpression: 'ADD #u :user',
    // A user already counted today passes again without being counted twice; a new user needs a free place.
    ConditionExpression: 'attribute_not_exists(#u) OR contains(#u, :id) OR size(#u) < :max',
    ExpressionAttributeNames: { '#u': 'userIds' },
    ExpressionAttributeValues: { ':user': new Set(['u1']), ':id': 'u1', ':max': 5 },
  });
  // Never a Cognito user id, so no user's grants query can return the counter row.
  assert.equal(AUTO_TRIAL_COUNTER_USER, '#auto-trial-day');
});

test('the shipped limits are 50 automatic trials per Hong Kong day and 100 in total', async () => {
  assert.deepEqual([DEFAULT_CONFIG.autoTrialMaxPerDay, DEFAULT_CONFIG.autoTrialMaxTotal], [50, 100]);
  const t = fakeGrants();
  const users = Array.from({ length: 51 }, (_, i) => `u${i + 1}`);
  for (const user of users.slice(0, 50)) assert.equal((await ensureTrial(user, undefined, [], DEFAULT_CONFIG, now, t.ioFor(user))).length, 1, user);
  assert.deepEqual(await ensureTrial('u51', undefined, [], DEFAULT_CONFIG, now, t.ioFor('u51')), []);
  assert.equal(t.rows.length, 50);
  assert.equal(t.total.size, 50, 'the user the day refused did not take one of the total\'s places');
});

test('once the day\'s limit is reached a new user gets no trial: no row is written and they are not entitled', async () => {
  const t = fakeGrants();
  for (const user of ['u1', 'u2']) assert.equal((await ensureTrial(user, undefined, [], LIMIT_2, now, t.ioFor(user))).length, 1, user);
  logged.length = 0;
  const refused = await ensureTrial('u3', undefined, [], LIMIT_2, now, t.ioFor('u3'));
  assert.deepEqual(refused, []);
  assert.deepEqual(t.rows.map(r => r.userId), ['u1', 'u2'], 'no trial row for the refused user');
  assert.equal(t.calls.create, 2, 'the trial write was not even tried');
  assert.equal(denial(resolvePlan(undefined, refused, LIMIT_2, now), 0, false), 'not_entitled');
  assert.deepEqual(t.days, { '2026-11-15': new Set(['u1', 'u2']) });
  // Asking again the same day changes nothing.
  assert.deepEqual(await ensureTrial('u3', undefined, [], LIMIT_2, now, t.ioFor('u3')), []);
  assert.equal(t.rows.length, 2);
});

test('the limit is per Hong Kong day: it starts again at 00:00 Hong Kong time', async () => {
  const t = fakeGrants();
  const lastSecond = new Date('2026-11-15T15:59:59Z'); // 23:59:59 in Hong Kong
  const midnight = new Date('2026-11-15T16:00:00Z');   // 00:00:00 the next Hong Kong day
  const one = { ...DEFAULT_CONFIG, autoTrialMaxPerDay: 1 };
  assert.equal((await ensureTrial('u1', undefined, [], one, lastSecond, t.ioFor('u1'))).length, 1);
  assert.deepEqual(await ensureTrial('u2', undefined, [], one, lastSecond, t.ioFor('u2')), []);
  assert.equal((await ensureTrial('u2', undefined, [], one, midnight, t.ioFor('u2'))).length, 1);
  assert.deepEqual(t.days, { '2026-11-15': new Set(['u1']), '2026-11-16': new Set(['u2']) });
});

test('two first requests of one user at the same moment take one of the day\'s trials, so the loser is not counted twice', async () => {
  const t = fakeGrants();
  const [a, b] = await Promise.all([
    ensureTrial('u1', undefined, [], LIMIT_2, now, t.io),
    ensureTrial('u1', undefined, [], LIMIT_2, new Date(now.getTime() + 5), t.io),
  ]);
  assert.equal(t.calls.reserve, 2, 'both asked');
  assert.deepEqual([a.length, b.length, t.rows.length], [1, 1, 1]);
  assert.deepEqual(t.days, { '2026-11-15': new Set(['u1']) });
  // The second place of the day is still free for another user.
  assert.equal((await ensureTrial('u2', undefined, [], LIMIT_2, now, t.ioFor('u2'))).length, 1);
  assert.deepEqual(await ensureTrial('u3', undefined, [], LIMIT_2, now, t.ioFor('u3')), []);
});

test('a user counted today whose trial write failed is let through again without taking a second place', async () => {
  const t = fakeGrants();
  const failing = { ...t.io, create: async () => { throw new Error('ddb unavailable'); } };
  await assert.rejects(ensureTrial('u1', undefined, [], LIMIT_2, now, failing));
  assert.equal((await ensureTrial('u1', undefined, [], LIMIT_2, now, t.io)).length, 1);
  assert.deepEqual(t.days, { '2026-11-15': new Set(['u1']) });
});

test('a failing counter update never creates a trial', async () => {
  const t = fakeGrants();
  await assert.rejects(ensureTrial('u1', undefined, [], LIMIT_2, now, { ...t.io, reserve: async () => { throw new Error('ddb unavailable'); } }));
  assert.deepEqual([t.calls.create, t.rows.length], [0, 0]);
});

test('creating a trial and refusing one for the daily limit each log one usage-only line: a user hash and a day, nothing else', async () => {
  const t = fakeGrants();
  const one = { ...DEFAULT_CONFIG, autoTrialMaxPerDay: 1 };
  logged.length = 0;
  await ensureTrial('user-id-1', undefined, [], one, now, t.ioFor('user-id-1'));
  await ensureTrial('user-id-2', undefined, [], one, now, t.ioFor('user-id-2'));
  assert.deepEqual(logged, [
    { event: 'auto_trial_created', userHash: userHash('user-id-1'), hkDay: '2026-11-15' },
    { event: 'auto_trial_refused', reason: 'daily_limit', userHash: userHash('user-id-2'), hkDay: '2026-11-15' },
  ]);
  assert.ok(!JSON.stringify(logged).includes('user-id-'), 'the user id itself is never logged');
  // The request that loses the write, and a user who already has a grant, log nothing.
  logged.length = 0;
  await ensureTrial('user-id-1', undefined, [], one, now, t.ioFor('user-id-1'));
  await ensureTrial('user-id-1', undefined, [stored({ userId: 'user-id-1' })], one, now, t.ioFor('user-id-1'));
  assert.deepEqual(logged, []);
});

// ---- total limit on automatic trials (the launch promotion: the first 100 people) ----

const nextDay = (days: number) => new Date(now.getTime() + days * day);
const usersFrom = (first: number, count: number) => Array.from({ length: count }, (_, i) => `p${first + i}`);

test('the total\'s counter is the same conditional update on its own reserved row, which can never be a day', () => {
  assert.equal(AUTO_TRIAL_TOTAL_SLOT, 'total');
  assert.doesNotMatch(AUTO_TRIAL_TOTAL_SLOT, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(autoTrialSlotUpdate('grants', 'u1', AUTO_TRIAL_TOTAL_SLOT, 100), {
    TableName: 'grants',
    // The same partition as the day counters: the IAM policies allow UpdateItem on that partition only.
    Key: { userId: AUTO_TRIAL_COUNTER_USER, grantId: 'total' },
    UpdateExpression: 'ADD #u :user',
    ConditionExpression: 'attribute_not_exists(#u) OR contains(#u, :id) OR size(#u) < :max',
    ExpressionAttributeNames: { '#u': 'userIds' },
    ExpressionAttributeValues: { ':user': new Set(['u1']), ':id': 'u1', ':max': 100 },
  });
});

test('the 100th new user gets the trial and the 101st does not, whatever the day: 402 not_entitled, no row, logged once', async () => {
  const t = fakeGrants();
  // 50 a day, the shipped daily limit, over two Hong Kong days.
  for (const user of usersFrom(1, 50)) assert.equal((await ensureTrial(user, undefined, [], DEFAULT_CONFIG, now, t.ioFor(user))).length, 1, user);
  for (const user of usersFrom(51, 50)) assert.equal((await ensureTrial(user, undefined, [], DEFAULT_CONFIG, nextDay(1), t.ioFor(user))).length, 1, user);
  assert.equal(t.rows.length, 100);
  assert.equal(t.rows.at(-1).userId, 'p100');
  assert.equal(t.rows.at(-1).creditMicros, 20_000_000);
  assert.equal(t.total.size, 100);

  logged.length = 0;
  const refused = await ensureTrial('p101', undefined, [], DEFAULT_CONFIG, nextDay(2), t.ioFor('p101'));
  assert.deepEqual(refused, []);
  assert.equal(t.rows.length, 100, 'no trial row for the 101st');
  assert.equal(denial(resolvePlan(undefined, refused, DEFAULT_CONFIG, nextDay(2)), 0, false), 'not_entitled');
  assert.ok(!t.total.has('p101'), 'a refused user is not added to the total');
  assert.deepEqual(logged, [{ event: 'auto_trial_refused', reason: 'total_limit', userHash: userHash('p101'), hkDay: '2026-11-17' }]);
  // Later days, and asking again, change nothing.
  assert.deepEqual(await ensureTrial('p101', undefined, [], DEFAULT_CONFIG, nextDay(40), t.ioFor('p101')), []);
  assert.deepEqual(await ensureTrial('p102', undefined, [], DEFAULT_CONFIG, nextDay(40), t.ioFor('p102')), []);
  assert.equal(t.rows.length, 100);
  assert.equal(t.total.size, 100);
});

test('two new users racing for the last place: exactly one gets it', async () => {
  const t = fakeGrants([], {}, new Set(usersFrom(1, 99)));
  const [a, b] = await Promise.all([
    ensureTrial('x1', undefined, [], DEFAULT_CONFIG, now, t.ioFor('x1')),
    ensureTrial('x2', undefined, [], DEFAULT_CONFIG, now, t.ioFor('x2')),
  ]);
  assert.deepEqual([a.length + b.length, t.rows.length, t.total.size], [1, 1, 100]);
});

test('one user\'s two first requests at the same moment take one place of the total, so the loser is not counted twice', async () => {
  const t = fakeGrants([], {}, new Set(usersFrom(1, 98)));
  const [a, b] = await Promise.all([
    ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, t.io),
    ensureTrial('u1', undefined, [], DEFAULT_CONFIG, new Date(now.getTime() + 5), t.io),
  ]);
  assert.equal(t.totalCalls.reserve, 2, 'both asked');
  assert.deepEqual([a.length, b.length, t.rows.length, t.total.size], [1, 1, 1, 99]);
  // The last place is still free for someone else.
  assert.equal((await ensureTrial('u2', undefined, [], DEFAULT_CONFIG, now, t.ioFor('u2'))).length, 1);
  assert.deepEqual(await ensureTrial('u3', undefined, [], DEFAULT_CONFIG, now, t.ioFor('u3')), []);
});

test('a user counted in the total whose trial write failed is let through again without taking a second place', async () => {
  const t = fakeGrants([], {}, new Set(usersFrom(1, 99)));
  await assert.rejects(ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, { ...t.io, create: async () => { throw new Error('ddb unavailable'); } }));
  assert.equal(t.total.size, 100);
  // The total is now full, but this user is already counted in it.
  assert.equal((await ensureTrial('u1', undefined, [], DEFAULT_CONFIG, nextDay(1), t.io)).length, 1);
  assert.equal(t.total.size, 100);
});

test('existing grant holders never take a place of the total', async () => {
  for (const earlier of [stored(), stored({ type: 'complimentary_pro' }), stored({ revokedAt: '2026-11-02T00:00:00Z' })]) {
    const t = fakeGrants([earlier]);
    // Whether the caller's first read saw the grant or only the consistent re-read finds it.
    assert.deepEqual(await ensureTrial('u1', undefined, [earlier], DEFAULT_CONFIG, now, t.io), [earlier]);
    assert.deepEqual(await ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, t.io), [earlier]);
    assert.deepEqual([t.totalCalls.reserve, t.total.size, t.calls.reserve], [0, 0, 0]);
  }
});

test('a user the day refuses takes no place of the total; a user the total refuses gets the trial once the total is raised', async () => {
  const oneADay = { ...DEFAULT_CONFIG, autoTrialMaxPerDay: 1, autoTrialMaxTotal: 2 };
  const t = fakeGrants();
  assert.equal((await ensureTrial('a', undefined, [], oneADay, now, t.ioFor('a'))).length, 1);
  assert.deepEqual(await ensureTrial('b', undefined, [], oneADay, now, t.ioFor('b')), []);
  assert.deepEqual([...t.total], ['a'], 'the day refused b before the total was asked');
  assert.equal(t.totalCalls.reserve, 1);
  assert.equal((await ensureTrial('b', undefined, [], oneADay, nextDay(1), t.ioFor('b'))).length, 1);
  assert.deepEqual(await ensureTrial('c', undefined, [], oneADay, nextDay(2), t.ioFor('c')), [], 'total of 2 reached');
  assert.deepEqual([...t.total], ['a', 'b']);
  // The founder raises the total in the config row: c is already counted for that day and now gets the trial.
  assert.equal((await ensureTrial('c', undefined, [], { ...oneADay, autoTrialMaxTotal: 3 }, nextDay(2), t.ioFor('c'))).length, 1);
});

test('a total of 0 turns automatic trials off: nothing is read or written', async () => {
  const t = fakeGrants();
  assert.equal(autoTrialGrant('u1', { ...DEFAULT_CONFIG, autoTrialMaxTotal: 0 }, now), null);
  assert.deepEqual(await ensureTrial('u1', undefined, [], { ...DEFAULT_CONFIG, autoTrialMaxTotal: 0 }, now, t.io), []);
  assert.deepEqual([t.calls, t.totalCalls], [{ reload: 0, reserve: 0, create: 0 }, { reserve: 0 }]);
});

test('a failing total update never creates a trial', async () => {
  const t = fakeGrants();
  const io = { ...t.io, reserve: async (slot: string, max: number) => { if (slot === AUTO_TRIAL_TOTAL_SLOT) throw new Error('ddb unavailable'); return t.io.reserve(slot, max); } };
  await assert.rejects(ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, io));
  assert.deepEqual([t.calls.create, t.rows.length], [0, 0]);
});
