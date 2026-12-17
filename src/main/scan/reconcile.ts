import type { CheckResult } from '../../shared/contracts/catalogue';
import type {
  InventoryDoc,
  LookupOutcome,
  SourceSnapshot,
  StoredAssessment,
  StoredObservation,
} from '../../shared/contracts/inventory';
import type { SourceId } from '../../shared/contracts/observation';
import { assessmentKey } from '../catalogue/eligibility';
import type { PlatformCollection } from '../collectors/types';

/**
 * Desktop spec §9. Pure functions over InventoryDoc; the coordinator decides when
 * their output is persisted (only after the whole user action completes).
 */

export function allObservations(doc: InventoryDoc): StoredObservation[] {
  return Object.values(doc.sources).flatMap((s) => s?.observations ?? []);
}

export function isCoverageComplete(collection: PlatformCollection): boolean {
  return collection.reports.every(
    (r) =>
      r.status === 'complete' ||
      // A package system that does not exist here, or a disclosed out-of-scope format, is not a gap in our scope.
      (r.status === 'unavailable' && r.reasons.every((x) => x === 'not_present' || x === 'format_not_covered')),
  );
}

/**
 * Merge one completed collection into a copy of the document.
 * - complete source  → its snapshot is replaced; missing entries are confirmed removals;
 * - partial source   → newly observed entries replace matches; unseen earlier entries kept as stale;
 * - unavailable/cancelled → earlier entries kept, all marked stale.
 * Other sources are untouched.
 */
export function mergeCollection(prev: InventoryDoc, collection: PlatformCollection, nowIso: string, scanId: string, startedAt: string): InventoryDoc {
  const doc: InventoryDoc = structuredClone(prev);
  const removed: InventoryDoc['removed'] = [];
  for (const report of collection.reports) {
    const old = doc.sources[report.sourceId];
    const oldObs = old?.observations ?? [];
    let observations: StoredObservation[];
    if (report.status === 'complete') {
      observations = report.observations.map((o) => ({ ...o, lastSeenAt: nowIso, stale: false }));
      const seen = new Set(observations.map((o) => o.id));
      for (const o of oldObs) if (!seen.has(o.id) && o.kind === 'app') removed.push({ observationId: o.id, name: o.name, at: nowIso });
    } else if (report.status === 'partial') {
      const fresh = report.observations.map((o) => ({ ...o, lastSeenAt: nowIso, stale: false }));
      const seen = new Set(fresh.map((o) => o.id));
      observations = [...fresh, ...oldObs.filter((o) => !seen.has(o.id)).map((o) => ({ ...o, stale: true }))];
    } else {
      observations = oldObs.map((o) => ({ ...o, stale: true }));
    }
    const snapshot: SourceSnapshot = {
      scope: report.scope,
      lastStatus: report.status,
      lastReasons: [...new Set(report.reasons)].slice(0, 20),
      lastAttemptAt: nowIso,
      lastCompleteAt: report.status === 'complete' ? nowIso : (old?.lastCompleteAt ?? null),
      observations,
    };
    doc.sources[report.sourceId as SourceId] = snapshot;
  }
  doc.context = collection.context;
  doc.lastScan = { id: scanId, startedAt, completedAt: nowIso, coverage: isCoverageComplete(collection) ? 'complete' : 'partial' };
  doc.removed = removed.slice(0, 500);
  return doc;
}

export function toStoredAssessment(r: CheckResult, scanId: string): StoredAssessment {
  return {
    state: r.state,
    updateStatus: r.updateStatus,
    priority: r.priority,
    checkedAt: r.checkedAt,
    receivedInScanId: scanId,
    ...(r.latestApplicableVersion !== undefined ? { latestApplicableVersion: r.latestApplicableVersion } : {}),
    ...(r.minimumFixedVersion !== undefined ? { minimumFixedVersion: r.minimumFixedVersion } : {}),
    ...(r.summary !== undefined ? { summary: r.summary } : {}),
    ...(r.instructions !== undefined ? { instructions: r.instructions } : {}),
    ...(r.vendorUrl !== undefined ? { vendorUrl: r.vendorUrl } : {}),
    ...(r.evidenceUrl !== undefined ? { evidenceUrl: r.evidenceUrl } : {}),
    ...(r.evidenceCheckedAt !== undefined ? { evidenceCheckedAt: r.evidenceCheckedAt } : {}),
  };
}

export function needsAction(a: Pick<StoredAssessment, 'state' | 'updateStatus' | 'priority'> | undefined): boolean {
  return (
    !!a && a.state === 'assessed' && (a.updateStatus === 'available' || a.priority === 'urgent' || a.priority === 'security_update')
  );
}

/** Drop assessments that no longer belong to any current observation/version. */
export function pruneAssessments(doc: InventoryDoc): void {
  const live = new Set(allObservations(doc).map((o) => assessmentKey(o, doc.context)));
  for (const k of Object.keys(doc.assessments)) if (!live.has(k)) delete doc.assessments[k];
}

/**
 * An update is "resolved" only when a completed rescan observed a different version of
 * the same installation AND a fresh assessment of the new version says it is current
 * with no remaining action. A failed/partial lookup never resolves anything.
 */
export function computeResolved(prev: InventoryDoc, next: InventoryDoc, nowIso: string): InventoryDoc['resolved'] {
  const prevById = new Map(allObservations(prev).map((o) => [o.id, o]));
  const out: InventoryDoc['resolved'] = [];
  for (const o of allObservations(next)) {
    if (o.stale || o.kind !== 'app') continue;
    const before = prevById.get(o.id);
    if (!before || before.version === o.version || !before.version || !o.version) continue;
    const beforeA = prev.assessments[assessmentKey(before, prev.context)];
    const afterA = next.assessments[assessmentKey(o, next.context)];
    if (!needsAction(beforeA)) continue;
    if (afterA && afterA.receivedInScanId === next.lastScan?.id && afterA.state === 'assessed' && afterA.updateStatus === 'current' && !needsAction(afterA)) {
      out.push({ observationId: o.id, name: o.name, fromVersion: before.version, toVersion: o.version, at: nowIso });
    }
  }
  return out;
}

export function lookupOutcome(total: number, failed: number, configured: boolean): LookupOutcome {
  if (!configured) return 'not_configured';
  if (total === 0) return 'nothing_to_check';
  if (failed === 0) return 'complete';
  return failed === total ? 'failed' : 'partial';
}
