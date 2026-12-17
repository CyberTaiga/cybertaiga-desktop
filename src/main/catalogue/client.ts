import {
  CATALOGUE_LIMITS,
  checkRequestSchema,
  checkResponseEnvelopeSchema,
  checkResultSchema,
  type CheckResult,
  type LookupItem,
} from '../../shared/contracts/catalogue';
import { readLimitedJson, ResponseTooLarge } from '../security/http';

/**
 * Public catalogue client. Credential-free by construction:
 * - its own fetch call site; no Authorization header, no cookies (Node fetch keeps no jar),
 *   credentials: 'omit', no referrer, redirects refused;
 * - no device, account, session or correlation identifiers;
 * - no logging of request or response bodies.
 * It shares no code path, header set or state with the company client.
 */

export type BatchFailure = 'network' | 'timeout' | 'rate_limited' | 'rejected' | 'server_error' | 'invalid_response' | 'cancelled';

export type BatchOutcome =
  | { ok: true; results: Map<string, CheckResult>; invalidKeys: Set<string>; missingKeys: Set<string> }
  | { ok: false; reason: BatchFailure; retryAfterMs?: number };

export interface CatalogueClientOptions {
  origin: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  actionBudgetMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

export function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('aborted', 'AbortError'));
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException('aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Retry-After: delta-seconds or HTTP-date. */
export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (!value) return undefined;
  if (/^\d{1,6}$/.test(value.trim())) return Number(value.trim()) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

export class CatalogueClient {
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly budgetMs: number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(opts: CatalogueClientOptions) {
    this.endpoint = new URL('/v1/catalogue/check', opts.origin).toString();
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? CATALOGUE_LIMITS.requestTimeoutMs;
    this.budgetMs = opts.actionBudgetMs ?? CATALOGUE_LIMITS.actionBudgetMs;
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
  }

  get url(): string {
    return this.endpoint;
  }

  /** Check all batches with at most `maxInFlight` concurrent requests. Outcomes are index-aligned. */
  async checkAll(batches: LookupItem[][], signal: AbortSignal, onBatchDone?: (done: number) => void): Promise<BatchOutcome[]> {
    const outcomes: BatchOutcome[] = new Array(batches.length);
    const deadline = this.now() + this.budgetMs;
    let next = 0;
    let done = 0;
    const worker = async () => {
      while (next < batches.length) {
        const i = next++;
        outcomes[i] = await this.checkBatch(batches[i]!, signal, deadline);
        onBatchDone?.(++done);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CATALOGUE_LIMITS.maxInFlight, batches.length) }, worker));
    return outcomes;
  }

  async checkBatch(items: LookupItem[], signal: AbortSignal, deadline = this.now() + this.budgetMs): Promise<BatchOutcome> {
    // Refuse to send anything that does not match the strict wire contract.
    const request = checkRequestSchema.safeParse({ items });
    if (!request.success) return { ok: false, reason: 'rejected' };
    const body = JSON.stringify(request.data);
    if (Buffer.byteLength(body) > CATALOGUE_LIMITS.maxRequestBytes) return { ok: false, reason: 'rejected' };
    const keys = new Set(items.map((i) => i.key));

    let retried = false;
    for (;;) {
      if (signal.aborted) return { ok: false, reason: 'cancelled' };
      const outcome = await this.attempt(body, keys, signal);
      if (outcome.ok || retried) return outcome;
      const remaining = deadline - this.now();
      let waitMs: number | null = null;
      if (outcome.reason === 'rate_limited') {
        // Honour Retry-After; if it falls outside this action's budget, give up and let the user retry later.
        const ra = outcome.retryAfterMs ?? 1000;
        if (ra <= remaining) waitMs = ra;
      } else if (outcome.reason === 'network' || outcome.reason === 'timeout' || outcome.reason === 'server_error') {
        const backoff = 500 + Math.floor(this.random() * 1000);
        if (backoff + this.timeoutMs <= remaining) waitMs = backoff;
      }
      // Validation errors (rejected, invalid_response) are never retried.
      if (waitMs === null) return outcome;
      try {
        await this.sleep(waitMs, signal);
      } catch {
        return { ok: false, reason: 'cancelled' };
      }
      retried = true;
    }
  }

  private async attempt(body: string, keys: Set<string>, signal: AbortSignal): Promise<BatchOutcome> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    let res: Response;
    try {
      res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body,
        signal: combined,
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
    } catch {
      if (signal.aborted) return { ok: false, reason: 'cancelled' };
      if (timeout.aborted) return { ok: false, reason: 'timeout' };
      return { ok: false, reason: 'network' };
    }
    if (res.status === 429) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, reason: 'rate_limited', retryAfterMs: parseRetryAfter(res.headers.get('retry-after'), this.now()) };
    }
    if (res.status >= 500) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, reason: 'server_error' };
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, reason: 'rejected' };
    }
    if (!(res.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, reason: 'invalid_response' };
    }
    let json: unknown;
    try {
      json = await readLimitedJson(res, CATALOGUE_LIMITS.maxResponseBytes, combined);
    } catch (e) {
      if (signal.aborted) return { ok: false, reason: 'cancelled' };
      if (timeout.aborted) return { ok: false, reason: 'timeout' };
      return { ok: false, reason: e instanceof ResponseTooLarge ? 'invalid_response' : 'invalid_response' };
    }
    return mapResults(json, keys);
  }
}

/**
 * Strict mapping of a response to request keys:
 * unsolicited keys ignored; duplicate or malformed rows invalidate that key only;
 * absent keys are reported missing (→ unassessed).
 */
export function mapResults(json: unknown, keys: Set<string>): BatchOutcome {
  const envelope = checkResponseEnvelopeSchema.safeParse(json);
  if (!envelope.success) return { ok: false, reason: 'invalid_response' };
  const results = new Map<string, CheckResult>();
  const invalidKeys = new Set<string>();
  const seen = new Set<string>();
  for (const row of envelope.data.results) {
    const key = (row as { key?: unknown } | null)?.key;
    if (typeof key !== 'string' || !keys.has(key)) continue; // unsolicited
    if (seen.has(key)) {
      invalidKeys.add(key);
      results.delete(key);
      continue;
    }
    seen.add(key);
    const parsed = checkResultSchema.safeParse(row);
    if (parsed.success) results.set(key, parsed.data);
    else invalidKeys.add(key);
  }
  for (const k of invalidKeys) results.delete(k);
  const missingKeys = new Set([...keys].filter((k) => !seen.has(k)));
  return { ok: true, results, invalidKeys, missingKeys };
}
