import aiConfig from '../../config/jarvis-ai.json';

export type Workload = 'chat' | 'mail_analysis' | 'mail_sort' | 'voice';
export const WORKLOADS: readonly Workload[] = ['chat', 'mail_analysis', 'mail_sort', 'voice'];

/** Who serves a model. Bedrock is the default; the others are called directly with JARVIS's own API keys. */
export type Provider = 'bedrock' | 'anthropic' | 'openai';

/**
 * A Bedrock entry has no `provider` and takes its price from the config row. A direct-provider entry (a founder-only
 * test, reached only through a per-user override) carries its own price, checked on `priceCheckedOn`, and may bill at
 * its own multiplier. It is never a workload's primary or fallback (parseConfig refuses that).
 */
export interface CatalogEntry {
  region: string;
  tools: boolean;
  dsml: boolean;
  provider?: Provider;
  price?: ModelPrice;
  multiplierBps?: number;
  priceCheckedOn?: string;
}
/** A higher price for the whole request once its input is above `aboveInputTokens` (the provider's long-context tier). */
export interface LongContextPrice { aboveInputTokens: number; inputMicrosPerMTok: number; outputMicrosPerMTok: number }
export interface ModelPrice { inputMicrosPerMTok: number; outputMicrosPerMTok: number; longContext?: LongContextPrice }

/** Money is integer micro-dollars (1_000_000 = US$1). */
export interface AiConfig {
  multiplierBps: number;
  includedMicros: number;
  defaultCapMicros: number;
  trialCreditMicros: number;
  /** Billed credit of the one automatic trial a signed-in user with no grant gets. 0 turns automatic trials off. */
  autoTrialCreditMicros: number;
  /** Days the automatic trial is valid for, from the moment it is created. */
  autoTrialDays: number;
  /** Most automatic trials created per Hong Kong day, across all users. 0 turns automatic trials off. */
  autoTrialMaxPerDay: number;
  globalPause: boolean;
  /**
   * True (shipped since 2026-12-04): an active Pro subscription gives `includedMicros` per Stripe period.
   * False: a Stripe subscription alone never gives JARVIS AI; only an admin grant does.
   */
  subscriptionAccess: boolean;
  /** Billed total across all users per Hong Kong day at which every request is paused, in real time. */
  globalDailyCapMicros: number;
  /**
   * Hong Kong dollars per US dollar, times 10,000 (78000 = HK$7.80), so no money sum ever uses a fraction.
   * A top-up lot keeps the rate it was bought at; this value applies to new lots and to how the allowance is shown.
   */
  hkdPerUsdE4: number;
  /** Top-up pack sizes in whole Hong Kong dollars. */
  topUpPacksHkd: number[];
  /** Calendar months after purchase at which top-up credit expires. */
  creditExpiryMonths: number;
  models: Record<Workload, { primary: string; fallback: string | null }>;
  prices: Record<string, ModelPrice>;
  pricesCheckedOn: string;
}

export const CATALOG: Record<string, CatalogEntry> = aiConfig.catalog as Record<string, CatalogEntry>;
export const DEFAULT_CONFIG: AiConfig = aiConfig.defaults;

export const providerOf = (modelId: string): Provider => CATALOG[modelId]?.provider ?? 'bedrock';
/** A catalog model served by Anthropic or OpenAI directly rather than by Bedrock. */
export const isDirect = (modelId: string): boolean => Object.hasOwn(CATALOG, modelId) && providerOf(modelId) !== 'bedrock';

/** The price a model is billed at: a direct model's own, a Bedrock model's from the config row. Null when unknown: never bill $0. */
export function priceOf(config: AiConfig, modelId: string): ModelPrice | null {
  if (isDirect(modelId)) return CATALOG[modelId].price ?? null;
  return Object.hasOwn(config.prices, modelId) ? config.prices[modelId] : null;
}

/** The model's own multiplier when its catalog entry sets one, else the config row's. */
export const multiplierOf = (config: AiConfig, modelId: string): number =>
  (Object.hasOwn(CATALOG, modelId) ? CATALOG[modelId].multiplierBps : undefined) ?? config.multiplierBps;
/**
 * The daily ceiling of each env when its config row does not state one, chosen so that the ceiling acts before
 * the env's Bedrock kill switch (infra/README.md). An env not listed takes DEFAULT_CONFIG.globalDailyCapMicros.
 */
export const GLOBAL_DAILY_CAP_BY_ENV: Record<string, number> = aiConfig.globalDailyCapMicrosByEnv;

export function defaultDailyCap(env: string | undefined): number {
  return env !== undefined && Object.hasOwn(GLOBAL_DAILY_CAP_BY_ENV, env) ? GLOBAL_DAILY_CAP_BY_ENV[env] : DEFAULT_CONFIG.globalDailyCapMicros;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const MAX_AUTO_TRIAL_DAYS = 366;
/** US$20 billed. More credit than this for every new account is never intended, so a larger value is a mistake. */
const MAX_AUTO_TRIAL_CREDIT_MICROS = 20_000_000;
/** The day's counter row holds one user id per trial, so the limit also bounds the size of that row. */
const MAX_AUTO_TRIALS_PER_DAY = 1000;
const wholeUpTo = (value: unknown, max: number): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= max;
/** HK$7.00 to HK$9.00: the peg band is 7.75 to 7.85, so a value outside this is a typing mistake (7.8 or 780 entered raw). */
const MIN_HKD_PER_USD_E4 = 70_000;
const MAX_HKD_PER_USD_E4 = 90_000;
const MAX_TOP_UP_PACKS = 10;
const MAX_TOP_UP_PACK_HKD = 10_000;
const MAX_CREDIT_EXPIRY_MONTHS = 60;

function parsePrice(value: unknown): ModelPrice | null {
  if (!isObject(value) || !positive(value.inputMicrosPerMTok) || !positive(value.outputMicrosPerMTok)) return null;
  return { inputMicrosPerMTok: value.inputMicrosPerMTok, outputMicrosPerMTok: value.outputMicrosPerMTok };
}

/** Returns a fresh config holding only the known fields, or null when any value is unsafe. `dailyCap` fills a missing ceiling. */
export function parseConfig(value: unknown, dailyCap = DEFAULT_CONFIG.globalDailyCapMicros): AiConfig | null {
  if (!isObject(value)) return null;
  const { multiplierBps, includedMicros, defaultCapMicros, trialCreditMicros, globalPause, pricesCheckedOn } = value;
  // A multiplier below 100% would sell below cost.
  if (!Number.isSafeInteger(multiplierBps) || (multiplierBps as number) < 10_000) return null;
  if (!positive(includedMicros) || !positive(defaultCapMicros) || !positive(trialCreditMicros)) return null;
  if (typeof globalPause !== 'boolean') return null;
  // A row written before this field existed keeps subscriptions off.
  const subscriptionAccess = value.subscriptionAccess === undefined ? false : value.subscriptionAccess;
  if (typeof subscriptionAccess !== 'boolean') return null;
  // A row written before this field existed gets the shipped ceiling, never no ceiling.
  const globalDailyCapMicros = value.globalDailyCapMicros === undefined ? dailyCap : value.globalDailyCapMicros;
  if (!positive(globalDailyCapMicros)) return null;
  // Automatic trials give credit away, so a stored row has them only when it states all three fields. A row that
  // lacks any of them (written before they existed, or with one left out) means off, never the shipped trial.
  const { autoTrialCreditMicros: credit = 0, autoTrialDays = DEFAULT_CONFIG.autoTrialDays, autoTrialMaxPerDay = 0 } = value;
  if (!wholeUpTo(credit, MAX_AUTO_TRIAL_CREDIT_MICROS) || !wholeUpTo(autoTrialMaxPerDay, MAX_AUTO_TRIALS_PER_DAY)) return null;
  if (!positive(autoTrialDays) || autoTrialDays > MAX_AUTO_TRIAL_DAYS) return null;
  const autoTrialCreditMicros = value.autoTrialDays === undefined || value.autoTrialMaxPerDay === undefined ? 0 : credit;
  // Commercial settings for top-ups. A row written before they existed takes the shipped values; a row that states
  // one wrongly is invalid as a whole, so a mistyped rate can never price a purchase.
  const { hkdPerUsdE4 = DEFAULT_CONFIG.hkdPerUsdE4, topUpPacksHkd = DEFAULT_CONFIG.topUpPacksHkd, creditExpiryMonths = DEFAULT_CONFIG.creditExpiryMonths } = value;
  if (!Number.isSafeInteger(hkdPerUsdE4) || (hkdPerUsdE4 as number) < MIN_HKD_PER_USD_E4 || (hkdPerUsdE4 as number) > MAX_HKD_PER_USD_E4) return null;
  if (!Array.isArray(topUpPacksHkd) || topUpPacksHkd.length === 0 || topUpPacksHkd.length > MAX_TOP_UP_PACKS) return null;
  if (!topUpPacksHkd.every(pack => positive(pack) && pack <= MAX_TOP_UP_PACK_HKD) || new Set(topUpPacksHkd).size !== topUpPacksHkd.length) return null;
  if (!positive(creditExpiryMonths) || creditExpiryMonths > MAX_CREDIT_EXPIRY_MONTHS) return null;
  if (typeof pricesCheckedOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(pricesCheckedOn)) return null;

  if (!isObject(value.models) || !isObject(value.prices)) return null;
  const prices: Record<string, ModelPrice> = {};
  for (const [id, raw] of Object.entries(value.prices)) {
    const price = parsePrice(raw);
    if (!price) return null;
    // Own keys only: '__proto__' and 'constructor' are dropped. A direct model is priced by its catalog entry only.
    if (Object.hasOwn(CATALOG, id) && !isDirect(id)) prices[id] = price;
  }
  // Direct providers are a per-user test: a config row can never route a workload, for everyone, to one of them.
  const bedrock = (id: unknown): id is string => typeof id === 'string' && Object.hasOwn(CATALOG, id) && !isDirect(id);

  const models = {} as AiConfig['models'];
  for (const workload of WORKLOADS) {
    const entry = value.models[workload];
    if (!isObject(entry)) return null;
    const { primary, fallback } = entry;
    if (!bedrock(primary)) return null;
    if (fallback !== null && (!bedrock(fallback) || fallback === primary)) return null;
    if (!Object.hasOwn(prices, primary) || (fallback !== null && !Object.hasOwn(prices, fallback))) return null;
    models[workload] = { primary, fallback };
  }

  return {
    multiplierBps: multiplierBps as number,
    includedMicros,
    defaultCapMicros,
    trialCreditMicros,
    autoTrialCreditMicros,
    autoTrialDays,
    autoTrialMaxPerDay,
    globalPause,
    subscriptionAccess,
    globalDailyCapMicros,
    hkdPerUsdE4: hkdPerUsdE4 as number,
    topUpPacksHkd: [...topUpPacksHkd] as number[],
    creditExpiryMonths,
    models,
    prices,
    pricesCheckedOn,
  };
}

/**
 * A missing row means the shipped defaults, automatic trials included. A stored row is taken as written: trials
 * are on only if it says so. A row that does not validate pauses JARVIS AI rather than guessing. With `env`, the
 * daily ceiling that a missing row (or a row without one) falls back to is that env's (GLOBAL_DAILY_CAP_BY_ENV).
 */
export function effectiveConfig(item: Record<string, unknown> | undefined, env?: string): { config: AiConfig; invalid: boolean } {
  const dailyCap = defaultDailyCap(env);
  if (!item) return { config: dailyCap === DEFAULT_CONFIG.globalDailyCapMicros ? DEFAULT_CONFIG : { ...DEFAULT_CONFIG, globalDailyCapMicros: dailyCap }, invalid: false };
  let parsed: AiConfig | null = null;
  if (typeof item.body === 'string') {
    try { parsed = parseConfig(JSON.parse(item.body), dailyCap); } catch { parsed = null; }
  }
  return parsed
    ? { config: parsed, invalid: false }
    : { config: { ...DEFAULT_CONFIG, globalDailyCapMicros: dailyCap, globalPause: true }, invalid: true };
}
