import {
  confirmationResentSchema,
  createOrganizationInputSchema,
  dashboardMemberSchema,
  dashboardSchema,
  emailSchema,
  errorBodySchema,
  membershipSchema,
  ownerConfirmedSchema,
  signInStartedSchema,
  signInVerifiedSchema,
  type Dashboard,
  type DashboardMember,
  type Membership,
  type OwnerConfirmed,
  type SignInStarted,
  type SignInVerified,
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
  | 'forbidden'
  | 'not_found'
  | 'expired'
  | 'rate_limited'
  | 'rejected'
  | 'conflict'
  | 'invalid_response'
  | 'cancelled';
/** `code` is the server's machine-readable `error.code`, when the body carried one. */
export type CompanyResult<T> = { ok: true; value: T } | { ok: false; reason: CompanyFailure; code?: string };

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 64 * 1024;
const MAX_DASHBOARD_BYTES = 8 * 1024 * 1024;
const ERROR_MAX_BYTES = 4 * 1024;

function statusFailure(status: number): CompanyFailure {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 410) return 'expired';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'network';
  return 'rejected';
}

const parseWith =
  <T>(schema: { safeParse(j: unknown): { success: true; data: T } | { success: false } }) =>
  (j: unknown): T | null => {
    const r = schema.safeParse(j);
    return r.success ? r.data : null;
  };

const memberPath = (memberId: string) => {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(memberId)) throw new Error('invalid member id');
  return `/v1/organizations/owner/members/${memberId}`;
};

export class CompanyClient {
  constructor(
    readonly origin: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call<T>(
    path: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    body: unknown,
    bearer: string | null,
    parse: ((json: unknown) => T | null) | null,
    signal: AbortSignal,
    maxBytes = MAX_BYTES,
  ): Promise<CompanyResult<T>> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const combined = AbortSignal.any([signal, timeout]);
    const hasBody = method === 'POST' || method === 'PUT';
    const headers: Record<string, string> = { accept: 'application/json' };
    if (hasBody) headers['content-type'] = 'application/json';
    if (bearer) headers['authorization'] = `Bearer ${bearer}`;
    let res: Response;
    try {
      res = await this.fetchImpl(new URL(path, this.origin).toString(), {
        method,
        headers,
        ...(hasBody ? { body: JSON.stringify(body ?? {}) } : {}),
        signal: combined,
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
    } catch {
      if (signal.aborted) return { ok: false, reason: 'cancelled' };
      return { ok: false, reason: timeout.aborted ? 'timeout' : 'network' };
    }
    if (res.status === 204) {
      await res.body?.cancel().catch(() => undefined);
      // A 204 is only a success for calls that expect no body.
      return parse === null ? { ok: true, value: undefined as T } : { ok: false, reason: 'invalid_response' };
    }
    if (res.status !== 200 && res.status !== 201) {
      let code: string | undefined;
      try {
        const e = errorBodySchema.safeParse(await readLimitedJson(res, ERROR_MAX_BYTES, combined));
        if (e.success) code = e.data.error.code;
      } catch {
        /* no usable error body */
      }
      if (signal.aborted) return { ok: false, reason: 'cancelled' };
      return { ok: false, reason: statusFailure(res.status), ...(code ? { code } : {}) };
    }
    if (parse === null) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: true, value: undefined as T };
    }
    try {
      const value = parse(await readLimitedJson(res, maxBytes, combined));
      return value === null ? { ok: false, reason: 'invalid_response' } : { ok: true, value };
    } catch {
      if (signal.aborted) return { ok: false, reason: 'cancelled' };
      return { ok: false, reason: 'invalid_response' };
    }
  }

  createOrganization(input: CreateOrganizationInput, signal: AbortSignal): Promise<CompanyResult<OrganizationCreated>> {
    const valid = createOrganizationInputSchema.parse(input);
    const body = { name: valid.name, ownerEmail: valid.ownerEmail, inviteEmails: [...new Set(valid.inviteEmails)] };
    return this.call('/v1/organizations', 'POST', body, null, parseWith(organizationCreatedSchema), signal);
  }

  sendInvites(managementToken: string, emails: string[], signal: AbortSignal): Promise<CompanyResult<number>> {
    return this.call('/v1/organizations/invites', 'POST', { emails: [...new Set(emails)] }, managementToken, (j) => parseWith(invitesQueuedSchema)(j)?.invitesQueued ?? null, signal);
  }

  /** `inviteCode` must already be normalized (normalizeInviteCode). */
  join(inviteCode: string, signal: AbortSignal): Promise<CompanyResult<OrganizationJoined>> {
    return this.call('/v1/organizations/join', 'POST', { inviteCode }, null, parseWith(organizationJoinedSchema), signal);
  }

  /** `code` must already be normalized (normalizeOwnerCode). */
  confirmOwner(managementToken: string, code: string, signal: AbortSignal): Promise<CompanyResult<OwnerConfirmed>> {
    return this.call('/v1/organizations/owner/confirm', 'POST', { code }, managementToken, parseWith(ownerConfirmedSchema), signal);
  }

  resendConfirmation(managementToken: string, signal: AbortSignal): Promise<CompanyResult<'email_sent'>> {
    return this.call('/v1/organizations/owner/confirm/resend', 'POST', {}, managementToken, (j) => parseWith(confirmationResentSchema)(j)?.ownerConfirmation ?? null, signal);
  }

  startSignIn(email: string, signal: AbortSignal): Promise<CompanyResult<SignInStarted>> {
    const valid = emailSchema.parse(email);
    return this.call('/v1/organizations/owner/sign-in', 'POST', { email: valid }, null, parseWith(signInStartedSchema), signal);
  }

  verifySignIn(signInToken: string, code: string, signal: AbortSignal): Promise<CompanyResult<SignInVerified>> {
    return this.call('/v1/organizations/owner/sign-in/verify', 'POST', { code }, signInToken, parseWith(signInVerifiedSchema), signal);
  }

  signOut(managementToken: string, signal: AbortSignal): Promise<CompanyResult<void>> {
    return this.call('/v1/organizations/owner/sign-out', 'POST', {}, managementToken, null, signal);
  }

  getDashboard(managementToken: string, signal: AbortSignal): Promise<CompanyResult<Dashboard>> {
    return this.call('/v1/organizations/owner', 'GET', undefined, managementToken, parseWith(dashboardSchema), signal, MAX_DASHBOARD_BYTES);
  }

  resendInvite(managementToken: string, memberId: string, signal: AbortSignal): Promise<CompanyResult<DashboardMember>> {
    return this.call(`${memberPath(memberId)}/resend`, 'POST', {}, managementToken, parseWith(dashboardMemberSchema), signal);
  }

  removeMember(managementToken: string, memberId: string, signal: AbortSignal): Promise<CompanyResult<void>> {
    return this.call(memberPath(memberId), 'DELETE', undefined, managementToken, null, signal);
  }

  deleteOrganization(managementToken: string, signal: AbortSignal): Promise<CompanyResult<void>> {
    return this.call('/v1/organizations/owner', 'DELETE', undefined, managementToken, null, signal);
  }

  getMembership(accessToken: string, signal: AbortSignal): Promise<CompanyResult<Membership>> {
    return this.call('/v1/organizations/me', 'GET', undefined, accessToken, parseWith(membershipSchema), signal);
  }

  leave(accessToken: string, signal: AbortSignal): Promise<CompanyResult<void>> {
    return this.call('/v1/organizations/me', 'DELETE', undefined, accessToken, null, signal);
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
    return this.call('/v1/organizations/me/scan-summary', 'PUT', body, accessToken, (j) => parseWith(summaryResponseSchema)(j)?.disposition ?? null, signal);
  }
}
