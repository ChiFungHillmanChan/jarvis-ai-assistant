// Which features this Mac may use, as the app shows it. The decision is the
// backend's (src-tauri/src/plan.rs): it reads the tier from GET /me, keeps a
// paid plan for 72 hours offline, and refuses every Pro-only command with
// PRO_REQUIRED. This module only reads that answer for the screens.

import type { AccountStatus } from './types';

/** The error a Pro-only command returns for an account without Pro. */
export const PRO_REQUIRED = 'pro_required';

export function isProRequired(error: unknown): boolean {
  return String(error).includes(PRO_REQUIRED);
}

export type PlanAccess = 'open' | 'pro' | 'free';

/**
 * The backend's answer when it sent one; otherwise worked out the same way:
 * no accounts in this build holds nothing back, a clearly paid tier on a
 * signed-in account is Pro, anything else is free. A status not loaded yet
 * reads as open, so nothing is shown as locked before the answer arrives.
 */
export function planAccess(status: AccountStatus | null | undefined): PlanAccess {
  if (!status) return 'open';
  if (status.plan_access) return status.plan_access;
  if (!status.available) return 'open';
  return status.signed_in && (status.tier === 'pro' || status.tier === 'team') ? 'pro' : 'free';
}

export function hasPro(status: AccountStatus | null | undefined): boolean {
  return planAccess(status) !== 'free';
}

/**
 * What Settings > Account offers about Pro.
 * - hidden: no accounts in this build, nothing is sold.
 * - sign-in: signed out; sign in first, then upgrade.
 * - upgrade: signed in without Pro; the offer and checkout.
 * - manage: Pro or Team; "Manage subscription" opens the portal.
 */
export type ProOfferState = 'hidden' | 'sign-in' | 'upgrade' | 'manage';

export function proOfferState(status: AccountStatus | null | undefined): ProOfferState {
  if (!status || !status.available) return 'hidden';
  if (!status.signed_in) return 'sign-in';
  return status.tier === 'pro' || status.tier === 'team' ? 'manage' : 'upgrade';
}

type Text = (en: string, zh: string) => string;

/**
 * The Pro offer, worded as the website's pricing page words it (en and
 * zh-HK), so the app and the site never disagree on what Pro is.
 */
export function proOffer(text: Text) {
  return {
    name: 'JARVIS Pro',
    price: text('HK$148 a month', '每月 HK$148'),
    included: text('HK$50 of JARVIS AI usage included every month', '每月包含 HK$50 的 JARVIS AI 用量'),
    features: [
      text('Notion, GitHub and Obsidian integrations', 'Notion、GitHub 及 Obsidian 整合'),
      text('Automations: jobs that run on a schedule', '自動排程：按時間表執行的工作'),
      text('Additional Google mailboxes', '加入其他 Google 郵箱'),
    ],
    upgrade: text('Upgrade to Pro', '升級至 Pro'),
    manage: text('Manage subscription', '管理訂閱'),
    /** What a free account keeps of what Pro added. */
    kept: text(
      'Without Pro, what you already connected or created is kept, paused: nothing is deleted, and it resumes when you upgrade.',
      '沒有 Pro 時，已連接或建立的項目會保留並暫停，不會刪除；升級後即會恢復。',
    ),
  };
}

/** What an account without Pro has that is now paused (src-tauri/src/plan.rs `Paused`). */
export interface ProPaused { integrations: string[]; automations: number; mailboxes: number }

/** The preference that records the paused notice was dismissed. Not `account_`: those rows are the app's own. */
export const PRO_PAUSED_NOTICE_KEY = 'pro_paused_notice_dismissed';

/**
 * Whether to show the one-time notice after the update that introduced Pro:
 * only to an account without Pro (not a build without accounts) that has
 * something now paused, and only until it is dismissed.
 */
export function showPausedNotice(access: PlanAccess, paused: ProPaused | null, dismissed: boolean): boolean {
  if (access !== 'free' || dismissed || !paused) return false;
  return paused.integrations.length > 0 || paused.automations > 0 || paused.mailboxes > 0;
}

/** The notice's title and one line per paused kind, then what is kept. */
export function pausedNoticeText(paused: ProPaused, text: Text): { title: string; lines: string[]; kept: string } {
  const lines: string[] = [];
  if (paused.integrations.length) {
    const en = paused.integrations.join(paused.integrations.length === 2 ? ' and ' : ', ');
    const zh = paused.integrations.join('、');
    lines.push(text(`Your ${en} connection${paused.integrations.length > 1 ? 's are' : ' is'} paused.`, `你的 ${zh} 連接已暫停。`));
  }
  if (paused.automations > 0) {
    const n = paused.automations;
    lines.push(text(`${n} automation${n > 1 ? 's' : ''} you created ${n > 1 ? 'are' : 'is'} paused.`, `你建立的 ${n} 項自動排程已暫停。`));
  }
  if (paused.mailboxes > 0) {
    const n = paused.mailboxes;
    lines.push(text(`${n} additional Google mailbox${n > 1 ? 'es' : ''} ${n > 1 ? 'have' : 'has'} stopped syncing.`, `${n} 個其他 Google 郵箱已停止同步。`));
  }
  return {
    title: text('Some features are now part of JARVIS Pro', '部分功能現屬於 JARVIS Pro'),
    lines,
    kept: text(
      'Your data is kept: nothing was deleted, and it all resumes when you upgrade to Pro (HK$148 a month).',
      '你的資料會保留，沒有任何資料被刪除；升級至 Pro（每月 HK$148）後即會全部恢復。',
    ),
  };
}

/** The short line a locked place shows beside its "Upgrade to Pro" button. */
export function proNoticeLine(feature: 'integrations' | 'automations' | 'mailboxes', text: Text): string {
  switch (feature) {
    case 'integrations': return text('Notion, GitHub and Obsidian integrations are part of JARVIS Pro (HK$148 a month).', 'Notion、GitHub 及 Obsidian 整合屬於 JARVIS Pro（每月 HK$148）。');
    case 'automations': return text('Automations are part of JARVIS Pro (HK$148 a month). Mail and calendar sync and the daily briefing stay free.', '自動排程屬於 JARVIS Pro（每月 HK$148）。郵件與日曆同步及每日簡報仍然免費。');
    case 'mailboxes': return text('Additional Google mailboxes are part of JARVIS Pro (HK$148 a month). Free includes one Google account.', '加入其他 Google 郵箱屬於 JARVIS Pro（每月 HK$148）。免費版包含一個 Google 帳戶。');
  }
}
