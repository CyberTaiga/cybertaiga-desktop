import { z } from 'zod';
import type { Priority, ResultState, UpdateStatus, LookupItem } from './catalogue';
import type { ReasonCode, SourceId, SourceScope, SourceStatus } from './observation';
import type { LookupOutcome } from './inventory';
import type { ScanSummary, SummaryDisposition } from './company';

/**
 * The preload bridge exposes exactly these operations. Main validates the sender
 * frame and every argument against the schemas below (src/main/security/ipc.ts).
 */
import { IPC } from './channels';
export { IPC };

const observationRef = z.string().min(1).max(600);

export const ipcArgSchemas = {
  [IPC.getState]: z.tuple([]),
  [IPC.startScan]: z.tuple([]),
  [IPC.cancelScan]: z.tuple([]),
  [IPC.refreshPending]: z.tuple([]),
  [IPC.openLink]: z.tuple([
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('vendor'), observationId: observationRef }).strict(),
      z.object({ kind: z.literal('evidence'), observationId: observationRef }).strict(),
      z.object({ kind: z.literal('pairing') }).strict(),
    ]),
  ]),
  [IPC.previewLookup]: z.tuple([]),
  [IPC.previewItemLookup]: z.tuple([observationRef]),
  [IPC.checkItemOnce]: z.tuple([observationRef, z.literal(true)]),
  [IPC.markDisclosureSeen]: z.tuple([]),
  [IPC.companyConnect]: z.tuple([]),
  [IPC.companyCancelPairing]: z.tuple([]),
  [IPC.companyDisconnect]: z.tuple([]),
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

export interface CompanyView {
  state: 'disconnected' | 'starting' | 'pairing' | 'connected' | 'error' | 'not_configured';
  companyName?: string;
  displayCode?: string;
  pairingExpiresAt?: string;
  error?: 'denied' | 'expired' | 'network' | 'rejected' | 'revoked' | 'invalid_response';
  lastShare?: { disposition: SummaryDisposition; at: string } | { failed: true; at: string };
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
  openLink(
    target: { kind: 'vendor' | 'evidence'; observationId: string } | { kind: 'pairing' },
  ): Promise<boolean>;
  previewLookup(): Promise<LookupPreview>;
  previewItemLookup(observationId: string): Promise<ItemLookupPreview>;
  checkItemOnce(observationId: string): Promise<StartScanResult>;
  markDisclosureSeen(): Promise<void>;
  companyConnect(): Promise<void>;
  companyCancelPairing(): Promise<void>;
  companyDisconnect(): Promise<void>;
  shareSummary(): Promise<{ ok: boolean }>;
  clearData(): Promise<{ ok: boolean }>;
  resetStore(): Promise<{ ok: boolean }>;
  onState(listener: (state: UiState) => void): () => void;
}
