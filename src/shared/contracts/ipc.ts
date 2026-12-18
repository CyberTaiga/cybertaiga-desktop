import { z } from 'zod';
import type { Priority, ResultState, UpdateStatus, LookupItem } from './catalogue';
import type { ReasonCode, SourceId, SourceScope, SourceStatus } from './observation';
import type { LookupOutcome } from './inventory';
import { createOrganizationInputSchema, emailSchema, MAX_INVITES_PER_REQUEST, type CreateOrganizationInput, type MemberStatus, type ScanSummary, type SharedSummary, type SummaryDisposition } from './company';

/**
 * The preload bridge exposes exactly these operations. Main validates the sender
 * frame and every argument against the schemas below (src/main/security/ipc.ts).
 */
import { IPC } from './channels';
export { IPC };

const observationRef = z.string().min(1).max(600);
// Normalized and checked in main; the raw text is bounded here.
const ownerCode = z.string().min(1).max(32);
const memberId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const ipcArgSchemas = {
  [IPC.getState]: z.tuple([]),
  [IPC.startScan]: z.tuple([]),
  [IPC.cancelScan]: z.tuple([]),
  [IPC.refreshPending]: z.tuple([]),
  [IPC.openLink]: z.tuple([
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('vendor'), observationId: observationRef }).strict(),
      z.object({ kind: z.literal('evidence'), observationId: observationRef }).strict(),
    ]),
  ]),
  [IPC.previewLookup]: z.tuple([]),
  [IPC.previewItemLookup]: z.tuple([observationRef]),
  [IPC.checkItemOnce]: z.tuple([observationRef, z.literal(true)]),
  [IPC.markDisclosureSeen]: z.tuple([]),
  [IPC.createOrganization]: z.tuple([createOrganizationInputSchema]),
  [IPC.inviteToOrganization]: z.tuple([z.array(emailSchema).min(1).max(MAX_INVITES_PER_REQUEST)]),
  [IPC.ownerSignOut]: z.tuple([]),
  [IPC.confirmOwner]: z.tuple([ownerCode]),
  [IPC.resendConfirmation]: z.tuple([]),
  [IPC.startSignIn]: z.tuple([emailSchema]),
  [IPC.verifySignIn]: z.tuple([ownerCode]),
  [IPC.refreshDashboard]: z.tuple([]),
  [IPC.resendInvite]: z.tuple([memberId]),
  [IPC.removeMember]: z.tuple([memberId, z.literal(true)]),
  [IPC.deleteOrganization]: z.tuple([z.literal(true)]),
  // Normalized and checked in main; the raw text is bounded here.
  [IPC.joinOrganization]: z.tuple([z.string().min(1).max(64)]),
  [IPC.leaveOrganization]: z.tuple([]),
  [IPC.shareSummary]: z.tuple([z.literal(true)]),
  [IPC.clearData]: z.tuple([z.literal(true)]),
  [IPC.resetStore]: z.tuple([z.literal(true)]),
} as const;

export type InvokeChannel = keyof typeof ipcArgSchemas;

// ---------------------------------------------------------------------------
// View model computed in main and pushed to the renderer. Display-ready, so the
// renderer holds no matching or disclosure policy.

export type ScanPhase = 'idle' | 'reading' | 'checking' | 'saving';

export type AppAssessmentView =
  | { kind: 'assessed'; updateStatus: UpdateStatus; priority: Priority; historical: boolean; checkedAt: string }
  | { kind: 'not_assessed'; reason: NotAssessedReason; state?: ResultState; checkedAt?: string; historical?: boolean };

export type NotAssessedReason =
  | 'pending'
  | 'unsupported'
  | 'ambiguous'
  | 'identity_unverified'
  | 'version_unknown'
  | 'version_format_unsupported'
  | 'lookup_failed'
  | 'not_checked_yet'
  | 'catalogue_not_configured'
  | 'invalid_result';

export interface AppView {
  id: string;
  name: string;
  publisher?: string;
  version?: string;
  buildVersion?: string;
  architecture?: string;
  channel?: string;
  sourceId: SourceId;
  kind: 'app' | 'component';
  stale: boolean;
  lastSeenAt: string;
  provenance: 'verified' | 'mapped' | 'unverified';
  provenanceBasis: string;
  publicId?: { namespace: string; id: string };
  assessment: AppAssessmentView;
  needsAction: boolean;
  /** Server text, display as plain text only. */
  summary?: string;
  instructions?: string;
  latestApplicableVersion?: string;
  minimumFixedVersion?: string;
  hasVendorLink: boolean;
  hasEvidenceLink: boolean;
  evidenceCheckedAt?: string;
}

export interface SourceView {
  sourceId: SourceId;
  scope: SourceScope;
  status: SourceStatus;
  reasons: ReasonCode[];
  observationCount: number;
  staleCount: number;
  lastCompleteAt: string | null;
  lastAttemptAt: string;
}

export type StoreProblem = 'corrupt' | 'newer_schema' | 'unsafe_path' | null;

export type OrgError =
  | 'network'
  | 'rejected'
  | 'rate_limited'
  | 'invalid_code'
  | 'invalid_response'
  | 'expired'
  | 'revoked'
  | 'invite_expired'
  | 'invite_used'
  | 'code_expired'
  | 'too_many_attempts'
  | 'organization_exists'
  | 'member_limit'
  | 'invite_limit'
  | 'confirmation_required';

export type OwnerState =
  | 'idle'
  | 'creating'
  | 'awaiting_confirmation'
  | 'confirming'
  | 'signing_in'
  | 'awaiting_sign_in_code'
  | 'signed_in';

export interface DashboardMemberView {
  memberId: string;
  email: string;
  status: MemberStatus;
  inviteDelivery: 'queued' | 'sent' | 'failed' | null;
  invitedAt: string;
  inviteExpiresAt: string | null;
  joinedAt: string | null;
  summary: SharedSummary | null;
}

/** Organization channel state. Tokens never appear here. */
export interface CompanyView {
  configured: boolean;
  owner: {
    state: OwnerState;
    organizationName?: string;
    ownerEmail?: string;
    /** The email a sign-in code was sent to, while awaiting it. */
    signInEmail?: string;
    confirmed: boolean;
    /** A request from the owner screens is in flight. */
    busy: boolean;
    dashboard?: { members: DashboardMemberView[]; memberLimit: number; refreshedAt: string };
    /** Short confirmation of the last owner action, for announcements. */
    notice?: 'code_resent' | 'invites_sent' | 'invites_held' | 'invite_resent' | 'member_removed';
    error?: OrgError;
  };
  member: {
    state: 'none' | 'joining' | 'joined' | 'leaving';
    organizationName?: string;
    email?: string;
    error?: OrgError;
    lastShare?: { disposition: SummaryDisposition; at: string } | { failed: true; at: string };
  };
}

export interface ConfinementView {
  mechanism: 'landlock' | 'appcontainer' | 'app-sandbox' | 'none';
  enforced: boolean;
  detail: string;
}

export interface UiState {
  phase: ScanPhase;
  scanProgress?: { batchesDone: number; batchesTotal: number };
  /** Outcome of the most recent user action, for announcements. */
  lastEvent?: { kind: ScanEventKind; at: string };
  storeProblem: StoreProblem;
  saveFailed: boolean;
  disclosureSeen: boolean;
  hasHistory: boolean;
  lastScanAt: string | null;
  lastScanCoverage: 'complete' | 'partial' | null;
  lastAssessedAt: string | null;
  lookupOutcome: LookupOutcome | null;
  lookupBatchesFailed: number;
  catalogueConfigured: boolean;
  mockMode: boolean;
  counts: {
    apps: number;
    appsChecked: number;
    appsNeedingAction: number;
    appsUnassessed: number;
    appsPending: number;
    components: number;
    staleApps: number;
  };
  actions: AppView[];
  apps: AppView[];
  components: AppView[];
  sources: SourceView[];
  resolved: { name: string; fromVersion: string; toVersion: string; at: string }[];
  removed: { name: string; at: string }[];
  company: CompanyView;
  summaryPreview: ScanSummary | null;
  confinement: ConfinementView;
  platform: 'windows' | 'macos' | 'linux';
}

export type ScanEventKind =
  | 'scan_completed'
  | 'scan_partial'
  | 'scan_cancelled'
  | 'scan_failed'
  | 'save_failed'
  | 'pending_refreshed'
  | 'item_checked'
  | 'data_cleared'
  | 'clear_failed'
  | 'store_reset';

export interface LookupPreview {
  /** Exactly the items the next lookup would send (keys are request-local). */
  items: LookupItem[];
  batches: number;
  keptLocal: number;
  endpoint: string | null;
}

export interface ItemLookupPreview {
  observationId: string;
  name: string;
  item: LookupItem | null;
  reason?: 'version_unknown' | 'version_format_unsupported' | 'name_not_eligible' | 'already_public' | 'not_found';
}

export type StartScanResult = { accepted: true } | { accepted: false; reason: 'already_running' | 'store_problem' };

export interface CyberTaigaBridge {
  getState(): Promise<UiState>;
  startScan(): Promise<StartScanResult>;
  cancelScan(): Promise<void>;
  refreshPending(): Promise<StartScanResult>;
  openLink(target: { kind: 'vendor' | 'evidence'; observationId: string }): Promise<boolean>;
  previewLookup(): Promise<LookupPreview>;
  previewItemLookup(observationId: string): Promise<ItemLookupPreview>;
  checkItemOnce(observationId: string): Promise<StartScanResult>;
  markDisclosureSeen(): Promise<void>;
  createOrganization(input: CreateOrganizationInput): Promise<{ ok: boolean }>;
  inviteToOrganization(emails: string[]): Promise<{ ok: boolean }>;
  ownerSignOut(): Promise<void>;
  confirmOwner(code: string): Promise<{ ok: boolean }>;
  resendConfirmation(): Promise<{ ok: boolean }>;
  startSignIn(email: string): Promise<{ ok: boolean }>;
  verifySignIn(code: string): Promise<{ ok: boolean }>;
  refreshDashboard(): Promise<{ ok: boolean }>;
  resendInvite(memberId: string): Promise<{ ok: boolean }>;
  removeMember(memberId: string): Promise<{ ok: boolean }>;
  deleteOrganization(): Promise<{ ok: boolean }>;
  joinOrganization(code: string): Promise<{ ok: boolean }>;
  leaveOrganization(): Promise<{ ok: boolean }>;
  shareSummary(): Promise<{ ok: boolean }>;
  clearData(): Promise<{ ok: boolean }>;
  resetStore(): Promise<{ ok: boolean }>;
  onState(listener: (state: UiState) => void): () => void;
}
