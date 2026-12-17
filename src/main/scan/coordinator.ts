import { randomUUID } from 'node:crypto';
import { emptyInventory, type InventoryDoc } from '../../shared/contracts/inventory';
import type {
  ItemLookupPreview,
  LookupPreview,
  NotAssessedReason,
  ScanEventKind,
  ScanPhase,
  StartScanResult,
  StoreProblem,
} from '../../shared/contracts/ipc';
import type { CatalogueClient } from '../catalogue/client';
import { assessmentKey, buildConsentItem, planLookup, type DisclosureCanaries, type LookupPlan } from '../catalogue/eligibility';
import type { PlatformCollector } from '../collectors/types';
import { InventoryStore, StoreError } from '../storage/store';
import {
  allObservations,
  computeResolved,
  lookupOutcome,
  mergeCollection,
  pruneAssessments,
  toStoredAssessment,
} from './reconcile';

export interface CoordinatorDeps {
  store: InventoryStore;
  collector: PlatformCollector;
  catalogue: CatalogueClient | null;
  canaries: DisclosureCanaries;
  homeDir: string;
  now?: () => Date;
  onChange?: () => void;
}

/**
 * Serializes every state change. Exactly one user action (scan, pending refresh,
 * one-time item check) may run at a time. Each action gets a generation number;
 * results from a cancelled or superseded action are discarded on arrival.
 * Nothing is persisted until the action completes, so cancellation always leaves the
 * previous completed state intact. Scans start only from startScan(): never from init().
 */
export class ScanCoordinator {
  phase: ScanPhase = 'idle';
  progress: { batchesDone: number; batchesTotal: number } | undefined;
  lastEvent: { kind: ScanEventKind; at: string } | undefined;
  storeProblem: StoreProblem = null;
  saveFailed = false;
  doc: InventoryDoc = emptyInventory();
  /** Not persisted: why individual items could not be assessed in the latest action. */
  transientFailures = new Map<string, NotAssessedReason>();

  private generation = 0;
  private abort: AbortController | null = null;
  private readonly now: () => Date;

  constructor(private readonly deps: CoordinatorDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async init(): Promise<void> {
    const loaded = await this.deps.store.load();
    if (loaded.ok) {
      this.doc = loaded.doc;
      await this.deps.store.cleanupTemp().catch(() => undefined);
    } else {
      this.storeProblem = loaded.problem;
    }
    this.changed();
  }

  get busy(): boolean {
    return this.phase !== 'idle';
  }

  get catalogueConfigured(): boolean {
    return this.deps.catalogue !== null;
  }

  startScan(): StartScanResult {
    if (this.busy) return { accepted: false, reason: 'already_running' };
    if (this.storeProblem) return { accepted: false, reason: 'store_problem' };
    const gen = this.begin('reading');
    void this.runScan(gen, this.abort!.signal);
    return { accepted: true };
  }

  refreshPending(): StartScanResult {
    if (this.busy) return { accepted: false, reason: 'already_running' };
    if (this.storeProblem) return { accepted: false, reason: 'store_problem' };
    const pending = new Set(
      allObservations(this.doc)
        .map((o) => assessmentKey(o, this.doc.context))
        .filter((k) => this.doc.assessments[k]?.state === 'pending'),
    );
    const gen = this.begin('checking');
    void this.runLookupOnly(gen, this.abort!.signal, { onlyAssessmentKeys: pending }, 'pending_refreshed');
    return { accepted: true };
  }

  checkItemOnce(observationId: string): StartScanResult {
    if (this.busy) return { accepted: false, reason: 'already_running' };
    if (this.storeProblem) return { accepted: false, reason: 'store_problem' };
    const gen = this.begin('checking');
    void this.runLookupOnly(gen, this.abort!.signal, { consentObservationId: observationId }, 'item_checked');
    return { accepted: true };
  }

  cancel(): void {
    if (this.phase !== 'reading' && this.phase !== 'checking') return; // saving is not interruptible
    this.abort?.abort();
    this.abort = null;
    this.generation++;
    this.phase = 'idle';
    this.progress = undefined;
    this.event('scan_cancelled');
  }

  previewLookup(): LookupPreview {
    const plan = planLookup(allObservations(this.doc), this.doc.context, this.deps.canaries);
    return {
      items: plan.batches.flat(),
      batches: plan.batches.length,
      keptLocal: plan.keptLocal.size,
      endpoint: this.deps.catalogue?.url ?? null,
    };
  }

  previewItem(observationId: string): ItemLookupPreview {
    const obs = allObservations(this.doc).find((o) => o.id === observationId && o.kind === 'app' && !o.stale);
    if (!obs || !this.doc.context) return { observationId, name: '', item: null, reason: 'not_found' };
    if (obs.provenance !== 'unverified') return { observationId, name: obs.name, item: null, reason: 'already_public' };
    const built = buildConsentItem(obs, this.doc.context);
    if ('reason' in built) return { observationId, name: obs.name, item: null, reason: built.reason };
    return { observationId, name: obs.name, item: { key: '1', ...built.item } };
  }

  async markDisclosureSeen(): Promise<void> {
    if (this.doc.preferences.disclosureSeen || this.storeProblem) return;
    const next = structuredClone(this.doc);
    next.preferences.disclosureSeen = true;
    this.doc = next;
    await this.deps.store.save(next).catch(() => undefined);
    this.changed();
  }

  async clearData(): Promise<boolean> {
    this.cancel();
    try {
      await this.deps.store.clear();
      this.doc = emptyInventory();
      this.transientFailures.clear();
      this.saveFailed = false;
      this.event('data_cleared');
      return true;
    } catch {
      this.event('clear_failed');
      return false;
    }
  }

  async resetStore(): Promise<boolean> {
    if (!this.storeProblem) return false;
    try {
      await this.deps.store.resetUnreadable();
      this.storeProblem = null;
      this.doc = emptyInventory();
      this.event('store_reset');
      return true;
    } catch {
      return false;
    }
  }

  // -------------------------------------------------------------------------------------------

  private begin(phase: ScanPhase): number {
    this.abort = new AbortController();
    this.phase = phase;
    this.progress = undefined;
    this.changed();
    return ++this.generation;
  }

  private isCurrent(gen: number, signal: AbortSignal): boolean {
    return gen === this.generation && !signal.aborted;
  }

  private async runScan(gen: number, signal: AbortSignal): Promise<void> {
    const startedAt = this.now().toISOString();
    const scanId = randomUUID();
    try {
      const collection = await this.deps.collector({ signal, homeDir: this.deps.homeDir });
      if (!this.isCurrent(gen, signal)) return; // cancelled or superseded: discard late results
      if (collection.reports.some((r) => r.status === 'cancelled')) return;

      const prev = this.doc;
      const next = mergeCollection(prev, collection, this.now().toISOString(), scanId, startedAt);
      this.phase = 'checking';
      this.changed();

      const plan = planLookup(allObservations(next), next.context, this.deps.canaries);
      const result = await this.performLookup(next, plan, signal, gen, scanId);
      if (!result || !this.isCurrent(gen, signal)) return;
      this.transientFailures = result.failures;
      next.lastLookup = {
        assessedAt: result.anySucceeded ? this.now().toISOString() : (prev.lastLookup?.assessedAt ?? null),
        attemptedAt: this.now().toISOString(),
        outcome: lookupOutcome(plan.batches.length, result.failed, this.deps.catalogue !== null),
        batchesFailed: result.failed,
        batchesTotal: plan.batches.length,
      };
      next.resolved = computeResolved(prev, next, this.now().toISOString());
      pruneAssessments(next);
      await this.persist(gen, next, next.lastScan?.coverage === 'complete' ? 'scan_completed' : 'scan_partial');
    } catch {
      if (gen === this.generation) {
        this.phase = 'idle';
        this.event('scan_failed');
      }
    }
  }

  private async runLookupOnly(
    gen: number,
    signal: AbortSignal,
    opts: { onlyAssessmentKeys?: Set<string>; consentObservationId?: string },
    doneEvent: ScanEventKind,
  ): Promise<void> {
    try {
      const next = structuredClone(this.doc);
      const plan = planLookup(allObservations(next), next.context, this.deps.canaries, opts);
      const scanId = next.lastScan?.id ?? randomUUID();
      const result = await this.performLookup(next, plan, signal, gen, scanId);
      if (!result || !this.isCurrent(gen, signal)) return;
      for (const [k, v] of result.failures) this.transientFailures.set(k, v);
      for (const k of plan.eligibleAssessmentKeys) if (!result.failures.has(k)) this.transientFailures.delete(k);
      if (result.anySucceeded && next.lastLookup) next.lastLookup.assessedAt = this.now().toISOString();
      else if (result.anySucceeded) {
        next.lastLookup = { assessedAt: this.now().toISOString(), attemptedAt: this.now().toISOString(), outcome: 'complete', batchesFailed: 0, batchesTotal: plan.batches.length };
      }
      await this.persist(gen, next, doneEvent);
    } catch {
      if (gen === this.generation) {
        this.phase = 'idle';
        this.event('scan_failed');
      }
    }
  }

  private async performLookup(
    doc: InventoryDoc,
    plan: LookupPlan,
    signal: AbortSignal,
    gen: number,
    scanId: string,
  ): Promise<{ failed: number; anySucceeded: boolean; failures: Map<string, NotAssessedReason> } | null> {
    const failures = new Map<string, NotAssessedReason>(plan.keptLocal);
    const catalogue = this.deps.catalogue;
    if (!catalogue || plan.batches.length === 0) {
      if (!catalogue) for (const k of plan.eligibleAssessmentKeys) failures.set(k, 'catalogue_not_configured');
      return { failed: 0, anySucceeded: false, failures };
    }
    this.progress = { batchesDone: 0, batchesTotal: plan.batches.length };
    this.changed();
    const outcomes = await catalogue.checkAll(plan.batches, signal, (done) => {
      if (gen === this.generation) {
        this.progress = { batchesDone: done, batchesTotal: plan.batches.length };
        this.changed();
      }
    });
    if (!this.isCurrent(gen, signal)) return null;
    let failed = 0;
    plan.batches.forEach((batch, i) => {
      const outcome = outcomes[i]!;
      if (!outcome.ok) failed++;
      for (const item of batch) {
        const targets = plan.targets.get(`${i}:${item.key}`) ?? [];
        for (const ak of targets) {
          if (!outcome.ok) failures.set(ak, 'lookup_failed');
          else if (outcome.invalidKeys.has(item.key)) failures.set(ak, 'invalid_result');
          else if (outcome.missingKeys.has(item.key)) failures.set(ak, 'lookup_failed');
          else {
            const r = outcome.results.get(item.key);
            if (r) doc.assessments[ak] = toStoredAssessment(r, scanId);
          }
        }
      }
    });
    return { failed, anySucceeded: failed < plan.batches.length, failures };
  }

  private async persist(gen: number, next: InventoryDoc, okEvent: ScanEventKind): Promise<void> {
    this.phase = 'saving';
    this.changed();
    try {
      await this.deps.store.save(next);
      this.saveFailed = false;
      this.doc = next;
      if (gen === this.generation) {
        this.phase = 'idle';
        this.progress = undefined;
        this.event(okEvent);
      }
    } catch (e) {
      // Disk keeps the previous completed state. Results are shown but never reported as saved.
      this.saveFailed = true;
      this.doc = next;
      if (gen === this.generation) {
        this.phase = 'idle';
        this.progress = undefined;
        this.event('save_failed');
      }
      if (!(e instanceof StoreError)) throw e;
    }
  }

  private event(kind: ScanEventKind): void {
    this.lastEvent = { kind, at: this.now().toISOString() };
    this.changed();
  }

  private changed(): void {
    this.deps.onChange?.();
  }
}
