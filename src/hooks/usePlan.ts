import { useEffect, useState } from 'react';
import { accountStatus } from '../lib/commands';
import { onAccountChanged } from '../lib/account';
import { hasPro, planAccess, type PlanAccess } from '../lib/plan';
import type { AccountStatus } from '../lib/types';

/**
 * The account's plan for a screen that shows Pro features. Read once, then
 * kept current by every account change the app announces (sign-in, sign-out,
 * a checkout confirmed in Settings > Account), and read again when the
 * window comes back into focus, so a plan bought or cancelled in the browser
 * shows without a restart (the app's 60-second plan cache keeps this cheap).
 * Until the first answer it reads as open, so nothing flashes as locked.
 */
export function usePlan(): { status: AccountStatus | null; access: PlanAccess; isPro: boolean } {
  const [status, setStatus] = useState<AccountStatus | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => accountStatus().then(next => { if (live) setStatus(next); }, () => {});
    void read();
    const stop = onAccountChanged(next => { if (next) setStatus(next); else void read(); });
    const focused = () => { if (document.visibilityState !== 'hidden') void read(); };
    window.addEventListener('focus', focused);
    return () => { live = false; stop(); window.removeEventListener('focus', focused); };
  }, []);
  return { status, access: planAccess(status), isPro: hasPro(status) };
}
