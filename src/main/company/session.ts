import { normalizeInviteCode, type CreateOrganizationInput, type ScanSummary } from '../../shared/contracts/company';
import type { CompanyView, OrgError } from '../../shared/contracts/ipc';
import type { CompanyClient, CompanyFailure } from './client';

/**
 * Optional organization channel. Both credentials (the owner's invite-only management
 * token and the member's summary-only token) live in memory for the life of the process;
 * closing the app ends them (desktop spec §8). Nothing here can start a scan; joining
 * only changes connection state.
 */
export class CompanySession {
  private owner: {
    state: CompanyView['owner']['state'];
    organizationName?: string;
    ownerEmail?: string;
    invited: string[];
    token: { value: string; expiresAt: number } | null;
    error?: OrgError;
  } = { state: 'idle', invited: [], token: null };

  private member: {
    state: CompanyView['member']['state'];
    organizationName?: string;
    token: { value: string; expiresAt: number } | null;
    error?: OrgError;
    lastShare?: CompanyView['member']['lastShare'];
  } = { state: 'none', token: null };

  private abort = new AbortController();
  private sharing = false;

  constructor(
    private readonly client: CompanyClient | null,
    private readonly onChange: () => void,
    private readonly now: () => number = Date.now,
  ) {}

  view(): CompanyView {
    if (this.member.state === 'joined' && this.member.token && this.member.token.expiresAt <= this.now()) {
      this.endMembership('expired', false);
    }
    const o = this.owner;
    const m = this.member;
    return {
      configured: this.client !== null,
      owner: {
        state: o.state,
        ...(o.organizationName ? { organizationName: o.organizationName } : {}),
        ...(o.ownerEmail ? { ownerEmail: o.ownerEmail } : {}),
        invited: [...o.invited],
        canInvite: o.token !== null && o.token.expiresAt > this.now(),
        ...(o.error ? { error: o.error } : {}),
      },
      member: {
        state: m.state,
        ...(m.organizationName ? { organizationName: m.organizationName } : {}),
        ...(m.error ? { error: m.error } : {}),
        ...(m.lastShare ? { lastShare: m.lastShare } : {}),
      },
    };
  }

  /** Owner: create the organization. The server emails the owner, then the invites. */
  async createOrganization(input: CreateOrganizationInput): Promise<boolean> {
    if (!this.client || this.owner.state === 'creating' || this.owner.state === 'inviting') return false;
    const signal = this.abort.signal;
    this.owner = { state: 'creating', invited: [], token: null };
    this.onChange();
    const r = await this.client.createOrganization(input, signal);
    if (signal.aborted) return false;
    if (!r.ok) {
      this.owner = { state: 'idle', invited: [], token: null, error: ownerError(r.reason) };
      this.onChange();
      return false;
    }
    this.owner = {
      state: 'created',
      organizationName: r.value.organizationName,
      ownerEmail: input.ownerEmail,
      invited: [...new Set(input.inviteEmails)],
      token: { value: r.value.managementToken, expiresAt: Date.parse(r.value.managementExpiresAt) },
    };
    this.onChange();
    return true;
  }

  /** Owner: invite more people while the owner credential from this session is valid. */
  async invite(emails: string[]): Promise<boolean> {
    const token = this.owner.token;
    if (!this.client || this.owner.state !== 'created' || !token) return false;
    if (token.expiresAt <= this.now()) {
      this.owner.token = null;
      this.owner.error = 'expired';
      this.onChange();
      return false;
    }
    const signal = this.abort.signal;
    this.owner.state = 'inviting';
    this.owner.error = undefined;
    this.onChange();
    const r = await this.client.sendInvites(token.value, emails, signal);
    if (signal.aborted) return false;
    this.owner.state = 'created';
    if (r.ok) {
      this.owner.invited = [...new Set([...this.owner.invited, ...emails])];
    } else {
      if (r.reason === 'unauthorized') this.owner.token = null;
      this.owner.error = r.reason === 'unauthorized' ? 'expired' : ownerError(r.reason);
    }
    this.onChange();
    return r.ok;
  }

  /** Owner: leave the setup summary. Forgets the owner credential. */
  endSetup(): void {
    this.owner = { state: 'idle', invited: [], token: null };
    this.onChange();
  }

  /** Member: exchange an emailed invite code for a summary-only credential. */
  async join(rawCode: string): Promise<boolean> {
    if (!this.client || this.member.state === 'joining') return false;
    const code = normalizeInviteCode(rawCode);
    if (!code) {
      this.member = { state: 'none', token: null, error: 'invalid_code' };
      this.onChange();
      return false;
    }
    const signal = this.abort.signal;
    this.member = { state: 'joining', token: null };
    this.onChange();
    const r = await this.client.join(code, signal);
    if (signal.aborted) return false;
    if (!r.ok) {
      const error: OrgError =
        r.reason === 'not_found' || r.reason === 'unauthorized' || r.reason === 'rejected' ? 'invalid_code' : ownerError(r.reason);
      this.member = { state: 'none', token: null, error };
      this.onChange();
      return false;
    }
    this.member = {
      state: 'joined',
      organizationName: r.value.organizationName,
      token: { value: r.value.accessToken, expiresAt: Date.parse(r.value.expiresAt) },
    };
    this.onChange();
    return true;
  }

  /** Member: forget the credential on this computer. Nothing is sent. */
  leave(): void {
    this.member = { state: 'none', token: null };
    this.onChange();
  }

  /** Called only after the employee previewed the summary and chose "Share with my organization". */
  async share(summary: ScanSummary): Promise<boolean> {
    const token = this.member.token;
    if (!this.client || this.member.state !== 'joined' || !token || this.sharing) return false;
    if (token.expiresAt <= this.now()) {
      this.endMembership('expired');
      return false;
    }
    this.sharing = true;
    const signal = this.abort.signal;
    try {
      let r = await this.client.putSummary(token.value, summary, signal);
      // PUT is idempotent: one retry for a transient failure is safe.
      if (!r.ok && (r.reason === 'network' || r.reason === 'timeout') && !signal.aborted) {
        r = await this.client.putSummary(token.value, summary, signal);
      }
      if (signal.aborted) return false;
      if (r.ok) {
        this.member.lastShare = { disposition: r.value, at: new Date(this.now()).toISOString() };
        this.onChange();
        return true;
      }
      if (r.reason === 'unauthorized') this.endMembership('revoked');
      else {
        this.member.lastShare = { failed: true, at: new Date(this.now()).toISOString() };
        this.onChange();
      }
      return false;
    } finally {
      this.sharing = false;
    }
  }

  /** App closing: cancel outstanding requests and drop both credentials. */
  shutdown(): void {
    this.abort.abort();
    this.abort = new AbortController();
    this.owner = { state: 'idle', invited: [], token: null };
    this.member = { state: 'none', token: null };
  }

  private endMembership(error: OrgError, notify = true): void {
    this.member = { state: 'none', token: null, error };
    if (notify) this.onChange();
  }
}

function ownerError(reason: CompanyFailure): OrgError {
  switch (reason) {
    case 'rate_limited':
      return 'rate_limited';
    case 'invalid_response':
      return 'invalid_response';
    case 'rejected':
    case 'conflict':
    case 'not_found':
    case 'unauthorized':
      return 'rejected';
    default:
      return 'network';
  }
}
