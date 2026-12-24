import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../../test-support/load-ts.cjs';

const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');
const { resolvePlan, activeGrant, hkMonth, denial, jarvisAiStatus, autoTrialGrant, autoTrialPut, autoTrialSlotUpdate, ensureTrial, noAccess, AUTO_TRIAL_GRANT_ID, AUTO_TRIAL_COUNTER_USER } = loadTs('lambda/ai-proxy/entitlement.ts');
const { userHash } = loadTs('lambda/ai-proxy/log.ts');

const now = new Date('2026-11-15T04:00:00Z');
const grant = (over = {}) => ({ grantId: 'g1', type: 'trial', creditMicros: 20_000_000, validFrom: '2026-11-01T00:00:00Z', validUntil: '2026-12-31T00:00:00Z', createdAt: '2026-11-01T00:00:00Z', ...over });
const NONE = { entitled: false, source: null, state: 'none', periodKey: null, periodEndsAt: null, includedMicros: 0, capMicros: 0, hardStop: true, meterToStripe: false };
const pro = { tier: 'pro', subscriptionStatus: 'active', periodStartsAt: '2026-11-03T00:00:00.000Z', periodEndsAt: '2026-12-03T00:00:00.000Z' };
// Subscriptions entitle only when the config turns them on; the shipped default is on (2026-12-04).
const SUBS = { ...DEFAULT_CONFIG, subscriptionAccess: true };
const OFF = { ...DEFAULT_CONFIG, subscriptionAccess: false };
/** HK$50 at HK$7.80 per US$, rounded down: the Pro allowance per Stripe period. */
const PRO_ALLOWANCE = 6_410_256;

test('the shipped config gives an active Pro subscription HK$50 a period, a hard stop and nothing metered to Stripe', () => {
  assert.equal(DEFAULT_CONFIG.subscriptionAccess, true);
  assert.equal(DEFAULT_CONFIG.includedMicros, PRO_ALLOWANCE);
  const p = resolvePlan(pro, [], DEFAULT_CONFIG, now);
  assert.deepEqual([p.entitled, p.source, p.state, p.includedMicros, p.capMicros, p.hardStop, p.meterToStripe], [true, 'subscription', 'pro', PRO_ALLOWANCE, PRO_ALLOWANCE, true, false]);
  // Free, Team, cancelled and past-due accounts get nothing from a subscription, exactly as before.
  for (const meta of [undefined, { tier: 'free' }, { tier: 'free', subscriptionStatus: 'canceled' }, { ...pro, tier: 'team' }, { ...pro, subscriptionStatus: 'past_due' }, { ...pro, subscriptionStatus: 'canceled' }])
    assert.deepEqual(resolvePlan(meta, [], DEFAULT_CONFIG, now), NONE, JSON.stringify(meta));
});

test('the Pro allowance resets with each Stripe period, never carrying over', () => {
  const first = resolvePlan(pro, [], DEFAULT_CONFIG, now);
  const next = resolvePlan({ ...pro, periodStartsAt: '2026-12-03T00:00:00.000Z', periodEndsAt: '2027-01-03T00:00:00.000Z' }, [], DEFAULT_CONFIG, new Date('2026-12-04T00:00:00Z'));
  assert.notEqual(next.periodKey, first.periodKey, 'usage is counted on a new period row');
  assert.deepEqual([next.periodKey, next.capMicros], ['s2026-12-03T00:00:00.000Z', PRO_ALLOWANCE], 'and the cap is the same HK$50, not HK$50 plus what was left');
});

test('no row and no grant is not entitled', () => assert.deepEqual(resolvePlan(undefined, [], DEFAULT_CONFIG, now), NONE));

test('active Pro uses the Stripe period with HK$50 included, and the allowance is a hard stop (nothing is billed past it)', () =>
  assert.deepEqual(resolvePlan(pro, [], SUBS, now), { entitled: true, source: 'subscription', state: 'pro', periodKey: 's2026-11-03T00:00:00.000Z', periodEndsAt: '2026-12-03T00:00:00.000Z', includedMicros: PRO_ALLOWANCE, capMicros: PRO_ALLOWANCE, hardStop: true, meterToStripe: false }));

test('a Stripe trial stops hard at the trial credit, never more than a paid period gets, and is never metered', () => {
  const p = resolvePlan({ ...pro, subscriptionStatus: 'trialing' }, [], SUBS, now);
  // trialCreditMicros is US$20, more than the HK$50 a paying Pro subscriber gets: the trial is held to HK$50.
  assert.equal(DEFAULT_CONFIG.trialCreditMicros, 20_000_000);
  assert.deepEqual([p.state, p.includedMicros, p.capMicros, p.hardStop, p.meterToStripe], ['trial', PRO_ALLOWANCE, PRO_ALLOWANCE, true, false]);
  // A trial credit below the allowance is kept as it is.
  const small = resolvePlan({ ...pro, subscriptionStatus: 'trialing' }, [], { ...SUBS, trialCreditMicros: 1_000_000 }, now);
  assert.deepEqual([small.includedMicros, small.capMicros], [1_000_000, 1_000_000]);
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
  assert.deepEqual([paid.source, paid.state, paid.capMicros, paid.hardStop], ['subscription', 'pro', PRO_ALLOWANCE, true]);
  const automatic = autoTrialGrant('u1', { ...DEFAULT_CONFIG, autoTrialCreditMicros: 1_000_000 }, new Date(now.getTime() - 1000));
  assert.deepEqual(resolvePlan(pro, [automatic], SUBS, now), paid);
  // A Stripe trial counts as a subscription here too.
  const trialing = { ...pro, subscriptionStatus: 'trialing' };
  assert.deepEqual(resolvePlan(trialing, [grant()], SUBS, now), resolvePlan(trialing, [], SUBS, now));
  assert.equal(resolvePlan(trialing, [grant()], SUBS, now).source, 'subscription');
  // A subscription that does not entitle changes nothing: the trial grant still applies.
  for (const meta of [{ ...pro, subscriptionStatus: 'past_due' }, { ...pro, tier: 'team' }]) assert.equal(resolvePlan(meta, [grant()], SUBS, now).state, 'grant_trial');
  assert.equal(resolvePlan(pro, [grant()], OFF, now).state, 'grant_trial', 'subscriptionAccess off');
  // An expired or revoked trial never blocks the subscription either.
  assert.deepEqual(resolvePlan(pro, [grant({ validUntil: '2026-11-02T00:00:00Z' })], SUBS, now), paid);
});

test('aiCapMicros overrides the cap for Pro and grants; grants stay a hard stop', () => {
  assert.equal(resolvePlan({ ...pro, aiCapMicros: 5_000_000 }, [], SUBS, now).capMicros, 5_000_000);
  const g = resolvePlan({ aiCapMicros: 90_000_000 }, [grant()], DEFAULT_CONFIG, now);
  assert.deepEqual([g.capMicros, g.hardStop], [90_000_000, true]);
  for (const odd of [1.5, '5000000', -1, 0]) assert.equal(resolvePlan({ ...pro, aiCapMicros: odd }, [], SUBS, now).capMicros, PRO_ALLOWANCE);
});

test('while subscriptionAccess is off a subscription never entitles', () => {
  for (const meta of [pro, { ...pro, subscriptionStatus: 'trialing' }, { tier: 'pro', subscriptionStatus: 'active' }, { ...pro, aiCapMicros: 5_000_000 }])
    assert.deepEqual(resolvePlan(meta, [], OFF, now), NONE, JSON.stringify(meta));
  assert.equal(denial(resolvePlan(pro, [], OFF, now), 0, false), 'not_entitled');
  // /me reports the same state as a user with no subscription, so the access request stays available.
  const requested = { ...pro, aiAccessRequestedAt: '2026-11-14T00:00:00.000Z' };
  const s = jarvisAiStatus(resolvePlan(requested, [], OFF, now), 5_000_000, false, requested);
  assert.deepEqual(s, { entitled: false, source: null, state: 'none', periodKey: null, periodEndsAt: null, usedMicros: 0, includedMicros: 0, capMicros: 0, hardStop: true, paused: false, accessRequestedAt: '2026-11-14T00:00:00.000Z' });
});

test('while subscriptionAccess is off a grant still entitles and suspension still wins', () => {
  assert.deepEqual(resolvePlan(pro, [grant()], OFF, now), resolvePlan(undefined, [grant()], SUBS, now));
  assert.equal(resolvePlan(pro, [grant()], OFF, now).state, 'grant_trial');
  assert.deepEqual(resolvePlan({ ...pro, aiSuspended: true }, [grant()], OFF, now), { ...NONE, state: 'suspended' });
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
  assert.equal(denial(resolvePlan(pro, [], SUBS, now), PRO_ALLOWANCE - 1, false), null);
  assert.equal(denial(resolvePlan(pro, [], SUBS, now), PRO_ALLOWANCE, false), 'cap_reached');
});

test('jarvisAiStatus reports usage, pause and the pending access request', () => {
  const s = jarvisAiStatus(resolvePlan(undefined, [grant()], DEFAULT_CONFIG, now), 1_234, true, { aiAccessRequestedAt: '2026-11-14T00:00:00.000Z' });
  assert.deepEqual([s.usedMicros, s.paused, s.accessRequestedAt, s.state], [1_234, true, '2026-11-14T00:00:00.000Z', 'grant_trial']);
  assert.equal(jarvisAiStatus(NONE, 999, false, undefined).usedMicros, 0);
});

// ---- automatic trial ----

const day = 86_400_000;

// Automatic trials ship off (the founder grants free credit by hand); these tests switch them on, as a config row would.
const TRIALS_ON = { ...DEFAULT_CONFIG, autoTrialCreditMicros: 1_000_000 };

test('the shipped config gives no automatic trial: nothing is read or written', async () => {
  assert.equal(DEFAULT_CONFIG.autoTrialCreditMicros, 0);
  assert.equal(autoTrialGrant('u1', DEFAULT_CONFIG, now), null);
  const t = fakeGrants();
  assert.deepEqual(await ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, t.io), []);
  assert.deepEqual(t.calls, { reload: 0, reserve: 0, create: 0 });
  assert.equal(denial(resolvePlan(undefined, [], DEFAULT_CONFIG, now), 0, false), 'not_entitled');
});

test('the automatic trial is US$1 of billed usage for 30 days, marked as made by the server', () => {
  assert.deepEqual(autoTrialGrant('u1', TRIALS_ON, now), {
    userId: 'u1', grantId: 'auto-trial', type: 'trial', creditMicros: 1_000_000,
    validFrom: '2026-11-15T03:59:00.000Z', validUntil: '2026-12-15T04:00:00.000Z', createdAt: '2026-11-15T04:00:00.000Z', createdBy: 'auto-trial',
  });
  assert.equal(AUTO_TRIAL_GRANT_ID, 'auto-trial');
  const custom = autoTrialGrant('u1', { ...TRIALS_ON, autoTrialCreditMicros: 250_000, autoTrialDays: 7 }, now);
  assert.deepEqual([custom.creditMicros, custom.validUntil], [250_000, '2026-11-22T04:00:00.000Z']);
});

test('a credit of 0, or a daily limit of 0, turns automatic trials off', () => {
  assert.equal(autoTrialGrant('u1', { ...TRIALS_ON, autoTrialCreditMicros: 0 }, now), null);
  assert.equal(autoTrialGrant('u1', { ...TRIALS_ON, autoTrialMaxPerDay: 0 }, now), null);
});

test('the trial write is conditional on the row not existing, so it can succeed once per user', () => {
  const item = autoTrialGrant('u1', TRIALS_ON, now);
  assert.deepEqual(autoTrialPut('grants', item), { TableName: 'grants', Item: item, ConditionExpression: 'attribute_not_exists(userId)' });
});

// Every line the trial code logs in this file, parsed.
const logged: any[] = [];
console.log = (line: string) => { logged.push(JSON.parse(line)); };

/**
 * A grants table with DynamoDB's conditional behaviour: a second put of the same key is refused, and a day's
 * counter row takes a user once and refuses a new user when it is full.
 */
function fakeGrants(rows: any[] = [], days: Record<string, Set<string>> = {}, eligibleUsers: ((userId: string) => boolean) = () => true) {
  const calls = { reload: 0, reserve: 0, create: 0 };
  const asked: string[] = [];
  const ioFor = (userId: string) => ({
    reload: async () => { calls.reload++; await null; return rows.filter(r => r.userId === userId).map(r => ({ ...r })); },
    reserve: async (day: string, max: number) => {
      calls.reserve++;
      await null;
      const users = (days[day] ??= new Set());
      if (!users.has(userId) && users.size >= max) return false;
      users.add(userId);
      return true;
    },
    create: async (item: any) => {
      calls.create++;
      await null;
      if (rows.some(r => r.userId === item.userId && r.grantId === item.grantId)) return false;
      rows.push({ ...item });
      return true;
    },
    eligible: async () => { asked.push(userId); await null; return eligibleUsers(userId); },
  });
  return { rows, days, calls, asked, io: ioFor('u1'), ioFor };
}
const stored = (over = {}) => ({ userId: 'u1', ...grant(over) });

test('a user with no grant of any kind gets one trial, and the trial entitles them', async () => {
  const t = fakeGrants();
  const grants = await ensureTrial('u1', undefined, [], TRIALS_ON, now, t.io);
  assert.deepEqual(grants, [autoTrialGrant('u1', TRIALS_ON, now)]);
  assert.deepEqual(t.rows, grants);
  const plan = resolvePlan(undefined, grants, TRIALS_ON, now);
  assert.deepEqual(plan, { entitled: true, source: 'grant', state: 'grant_trial', periodKey: 'gauto-trial', periodEndsAt: '2026-12-15T04:00:00.000Z', includedMicros: 1_000_000, capMicros: 1_000_000, hardStop: true, meterToStripe: false });
  assert.equal(denial(plan, 999_999, false), null);
  assert.equal(denial(plan, 1_000_000, false), 'trial_credit_used');
});

test('two first requests at the same moment create one trial, and both see it', async () => {
  const t = fakeGrants();
  const [a, b] = await Promise.all([
    ensureTrial('u1', undefined, [], TRIALS_ON, now, t.io),
    ensureTrial('u1', undefined, [], TRIALS_ON, new Date(now.getTime() + 5), t.io),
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
  const winner = await ensureTrial('u1', undefined, [], TRIALS_ON, later, t.io);
  const loser = await ensureTrial('u1', undefined, [], TRIALS_ON, now, t.io);
  assert.equal(t.rows.length, 1);
  assert.deepEqual(loser, winner);
  for (const at of [later, now]) {
    const plan = resolvePlan(undefined, loser, TRIALS_ON, at);
    assert.deepEqual([plan.entitled, plan.state, plan.capMicros], [true, 'grant_trial', 1_000_000], at.toISOString());
  }
  // The margin covers clock differences only: the trial still ends 30 days after it was created.
  assert.equal(Date.parse(t.rows[0].validUntil) - Date.parse(t.rows[0].createdAt), 30 * day);
  assert.equal(Date.parse(t.rows[0].createdAt) - Date.parse(t.rows[0].validFrom), 60_000);
});

test('any earlier grant, even revoked or expired, means no automatic trial ever', async () => {
  for (const earlier of [stored(), stored({ revokedAt: '2026-11-02T00:00:00Z' }), stored({ validUntil: '2026-11-02T00:00:00Z' }), stored({ type: 'complimentary_pro' }),
    { ...autoTrialGrant('u1', TRIALS_ON, new Date(now.getTime() - 40 * day)) }]) {
    const t = fakeGrants([earlier]);
    const grants = await ensureTrial('u1', undefined, [earlier], TRIALS_ON, now, t.io);
    assert.deepEqual(grants, [earlier]);
    assert.deepEqual(t.calls, { reload: 0, reserve: 0, create: 0 }, JSON.stringify(earlier));
  }
});

test('an expired automatic trial is not entitled and is never replaced', async () => {
  const expired = autoTrialGrant('u1', TRIALS_ON, new Date(now.getTime() - 31 * day));
  const t = fakeGrants([expired]);
  // Even a caller that wrongly believes there are no grants cannot create a second one.
  const grants = await ensureTrial('u1', undefined, [], TRIALS_ON, now, t.io);
  assert.deepEqual(grants, [expired]);
  assert.equal(t.rows.length, 1);
  assert.equal(denial(resolvePlan(undefined, grants, TRIALS_ON, now), 0, false), 'not_entitled');
});

test('a grant the first read missed is found by the strongly consistent re-read, and no trial is written', async () => {
  const founder = stored({ type: 'complimentary_pro', grantId: 'g-founder' });
  const t = fakeGrants([founder]);
  assert.deepEqual(await ensureTrial('u1', undefined, [], TRIALS_ON, now, t.io), [founder]);
  assert.deepEqual(t.calls, { reload: 1, reserve: 0, create: 0 });
  assert.deepEqual(t.days, {}, 'a user who has a grant row never takes one of the day\'s trials');
});

test('no trial is created while trials are off, the service is paused, the user is suspended or a subscription already entitles them', async () => {
  const cases: [any, any][] = [
    [undefined, { ...TRIALS_ON, autoTrialCreditMicros: 0 }],
    [undefined, { ...TRIALS_ON, autoTrialMaxPerDay: 0 }],
    [undefined, { ...TRIALS_ON, globalPause: true }],
    [{ aiSuspended: true }, TRIALS_ON],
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
  assert.deepEqual(Object.keys(autoTrialGrant('u1', TRIALS_ON, now)).sort(), ['createdAt', 'createdBy', 'creditMicros', 'grantId', 'type', 'userId', 'validFrom', 'validUntil']);
});

test('GET /me reports an automatic trial like any other grant', async () => {
  const grants = await ensureTrial('u1', undefined, [], TRIALS_ON, now, fakeGrants().io);
  assert.deepEqual(jarvisAiStatus(resolvePlan(undefined, grants, TRIALS_ON, now), 250_000, false, undefined), {
    entitled: true, source: 'grant', state: 'grant_trial', periodKey: 'gauto-trial', periodEndsAt: '2026-12-15T04:00:00.000Z',
    usedMicros: 250_000, includedMicros: 1_000_000, capMicros: 1_000_000, hardStop: true, paused: false, accessRequestedAt: null,
  });
});

test('a trial that is both used up and expired answers not_entitled, the same as any expired trial', () => {
  const trial = autoTrialGrant('u1', TRIALS_ON, now);
  const lastMoment = new Date(Date.parse(trial.validUntil) - 1);
  const expired = new Date(Date.parse(trial.validUntil));
  // Used up while still valid: the trial code.
  assert.equal(denial(resolvePlan(undefined, [trial], TRIALS_ON, lastMoment), 1_000_000, false), 'trial_credit_used');
  // From the expiry instant on, usage no longer matters: under, at and far over the cap all answer the same.
  for (const used of [0, 999_999, 1_000_000, 5_000_000]) {
    const plan = resolvePlan(undefined, [trial], TRIALS_ON, expired);
    assert.equal(denial(plan, used, false), 'not_entitled', String(used));
    assert.deepEqual(jarvisAiStatus(plan, used, false, undefined), { entitled: false, source: null, state: 'none', periodKey: null, periodEndsAt: null, usedMicros: 0, includedMicros: 0, capMicros: 0, hardStop: true, paused: false, accessRequestedAt: null });
  }
  // A revoked trial is the same, used up or not.
  const revoked = { ...trial, revokedAt: now.toISOString() };
  for (const used of [0, 1_000_000]) assert.equal(denial(resolvePlan(undefined, [revoked], TRIALS_ON, lastMoment), used, false), 'not_entitled');
});

test('the whole-life counter belongs to the grant id: a grant re-created under the same id keeps its usage', () => {
  const first = autoTrialGrant('u1', TRIALS_ON, now);
  // The same id written again later, as if the row had been removed by hand and re-created with new dates.
  const again = autoTrialGrant('u1', TRIALS_ON, new Date(now.getTime() + 10 * day));
  const at = new Date(now.getTime() + 11 * day);
  const [before, after] = [resolvePlan(undefined, [first], TRIALS_ON, at), resolvePlan(undefined, [again], TRIALS_ON, at)];
  assert.equal(after.periodKey, before.periodKey);
  assert.equal(after.periodKey, 'gauto-trial');
  // The usage is stored under that key, not on the grant row, so what was used before still counts.
  assert.equal(denial(after, 1_000_000, false), 'trial_credit_used');
  // Nothing about the row other than its id feeds the key.
  for (const over of [{ createdAt: '2027-01-01T00:00:00.000Z' }, { creditMicros: 9_000_000 }, { createdBy: 'founder-cli' }, { validUntil: '2027-06-01T00:00:00.000Z' }]) {
    assert.equal(resolvePlan(undefined, [{ ...first, ...over }], TRIALS_ON, at).periodKey, 'gauto-trial', JSON.stringify(over));
  }
});

// ---- daily limit on automatic trials ----

const LIMIT_2 = { ...TRIALS_ON, autoTrialMaxPerDay: 2 };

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

test('the shipped limit is 100 automatic trials per Hong Kong day', async () => {
  assert.equal(DEFAULT_CONFIG.autoTrialMaxPerDay, 100);
  const t = fakeGrants();
  for (let n = 1; n <= 100; n++) assert.equal((await ensureTrial(`u${n}`, undefined, [], TRIALS_ON, now, t.ioFor(`u${n}`))).length, 1, `u${n}`);
  assert.deepEqual(await ensureTrial('u101', undefined, [], TRIALS_ON, now, t.ioFor('u101')), []);
  assert.equal(t.rows.length, 100);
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
  const one = { ...TRIALS_ON, autoTrialMaxPerDay: 1 };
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
  const one = { ...TRIALS_ON, autoTrialMaxPerDay: 1 };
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

// ---- why an account has no access (the `detail` of a not_entitled refusal and of GET /me) ----

test('ensureTrial tells its caller when it refused the trial for the day\'s limit, and only then', async () => {
  const told = (io: any) => { const state = { limit: 0 }; return { state, io: { ...io, dailyLimit: () => { state.limit++; } } }; };
  const t = fakeGrants();
  const first = told(t.ioFor('u1'));
  assert.equal((await ensureTrial('u1', undefined, [], { ...TRIALS_ON, autoTrialMaxPerDay: 1 }, now, first.io)).length, 1);
  assert.equal(first.state.limit, 0, 'a trial that was created');
  const second = told(t.ioFor('u2'));
  assert.deepEqual(await ensureTrial('u2', undefined, [], { ...TRIALS_ON, autoTrialMaxPerDay: 1 }, now, second.io), []);
  assert.equal(second.state.limit, 1, 'the day is full');

  // Every other way of getting no trial is not the day's limit.
  const others: [string, any, any[], any, any][] = [
    ['not eligible', undefined, [], TRIALS_ON, fakeGrants([], {}, () => false).io],
    ['trials off', undefined, [], DEFAULT_CONFIG, fakeGrants().io],
    ['paused', undefined, [], { ...TRIALS_ON, globalPause: true }, fakeGrants().io],
    ['suspended', { aiSuspended: true }, [], TRIALS_ON, fakeGrants().io],
    ['an expired grant', undefined, [stored({ validUntil: '2026-11-02T00:00:00Z' })], TRIALS_ON, fakeGrants().io],
    ['a grant the first read missed', undefined, [], TRIALS_ON, fakeGrants([stored()]).io],
  ];
  for (const [label, meta, grants, config, io] of others) {
    const other = told(io);
    await ensureTrial('u1', meta, grants, config, now, other.io);
    assert.equal(other.state.limit, 0, label);
  }
});

test('an account whose trial was refused for the day\'s limit is told trial_daily_limit', () => {
  assert.deepEqual(noAccess(NONE, [], true), { detail: 'trial_daily_limit' });
});

test('an account that has had a grant of any kind and has none valid now is told trial_ended, with the end of the newest grant', () => {
  const expired = stored({ validUntil: '2026-11-10T00:00:00Z' });
  const revoked = stored({ grantId: 'g2', revokedAt: '2026-11-05T00:00:00Z', createdAt: '2026-11-03T00:00:00Z' });
  const monthly = stored({ grantId: 'g0', type: 'complimentary_pro', validUntil: '2026-10-01T00:00:00Z', validFrom: '2026-09-01T00:00:00Z', createdAt: '2026-09-01T00:00:00Z' });
  const cases: [string, any[], string][] = [
    ['an expired trial', [expired], '2026-11-10T00:00:00.000Z'],
    // A revoked grant ended when it was revoked, not at the validUntil it was written with (still in the future here).
    ['a revoked trial', [revoked], '2026-11-05T00:00:00.000Z'],
    ['an expired monthly grant', [monthly], '2026-10-01T00:00:00.000Z'],
    // The newest grant is the one created last, whatever order the rows come in.
    ['several, newest last', [monthly, expired, revoked], '2026-11-05T00:00:00.000Z'],
    ['several, newest first', [revoked, monthly, expired], '2026-11-05T00:00:00.000Z'],
  ];
  for (const [label, grants, endedAt] of cases) {
    const plan = resolvePlan(undefined, grants, TRIALS_ON, now);
    assert.equal(plan.state, 'none', label);
    assert.deepEqual(noAccess(plan, grants, false), { detail: 'trial_ended', trialEndedAt: endedAt }, label);
  }
  // A row whose end cannot be read as a time still says the trial ended: the time is left out, never null.
  const bad = stored({ validUntil: 'soon' });
  assert.deepEqual(noAccess(resolvePlan(undefined, [bad], TRIALS_ON, now), [bad], false), { detail: 'trial_ended' });
});

test('there is nothing to add for an account that never had a grant, or for any plan other than none', () => {
  assert.equal(noAccess(NONE, [], false), null);
  const plans: [string, any, any[]][] = [
    ['a valid trial', undefined, [stored()]],
    ['a subscription beside an expired trial', pro, [stored({ validUntil: '2026-11-10T00:00:00Z' })]],
    ['suspended, with an expired trial', { aiSuspended: true }, [stored({ validUntil: '2026-11-10T00:00:00Z' })]],
  ];
  for (const [label, meta, grants] of plans) {
    const plan = resolvePlan(meta, grants, TRIALS_ON, now);
    assert.notEqual(plan.state, 'none', label);
    for (const limit of [false, true]) assert.equal(noAccess(plan, grants, limit), null, label);
  }
});

// ---- eligibility (prod: on the website's waitlist) ----

test('an account that is not eligible gets no trial, takes none of the day\'s places, and is logged without its id', async () => {
  const t = fakeGrants([], {}, user => user !== 'outsider');
  logged.length = 0;
  assert.deepEqual(await ensureTrial('outsider', undefined, [], LIMIT_2, now, t.ioFor('outsider')), []);
  assert.deepEqual(t.calls, { reload: 1, reserve: 0, create: 0 });
  assert.deepEqual(t.days, {});
  assert.deepEqual(logged, [{ event: 'auto_trial_refused', reason: 'not_eligible', userHash: userHash('outsider'), hkDay: '2026-11-15' }]);
  assert.equal(denial(resolvePlan(undefined, [], LIMIT_2, now), 0, false), 'not_entitled');
  // The day's two places are still there for eligible accounts.
  for (const user of ['u1', 'u2']) assert.equal((await ensureTrial(user, undefined, [], LIMIT_2, now, t.ioFor(user))).length, 1, user);
});

test('eligibility is asked only for a user with no grant row of any kind, after the consistent re-read', async () => {
  const t = fakeGrants([stored({ grantId: 'founder' })]);
  // The first read missed the founder's grant: the re-read finds it, so eligibility is never asked.
  assert.equal((await ensureTrial('u1', undefined, [], TRIALS_ON, now, t.io)).length, 1);
  assert.deepEqual(t.asked, []);
  // A user who already has a grant is not even re-read.
  assert.equal((await ensureTrial('u1', undefined, [grant()], TRIALS_ON, now, t.io)).length, 1);
  assert.deepEqual(t.asked, []);
  // Trials off: nothing is asked either.
  assert.deepEqual(await ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, fakeGrants().io), []);
});

test('an eligible account that is refused for one request can still get its trial on a later one', async () => {
  let open = false;
  const t = fakeGrants([], {}, () => open);
  assert.deepEqual(await ensureTrial('u1', undefined, [], TRIALS_ON, now, t.io), []);
  open = true;
  assert.equal((await ensureTrial('u1', undefined, [], TRIALS_ON, now, t.io)).length, 1);
});
