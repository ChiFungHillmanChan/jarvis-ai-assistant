// The custom CloudWatch namespaces and metric names of JARVIS that an alarm watches.

export const AI_PROXY_NAMESPACE = 'Jarvis/AiProxy';
export const BILLING_NAMESPACE = 'Jarvis/Billing';

/** Counted from the AI proxy's log lines by a metric filter, in Jarvis/AiProxy. */
export type LogMetric = 'HandledErrors' | 'MeterFailed';

/**
 * The CloudWatch name of a log metric in one env. A filter's dimensions can only come from fields of the log line
 * and the lines carry no env, so the env is in the metric name: MeterFailed-prod.
 */
export const logMetric = (name: LogMetric, envName: string): string => `${name}-${envName}`;

/** Written by the billing functions themselves as embedded metrics, with the dimension Env. */
export type BillingEmbeddedMetric = 'BillingFailure' | 'WebhookInvalidSignature';
