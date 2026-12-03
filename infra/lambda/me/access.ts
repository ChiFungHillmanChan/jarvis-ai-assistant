const WINDOW_MS = 24 * 3_600_000;

/** Requests recorded before this instant may be recorded again. */
export const accessCutoff = (now: Date): string => new Date(now.getTime() - WINDOW_MS).toISOString();

/** Decide whether an access request is written now or the stored one stands (one per 24 h). */
export function accessRequest(row: Record<string, unknown> | undefined, now: Date): { write: boolean; requestedAt: string } {
  const stored = row?.aiAccessRequestedAt;
  if (typeof stored === 'string' && Date.parse(stored) >= Date.parse(accessCutoff(now))) {
    return { write: false, requestedAt: stored };
  }
  return { write: true, requestedAt: now.toISOString() };
}

/** The approval the founder runs for a request: a trial grant of US$5 billed usage for 30 days
 * (founder decision 2026-12-03: at most US$2.50 of AWS cost per approved user while AWS credit is the budget). */
export const approveCommand = (env: string, userId: string): string =>
  `node infra/scripts/grant.ts create ${userId} --type trial --usd 5 --days 30 --env ${env}`;

/**
 * The founder's email for a newly recorded access request: the env, the request time, the Cognito user id, the
 * account email (null when it could not be read) and the approve command. Nothing else about the user. When the
 * user already holds an in-date grant (they may have used it up and be asking for more), one line says so.
 */
export function accessAlert(env: string, requestedAt: string, userId: string, email: string | null, activeGrant: { type: string; validUntil: string } | null = null): { Subject: string; Message: string } {
  return {
    // SNS subjects are ASCII only.
    Subject: `JARVIS ${env}: JARVIS AI access request`,
    Message: [
      `環境：${env}`,
      `申請時間：${requestedAt}`,
      `Cognito user id：${userId}`,
      `電郵：${email ?? '（未能讀取）'}`,
      ...(activeGrant ? [`注意：此用戶已有有效額度（${activeGrant.type}，至 ${activeGrant.validUntil}），可能已用完；新批出的額度會取代它。`] : []),
      '',
      '批准（US$5 已收費用量、30 日），在 repo 根目錄執行：',
      approveCommand(env, userId),
    ].join('\n'),
  };
}
