/**
 * The CloudWatch Logs Insights queries behind the daily digest. Each reads the JSON log lines one group of
 * functions writes (Logs Insights finds the fields of a Lambda log line's JSON by itself) and ends in `stats`,
 * so a result holds counts, sums and grouping keys only: no query returns a log line.
 *
 * A key that a line leaves out (`detail`, `fallbackReason`) groups as an empty value. A query that matches no
 * line returns no row at all.
 */

// The AI proxy: {"event":"converse",...} once per request, {"event":"edge",...} for one that ends before it.
export const REQUESTS_BY_STATUS = 'filter event = "converse" | stats count(*) as n by status';
export const REFUSALS_BY_CODE = 'filter event = "converse" and status = "denied" | stats count(*) as n by code, detail | sort n desc';
export const USAGE_BY_WORKLOAD = 'filter event = "converse" | stats count(*) as requests, sum(billedMicros) as billed by workload | sort requests desc';
export const ACCOUNTS_SERVED = 'filter event = "converse" and status = "ok" | stats count_distinct(userHash) as n';
export const BILLED_TOTAL = 'filter event = "converse" | stats sum(billedMicros) as billed';
/** The only query that returns anything about one account: its userHash and its billed total. */
export const TOP_ACCOUNTS_BY_BILLED = 'filter event = "converse" and billedMicros > 0 | stats sum(billedMicros) as billed by userHash | sort billed desc | limit 5';
export const FALLBACKS = 'filter event = "converse" and ispresent(fallbackFrom) | stats count(*) as n by fallbackFrom, fallbackReason | sort n desc';
export const EDGE_REJECTIONS = 'filter event = "edge" | stats count(*) as n by code | sort n desc';
export const LATENCY_OK = 'filter event = "converse" and status = "ok" | stats pct(latencyMs, 50) as p50, pct(latencyMs, 95) as p95';

// Automatic trials: written by GET /me or by the proxy, whichever the account reaches first.
export const TRIALS_CREATED = 'filter event = "auto_trial_created" | stats count(*) as n';
export const TRIALS_REFUSED = 'filter event = "auto_trial_refused" | stats count(*) as n by reason | sort n desc';

// GET /me: {"event":"me",...} once per successful call, {"event":"me_failed",...} when it answers 5xx.
export const ACCOUNTS_SEEN = 'filter event = "me" | stats count_distinct(userHash) as n';
export const ME_FAILED = 'filter event = "me_failed" | stats count(*) as n by code | sort n desc';

// Checkout, top-up, portal and webhook: {"event":"billing_failed",...} for every answer that is not 2xx.
export const BILLING_FAILED = 'filter event = "billing_failed" | stats count(*) as n by fn, code | sort n desc';
export const WEBHOOK_INVALID_SIGNATURES = 'filter event = "webhook_invalid_signature" | stats count(*) as n';

/** Every query of one run: the name its rows are kept under, and which log groups it reads. */
export const QUERIES = [
  { name: 'requestsByStatus', groups: ['proxy'], query: REQUESTS_BY_STATUS },
  { name: 'refusalsByCode', groups: ['proxy'], query: REFUSALS_BY_CODE },
  { name: 'usageByWorkload', groups: ['proxy'], query: USAGE_BY_WORKLOAD },
  { name: 'accountsServed', groups: ['proxy'], query: ACCOUNTS_SERVED },
  { name: 'billedTotal', groups: ['proxy'], query: BILLED_TOTAL },
  { name: 'topAccountsByBilled', groups: ['proxy'], query: TOP_ACCOUNTS_BY_BILLED },
  { name: 'fallbacks', groups: ['proxy'], query: FALLBACKS },
  { name: 'edgeRejections', groups: ['proxy'], query: EDGE_REJECTIONS },
  { name: 'latencyOk', groups: ['proxy'], query: LATENCY_OK },
  { name: 'trialsCreated', groups: ['me', 'proxy'], query: TRIALS_CREATED },
  { name: 'trialsRefused', groups: ['me', 'proxy'], query: TRIALS_REFUSED },
  { name: 'accountsSeen', groups: ['me'], query: ACCOUNTS_SEEN },
  { name: 'meFailed', groups: ['me'], query: ME_FAILED },
  { name: 'billingFailed', groups: ['billing'], query: BILLING_FAILED },
  { name: 'webhookInvalidSignatures', groups: ['billing'], query: WEBHOOK_INVALID_SIGNATURES },
] as const;

export type QueryName = typeof QUERIES[number]['name'];
