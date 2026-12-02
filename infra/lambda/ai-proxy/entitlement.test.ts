import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../../test-support/load-ts.cjs';

const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');
const { resolvePlan, activeGrant, hkMonth, denial, jarvisAiStatus, autoTrialGrant, autoTrialPut, ensureTrial, AUTO_TRIAL_GRANT_ID } = loadTs('lambda/ai-proxy/entitlement.ts');

const now = new Date('2026-11-15T04:00:00Z');
const grant = (over = {}) => ({ grantId: 'g1', type: 'trial', creditMicros: 20_000_000, validFrom: '2026-11-01T00:00:00Z', validUntil: '2026-12-31T00:00:00Z', createdAt: '2026-11-01T00:00:00Z', ...over });
const NONE = { entitled: false, source: null, state: 'none', periodKey: null, periodEndsAt: null, includedMicros: 0, capMicros: 0, hardStop: true, meterToStripe: false };
const pro = { tier: 'pro', subscriptionStatus: 'active', periodStartsAt: '2026-11-03T00:00:00.000Z', periodEndsAt: '2026-12-03T00:00:00.000Z' };
// Subscriptions entitle only when the config turns them on; the shipped default is off.
const SUBS = { ...DEFAULT_CONFIG, subscriptionAccess: true };

test('no row and no grant is not entitled', () => assert.deepEqual(resolvePlan(undefined, [], DEFAULT_CONFIG, now), NONE));

test('active Pro uses the Stripe period with US$20 included, US$60 cap and billed overage', () =>
  assert.deepEqual(resolvePlan(pro, [], SUBS, now), { entitled: true, source: 'subscription', state: 'pro', periodKey: 's2026-11-03T00:00:00.000Z', periodEndsAt: '2026-12-03T00:00:00.000Z', includedMicros: 20_000_000, capMicros: 60_000_000, hardStop: false, meterToStripe: true }));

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

test('a grant wins over an active subscription', () => {
  const p = resolvePlan(pro, [grant()], SUBS, now);
  assert.deepEqual([p.source, p.periodKey, p.meterToStripe, p.hardStop], ['grant', 'gg1', false, true]);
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

test('the automatic trial is US$1 of billed usage for 30 days, marked as made by the server', () => {
  assert.deepEqual(autoTrialGrant('u1', DEFAULT_CONFIG, now), {
    userId: 'u1', grantId: 'auto-trial', type: 'trial', creditMicros: 1_000_000,
    validFrom: '2026-11-15T03:59:00.000Z', validUntil: '2026-12-15T04:00:00.000Z', createdAt: '2026-11-15T04:00:00.000Z', createdBy: 'auto-trial',
  });
  assert.equal(AUTO_TRIAL_GRANT_ID, 'auto-trial');
  const custom = autoTrialGrant('u1', { ...DEFAULT_CONFIG, autoTrialCreditMicros: 250_000, autoTrialDays: 7 }, now);
  assert.deepEqual([custom.creditMicros, custom.validUntil], [250_000, '2026-11-22T04:00:00.000Z']);
});

test('a credit of 0 turns automatic trials off', () =>
  assert.equal(autoTrialGrant('u1', { ...DEFAULT_CONFIG, autoTrialCreditMicros: 0 }, now), null));

test('the trial write is conditional on the row not existing, so it can succeed once per user', () => {
  const item = autoTrialGrant('u1', DEFAULT_CONFIG, now);
  assert.deepEqual(autoTrialPut('grants', item), { TableName: 'grants', Item: item, ConditionExpression: 'attribute_not_exists(userId)' });
});

/** A grants table with DynamoDB's conditional-put behaviour: a second put of the same key is refused. */
function fakeGrants(rows: any[] = []) {
  const calls = { reload: 0, create: 0 };
  const io = {
    reload: async () => { calls.reload++; await null; return rows.filter(r => r.userId === 'u1').map(r => ({ ...r })); },
    create: async (item: any) => {
      calls.create++;
      await null;
      if (rows.some(r => r.userId === item.userId && r.grantId === item.grantId)) return false;
      rows.push({ ...item });
      return true;
    },
  };
  return { rows, calls, io };
}
const stored = (over = {}) => ({ userId: 'u1', ...grant(over) });

test('a user with no grant of any kind gets one trial, and the trial entitles them', async () => {
  const t = fakeGrants();
  const grants = await ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, t.io);
  assert.deepEqual(grants, [autoTrialGrant('u1', DEFAULT_CONFIG, now)]);
  assert.deepEqual(t.rows, grants);
  const plan = resolvePlan(undefined, grants, DEFAULT_CONFIG, now);
  assert.deepEqual(plan, { entitled: true, source: 'grant', state: 'grant_trial', periodKey: 'gauto-trial', periodEndsAt: '2026-12-15T04:00:00.000Z', includedMicros: 1_000_000, capMicros: 1_000_000, hardStop: true, meterToStripe: false });
  assert.equal(denial(plan, 999_999, false), null);
  assert.equal(denial(plan, 1_000_000, false), 'trial_credit_used');
});

test('two first requests at the same moment create one trial, and both see it', async () => {
  const t = fakeGrants();
  const [a, b] = await Promise.all([
    ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, t.io),
    ensureTrial('u1', undefined, [], DEFAULT_CONFIG, new Date(now.getTime() + 5), t.io),
  ]);
  assert.equal(t.calls.create, 2, 'both tried');
  assert.equal(t.rows.length, 1, 'one row');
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
    assert.deepEqual([plan.entitled, plan.state, plan.capMicros], [true, 'grant_trial', 1_000_000], at.toISOString());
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
    assert.deepEqual(t.calls, { reload: 0, create: 0 }, JSON.stringify(earlier));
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
  assert.deepEqual(t.calls, { reload: 1, create: 0 });
});

test('no trial is created while trials are off, the service is paused, the user is suspended or a subscription already entitles them', async () => {
  const cases: [any, any][] = [
    [undefined, { ...DEFAULT_CONFIG, autoTrialCreditMicros: 0 }],
    [undefined, { ...DEFAULT_CONFIG, globalPause: true }],
    [{ aiSuspended: true }, DEFAULT_CONFIG],
    // Once subscriptions give access, a subscriber keeps their allowance: a trial grant would outrank it.
    [pro, SUBS],
  ];
  for (const [meta, config] of cases) {
    const t = fakeGrants();
    assert.deepEqual(await ensureTrial('u1', meta, [], config, now, t.io), []);
    assert.deepEqual(t.calls, { reload: 0, create: 0 });
  }
});

test('a trial row holds grant facts only: no email, name or content', () => {
  assert.deepEqual(Object.keys(autoTrialGrant('u1', DEFAULT_CONFIG, now)).sort(), ['createdAt', 'createdBy', 'creditMicros', 'grantId', 'type', 'userId', 'validFrom', 'validUntil']);
});

test('GET /me reports an automatic trial like any other grant', async () => {
  const grants = await ensureTrial('u1', undefined, [], DEFAULT_CONFIG, now, fakeGrants().io);
  assert.deepEqual(jarvisAiStatus(resolvePlan(undefined, grants, DEFAULT_CONFIG, now), 250_000, false, undefined), {
    entitled: true, source: 'grant', state: 'grant_trial', periodKey: 'gauto-trial', periodEndsAt: '2026-12-15T04:00:00.000Z',
    usedMicros: 250_000, includedMicros: 1_000_000, capMicros: 1_000_000, hardStop: true, paused: false, accessRequestedAt: null,
  });
});

test('a trial that is both used up and expired answers not_entitled, the same as any expired trial', () => {
  const trial = autoTrialGrant('u1', DEFAULT_CONFIG, now);
  const lastMoment = new Date(Date.parse(trial.validUntil) - 1);
  const expired = new Date(Date.parse(trial.validUntil));
  // Used up while still valid: the trial code.
  assert.equal(denial(resolvePlan(undefined, [trial], DEFAULT_CONFIG, lastMoment), 1_000_000, false), 'trial_credit_used');
  // From the expiry instant on, usage no longer matters: under, at and far over the cap all answer the same.
  for (const used of [0, 999_999, 1_000_000, 5_000_000]) {
    const plan = resolvePlan(undefined, [trial], DEFAULT_CONFIG, expired);
    assert.equal(denial(plan, used, false), 'not_entitled', String(used));
    assert.deepEqual(jarvisAiStatus(plan, used, false, undefined), { entitled: false, source: null, state: 'none', periodKey: null, periodEndsAt: null, usedMicros: 0, includedMicros: 0, capMicros: 0, hardStop: true, paused: false, accessRequestedAt: null });
  }
  // A revoked trial is the same, used up or not.
  const revoked = { ...trial, revokedAt: now.toISOString() };
  for (const used of [0, 1_000_000]) assert.equal(denial(resolvePlan(undefined, [revoked], DEFAULT_CONFIG, lastMoment), used, false), 'not_entitled');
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
  assert.equal(denial(after, 1_000_000, false), 'trial_credit_used');
  // Nothing about the row other than its id feeds the key.
  for (const over of [{ createdAt: '2027-01-01T00:00:00.000Z' }, { creditMicros: 9_000_000 }, { createdBy: 'founder-cli' }, { validUntil: '2027-06-01T00:00:00.000Z' }]) {
    assert.equal(resolvePlan(undefined, [{ ...first, ...over }], DEFAULT_CONFIG, at).periodKey, 'gauto-trial', JSON.stringify(over));
  }
});
