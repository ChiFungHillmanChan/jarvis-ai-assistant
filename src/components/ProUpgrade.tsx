import type { ReactNode } from 'react';
import { useUiLocale } from '../i18n';
import { proNoticeLine, proOffer } from '../lib/plan';
import { useSettingsDialog } from '../settings/SettingsContext';

/**
 * The Pro offer as Settings > Account shows it: name, price, what is
 * included and the Pro features, in the website's own words. `children` is
 * the action under it (sign in first, or the upgrade button).
 */
export function ProOfferCard({ children }: { children?: ReactNode }) {
  const { text } = useUiLocale();
  const offer = proOffer(text);
  return (
    <section className="pro-offer" aria-label={offer.name} style={styles.card}>
      <h3 style={styles.title}>{offer.name}</h3>
      <p style={styles.price}>{offer.price}</p>
      <ul style={styles.list}>
        <li>{offer.included}</li>
        {offer.features.map(feature => <li key={feature}>{feature}</li>)}
      </ul>
      <p className="ui-hint" style={styles.kept}>{offer.kept}</p>
      {children}
    </section>
  );
}

/**
 * What a Pro-only place shows to an account without Pro: one line saying
 * what needs Pro, an optional line about what is kept, and "Upgrade to Pro",
 * which opens Settings > Account where the offer and checkout are.
 */
export function ProNotice({ feature, paused }: { feature: 'integrations' | 'automations' | 'mailboxes'; paused?: boolean }) {
  const { text } = useUiLocale();
  const { openSettings } = useSettingsDialog();
  const offer = proOffer(text);
  return (
    <div className="pro-notice" role="note" style={styles.notice}>
      <span style={styles.chip}>Pro</span>
      <span>{proNoticeLine(feature, text)}{paused ? ` ${offer.kept}` : ''}</span>
      <button type="button" className="ui-button ui-button-secondary" style={styles.button} onClick={() => openSettings('account')}>{offer.upgrade}</button>
    </div>
  );
}

/** The small "Pro" mark beside a row that needs Pro. */
export function ProChip() {
  return <span className="pro-chip" style={styles.chip}>Pro</span>;
}

const styles: Record<string, React.CSSProperties> = {
  card: { border: '1px solid var(--border-primary)', borderRadius: 8, padding: '14px 16px', margin: '12px 0', maxWidth: '72ch' },
  title: { margin: 0, fontSize: 15 },
  price: { margin: '4px 0 8px', fontSize: 14, color: 'var(--text-primary)' },
  list: { margin: '0 0 8px', paddingLeft: 18, fontSize: 13, lineHeight: 1.7, color: 'var(--text-secondary)' },
  kept: { margin: '0 0 10px', lineHeight: 1.6 },
  notice: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 13, lineHeight: 1.6, color: 'var(--text-secondary)', margin: '8px 0' },
  chip: { fontSize: 11, fontWeight: 600, border: '1px solid var(--accent, rgba(0,180,255,0.6))', color: 'var(--accent, rgb(0,180,255))', borderRadius: 4, padding: '0 5px', lineHeight: '16px', flex: '0 0 auto' },
  button: { background: 'var(--surface-solid)', border: '1px solid var(--border-primary)', borderRadius: 6, padding: '6px 10px', color: 'var(--text-primary)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, whiteSpace: 'nowrap' },
};
