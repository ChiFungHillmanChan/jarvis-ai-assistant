import { pathToFileURL } from 'node:url';

const ACCOUNT_SETTINGS = ['JARVIS_PAYMENT_API', 'JARVIS_COGNITO_DOMAIN', 'JARVIS_COGNITO_CLIENT_ID'];

// The names among `names` whose value is missing or not usable. Names only:
// a value is never returned or printed.
function invalid(env, names) {
  return names.filter(name => {
    const raw = env[name];
    if (typeof raw !== 'string' || !raw.trim() || raw !== raw.trim() || /^(none|null|undefined)$/i.test(raw)) return true;
    if (name === 'JARVIS_COGNITO_CLIENT_ID') return !/^[a-zA-Z0-9]{1,128}$/.test(raw);
    // The desktop app appends paths to the original value, not URL's normalized form.
    if (/[?#\s\\]/.test(raw)) return true;
    if (name === 'JARVIS_COGNITO_DOMAIN' && raw.includes('://') && !raw.startsWith('https://')) return true;
    const value = name === 'JARVIS_COGNITO_DOMAIN' && !raw.includes('://') ? `https://${raw}` : raw;
    try {
      const url = new URL(value);
      return url.protocol !== 'https:' || !url.hostname.includes('.') || !!url.username || !!url.password
        || !!url.search || !!url.hash || (name === 'JARVIS_COGNITO_DOMAIN' && url.pathname !== '/');
    } catch {
      return true;
    }
  });
}

export function validateBillingReleaseConfig(env) {
  return invalid(env, ACCOUNT_SETTINGS);
}

// JARVIS_RELEASE_ACCOUNTS=1: account sign-in and JARVIS AI, with no paywall or
// checkout. It needs the three account settings and the JARVIS AI address;
// without the address the build would have sign-in and nothing to use it for.
export function validateAccountsReleaseConfig(env) {
  return invalid(env, [...ACCOUNT_SETTINGS, 'JARVIS_AI_PROXY_URL']);
}

// The production settings of an accounts build: the outputs of the Jarvis-prod
// stacks (infra/README.md, 「帳戶版所需的值」), which are what the released
// v1.0.2 carries. All four are public: each can be read in the shipped app.
// An accounts build reaches every installed copy through auto-update and
// ignores launch-time values, so a build with any other value (the dev .env
// holds the sandbox account API) leaves every user unable to sign in or to use
// JARVIS AI until the next release. Change these only in a reviewed commit,
// after a production stack has been replaced.
export const PRODUCTION_ACCOUNT_SETTINGS = Object.freeze({
  JARVIS_COGNITO_DOMAIN: 'https://jarvis-automation-prod.auth.ap-southeast-1.amazoncognito.com',
  JARVIS_COGNITO_CLIENT_ID: '2ia1akca4b1l1man6v2pt6f623',
  JARVIS_PAYMENT_API: 'https://gx4fhoppmc.execute-api.ap-southeast-1.amazonaws.com',
  JARVIS_AI_PROXY_URL: 'https://hozjowagkjiibt3lmnzqpsnq2e0sukjo.lambda-url.ap-southeast-1.on.aws',
});
// The model registry is a route of the account API (infra/lib/registry-stack.ts).
const PRODUCTION_REGISTRY_URL = `${PRODUCTION_ACCOUNT_SETTINGS.JARVIS_PAYMENT_API}/v1/registry`;

function hostOf(value) {
  try {
    return new URL(value).host || null;
  } catch {
    return null;
  }
}

// One row for each account and AI address an accounts build compiles in: the
// setting's name, the host it points at, and whether it is the production
// value. The client id has no host. JARVIS_REGISTRY_URL is optional, so it has
// a row only when it is set. Hosts only: a path, a query or an id is never
// returned or printed.
export function accountsProductionCheck(env) {
  const rows = Object.entries(PRODUCTION_ACCOUNT_SETTINGS).map(([name, production]) => {
    const raw = typeof env[name] === 'string' ? env[name] : '';
    if (name === 'JARVIS_COGNITO_CLIENT_ID') return { name, host: null, production: raw === production };
    // As the desktop app reads them: without trailing slashes, and a sign-in
    // domain given as a bare host is taken as https.
    const bare = raw.replace(/\/+$/, '');
    const value = name === 'JARVIS_COGNITO_DOMAIN' && !bare.includes('://') ? `https://${bare}` : bare;
    return { name, host: hostOf(value), production: value === production };
  });
  const registry = env.JARVIS_REGISTRY_URL;
  if (typeof registry === 'string' && registry.trim()) {
    rows.push({ name: 'JARVIS_REGISTRY_URL', host: hostOf(registry), production: registry === PRODUCTION_REGISTRY_URL });
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const accounts = process.argv[2] === 'accounts';
  const missing = accounts ? validateAccountsReleaseConfig(process.env) : validateBillingReleaseConfig(process.env);
  if (missing.length) {
    console.error(`${accounts ? '帳戶版（JARVIS AI）' : '付款版'}建置設定缺失或無效：${missing.join(', ')}。請先完成設定；下載者不會有開發用 .env。`);
    process.exitCode = 1;
  } else if (accounts) {
    const checked = accountsProductionCheck(process.env);
    console.log('正式環境核對（只顯示主機名稱）：');
    for (const { name, host, production } of checked) {
      const shown = host ?? (name === 'JARVIS_COGNITO_CLIENT_ID' ? '（識別碼，不顯示）' : '（不是網址）');
      console.log(`  ${name.padEnd(26)}${shown}  ${production ? '正式環境' : '不是正式環境'}`);
    }
    const wrong = checked.filter(row => !row.production).map(row => row.name);
    if (wrong.length) {
      console.error(`帳戶版（JARVIS AI）建置的以下設定不是正式環境的值：${wrong.join(', ')}。帳戶版會經自動更新送達所有現有用戶，因此不會建置。請在 .env 把這些設定改為 Jarvis-prod 的 stack 輸出（見 infra/README.md「帳戶版所需的值」）；JARVIS_REGISTRY_URL 只可在指令行設定。正式環境的值如有更改，請先以 commit 更新 scripts/release-billing-config.mjs 的 PRODUCTION_ACCOUNT_SETTINGS。`);
      process.exitCode = 1;
    }
  }
}
