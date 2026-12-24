import type { QueryName } from './queries';

/** One result row of a Logs Insights query: every value is a string, and a key the log lines left out is absent. */
export type Row = Record<string, string | undefined>;
/** The rows of each query by name. null, or no entry at all, means the query failed or never finished. */
export type Results = Partial<Record<QueryName, Row[] | null>>;

const HK_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

/**
 * The last Hong Kong day that had ended by `now`: its date, and the instants it began and ended. Hong Kong is
 * UTC+8 all year (no daylight saving), so the day is always the 24 hours from 16:00 UTC.
 */
export function hkDayBefore(now: Date): { day: string; start: Date; end: Date } {
  // The latest Hong Kong midnight that is not after `now`.
  const end = Math.floor((now.getTime() + HK_OFFSET_MS) / DAY_MS) * DAY_MS - HK_OFFSET_MS;
  const start = end - DAY_MS;
  return { day: new Date(start + HK_OFFSET_MS).toISOString().slice(0, 10), start: new Date(start), end: new Date(end) };
}

/** Whole micro-dollars as US$ with four decimals. */
export function usd(micros: number): string {
  const tenThousandths = Math.round(micros / 100);
  return `US$${Math.floor(tenThousandths / 10_000)}.${String(tenThousandths % 10_000).padStart(4, '0')}`;
}

const NA = 'not available';

/** A number in a result row. null when it is missing or is not a number: such a value is never read as zero. */
function num(value: string | undefined): number | null {
  const n = value === undefined || value.trim() === '' ? NaN : Number(value);
  return Number.isFinite(n) ? n : null;
}
const whole = (value: string | undefined): string => { const n = num(value); return n === null ? NA : String(Math.round(n)); };
const money = (value: string | undefined): string => { const n = num(value); return n === null ? NA : usd(n); };

/**
 * A grouping key from a log line, as it may be printed: the characters of a code, an error name or a model id,
 * 64 at most. Anything else (an "@", a space, a line break) becomes "?", so whatever a log line held, the email
 * cannot carry an address or a name, and a value cannot start a line of its own.
 */
const label = (value: string | undefined): string => (value ? value.slice(0, 64).replace(/[^A-Za-z0-9_.:/-]/g, '?') : '(none)');
/** An account is printed only as the 16-character hash the functions log (userHash in ai-proxy/log.ts). */
const account = (value: string | undefined): string => (value !== undefined && /^[0-9a-f]{16}$/.test(value) ? value : '(not a user hash)');

/** The one number of a query that has no groups. Such a query returns no row when no line matched: that is 0. */
function single(rows: Row[] | null | undefined, field: string): number | null {
  if (!rows) return null;
  return rows.length === 0 ? 0 : num(rows[0][field]);
}

/** A count below the headlines: left out when it is zero. */
function count(title: string, rows: Row[] | null | undefined): string[] {
  const n = single(rows, 'n');
  return n === 0 ? [] : [`${title}: ${n === null ? NA : Math.round(n)}`];
}

/** A grouped query as a titled list: left out when no line matched. */
function list(title: string, rows: Row[] | null | undefined, line: (row: Row) => string): string[] {
  if (!rows) return [`${title}: ${NA}`];
  return rows.length === 0 ? [] : [`${title}:`, ...rows.map(row => `  ${line(row)}`)];
}

function requests(rows: Row[] | null | undefined): string {
  if (!rows) return `Requests: ${NA}`;
  const of = (status: string): string => { const row = rows.find(r => r.status === status); return row ? whole(row.n) : '0'; };
  return `Requests: ${of('ok')} served, ${of('denied')} refused, ${of('error')} failed`;
}

function billed(rows: Row[] | null | undefined, dailyCapMicros: number | undefined): string {
  const micros = single(rows, 'billed');
  if (micros === null) return `Billed: ${NA}`;
  const share = dailyCapMicros ? ` (${(micros / dailyCapMicros * 100).toFixed(1)}% of the day's ${usd(dailyCapMicros)} ceiling)` : '';
  return `Billed: ${usd(micros)}${share}`;
}

function latency(rows: Row[] | null | undefined): string[] {
  if (!rows) return [`Served in: ${NA}`];
  const row = rows[0];
  if (!row || (row.p50 === undefined && row.p95 === undefined)) return [];
  const ms = (value: string | undefined): string => { const n = num(value); return n === null ? NA : `${Math.round(n)} ms`; };
  return [`Served in: ${ms(row.p50)} (p50), ${ms(row.p95)} (p95)`];
}

/** An area's lines under its title; nothing at all when the area has nothing to report. */
const block = (title: string, lines: string[]): string[] => (lines.length === 0 ? [] : ['', title, ...lines]);

/**
 * The founder's email about one Hong Kong day, from the rows of the queries in queries.ts. The headline numbers
 * come first and are always shown; below them an area, or a line of it, appears only when it has something to
 * report. A query that failed shows as "not available", never as a zero.
 *
 * It names no person: an account appears only as its userHash, and every other value is passed through label().
 */
export function digest(input: { env: string; day: string; results: Results; dailyCapMicros?: number }): { Subject: string; Message: string } {
  const { env, day, results: r } = input;
  const trials = single(r.trialsCreated, 'n');
  const seen = single(r.accountsSeen, 'n');
  return {
    // SNS subjects are ASCII only.
    Subject: `JARVIS ${env} daily digest ${day}`,
    Message: [
      `JARVIS ${env}, Hong Kong day ${day}`,
      '',
      `New trials: ${trials === null ? NA : Math.round(trials)}`,
      `Active accounts: ${seen === null ? NA : Math.round(seen)}`,
      requests(r.requestsByStatus),
      billed(r.billedTotal, input.dailyCapMicros),
      ...block('JARVIS AI', [
        ...count('Accounts served', r.accountsServed),
        ...latency(r.latencyOk),
        ...list('By workload (requests, billed)', r.usageByWorkload, row => `${label(row.workload)}: ${whole(row.requests)}, ${money(row.billed)}`),
        ...list('Highest billed accounts', r.topAccountsByBilled, row => `${account(row.userHash)}: ${money(row.billed)}`),
        ...list('Refused', r.refusalsByCode, row => `${label(row.code)}${row.detail ? ` (${label(row.detail)})` : ''}: ${whole(row.n)}`),
        ...list('Served by a fallback model', r.fallbacks, row => `${label(row.fallbackFrom)} failed (${label(row.fallbackReason)}): ${whole(row.n)}`),
        ...list('Rejected before the request ran', r.edgeRejections, row => `${label(row.code)}: ${whole(row.n)}`),
      ]),
      ...block('ACCOUNTS', [
        ...list('Trials refused', r.trialsRefused, row => `${label(row.reason)}: ${whole(row.n)}`),
        ...list('GET /me failed', r.meFailed, row => `${label(row.code)}: ${whole(row.n)}`),
      ]),
      ...block('BILLING', [
        ...list('Failed calls', r.billingFailed, row => `${label(row.fn)} (${label(row.code)}): ${whole(row.n)}`),
        ...count('Webhooks with an invalid signature', r.webhookInvalidSignatures),
      ]),
    ].join('\n'),
  };
}
