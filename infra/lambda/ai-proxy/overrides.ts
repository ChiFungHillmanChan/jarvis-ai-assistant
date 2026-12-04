import { isDirect } from './config';

/**
 * Per-user model overrides: one row in the ai-config table, `{ config: OVERRIDES_KEY, users: { <sub>: { model, setAt } } }`,
 * written only by infra/scripts/model-override.ts. A user listed here is served by that model for every workload;
 * everyone else is untouched. Only direct-provider models (Anthropic, OpenAI) can be an override: that is the
 * founder-only test allowlist, and no user gets those models unless an admin sets a row for that user.
 */
export const OVERRIDES_KEY = 'model-overrides';

/** The override model of each listed user. Anything else in the row (unknown models, bad shapes) is ignored. */
export function parseOverrides(item: Record<string, unknown> | undefined): Map<string, string> {
  const out = new Map<string, string>();
  const users = item?.users;
  if (typeof users !== 'object' || users === null || Array.isArray(users)) return out;
  for (const [userId, entry] of Object.entries(users)) {
    const model = typeof entry === 'object' && entry !== null ? (entry as { model?: unknown }).model : undefined;
    if (typeof model === 'string' && isDirect(model)) out.set(userId, model);
  }
  return out;
}

/**
 * The overrides row, read at most once per `ttlMs` per container. A read that fails means no overrides (every user
 * on Bedrock, as without this feature) and is tried again on the next request.
 */
export function cachedOverrides(read: () => Promise<Record<string, unknown> | undefined>, clock: () => number, ttlMs = 30_000): (userId: string) => Promise<string | null> {
  let value: Map<string, string> | null = null;
  let readAt = 0;
  return async userId => {
    const t = clock();
    if (!value || t - readAt > ttlMs) {
      try {
        value = parseOverrides(await read());
        readAt = t;
      } catch {
        return null;
      }
    }
    return value.get(userId) ?? null;
  };
}
