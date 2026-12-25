// The custom CloudWatch namespaces and metric names of JARVIS, in one place because three stacks must agree on
// them: the AI proxy and Payment stacks create the metric filters and alarms, and the Observability stack, which
// is created before both and cannot reference their constructs, charts the same metrics by name.

export const AI_PROXY_NAMESPACE = 'Jarvis/AiProxy';
export const BILLING_NAMESPACE = 'Jarvis/Billing';

/** Counted from log lines by a metric filter. All are in Jarvis/AiProxy except ApiThrottled (Jarvis/Billing). */
export type LogMetric =
  | 'Served' | 'Denied' | 'DeniedByCode' | 'HandledErrors' | 'MeterFailed' | 'BilledMicros' | 'Fallback'
  | 'EdgeRejected' | 'ConfigInvalid' | 'TrialCreated' | 'TrialRefused' | 'MeFailed' | 'ApiThrottled';

/**
 * The CloudWatch name of a log metric in one env. A filter's dimensions can only come from fields of the log line
 * and the lines carry no env, so the env is in the metric name: Served-prod.
 */
export const logMetric = (name: LogMetric, envName: string): string => `${name}-${envName}`;

/** Written by the Lambda code itself as embedded metrics, with the dimension Env. */
export type AiProxyEmbeddedMetric = 'GlobalDailyCeilingReached' | 'GlobalDailyHalfReached' | 'GlobalDaily80Reached' | 'UserDailyHighSpend';
/** BillingFailure is also written with the dimensions Env and Function. */
export type BillingEmbeddedMetric = 'BillingFailure' | 'WebhookInvalidSignature';
