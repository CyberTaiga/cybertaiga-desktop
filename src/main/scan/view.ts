import type { ScanSummary } from '../../shared/contracts/company';
import type { InventoryDoc, StoredObservation } from '../../shared/contracts/inventory';
import type { AppView, CompanyView, ConfinementView, NotAssessedReason, SourceView, UiState } from '../../shared/contracts/ipc';
import { assessmentKey } from '../catalogue/eligibility';
import { vetExternalLink } from '../security/http';
import type { ScanCoordinator } from './coordinator';
import { allObservations, needsAction } from './reconcile';

const PRIORITY_ORDER = { urgent: 0, security_update: 1, routine: 2, unknown: 3, none: 4 } as const;

function appView(o: StoredObservation, doc: InventoryDoc, failures: Map<string, NotAssessedReason>, catalogueConfigured: boolean): AppView {
  const ak = assessmentKey(o, doc.context);
  const a = doc.assessments[ak];
  const historical = !!a && a.receivedInScanId !== doc.lastScan?.id;
  let assessment: AppView['assessment'];
  if (a && a.state === 'assessed') {
    assessment = { kind: 'assessed', updateStatus: a.updateStatus, priority: a.priority, historical, checkedAt: a.checkedAt };
  } else if (a) {
    assessment = { kind: 'not_assessed', reason: a.state as NotAssessedReason, state: a.state, checkedAt: a.checkedAt, historical };
  } else {
    let reason: NotAssessedReason = failures.get(ak) ?? 'not_checked_yet';
    if (!failures.has(ak)) {
      if (!o.version) reason = 'version_unknown';
      else if (o.provenance === 'unverified') reason = 'identity_unverified';
      else if (!catalogueConfigured) reason = 'catalogue_not_configured';
      else if (doc.lastLookup?.outcome === 'failed' || doc.lastLookup?.outcome === 'partial') reason = 'lookup_failed';
    }
    assessment = { kind: 'not_assessed', reason };
  }
  return {
    id: o.id,
    name: o.name,
    publisher: o.publisher,
    version: o.version,
    buildVersion: o.buildVersion,
    architecture: o.architecture,
    channel: o.channel,
    sourceId: o.sourceId,
    kind: o.kind,
    stale: o.stale,
    lastSeenAt: o.lastSeenAt,
    provenance: o.provenance,
    provenanceBasis: o.provenanceBasis,
    publicId: o.publicId,
    assessment,
    needsAction: needsAction(a),
    summary: a?.summary,
    instructions: a?.instructions,
    latestApplicableVersion: a?.latestApplicableVersion,
    minimumFixedVersion: a?.minimumFixedVersion,
    hasVendorLink: !!vetExternalLink(a?.vendorUrl),
    hasEvidenceLink: !!vetExternalLink(a?.evidenceUrl),
    evidenceCheckedAt: a?.evidenceCheckedAt,
  };
}

export function summaryFromDoc(doc: InventoryDoc, counts: UiState['counts']): ScanSummary | null {
  if (!doc.lastScan) return null;
  const assessedAt = doc.lastLookup?.assessedAt ?? null;
  return {
    scannedAt: doc.lastScan.completedAt,
    assessedAt,
    coverage: doc.lastScan.coverage === 'complete' && doc.lastLookup?.outcome !== 'partial' ? 'complete' : 'partial',
    appsChecked: assessedAt ? counts.appsChecked : 0,
    appsNeedingAction: assessedAt ? counts.appsNeedingAction : 0,
    appsUnassessed: assessedAt ? counts.appsUnassessed : counts.apps,
  };
}

export interface ViewExtras {
  company: CompanyView;
  confinement: ConfinementView;
  mockMode: boolean;
  platform: UiState['platform'];
}

export function buildUiState(c: ScanCoordinator, extras: ViewExtras): UiState {
  const doc = c.doc;
  const observations = allObservations(doc);
  const views = observations.map((o) => appView(o, doc, c.transientFailures, c.catalogueConfigured));
  const apps = views.filter((v) => v.kind === 'app').sort((a, b) => a.name.localeCompare(b.name));
  const components = views.filter((v) => v.kind === 'component').sort((a, b) => a.name.localeCompare(b.name));
  const actions = apps
    .filter((v) => v.needsAction)
    .sort((a, b) => {
      const pa = a.assessment.kind === 'assessed' ? PRIORITY_ORDER[a.assessment.priority] : 9;
      const pb = b.assessment.kind === 'assessed' ? PRIORITY_ORDER[b.assessment.priority] : 9;
      return pa - pb || a.name.localeCompare(b.name);
    });
  const appsChecked = apps.filter((v) => v.assessment.kind === 'assessed').length;
  const counts: UiState['counts'] = {
    apps: apps.length,
    appsChecked,
    appsNeedingAction: actions.length,
    appsUnassessed: apps.length - appsChecked,
    appsPending: apps.filter((v) => v.assessment.kind === 'not_assessed' && v.assessment.reason === 'pending' && !v.stale).length,
    components: components.length,
    staleApps: apps.filter((v) => v.stale).length,
  };
  const sources: SourceView[] = Object.entries(doc.sources).map(([id, s]) => ({
    sourceId: id as SourceView['sourceId'],
    scope: s!.scope,
    status: s!.lastStatus,
    reasons: s!.lastReasons,
    observationCount: s!.observations.filter((o) => o.kind === 'app').length,
    staleCount: s!.observations.filter((o) => o.stale && o.kind === 'app').length,
    lastCompleteAt: s!.lastCompleteAt,
    lastAttemptAt: s!.lastAttemptAt,
  }));
  return {
    phase: c.phase,
    scanProgress: c.progress,
    lastEvent: c.lastEvent,
    storeProblem: c.storeProblem,
    saveFailed: c.saveFailed,
    disclosureSeen: doc.preferences.disclosureSeen,
    hasHistory: doc.lastScan !== null,
    lastScanAt: doc.lastScan?.completedAt ?? null,
    lastScanCoverage: doc.lastScan?.coverage ?? null,
    lastAssessedAt: doc.lastLookup?.assessedAt ?? null,
    lookupOutcome: doc.lastLookup?.outcome ?? null,
    lookupBatchesFailed: doc.lastLookup?.batchesFailed ?? 0,
    catalogueConfigured: c.catalogueConfigured,
    mockMode: extras.mockMode,
    counts,
    actions,
    apps,
    components,
    sources,
    resolved: doc.resolved.map((r) => ({ name: r.name, fromVersion: r.fromVersion, toVersion: r.toVersion, at: r.at })),
    removed: doc.removed.slice(0, 50).map((r) => ({ name: r.name, at: r.at })),
    company: extras.company,
    summaryPreview: summaryFromDoc(doc, counts),
    confinement: extras.confinement,
    platform: extras.platform,
  };
}

/** Resolve an opaque link request from the renderer to a vetted URL from stored results. */
export function resolveLink(doc: InventoryDoc, observationId: string, kind: 'vendor' | 'evidence'): string | null {
  const o = allObservations(doc).find((x) => x.id === observationId);
  if (!o) return null;
  const a = doc.assessments[assessmentKey(o, doc.context)];
  return vetExternalLink(kind === 'vendor' ? a?.vendorUrl : a?.evidenceUrl);
}
