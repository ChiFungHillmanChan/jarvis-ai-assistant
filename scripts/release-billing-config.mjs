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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const accounts = process.argv[2] === 'accounts';
  const missing = accounts ? validateAccountsReleaseConfig(process.env) : validateBillingReleaseConfig(process.env);
  if (missing.length) {
    console.error(`${accounts ? '帳戶版（JARVIS AI）' : '付款版'}建置設定缺失或無效：${missing.join(', ')}。請先完成設定；下載者不會有開發用 .env。`);
    process.exitCode = 1;
  }
}
