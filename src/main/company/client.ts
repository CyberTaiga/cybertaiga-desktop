import {
  createOrganizationInputSchema,
  invitesQueuedSchema,
  organizationCreatedSchema,
  organizationJoinedSchema,
  scanSummarySchema,
  summaryResponseSchema,
  type CreateOrganizationInput,
  type OrganizationCreated,
  type OrganizationJoined,
  type ScanSummary,
  type SummaryDisposition,
} from '../../shared/contracts/company';
import { readLimitedJson } from '../security/http';

/**
 * Organization channel HTTP client. Deliberately separate from the catalogue client:
 * its own origin, fetch call site, headers and schemas. It carries only the owner's
 * management token or the member's summary-scoped bearer; never a device, host or user
 * identifier beyond the emails the owner typed, never anything from the catalogue
 * exchange. No cookies are stored (Node fetch has no cookie jar) and bodies are never logged.
 */

export type CompanyFailure =
  | 'network'
  | 'timeout'
  | 'unauthorized'
  | 'not_found'
  | 'rate_limited'
  | 'rejected'
  | 'conflict'
  | 'invalid_response'
  | 'cancelled';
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
    const fail = async (reason: CompanyFailure): Promise<CompanyResult<T>> => {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, reason };
    };
    if (res.status === 401 || res.status === 403) return fail('unauthorized');
    if (res.status === 404) return fail('not_found');
    if (res.status === 409) return fail('conflict');
    if (res.status === 429) return fail('rate_limited');
    if (res.status >= 500) return fail('network');
    if (res.status !== 200 && res.status !== 201) return fail('rejected');
    try {
      const value = parse(await readLimitedJson(res, MAX_BYTES, combined));
      return value === null ? { ok: false, reason: 'invalid_response' } : { ok: true, value };
    } catch {
      if (signal.aborted) return { ok: false, reason: 'cancelled' };
      return { ok: false, reason: 'invalid_response' };
    }
  }

  createOrganization(input: CreateOrganizationInput, signal: AbortSignal): Promise<CompanyResult<OrganizationCreated>> {
    const valid = createOrganizationInputSchema.parse(input);
    const body = { name: valid.name, ownerEmail: valid.ownerEmail, inviteEmails: [...new Set(valid.inviteEmails)] };
    return this.call('/v1/organizations', 'POST', body, null, (j) => {
      const r = organizationCreatedSchema.safeParse(j);
      return r.success ? r.data : null;
    }, signal);
  }

  sendInvites(managementToken: string, emails: string[], signal: AbortSignal): Promise<CompanyResult<number>> {
    return this.call('/v1/organizations/invites', 'POST', { emails: [...new Set(emails)] }, managementToken, (j) => {
      const r = invitesQueuedSchema.safeParse(j);
      return r.success ? r.data.invitesQueued : null;
    }, signal);
  }

  /** `inviteCode` must already be normalized (normalizeInviteCode). */
  join(inviteCode: string, signal: AbortSignal): Promise<CompanyResult<OrganizationJoined>> {
    return this.call('/v1/organizations/join', 'POST', { inviteCode }, null, (j) => {
      const r = organizationJoinedSchema.safeParse(j);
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
    return this.call('/v1/organizations/me/scan-summary', 'PUT', body, accessToken, (j) => {
      const r = summaryResponseSchema.safeParse(j);
      return r.success ? r.data.disposition : null;
    }, signal);
  }
}
