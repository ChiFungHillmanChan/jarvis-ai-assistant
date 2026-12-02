import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentTemplate } from '../../test-support/payment-template.cjs';
import { appStackIds } from '../../test-support/app-stacks.cjs';

const ENV_NAMES = ['STRIPE_PRO_PRICE_ID', 'STRIPE_TEAM_PRICE_ID', 'STRIPE_PORTAL_CONFIGURATION_ID'];
const NONE = { stripeProPriceId: undefined, stripeTeamPriceId: undefined, stripePortalConfigurationId: undefined };

/** Runs with the three Stripe environment variables set as given (unset when absent), then restores them. */
function withEnv<T>(values: Record<string, string>, run: () => T): T {
  const before = Object.fromEntries(ENV_NAMES.map(name => [name, process.env[name]]));
  for (const name of ENV_NAMES) { if (name in values) process.env[name] = values[name]; else delete process.env[name]; }
  try { return run(); } finally {
    for (const name of ENV_NAMES) { if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]; }
  }
}

function variables(template: any, functionName: string) {
  const fn = Object.values(template.Resources).find((r: any) => r.Type === 'AWS::Lambda::Function' && r.Properties.FunctionName === functionName) as any;
  assert.ok(fn, functionName);
  return fn.Properties.Environment.Variables;
}

test('a synth without the three Stripe ids stops with a message naming them, in every env', () => {
  for (const envName of ['sandbox', 'dev', 'prod']) {
    assert.throws(() => withEnv({}, () => paymentTemplate(NONE, { envName })), (error: Error) => {
      for (const part of ['stripeProPriceId', 'stripeTeamPriceId', 'stripePortalConfigurationId', 'STRIPE_PRO_PRICE_ID', `Jarvis-${envName}-Payment`, '--context', 'allowMissingStripeIds=true']) {
        assert.ok(error.message.includes(part), `${envName}: "${part}" in: ${error.message}`);
      }
      return true;
    });
  }
});

test('only the missing ids are named, and a blank value counts as missing', () => {
  const message = (context: Record<string, unknown>): string => {
    try { withEnv({}, () => paymentTemplate(context)); } catch (error) { return (error as Error).message; }
    return '';
  };
  const one = message({ stripeTeamPriceId: undefined });
  assert.match(one, /Missing: stripeTeamPriceId \(or STRIPE_TEAM_PRICE_ID\)\./);
  assert.ok(!/Missing:.*stripeProPriceId/.test(one) && !/Missing:.*stripePortalConfigurationId/.test(one), one);
  assert.match(message({ stripePortalConfigurationId: '   ' }), /Missing: stripePortalConfigurationId/);
  assert.match(message({ stripeProPriceId: '' }), /Missing: stripeProPriceId/);
  assert.equal(message({}), '', 'all three given: no error');
});

test('a value that is not shaped like a Stripe id stops the synth, even with the opt-out', () => {
  // "None" is what `aws ... --output text` prints for a variable that does not exist.
  const bad: [Record<string, unknown>, RegExp][] = [
    [{ stripeProPriceId: 'None' }, /not a Stripe id: stripeProPriceId \(or STRIPE_PRO_PRICE_ID\) must start with price_, got "None"/],
    [{ stripeTeamPriceId: 'null' }, /stripeTeamPriceId .* must start with price_/],
    [{ stripePortalConfigurationId: 'price_fixture_pro' }, /stripePortalConfigurationId .* must start with bpc_/],
    [{ stripeProPriceId: 'bpc_fixture' }, /stripeProPriceId .* must start with price_/],
    [{ stripeProPriceId: 'price_' }, /stripeProPriceId/],
    [{ stripeProPriceId: 'price_abc; rm' }, /stripeProPriceId/],
  ];
  for (const [context, message] of bad) {
    assert.throws(() => withEnv({}, () => paymentTemplate(context)), message, JSON.stringify(context));
    assert.throws(() => withEnv({}, () => paymentTemplate({ ...context, allowMissingStripeIds: 'true' })), message, JSON.stringify(context));
  }
  assert.throws(() => withEnv({ STRIPE_PORTAL_CONFIGURATION_ID: 'None' }, () => paymentTemplate({ stripePortalConfigurationId: undefined })), /must start with bpc_, got "None"/);
});

test('each id may come from --context or from its environment variable, and reaches the functions unchanged', () => {
  const fromContext = withEnv({}, () => paymentTemplate());
  assert.equal(variables(fromContext, 'jarvis-sandbox-stripe-checkout').STRIPE_PRO_PRICE_ID, 'price_fixture_pro');
  assert.equal(variables(fromContext, 'jarvis-sandbox-stripe-checkout').STRIPE_TEAM_PRICE_ID, 'price_fixture_team');
  assert.equal(variables(fromContext, 'jarvis-sandbox-stripe-webhook').STRIPE_PRO_PRICE_ID, 'price_fixture_pro');
  assert.equal(variables(fromContext, 'jarvis-sandbox-stripe-portal').STRIPE_PORTAL_CONFIGURATION_ID, 'bpc_fixture');

  const fromEnv = withEnv({ STRIPE_PRO_PRICE_ID: 'price_env_pro', STRIPE_TEAM_PRICE_ID: 'price_env_team', STRIPE_PORTAL_CONFIGURATION_ID: 'bpc_env' }, () => paymentTemplate(NONE));
  assert.equal(variables(fromEnv, 'jarvis-sandbox-stripe-checkout').STRIPE_PRO_PRICE_ID, 'price_env_pro');
  assert.equal(variables(fromEnv, 'jarvis-sandbox-stripe-checkout').STRIPE_TEAM_PRICE_ID, 'price_env_team');
  assert.equal(variables(fromEnv, 'jarvis-sandbox-stripe-portal').STRIPE_PORTAL_CONFIGURATION_ID, 'bpc_env');
});

test('a new environment with no Stripe ids yet synthesises only with the explicit allowMissingStripeIds context', () => {
  for (const allow of ['true', true]) {
    const template = withEnv({}, () => paymentTemplate({ ...NONE, allowMissingStripeIds: allow }));
    assert.equal(variables(template, 'jarvis-sandbox-stripe-checkout').STRIPE_PRO_PRICE_ID, '');
    assert.equal(variables(template, 'jarvis-sandbox-stripe-portal').STRIPE_PORTAL_CONFIGURATION_ID, '');
  }
  for (const allow of ['false', false, '', 'yes', '1', 1]) {
    assert.throws(() => withEnv({}, () => paymentTemplate({ ...NONE, allowMissingStripeIds: allow })), /Missing: stripeProPriceId/, JSON.stringify(allow));
  }
  // The opt-out never drops an id that was given.
  const given = withEnv({}, () => paymentTemplate({ allowMissingStripeIds: 'true' }));
  assert.equal(variables(given, 'jarvis-sandbox-stripe-checkout').STRIPE_PRO_PRICE_ID, 'price_fixture_pro');
});

test('the whole app refuses to synthesise without the ids, so cdk deploy, diff and synth of any stack stop before CloudFormation', () => {
  // bin/jarvis.ts builds every stack of the env on each run, also for `--exclusively <another stack>` and for scripts/resume.sh.
  for (const envName of ['sandbox', 'dev', 'prod']) {
    assert.throws(() => withEnv({}, () => appStackIds(envName, {})), /Missing: stripeProPriceId/, envName);
    assert.ok(withEnv({}, () => appStackIds(envName, { allowMissingStripeIds: 'true' })).includes(`Jarvis-${envName}-Payment`), envName);
    assert.ok(withEnv({}, () => appStackIds(envName)).includes(`Jarvis-${envName}-Payment`), `${envName} with ids`);
  }
});
