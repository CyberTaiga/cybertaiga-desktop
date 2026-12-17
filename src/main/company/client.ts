import {
  pairingCreatedSchema,
  pairingStatusSchema,
  scanSummarySchema,
  summaryResponseSchema,
  type PairingCreated,
  type PairingStatus,
  type ScanSummary,
  type SummaryDisposition,
} from '../../shared/contracts/company';
import { readLimitedJson } from '../security/http';

/**
 * Company channel HTTP client. Deliberately separate from the catalogue client:
 * its own origin, fetch call site, headers and schemas. It carries only the pairing
 * polling token or the summary-scoped bearer; never a device, host or user identifier,
 * never anything from the catalogue exchange. No cookies are stored (Node fetch has no
 * cookie jar) and bodies are never logged.
 */

export type CompanyFailure = 'network' | 'timeout' | 'unauthorized' | 'rejected' | 'conflict' | 'invalid_response' | 'cancelled';
export type CompanyResult<T> = { ok: true; value: T } | { ok: false; reason: CompanyFailure };

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 64 * 1024;

export class CompanyClient {
  constructor(
    readonly origin: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call<T>(
    path: string,
    method: 'POST' | 'PUT',
    body: unknown,
    bearer: string | null,
    parse: (json: unknown) => T | null,
    signal: AbortSignal,
  ): Promise<CompanyResult<T>> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const combined = AbortSignal.any([signal, timeout]);
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
    if (bearer) headers['authorization'] = `Bearer ${bearer}`;
    let res: Response;
    try {
      res = await this.fetchImpl(new URL(path, this.origin).toString(), {
        method,
        headers,
        body: JSON.stringify(body),
        signal: combined,
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
    } catch {
      if (signal.aborted) return { ok: false, reason: 'cancelled' };
      return { ok: false, reason: timeout.aborted ? 'timeout' : 'network' };
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, reason: 'unauthorized' };
    }
    if (res.status === 409) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, reason: 'conflict' };
    }
    if (res.status >= 500) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, reason: 'network' };
    }
    if (res.status !== 200 && res.status !== 201) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, reason: 'rejected' };
    }
    try {
      const value = parse(await readLimitedJson(res, MAX_BYTES, combined));
      return value === null ? { ok: false, reason: 'invalid_response' } : { ok: true, value };
    } catch {
      if (signal.aborted) return { ok: false, reason: 'cancelled' };
      return { ok: false, reason: 'invalid_response' };
    }
  }

  createPairing(signal: AbortSignal): Promise<CompanyResult<PairingCreated>> {
    return this.call('/v1/company/pairings', 'POST', {}, null, (j) => {
      const r = pairingCreatedSchema.safeParse(j);
      return r.success ? r.data : null;
    }, signal);
  }

  pairingStatus(pollingToken: string, signal: AbortSignal): Promise<CompanyResult<PairingStatus>> {
    return this.call('/v1/company/pairings/status', 'POST', {}, pollingToken, (j) => {
      const r = pairingStatusSchema.safeParse(j);
      return r.success ? r.data : null;
    }, signal);
  }

  putSummary(accessToken: string, summary: ScanSummary, signal: AbortSignal): Promise<CompanyResult<SummaryDisposition>> {
    const valid = scanSummarySchema.parse(summary);
    // Field-by-field copy: exactly the six contract fields.
    const body = {
      scannedAt: valid.scannedAt,
      assessedAt: valid.assessedAt,
      coverage: valid.coverage,
      appsChecked: valid.appsChecked,
      appsNeedingAction: valid.appsNeedingAction,
      appsUnassessed: valid.appsUnassessed,
    };
    return this.call('/v1/company/me/scan-summary', 'PUT', body, accessToken, (j) => {
      const r = summaryResponseSchema.safeParse(j);
      return r.success ? r.data.disposition : null;
    }, signal);
  }
}
