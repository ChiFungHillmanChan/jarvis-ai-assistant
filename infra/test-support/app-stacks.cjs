// The stacks bin/jarvis.ts creates for one env, built from the TypeScript
// sources in memory (never from compiled .js beside them). The app is only
// constructed, with Lambda bundling skipped: nothing is synthesized or
// deployed, and no AWS lookup or credential provider runs.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const cdk = require('aws-cdk-lib');

const root = path.resolve(__dirname, '..');

function load(file, cache, cdkLib) {
  if (cache.has(file)) return cache.get(file).exports;
  const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const loaded = new Module(file, module);
  loaded.filename = file;
  loaded.paths = Module._nodeModulePaths(path.dirname(file));
  cache.set(file, loaded);
  loaded.require = (spec) => {
    if (spec === 'source-map-support/register') return {};
    if (spec === 'aws-cdk-lib') return cdkLib;
    const sibling = spec.startsWith('.') ? path.resolve(path.dirname(file), `${spec}.ts`) : null;
    if (sibling && fs.existsSync(sibling)) return load(sibling, cache, cdkLib);
    return Module.prototype.require.call(loaded, spec);
  };
  loaded._compile(source, file);
  return loaded.exports;
}

// The Payment stack refuses to synthesise without its Stripe ids, so the app is built with fixture ids by default.
const STRIPE_FIXTURE = { stripeProPriceId: 'price_fixture_pro', stripeTeamPriceId: 'price_fixture_team', stripePortalConfigurationId: 'bpc_fixture' };

// Constructs the app for one env and hands it to `read` before the temporary output directory is removed.
// `extraContext` stands for the --context flags of a cdk command; pass {} for a command that gives none.
function withApp(envName, read, extraContext = STRIPE_FIXTURE) {
  const context = { ...JSON.parse(fs.readFileSync(path.join(root, 'cdk.json'), 'utf8')).context, env: envName, 'aws:cdk:bundling-stacks': [], ...extraContext };
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-app-stacks-test-'));
  let app;
  class FixtureApp extends cdk.App {
    constructor(props) {
      super({ ...props, context, outdir });
      app = this;
    }
  }
  const cdkLib = new Proxy(cdk, { get: (target, key) => (key === 'App' ? FixtureApp : target[key]) });
  try {
    load(path.join(root, 'bin/jarvis.ts'), new Map(), cdkLib);
    return read(app);
  } finally {
    fs.rmSync(outdir, { recursive: true, force: true });
  }
}

exports.appStackIds = function appStackIds(envName, extraContext) {
  return withApp(envName, (app) => app.node.children.filter((child) => cdk.Stack.isStack(child)).map((stack) => stack.node.id), extraContext);
};

/** Every resource of one CloudFormation type the app of one env creates, across all its stacks: its properties, resolved. */
exports.resourcesOfType = function resourcesOfType(envName, type) {
  return withApp(envName, (app) => app.node.findAll()
    .filter((child) => child.cfnResourceType === type)
    .map((resource) => cdk.Stack.of(resource).resolve(resource._toCloudFormation()).Resources)
    .flatMap((resources) => Object.values(resources).map((resource) => resource.Properties)));
};

/** The name of every Lambda function the app of one env gives a name to, across all its stacks. */
exports.functionNames = function functionNames(envName) {
  return withApp(envName, (app) => app.node.findAll()
    .filter((child) => child.cfnResourceType === 'AWS::Lambda::Function' && typeof child.functionName === 'string')
    .map((fn) => fn.functionName));
};

/** Environment variable names of the /me function as bin/jarvis.ts wires it for one env. */
exports.meFunctionEnvironment = function meFunctionEnvironment(envName) {
  return withApp(envName, (app) => {
    const fn = app.node.findChild(`Jarvis-${envName}-Payment`).node.findChild('MeFn');
    return cdk.Stack.of(fn).resolve(fn.node.defaultChild.environment).variables;
  });
};

/** Environment variables of the AI proxy function as bin/jarvis.ts wires it for one env. */
exports.proxyFunctionEnvironment = function proxyFunctionEnvironment(envName) {
  return withApp(envName, (app) => {
    const fn = app.node.findChild(`Jarvis-${envName}-AiProxy`).node.findChild('AiProxyFn');
    return cdk.Stack.of(fn).resolve(fn.node.defaultChild.environment).variables;
  });
};

/** Where the top-up alarms of one env are emailed, as bin/jarvis.ts wires the Payment stack. */
exports.creditAlertEndpoints = function creditAlertEndpoints(envName) {
  return withApp(envName, (app) => app.node.findChild(`Jarvis-${envName}-Payment`).node.findChild('CreditAlertTopic').node.findAll()
    .filter((child) => child.cfnResourceType === 'AWS::SNS::Subscription')
    .map((subscription) => [subscription.protocol, subscription.endpoint]));
};
