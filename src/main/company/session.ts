import { normalizeInviteCode, normalizeOwnerCode, type CreateOrganizationInput, type Dashboard, type DashboardMember, type ScanSummary } from '../../shared/contracts/company';
import type { CompanyView, DashboardMemberView, OrgError, OwnerState } from '../../shared/contracts/ipc';
import type { CompanyClient, CompanyFailure, CompanyResult } from './client';
import { MemoryVault, type CredentialVault } from './vault';

type Token = { value: string; expiresAt: number };

interface OwnerModel {
  state: OwnerState;
  organizationName?: string;
  ownerEmail?: string;
  signInEmail?: string;
  confirmed: boolean;
  token: Token | null;
  signInToken: Token | null;
  busy: boolean;
  dashboard?: { members: DashboardMemberView[]; memberLimit: number; refreshedAt: string };
  notice?: CompanyView['owner']['notice'];
  error?: OrgError;
}

interface MemberModel {
  state: CompanyView['member']['state'];
  organizationName?: string;
  email?: string;
  token: Token | null;
  error?: OrgError;
  lastShare?: CompanyView['member']['lastShare'];
}

const idleOwner = (error?: OrgError): OwnerModel => ({ state: 'idle', confirmed: false, token: null, signInToken: null, busy: false, ...(error ? { error } : {}) });
const noMember = (error?: OrgError): MemberModel => ({ state: 'none', token: null, ...(error ? { error } : {}) });

/**
 * Optional organization channel (desktop spec §8). The owner's management token and the
 * member's summary-only token are kept in the OS credential store (CredentialVault) so
 * they survive a restart; any 401 discards them. Nothing here can start a scan.
 */
export class CompanySession {
  private owner: OwnerModel = idleOwner();
  private member: MemberModel = noMember();
  private abort = new AbortController();
  private sharing = false;

  constructor(
    private readonly client: CompanyClient | null,
    private readonly onChange: () => void,
    private readonly now: () => number = Date.now,
    private readonly vault: CredentialVault = new MemoryVault(),
  ) {}

  /** Launch: restore stored credentials, then check them with the server. */
  async init(): Promise<void> {
    if (!this.client) return;
    const stored = this.vault.load();
    const now = this.now();
    if (stored.owner && stored.owner.expiresAt > now) {
      this.owner = {
        ...idleOwner(),
        state: 'signed_in',
        token: { value: stored.owner.token, expiresAt: stored.owner.expiresAt },
        ...(stored.owner.organizationName ? { organizationName: stored.owner.organizationName } : {}),
        ...(stored.owner.ownerEmail ? { ownerEmail: stored.owner.ownerEmail } : {}),
        confirmed: true,
      };
    }
    if (stored.member && stored.member.expiresAt > now) {
      this.member = {
        state: 'joined',
        token: { value: stored.member.token, expiresAt: stored.member.expiresAt },
        ...(stored.member.organizationName ? { organizationName: stored.member.organizationName } : {}),
        ...(stored.member.email ? { email: stored.member.email } : {}),
      };
    }
    this.persist();
    this.onChange();
    await Promise.all([this.owner.token ? this.refreshDashboard() : null, this.member.token ? this.checkMembership() : null]);
  }

  view(): CompanyView {
    if (this.member.state === 'joined' && this.member.token && this.member.token.expiresAt <= this.now()) {
      this.endMembership('expired', false);
    }
    if (this.owner.token && this.owner.token.expiresAt <= this.now() && !this.owner.busy) {
      this.endOwner('expired', false);
    }
    const o = this.owner;
    const m = this.member;
    return {
      configured: this.client !== null,
      owner: {
        state: o.state,
        ...(o.organizationName ? { organizationName: o.organizationName } : {}),
        ...(o.ownerEmail ? { ownerEmail: o.ownerEmail } : {}),
        ...(o.signInEmail ? { signInEmail: o.signInEmail } : {}),
        confirmed: o.confirmed,
        busy: o.busy,
        ...(o.dashboard ? { dashboard: { ...o.dashboard, members: o.dashboard.members.map((x) => ({ ...x })) } } : {}),
        ...(o.notice ? { notice: o.notice } : {}),
        ...(o.error ? { error: o.error } : {}),
      },
      member: {
        state: m.state,
        ...(m.organizationName ? { organizationName: m.organizationName } : {}),
        ...(m.email ? { email: m.email } : {}),
        ...(m.error ? { error: m.error } : {}),
        ...(m.lastShare ? { lastShare: m.lastShare } : {}),
      },
    };
  }

  // ---------------------------------------------------------------- owner

  /** Owner: create the organization. The server emails the owner a confirmation code. */
  async createOrganization(input: CreateOrganizationInput): Promise<boolean> {
    if (!this.client || this.owner.busy || this.owner.token) return false;
    const signal = this.abort.signal;
    this.owner = { ...idleOwner(), state: 'creating', busy: true };
    this.onChange();
    const r = await this.client.createOrganization(input, signal);
    if (signal.aborted) return false;
    if (!r.ok) {
      this.owner = idleOwner(ownerError(r));
      this.onChange();
      return false;
    }
    this.owner = {
      ...idleOwner(),
      state: 'awaiting_confirmation',
      organizationName: r.value.organizationName,
      ownerEmail: input.ownerEmail,
      token: { value: r.value.managementToken, expiresAt: Date.parse(r.value.managementExpiresAt) },
    };
    this.persist();
    this.onChange();
    return true;
  }

  /** Owner: enter the 8-character code emailed after creating. */
  async confirm(rawCode: string): Promise<boolean> {
    const code = normalizeOwnerCode(rawCode);
    if (!code) return this.ownerFail('invalid_code');
    return this.ownerCall(
      (c, t, s) => c.confirmOwner(t, code, s),
      (v) => {
        this.owner.state = 'signed_in';
        this.owner.confirmed = true;
        this.owner.organizationName = v.organizationName;
        if (this.owner.token) this.owner.token.expiresAt = Date.parse(v.managementExpiresAt);
        this.owner.notice = v.invitesSent > 0 ? 'invites_sent' : undefined;
        this.persist();
        void this.refreshDashboard();
      },
      { busyState: 'confirming', okCodes: ['already_confirmed'] },
    );
  }

  async resendConfirmation(): Promise<boolean> {
    return this.ownerCall(
      (c, t, s) => c.resendConfirmation(t, s),
      () => {
        this.owner.notice = 'code_resent';
      },
    );
  }

  /** Owner sign-in on any computer, step 1: an email address. Always "succeeds" server-side. */
  async startSignIn(email: string): Promise<boolean> {
    if (!this.client || this.owner.busy || this.owner.token) return false;
    const signal = this.abort.signal;
    this.owner = { ...idleOwner(), state: 'signing_in', busy: true, signInEmail: email };
    this.onChange();
    const r = await this.client.startSignIn(email, signal);
    if (signal.aborted) return false;
    if (!r.ok) {
      this.owner = idleOwner(ownerError(r));
      this.onChange();
      return false;
    }
    this.owner = { ...idleOwner(), state: 'awaiting_sign_in_code', signInEmail: email, signInToken: { value: r.value.signInToken, expiresAt: Date.parse(r.value.expiresAt) } };
    this.onChange();
    return true;
  }

  /** Owner sign-in, step 2: the emailed code. */
  async verifySignIn(rawCode: string): Promise<boolean> {
    const sit = this.owner.signInToken;
    if (!this.client || this.owner.state !== 'awaiting_sign_in_code' || !sit || this.owner.busy) return false;
    const code = normalizeOwnerCode(rawCode);
    if (!code) return this.ownerFail('invalid_code');
    if (sit.expiresAt <= this.now()) {
      this.owner = idleOwner('code_expired');
      this.onChange();
      return false;
    }
    const signal = this.abort.signal;
    this.owner.busy = true;
    this.owner.error = undefined;
    this.onChange();
    const r = await this.client.verifySignIn(sit.value, code, signal);
    if (signal.aborted) return false;
    this.owner.busy = false;
    if (!r.ok) {
      const error = ownerError(r);
      // An expired, used or exhausted sign-in token cannot be retried: start again.
      if (error === 'code_expired' || error === 'too_many_attempts' || r.reason === 'unauthorized') this.owner = idleOwner(error === 'expired' ? 'code_expired' : error);
      else this.owner.error = error;
      this.onChange();
      return false;
    }
    this.owner = {
      ...idleOwner(),
      state: 'signed_in',
      confirmed: true,
      organizationName: r.value.organizationName,
      ...(this.owner.signInEmail ? { ownerEmail: this.owner.signInEmail } : {}),
      token: { value: r.value.managementToken, expiresAt: Date.parse(r.value.managementExpiresAt) },
    };
    this.persist();
    this.onChange();
    void this.refreshDashboard();
    return true;
  }

  async refreshDashboard(): Promise<boolean> {
    return this.ownerCall(
      (c, t, s) => c.getDashboard(t, s),
      (d) => this.applyDashboard(d),
      { quiet: true },
    );
  }

  /** Owner: invite more people. Before confirmation the server holds them. */
  async invite(emails: string[]): Promise<boolean> {
    return this.ownerCall(
      (c, t, s) => c.sendInvites(t, emails, s),
      () => {
        this.owner.notice = this.owner.confirmed ? 'invites_sent' : 'invites_held';
        void this.refreshDashboard();
      },
    );
  }

  async resendInvite(memberId: string): Promise<boolean> {
    return this.ownerCall(
      (c, t, s) => c.resendInvite(t, memberId, s),
      (m) => {
        this.owner.notice = 'invite_resent';
        const d = this.owner.dashboard;
        if (d) d.members = d.members.map((x) => (x.memberId === m.memberId ? memberView(m) : x));
      },
    );
  }

  async removeMember(memberId: string): Promise<boolean> {
    return this.ownerCall(
      (c, t, s) => c.removeMember(t, memberId, s),
      () => {
        this.owner.notice = 'member_removed';
        const d = this.owner.dashboard;
        if (d) d.members = d.members.filter((x) => x.memberId !== memberId);
      },
    );
  }

  async deleteOrganization(): Promise<boolean> {
    return this.ownerCall(
      (c, t, s) => c.deleteOrganization(t, s),
      () => {
        this.owner = idleOwner();
        this.persist();
      },
    );
  }

  /** Owner: sign out on the server (best effort) and forget the credential here. */
  async signOut(): Promise<void> {
    const token = this.owner.token;
    this.owner = idleOwner();
    this.persist();
    this.onChange();
    if (this.client && token) await this.client.signOut(token.value, this.abort.signal);
  }

  // --------------------------------------------------------------- member

  /** Member: exchange an emailed invite code for a summary-only credential. */
  async join(rawCode: string): Promise<boolean> {
    if (!this.client || this.member.state === 'joining' || this.member.state === 'leaving') return false;
    const code = normalizeInviteCode(rawCode);
    if (!code) {
      this.member = noMember('invalid_code');
      this.onChange();
      return false;
    }
    const signal = this.abort.signal;
    this.member = { state: 'joining', token: null };
    this.onChange();
    const r = await this.client.join(code, signal);
    if (signal.aborted) return false;
    if (!r.ok) {
      this.member = noMember(joinError(r));
      this.onChange();
      return false;
    }
    this.member = {
      state: 'joined',
      organizationName: r.value.organizationName,
      email: r.value.email,
      token: { value: r.value.accessToken, expiresAt: Date.parse(r.value.expiresAt) },
    };
    this.persist();
    this.onChange();
    return true;
  }

  /** Member: check the stored credential on startup. A 401 means they were removed. */
  async checkMembership(): Promise<boolean> {
    const token = this.member.token;
    if (!this.client || !token) return false;
    const signal = this.abort.signal;
    const r = await this.client.getMembership(token.value, signal);
    if (signal.aborted || this.member.token !== token) return false;
    if (r.ok) {
      this.member.organizationName = r.value.organizationName;
      this.member.email = r.value.email;
      token.expiresAt = Date.parse(r.value.expiresAt);
      this.persist();
      this.onChange();
      return true;
    }
    if (r.reason === 'unauthorized') this.endMembership('revoked');
    return false;
  }

  /** Member: leave the organization. The server deletes their summary. */
  async leave(): Promise<boolean> {
    const token = this.member.token;
    if (!this.client || !token || this.member.state !== 'joined') {
      this.member = noMember();
      this.persist();
      this.onChange();
      return true;
    }
    const signal = this.abort.signal;
    this.member.state = 'leaving';
    this.member.error = undefined;
    this.onChange();
    const r = await this.client.leave(token.value, signal);
    if (signal.aborted) return false;
    if (r.ok || r.reason === 'unauthorized') {
      this.member = noMember();
      this.persist();
      this.onChange();
      return true;
    }
    this.member.state = 'joined';
    this.member.error = ownerError(r);
    this.onChange();
    return false;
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

  /** App closing: cancel outstanding requests. Stored credentials are kept. */
  shutdown(): void {
    this.abort.abort();
    this.abort = new AbortController();
  }

  // -------------------------------------------------------------- helpers

  private async ownerCall<T>(
    run: (c: CompanyClient, token: string, signal: AbortSignal) => Promise<CompanyResult<T>>,
    onOk: (v: T) => void,
    opts: { busyState?: OwnerState; okCodes?: string[]; quiet?: boolean } = {},
  ): Promise<boolean> {
    const token = this.owner.token;
    if (!this.client || !token || (this.owner.busy && !opts.quiet)) return false;
    if (token.expiresAt <= this.now()) {
      this.endOwner('expired');
      return false;
    }
    const signal = this.abort.signal;
    const prevState = this.owner.state;
    if (!opts.quiet) {
      this.owner.busy = true;
      this.owner.error = undefined;
      this.owner.notice = undefined;
      if (opts.busyState) this.owner.state = opts.busyState;
      this.onChange();
    }
    const r = await run(this.client, token.value, signal);
    if (signal.aborted || this.owner.token !== token) return false;
    if (!opts.quiet) this.owner.busy = false;
    if (opts.busyState) this.owner.state = prevState;
    if (r.ok) {
      onOk(r.value);
      this.onChange();
      return true;
    }
    if (r.reason === 'unauthorized') {
      this.endOwner('expired');
      return false;
    }
    if (r.code && opts.okCodes?.includes(r.code)) {
      this.owner.confirmed = true;
      this.owner.state = 'signed_in';
      this.onChange();
      void this.refreshDashboard();
      return true;
    }
    this.owner.error = ownerError(r);
    this.onChange();
    return false;
  }

  private applyDashboard(d: Dashboard): void {
    this.owner.organizationName = d.organization.name;
    this.owner.ownerEmail = d.organization.ownerEmail;
    this.owner.confirmed = d.organization.confirmed;
    if (this.owner.state === 'signed_in' || this.owner.state === 'awaiting_confirmation') {
      this.owner.state = d.organization.confirmed ? 'signed_in' : 'awaiting_confirmation';
    }
    this.owner.dashboard = { members: d.members.map(memberView), memberLimit: d.organization.memberLimit, refreshedAt: new Date(this.now()).toISOString() };
    this.persist();
  }

  private ownerFail(error: OrgError): false {
    this.owner.error = error;
    this.onChange();
    return false;
  }

  private persist(): void {
    const o = this.owner.token;
    const m = this.member.token;
    this.vault.save({
      ...(o
        ? { owner: { token: o.value, expiresAt: o.expiresAt, ...(this.owner.organizationName ? { organizationName: this.owner.organizationName } : {}), ...(this.owner.ownerEmail ? { ownerEmail: this.owner.ownerEmail } : {}) } }
        : {}),
      ...(m
        ? { member: { token: m.value, expiresAt: m.expiresAt, ...(this.member.organizationName ? { organizationName: this.member.organizationName } : {}), ...(this.member.email ? { email: this.member.email } : {}) } }
        : {}),
    });
  }

  private endOwner(error: OrgError, notify = true): void {
    this.owner = idleOwner(error);
    this.persist();
    if (notify) this.onChange();
  }

  private endMembership(error: OrgError, notify = true): void {
    this.member = noMember(error);
    this.persist();
    if (notify) this.onChange();
  }
}

function memberView(m: DashboardMember): DashboardMemberView {
  return {
    memberId: m.memberId,
    email: m.email,
    status: m.status,
    inviteDelivery: m.inviteDelivery,
    invitedAt: m.invitedAt,
    inviteExpiresAt: m.inviteExpiresAt,
    joinedAt: m.joinedAt,
    summary: m.summary,
  };
}

const CODE_ERRORS: Record<string, OrgError> = {
  invalid_code: 'invalid_code',
  code_expired: 'code_expired',
  too_many_attempts: 'too_many_attempts',
  organization_exists: 'organization_exists',
  member_limit: 'member_limit',
  invite_limit: 'invite_limit',
  confirmation_required: 'confirmation_required',
  rate_limited: 'rate_limited',
};

function ownerError(r: { reason: CompanyFailure; code?: string }): OrgError {
  const byCode = r.code ? CODE_ERRORS[r.code] : undefined;
  if (byCode) return byCode;
  switch (r.reason) {
    case 'rate_limited':
      return 'rate_limited';
    case 'invalid_response':
      return 'invalid_response';
    case 'expired':
      return 'code_expired';
    case 'unauthorized':
      return 'expired';
    case 'rejected':
    case 'conflict':
    case 'not_found':
    case 'forbidden':
      return 'rejected';
    default:
      return 'network';
  }
}

function joinError(r: { reason: CompanyFailure; code?: string }): OrgError {
  if (r.code === 'invite_expired' || r.reason === 'expired') return 'invite_expired';
  if (r.code === 'invite_used' || r.reason === 'conflict') return 'invite_used';
  if (r.reason === 'rate_limited') return 'rate_limited';
  if (r.reason === 'not_found' || r.reason === 'unauthorized' || r.reason === 'rejected') return 'invalid_code';
  return ownerError(r);
}
