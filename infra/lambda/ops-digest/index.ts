import { CloudWatchLogsClient, GetQueryResultsCommand, StartQueryCommand, StopQueryCommand } from '@aws-sdk/client-cloudwatch-logs';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { digest, hkDayBefore } from './digest';
import type { Results } from './digest';
import { QUERIES } from './queries';
import type { QueryName } from './queries';

/**
 * The daily operations digest: once a day, just after Hong Kong midnight, it asks CloudWatch Logs Insights what
 * the day that has just ended looked like (queries.ts), writes that down as one plain-text email (digest.ts) and
 * publishes it to the topic in DIGEST_TOPIC_ARN.
 *
 * A query that fails, or is still running when the wait runs out, does not stop the digest: its lines read
 * "not available". A publish that fails does fail the invocation, so that a Lambda error alarm sees it.
 *
 * Logs carry counts only.
 */

/** The wait before every call to Logs Insights: StartQuery and GetQueryResults each allow five calls a second. */
export const PACE_MS = 250;
/** How long the started queries are polled before the ones still running are given up and stopped. */
export const WAIT_MS = 60_000;

const logs = new CloudWatchLogsClient({});
const sns = new SNSClient({});

const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms); });

/** An AWS error's name when it is a plain identifier, else "Error": never a message. */
const errorName = (error: unknown): string => {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' && /^[A-Za-z]{1,64}$/.test(name) ? name : 'Error';
};

export async function handler(event: { time?: unknown } | null): Promise<void> {
  const env = process.env;
  // EventBridge sends the scheduled time; a run by hand may name one to report an earlier day, or send none.
  const time = typeof event?.time === 'string' ? Date.parse(event.time) : NaN;
  const { day, start, end } = hkDayBefore(Number.isNaN(time) ? new Date() : new Date(time));
  const groups = { proxy: [env.PROXY_LOG_GROUP!], me: [env.ME_LOG_GROUP!], billing: env.BILLING_LOG_GROUPS!.split(',') };

  const results: Results = {};
  // Why queries failed, counted by error name or final status.
  const failedBy: Record<string, number> = {};
  const fail = (name: QueryName, reason: string): void => {
    results[name] = null;
    failedBy[reason] = (failedBy[reason] ?? 0) + 1;
  };

  let running: { name: QueryName; queryId: string }[] = [];
  for (const query of QUERIES) {
    await sleep(PACE_MS);
    try {
      const out = await logs.send(new StartQueryCommand({
        logGroupNames: query.groups.flatMap(group => groups[group]),
        queryString: query.query,
        // Epoch seconds, both inclusive: a line written in the very first instant of the next day can be
        // counted in two digests, and none is left out.
        startTime: start.getTime() / 1000,
        endTime: end.getTime() / 1000,
      }));
      running.push({ name: query.name, queryId: out.queryId! });
    } catch (error) {
      fail(query.name, errorName(error));
    }
  }

  const giveUpAt = Date.now() + WAIT_MS;
  while (running.length > 0 && Date.now() < giveUpAt) {
    const still: typeof running = [];
    for (const query of running) {
      await sleep(PACE_MS);
      try {
        const out = await logs.send(new GetQueryResultsCommand({ queryId: query.queryId }));
        // Rows are the answer only once the query is complete; while it runs they are a part of it.
        if (out.status === 'Complete') results[query.name] = (out.results ?? []).map(row => Object.fromEntries(row.map(f => [f.field, f.value])));
        else if (out.status === 'Scheduled' || out.status === 'Running') still.push(query);
        else fail(query.name, out.status ?? 'Unknown');
      } catch (error) {
        fail(query.name, errorName(error));
      }
    }
    running = still;
  }
  for (const query of running) {
    fail(query.name, 'NotFinished');
    try {
      await logs.send(new StopQueryCommand({ queryId: query.queryId }));
    } catch {
      // Left alone, the query ends at the service's own time limit.
    }
  }

  const cap = Number(env.DAILY_CAP_MICROS);
  const message = digest({ env: env.ENV_NAME!, day, results, dailyCapMicros: cap > 0 ? cap : undefined });
  console.log(JSON.stringify({ event: 'ops_digest', day, queries: QUERIES.length, failed: Object.values(failedBy).reduce((a, b) => a + b, 0), failedBy }));
  try {
    await sns.send(new PublishCommand({ TopicArn: env.DIGEST_TOPIC_ARN!, ...message }));
  } catch (error) {
    console.log(JSON.stringify({ event: 'ops_digest_publish_failed', error: errorName(error) }));
    // A fixed message: the runtime logs what is thrown, and the SDK's own message is not ours to log.
    throw new Error('ops digest not published');
  }
}
