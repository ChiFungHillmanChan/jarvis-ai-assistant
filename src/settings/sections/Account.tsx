import AccountPanel from '../../components/AccountPanel';

/**
 * Settings > Account: sign-in, the plan, the Pro upgrade and "Manage
 * subscription". The website's pricing page sends people here to cancel
 * ("Settings → Account" / 「設定 → 帳戶」), so the section keeps that name.
 */
export default function Account() {
  return <div id="account"><AccountPanel /></div>;
}
