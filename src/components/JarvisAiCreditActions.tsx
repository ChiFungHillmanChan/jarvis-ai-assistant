import { useUiLocale } from '../i18n';
import { BROWSER_FAILED, useJarvisAiTopUp, useTestCreditRequest } from '../hooks/useJarvisAiCredit';
import { FIRST_RUN_PACK_HKD, accessView, firstRunActions } from '../lib/jarvis-ai-access';
import { topUpErrorLine, type JarvisAiCredit } from '../lib/jarvis-ai-service';
import { topUpStateLine } from '../settings/jarvis-credit-view';

/**
 * First-run setup, after JARVIS AI refused its test request (`code`): what
 * the account can do about it. No credit to use: request free test credit,
 * or top up HK$50. An amount owing: the amount, and the top-up only. A
 * suspended account, or any other refusal: nothing. The own-key list below
 * stays the third way. `onCredit` is told when a top-up has arrived, so the
 * option reads the account again.
 */
export default function JarvisAiCreditActions({ code, credit, disabled, onCredit }: { code: string | null; credit: JarvisAiCredit | null; disabled: boolean; onCredit: () => void }) {
  const { locale, t, text } = useUiLocale();
  const ask = useTestCreditRequest();
  const topUp = useJarvisAiTopUp(credit, onCredit);
  const actions = firstRunActions(code, credit, text);
  if (!actions) return null;
  const received = topUp.payment === 'confirmed';
  const request = actions.request && !received ? accessView(credit, ask.outcome, locale, t, 'first_run') : null;
  const state = received ? t('firstRunTopUpReceived') : topUpStateLine(topUp.payment, text);
  const failed = topUp.error === null ? '' : topUp.error === BROWSER_FAILED ? t('billingBrowserFailed') : topUpErrorLine(topUp.error, text);

  return <div className="choose-ai-jarvis-credit">
    {actions.owed && <p>{t('amountOwing', { amount: actions.owed })}</p>}
    <div className="setup-actions">
      {request?.button && <button type="button" disabled={disabled || ask.busy} onClick={() => void ask.ask()}>{ask.busy ? t('testCreditSending') : t('testCreditRequest')}</button>}
      {actions.topUp && <button type="button" disabled={disabled || topUp.busy || topUp.payment === 'waiting'} onClick={() => void topUp.start(FIRST_RUN_PACK_HKD, locale)}>{t('topUpPack', { amount: `HK$${FIRST_RUN_PACK_HKD}` })}</button>}
      {topUp.page && !received && <button type="button" disabled={disabled} onClick={() => void topUp.reopen()}>{t('reopenCheckout')}</button>}
      {topUp.payment === 'unconfirmed' && <button type="button" disabled={disabled} onClick={() => void topUp.check()}>{t('refresh')}</button>}
    </div>
    {request?.line && <p className={request.alert ? 'setup-error' : 'setup-notice'} role={request.alert ? 'alert' : 'status'}>{request.line}</p>}
    {state && <p className="setup-hint" role="status">{state}</p>}
    {failed && <p className="setup-error" role="alert">{failed}</p>}
  </div>;
}
