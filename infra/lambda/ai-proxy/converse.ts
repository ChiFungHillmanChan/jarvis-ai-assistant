import { CATALOG, isDirect, multiplierOf, priceOf } from './config';
import type { AiConfig, CatalogEntry, Workload } from './config';
import type { Reserved } from './credit-store';
import { admit } from './credits';
import type { CreditState, Reservation, ReserveRequest, Split } from './credits';
import { autoTrialGrant, ensureTrial, noAccess, resolvePlan } from './entitlement';
import type { Grant, GrantItem } from './entitlement';
import { userHash } from './log';
import type { GlobalLevelMetric, RequestLog } from './log';
import { billedMicros, costMicros, estimateUsage, maxBilledMicros } from './pricing';
import type { Usage } from './pricing';
import { parseRequest } from './request';
import { relay } from './stream';
import type { ProxyEvent } from './stream';

export type ErrorCode =
  | 'unauthenticated' | 'bad_request' | 'not_entitled' | 'cap_reached' | 'trial_credit_used' | 'suspended'
  | 'duplicate_request' | 'rate_limited' | 'paused' | 'model_unavailable' | 'upstream_error'
  | 'settle_balance' | 'insufficient_credit';

export const ERROR_STATUS: Record<ErrorCode, number> = {
  unauthenticated: 401, bad_request: 400, not_entitled: 402, cap_reached: 402, trial_credit_used: 402, suspended: 403,
  duplicate_request: 409, rate_limited: 429, paused: 503, model_unavailable: 502, upstream_error: 502,
  settle_balance: 402, insufficient_credit: 402,
};

export const RATE_PER_MINUTE: Record<Workload, number> = { chat: 30, mail_analysis: 30, mail_sort: 150, voice: 30 };
export const MAX_IN_FLIGHT = 8;
/** An open stream that has written nothing for this long gets an SSE comment line, so clients and proxies do not time out on silence. */
export const KEEP_ALIVE_MS = 15_000;

export interface Sink {
  fail(status: number, body: Record<string, unknown>): void;
  start(): void;
  send(event: ProxyEvent): void;
  /**
   * Writes one SSE comment line, which clients ignore. It takes no argument, so it can carry no content and no
   * usage figure, and it is not an event. Returns false when the stream can no longer be written to.
   */
  keepAlive(): boolean;
  end(): void;
}

export interface Limits {
  hit(userId: string, workload: Workload, perMinute: number, now: Date): Promise<boolean>;
  acquire(userId: string, now: Date): Promise<boolean>;
  release(userId: string): Promise<void>;
  claim(userId: string, requestId: string, now: Date): Promise<boolean>;
  /** Returns the new daily total. */
  addDaily(userId: string, billedMicros: number, now: Date): Promise<number>;
  /** Billed total across all users for the Hong Kong day of `now`, 0 when nothing is counted yet. */
  globalDaily(now: Date): Promise<number>;
  /** Returns the new global daily total. */
  addGlobalDaily(billedMicros: number, now: Date): Promise<number>;
}

export interface UsageRecord {
  userId: string;
  requestId: string;
  ts: string;
  periodKey: string;
  workload: Workload;
  modelId: string;
  region: string;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  billedMicros: number;
  status: 'ok' | 'error';
  latencyMs: number;
  appVersion: string | null;
}

export interface BedrockInput {
  modelId: string;
  messages: unknown[];
  system?: { text: string }[];
  toolConfig?: Record<string, unknown>;
  inferenceConfig: { maxTokens: number };
}

/** Prepaid top-up credit. Every call reads or writes the credit table with strong consistency. */
export interface CreditDeps {
  /** The user's lots, holds, debt and open disputes. */
  load(userId: string): Promise<CreditState>;
  /** Holds credit for a request before the model is called; refused when the credit is not there. */
  reserve(userId: string, request: ReserveRequest, now: Date): Promise<Reserved>;
  /**
   * Settles the request's hold with its real cost and writes the usage row and the period counters in the same
   * transaction. Null when the hold no longer exists (an earlier attempt already settled it).
   */
  settle(record: UsageRecord, hkdPerUsdE4: number, now: Date): Promise<Split | null>;
  /** Gives back the hold of a request that was not billed. */
  release(userId: string, requestId: string, now: Date): Promise<void>;
  /**
   * Keeps the request's real usage with its hold when the settlement could not be written, so that the sweep
   * charges exactly this later. Counts, amounts and ids only.
   */
  keepCost(reservation: Reservation, record: UsageRecord): Promise<void>;
}

export interface Deps {
  now(): Date;
  loadUser(userId: string): Promise<{ meta: Record<string, unknown> | undefined; grants: Grant[] }>;
  loadConfig(): Promise<AiConfig>;
  /** Every grant of the user, read with strong consistency. Used only before writing an automatic trial. */
  loadGrants(userId: string): Promise<Grant[]>;
  /** Conditional write of the automatic trial; false when the row already exists. */
  createTrial(item: GrantItem): Promise<boolean>;
  /** Takes one of the Hong Kong day's automatic trials for the user; false when the day's limit is reached. */
  reserveTrial(userId: string, day: string, max: number): Promise<boolean>;
  /** True when the account (its Cognito username) may get an automatic trial: see waitlist.ts. Never throws. */
  trialEligible(username: string): Promise<boolean>;
  periodUsed(userId: string, periodKey: string): Promise<number>;
  /**
   * The user's model override (a direct-provider model id, founder-only test), or null for everyone not listed.
   * Never throws: a failed read is null, so the user is served exactly as without overrides.
   */
  loadOverride(userId: string): Promise<string | null>;
  limits: Limits;
  openStream(entry: CatalogEntry, input: BedrockInput): Promise<AsyncIterable<Record<string, any>>>;
  meter(record: UsageRecord): Promise<void>;
  credits: CreditDeps;
  log(entry: RequestLog): void;
  dailyAlarm(userHash: string): void;
  globalLevelAlarm(metric: GlobalLevelMetric): void;
  globalCeilingAlarm(): void;
}

/** Only the exception name is read, never its message: provider errors can echo prompt content. */
function codeForOpenError(error: unknown): ErrorCode {
  const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
  if (name === 'ThrottlingException' || name === 'ServiceQuotaExceededException') return 'rate_limited';
  if (name === 'AccessDeniedException' || name === 'ResourceNotFoundException' || name === 'ModelNotReadyException' || name === 'ServiceUnavailableException') return 'model_unavailable';
  return 'upstream_error';
}

/**
 * What the log keeps of a model that failed to open: the error's HTTP status when it carries one (the Anthropic and
 * OpenAI SDKs set `status`), else its name when that is a plain identifier. Never its message.
 */
function openFailure(error: unknown): string {
  const { status, name } = (typeof error === 'object' && error !== null ? error : {}) as { status?: unknown; name?: unknown };
  if (Number.isInteger(status)) return String(status);
  return typeof name === 'string' && /^\w{1,64}$/.test(name) ? name : 'unknown';
}

/**
 * `finishBy` is the time (epoch milliseconds, on the clock of deps.now()) at which the request must be finished. The
 * Lambda kills a request at its own limit without running any `finally`: no log line, no usage row, and the in-flight
 * slot is never given back. So at `finishBy` the request ends by itself: a model that has not opened is given up, and
 * an open stream is left unread and billed for what it produced.
 */
export async function converse(deps: Deps, caller: { userId: string; username: string; appVersion: string | null }, raw: string, sink: Sink, finishBy = Infinity): Promise<void> {
  const startedAt = deps.now().getTime();
  const entry: RequestLog = {
    userHash: userHash(caller.userId), workload: null, modelId: null, status: 'ok', code: null,
    inputTokens: 0, outputTokens: 0, billedMicros: 0, latencyMs: 0, meterFailed: false,
    requestId: null, appVersion: caller.appVersion,
  };
  let streaming = false;

  let pastDeadline = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  /** Resolves at `finishBy`, and never when no time was given. The timer is cleared in the last `finally` below. */
  const deadline = new Promise<void>(resolve => {
    if (finishBy === Infinity) return;
    deadlineTimer = setTimeout(() => { pastDeadline = true; resolve(); }, Math.max(0, finishBy - startedAt));
  });
  /** True when the deadline ended the request: the model was given up before it opened, or its stream was cut. */
  let timedOut = false;

  // While the stream is open and quiet (a held reply, slow reasoning, metering) a keep-alive goes out every
  // KEEP_ALIVE_MS. The timer runs only between start() and the last event (`done` or `error`); the `finally`
  // below stops it as well, whatever path the request took.
  let keepAliveTimer: ReturnType<typeof setTimeout> | undefined;
  let keepAliveOver = false;
  const stopKeepAlive = () => { keepAliveOver = true; clearTimeout(keepAliveTimer); };
  /** Starts the wait again; called when the stream opens and after every event written. */
  const quietFromNow = () => {
    clearTimeout(keepAliveTimer);
    if (keepAliveOver) return;
    keepAliveTimer = setTimeout(() => {
      let open = false;
      try { open = sink.keepAlive(); } catch { /* disconnected */ }
      // A stream that is gone gets no further attempts.
      if (open) quietFromNow(); else stopKeepAlive();
    }, KEEP_ALIVE_MS);
    // Never a reason for the Lambda to stay alive.
    keepAliveTimer.unref?.();
  };

  // The client may already be gone; a failing sink must never change what is metered.
  const start = () => { try { sink.start(); } catch { /* disconnected */ } quietFromNow(); };
  const send = (event: ProxyEvent) => {
    // `done` and `error` are the last thing written: nothing may follow them.
    if (event.type === 'done' || event.type === 'error') stopKeepAlive();
    try { sink.send(event); } catch { /* disconnected */ }
    quietFromNow();
  };
  const end = () => { try { sink.end(); } catch { /* disconnected */ } };
  const refuse = (code: ErrorCode, extra: Record<string, unknown> = {}, status: RequestLog['status'] = 'denied') => {
    entry.status = status;
    entry.code = code;
    sink.fail(ERROR_STATUS[code], { error: code, ...extra });
  };

  try {
    const request = parseRequest(raw);
    if (!request) return refuse('bad_request', {}, 'error');
    entry.workload = request.workload;
    entry.requestId = request.requestId;

    const [{ meta, grants: stored }, config, credit, override] = await Promise.all([
      deps.loadUser(caller.userId), deps.loadConfig(), deps.credits.load(caller.userId), deps.loadOverride(caller.userId).catch(() => null),
    ]);
    const now = deps.now();
    /** True when this request's automatic trial was refused because the day's limit is reached. */
    let trialDayFull = false;
    const grants = await ensureTrial(caller.userId, meta, stored, config, now, {
      reload: () => deps.loadGrants(caller.userId),
      reserve: (day, max) => deps.reserveTrial(caller.userId, day, max),
      create: deps.createTrial,
      eligible: () => deps.trialEligible(caller.username),
      dailyLimit: () => { trialDayFull = true; },
    });
    const plan = resolvePlan(meta, grants, config, now);
    const used = plan.periodKey ? await deps.periodUsed(caller.userId, plan.periodKey) : 0;
    // The monthly allowance pays first, then top-up credit. Credit is held for the most the request can cost.
    const route = config.models[request.workload];
    // A user with an override (founder-only test) tries that model first; if it cannot be opened, the workload's
    // own primary and fallback follow as usual. Only a direct model with a known price can be an override, so
    // nothing is ever billed at $0. Everyone without an override has exactly the primary and fallback, as before.
    const direct = override !== null && isDirect(override) && priceOf(config, override) !== null ? override : null;
    const servable = [...(direct === null ? [] : [direct]), route.primary, ...(route.fallback === null ? [] : [route.fallback])];
    const maxCost = Math.max(...servable.map(id => maxBilledMicros(request.requestChars, request.maxTokens, [priceOf(config, id)!], multiplierOf(config, id))));
    const admission = admit(plan, used, credit, maxCost, config.globalPause, now);
    if (!admission.ok) {
      const { code } = admission;
      if (code === 'cap_reached') return refuse(code, { capMicros: plan.capMicros, periodEndsAt: plan.periodEndsAt });
      if (code === 'settle_balance') return refuse(code, { debtMicros: credit.debtMicros });
      if (code === 'insufficient_credit') return refuse(code, { balanceMicros: admission.balanceMicros, requiredMicros: admission.requiredMicros });
      // A new account that would have been given its trial is held back only by the pause (ensureTrial writes none
      // while paused): it is told the service is paused, not that it has no access. Trials off, or any grant row, and
      // the answer is as before.
      if (code === 'not_entitled' && config.globalPause && grants.length === 0 && autoTrialGrant(caller.userId, config, now) !== null) return refuse('paused');
      // Where the server knows why there is no access, the app is told, and the log line says the same.
      const why = code === 'not_entitled' ? noAccess(plan, grants, trialDayFull) : null;
      if (why) {
        entry.detail = why.detail;
        return refuse(code, { detail: why.detail });
      }
      return refuse(code);
    }

    const { limits } = deps;
    // The Budgets kill switch acts on billing data that can lag a day; this ceiling is real time and fails closed.
    let globalTotal: number;
    try { globalTotal = await limits.globalDaily(now); } catch { return refuse('paused', {}, 'error'); }
    if (globalTotal >= config.globalDailyCapMicros) return refuse('paused');
    if (!(await limits.hit(caller.userId, request.workload, RATE_PER_MINUTE[request.workload], now))) return refuse('rate_limited');
    if (!(await limits.acquire(caller.userId, now))) return refuse('rate_limited');

    /** The hold on top-up credit, from the moment it is taken until it is settled or given back. */
    let held: Reservation | null = null;
    /** True once the model has been opened: from then on AWS may bill the request, so the hold is never simply given back. */
    let opened = false;
    try {
      if (!(await limits.claim(caller.userId, request.requestId, now))) return refuse('duplicate_request');

      if (admission.lotMicros > 0) {
        const reserved = await deps.credits.reserve(caller.userId, {
          requestId: request.requestId, periodKey: admission.periodKey, allowanceMicros: admission.allowanceMicros,
          lotMicros: admission.lotMicros, exact: admission.exact, workload: request.workload, modelId: servable[0],
          requestBytes: request.requestChars, maxTokens: request.maxTokens, appVersion: caller.appVersion,
        }, now);
        // The credit was there when the request was admitted and is not now: another request, a refund or a dispute took it.
        if (!reserved.ok) {
          if (reserved.code === 'insufficient_credit') return refuse(reserved.code, { balanceMicros: reserved.balanceMicros, requiredMicros: reserved.requiredMicros });
          return refuse(reserved.code);
        }
        held = reserved.reservation;
      }

      const input = (modelId: string): BedrockInput => ({
        modelId,
        messages: request.messages,
        ...(request.system ? { system: [{ text: request.system }] } : {}),
        ...(request.tools ? { toolConfig: request.tools } : {}),
        inferenceConfig: { maxTokens: request.maxTokens },
      });

      // Each model in turn until one opens; the error of the last one decides the refusal. Past the deadline no
      // model is tried, and one that has not answered by then is given up.
      let modelId = servable[0];
      let events: AsyncIterable<Record<string, any>> | null = null;
      let lastError: unknown;
      /** The first model that failed to open, kept for the log when a later one serves the request. */
      let firstFailure: { modelId: string; error: unknown } | null = null;
      for (const candidate of servable) {
        if (pastDeadline) { timedOut = true; break; }
        modelId = candidate;
        try {
          const stream = await Promise.race([deps.openStream(CATALOG[modelId], input(modelId)), deadline]);
          if (!stream) { timedOut = true; break; }
          events = stream;
          break;
        } catch (error) {
          lastError = error;
          firstFailure ??= { modelId, error };
        }
      }
      if (events === null) {
        if (timedOut) entry.detail = 'deadline';
        return refuse(timedOut ? 'upstream_error' : codeForOpenError(lastError), {}, 'error');
      }
      entry.modelId = modelId;
      // Without this the line of a request that fell back is an ordinary success: a dead provider key would show nowhere.
      if (firstFailure) {
        entry.fallbackFrom = firstFailure.modelId;
        entry.fallbackReason = openFailure(firstFailure.error);
      }
      const catalog = CATALOG[modelId];

      /**
       * The model's events until the deadline. Past it the stream is left unread and ends with a throw, which
       * relay() reports as a failed stream: what was streamed is billed and the client gets the error event.
       */
      const untilDeadline = async function* (stream: AsyncIterable<Record<string, any>>) {
        const iterator = stream[Symbol.asyncIterator]();
        let ended = false;
        try {
          for (;;) {
            const next = await Promise.race([iterator.next(), deadline]);
            if (!next) { timedOut = true; throw new Error('deadline'); }
            if (next.done) { ended = true; return; }
            yield next.value;
          }
        } finally {
          // Reading stopped before the stream ended (the deadline, or relay() met a failure): the stream is closed.
          // Not awaited, because a stalled stream may never answer.
          if (!ended) iterator.return?.().catch(() => {});
        }
      };

      opened = true;
      start();
      streaming = true;
      const summary = await relay(untilDeadline(events), { dsml: catalog.dsml, hasTools: request.tools !== null }, send);

      const tokens: Usage | null = summary.usage ?? (summary.streamedChars > 0 ? estimateUsage(request.requestChars, summary.streamedChars) : null);
      let billed = 0;
      // What the allowance paid; equal to `billed` unless top-up credit paid a part.
      let fromAllowance = 0;
      if (tokens) {
        const cost = costMicros(tokens, priceOf(config, modelId)!);
        billed = billedMicros(cost, multiplierOf(config, modelId));
        const record: UsageRecord = {
          userId: caller.userId, requestId: request.requestId, ts: now.toISOString(), periodKey: admission.periodKey,
          workload: request.workload, modelId, region: catalog.region,
          inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens, costMicros: cost, billedMicros: billed,
          status: summary.failed ? 'error' : 'ok', latencyMs: deps.now().getTime() - startedAt, appVersion: caller.appVersion,
        };
        fromAllowance = billed;
        if (held) {
          // One transaction debits the lots, frees the rest of the hold and writes the usage row and the counters.
          // If it cannot be written the hold stays, with the real cost kept on it, and the sweep settles it at that
          // cost later. Only when the cost cannot be kept either does the sweep charge an estimate.
          const reservation = held;
          const settle = async () => {
            const split = await deps.credits.settle(record, config.hkdPerUsdE4, deps.now());
            if (split) fromAllowance = split.allowanceMicros;
            else fromAllowance = Math.min(billed, reservation.allowanceMicros);
          };
          try {
            await settle();
          } catch {
            try {
              await settle();
            } catch {
              entry.meterFailed = true;
              const keep = () => deps.credits.keepCost(reservation, record);
              try { await keep(); } catch { try { await keep(); } catch { /* the sweep charges an estimate */ } }
            }
          }
          held = null;
        } else {
          try {
            await deps.meter(record);
          } catch {
            try { await deps.meter(record); } catch { entry.meterFailed = true; }
          }
        }
        // The alarms are best effort: a failing counter must not fail a request that was already served.
        const cap = config.globalDailyCapMicros;
        /** True when this request's charge took a day's total from below `level` to it or past it: once per day per level. */
        const crossed = (total: number, level: number) => total >= level && total - billed < level;
        try {
          // One user spending a quarter of what the whole service may spend in a day is worth a look, whatever the ceiling is.
          if (crossed(await limits.addDaily(caller.userId, billed, now), cap / 4)) deps.dailyAlarm(entry.userHash);
        } catch { /* best effort */ }
        try {
          const total = await limits.addGlobalDaily(billed, now);
          if (crossed(total, cap / 2)) deps.globalLevelAlarm('GlobalDailyHalfReached');
          if (crossed(total, cap * 4 / 5)) deps.globalLevelAlarm('GlobalDaily80Reached');
          if (crossed(total, cap)) deps.globalCeilingAlarm();
        } catch { /* best effort */ }
        entry.inputTokens = tokens.inputTokens;
        entry.outputTokens = tokens.outputTokens;
        entry.billedMicros = billed;
      } else {
        // The model reported no usage and produced nothing: nothing is billed, as before top-ups existed.
        opened = false;
      }

      if (summary.failed) {
        entry.status = 'error';
        entry.code = 'upstream_error';
        if (timedOut) entry.detail = 'deadline';
        send({ type: 'error', code: 'upstream_error' });
      } else {
        send({
          type: 'done', stopReason: summary.stopReason ?? 'end_turn', modelId,
          inputTokens: entry.inputTokens, outputTokens: entry.outputTokens, billedMicros: billed,
          period: { key: admission.periodKey, usedMicros: used + fromAllowance, capMicros: plan.capMicros },
        });
      }
      end();
    } finally {
      // Nothing was billed (the model could not be opened, or it produced nothing): the hold goes back in full.
      // A request that failed after the model was opened keeps its hold: the sweep charges an estimate and flags it.
      if (held && !opened) { try { await deps.credits.release(caller.userId, held.requestId, deps.now()); } catch { /* the sweep resolves it */ } }
      try { await limits.release(caller.userId); } catch { /* the slot expires on its own */ }
    }
  } catch {
    entry.status = 'error';
    entry.code = 'upstream_error';
    if (streaming) { send({ type: 'error', code: 'upstream_error' }); end(); }
    else sink.fail(ERROR_STATUS.upstream_error, { error: 'upstream_error' });
  } finally {
    stopKeepAlive();
    clearTimeout(deadlineTimer);
    entry.latencyMs = deps.now().getTime() - startedAt;
    deps.log(entry);
  }
}
