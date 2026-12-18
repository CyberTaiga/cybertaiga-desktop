import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CatalogueClient } from '../../src/main/catalogue/client';
import type { PlatformCollection, PlatformCollector } from '../../src/main/collectors/types';
import { ScanCoordinator } from '../../src/main/scan/coordinator';
import { buildUiState, summaryFromDoc } from '../../src/main/scan/view';
import { InventoryStore } from '../../src/main/storage/store';
import type { Observation, SourceReport } from '../../src/shared/contracts/observation';
import { jsonResponse, obs, okCatalogueFetch } from './helpers';

const mac = { platform: 'macos' as const };
const ff = (version: string) => obs({ id: 'ff', name: 'Firefox', version, publicId: { namespace: 'mac-bundle', id: 'org.mozilla.firefox' } });
const zoom = obs({ id: 'zoom', name: 'Zoom', version: '6.0', publicId: { namespace: 'mac-bundle', id: 'us.zoom.xos' } });
const internal = obs({ id: 'internal', name: 'Acme Payroll', provenance: 'unverified' });

function report(sourceId: SourceReport['sourceId'], status: SourceReport['status'], observations: Observation[]): SourceReport {
  return { sourceId, scope: 'machine', status, observations: observations.map((o) => ({ ...o, sourceId })), reasons: status === 'partial' ? ['permission_denied'] : [] };
}

function scripted(...collections: PlatformCollection[]): PlatformCollector & { calls: number } {
  const fn = (async () => {
    fn.calls++;
    return collections[Math.min(fn.calls - 1, collections.length - 1)]!;
  }) as unknown as PlatformCollector & { calls: number };
  fn.calls = 0;
  return fn;
}

const extras = { company: { configured: false, owner: { state: 'idle' as const, invited: [], canInvite: false }, member: { state: 'none' as const } }, confinement: { mechanism: 'none' as const, enforced: false, detail: '' }, mockMode: false, platform: 'macos' as const };

function setup(collector: PlatformCollector, fetchImpl: typeof fetch | null = okCatalogueFetch().fetchImpl, dir = mkdtempSync(path.join(os.tmpdir(), 'ct-coord-'))) {
  const store = new InventoryStore(dir);
  const catalogue = fetchImpl ? new CatalogueClient({ origin: 'https://catalogue.example', fetchImpl, sleep: async () => undefined }) : null;
  const c = new ScanCoordinator({ store, collector, catalogue, canaries: { values: [] }, homeDir: '/home/test' });
  return { c, store, dir };
}

async function settle(c: ScanCoordinator) {
  for (let i = 0; i < 200 && c.busy; i++) await new Promise((r) => setTimeout(r, 5));
}

describe('scan lifecycle', () => {
  it('launching loads saved results and never starts a scan', async () => {
    const collector = scripted({ context: mac, reports: [report('mac-applications', 'complete', [ff('128.0')])] });
    const { fetchImpl, calls } = okCatalogueFetch();
    const { c } = setup(collector, fetchImpl);
    await c.init();
    await new Promise((r) => setTimeout(r, 30));
    expect(collector.calls).toBe(0);
    expect(calls).toHaveLength(0);
    expect(c.phase).toBe('idle');
    expect(buildUiState(c, extras).hasHistory).toBe(false);
  });

  it('allows only one active scan', async () => {
    const { c } = setup(scripted({ context: mac, reports: [report('mac-applications', 'complete', [ff('128.0')])] }));
    await c.init();
    expect(c.startScan()).toEqual({ accepted: true });
    expect(c.startScan()).toEqual({ accepted: false, reason: 'already_running' });
    expect(c.refreshPending()).toEqual({ accepted: false, reason: 'already_running' });
    await settle(c);
  });

  it('cancelling preserves the previous completed result and ignores late replies', async () => {
    let release!: () => void;
    const slow: PlatformCollector = async () => {
      await new Promise<void>((r) => (release = r));
      return { context: mac, reports: [report('mac-applications', 'complete', [])] }; // would "remove" everything
    };
    const first = scripted({ context: mac, reports: [report('mac-applications', 'complete', [ff('128.0'), zoom])] });
    const { c, store, dir } = setup(first);
    await c.init();
    c.startScan();
    await settle(c);
    const before = readFileSync(store.file, 'utf8');

    const again = setup(slow, okCatalogueFetch().fetchImpl, dir).c;
    await again.init();
    again.startScan();
    await new Promise((r) => setTimeout(r, 10));
    again.cancel();
    expect(again.phase).toBe('idle');
    expect(again.lastEvent?.kind).toBe('scan_cancelled');
    release(); // late reply from the cancelled scan
    await new Promise((r) => setTimeout(r, 30));
    expect(readFileSync(store.file, 'utf8')).toBe(before);
    expect(buildUiState(again, extras).counts.apps).toBe(2);
  });

  it('a partial enumeration keeps unseen earlier entries as stale; other sources are untouched', async () => {
    const collector = scripted(
      { context: mac, reports: [report('mac-applications', 'complete', [ff('128.0'), zoom]), report('mac-user-applications', 'complete', [internal])] },
      { context: mac, reports: [report('mac-applications', 'partial', [ff('128.0')]), report('mac-user-applications', 'unavailable', [])] },
    );
    const { c } = setup(collector);
    await c.init();
    c.startScan();
    await settle(c);
    c.startScan();
    await settle(c);
    const ui = buildUiState(c, extras);
    expect(ui.lastScanCoverage).toBe('partial');
    expect(ui.apps.map((a) => [a.name, a.stale])).toEqual([
      ['Acme Payroll', true],
      ['Firefox', false],
      ['Zoom', true],
    ]);
    expect(ui.removed).toEqual([]); // nothing marked removed on partial/failed enumeration
    expect(ui.counts.staleApps).toBe(2);
  });

  it('a complete enumeration replaces that source only and reports confirmed removal', async () => {
    const collector = scripted(
      { context: mac, reports: [report('mac-applications', 'complete', [ff('128.0'), zoom]), report('mac-user-applications', 'complete', [internal])] },
      { context: mac, reports: [report('mac-applications', 'complete', [ff('128.0')]), report('mac-user-applications', 'unavailable', [])] },
    );
    const { c } = setup(collector);
    await c.init();
    c.startScan();
    await settle(c);
    c.startScan();
    await settle(c);
    const ui = buildUiState(c, extras);
    expect(ui.removed.map((r) => r.name)).toEqual(['Zoom']);
    expect(ui.apps.find((a) => a.name === 'Acme Payroll')!.stale).toBe(true);
  });
});

describe('assessment reconciliation', () => {
  const firefoxAvailable = (i: { key: string; installedVersion: string }) =>
    i.installedVersion === '129.0.2'
      ? { key: i.key, state: 'assessed', updateStatus: 'current', priority: 'none', checkedAt: '2026-12-17T16:00:00Z' }
      : { key: i.key, state: 'assessed', updateStatus: 'available', priority: 'security_update', checkedAt: '2026-12-17T15:00:00Z', instructions: 'Help > About', vendorUrl: 'https://support.mozilla.org/x' };

  it('scan → action → update → rescan confirms the update', async () => {
    const collector = scripted(
      { context: mac, reports: [report('mac-applications', 'complete', [ff('128.0')])] },
      { context: mac, reports: [report('mac-applications', 'complete', [ff('129.0.2')])] },
    );
    const { c } = setup(collector, okCatalogueFetch(firefoxAvailable).fetchImpl);
    await c.init();
    c.startScan();
    await settle(c);
    let ui = buildUiState(c, extras);
    expect(ui.actions.map((a) => a.name)).toEqual(['Firefox']);
    expect(ui.actions[0]).toMatchObject({ instructions: 'Help > About', hasVendorLink: true });
    c.startScan();
    await settle(c);
    ui = buildUiState(c, extras);
    expect(ui.actions).toEqual([]);
    expect(ui.resolved).toMatchObject([{ name: 'Firefox', fromVersion: '128.0', toVersion: '129.0.2' }]);
  });

  it('offline rescan: persists the scan, never resolves, never attaches the old assessment to a new version', async () => {
    const collector = scripted(
      { context: mac, reports: [report('mac-applications', 'complete', [ff('128.0')])] },
      { context: mac, reports: [report('mac-applications', 'complete', [ff('129.0.2')])] },
    );
    let online = true;
    const ok = okCatalogueFetch(firefoxAvailable).fetchImpl;
    const fetchImpl = (async (u: string, i: RequestInit) => {
      if (!online) throw new TypeError('offline');
      return ok(u, i);
    }) as unknown as typeof fetch;
    const { c, store } = setup(collector, fetchImpl);
    await c.init();
    c.startScan();
    await settle(c);
    online = false;
    c.startScan();
    await settle(c);
    const ui = buildUiState(c, extras);
    expect(ui.lastEvent?.kind).toBe('scan_completed');
    expect(ui.lookupOutcome).toBe('failed');
    expect(ui.resolved).toEqual([]);
    expect(ui.apps[0]!.assessment).toMatchObject({ kind: 'not_assessed', reason: 'lookup_failed' });
    expect(ui.counts.appsChecked).toBe(0);
    const saved = JSON.parse(readFileSync(store.file, 'utf8'));
    expect(saved.lastScan.completedAt).toBeTruthy();
    expect(saved.lastLookup.assessedAt).toBeTruthy(); // the earlier online assessment time is kept
  });

  it('offline rescan of the SAME version shows the earlier result as historical', async () => {
    const collector = scripted({ context: mac, reports: [report('mac-applications', 'complete', [ff('128.0')])] });
    let online = true;
    const ok = okCatalogueFetch(firefoxAvailable).fetchImpl;
    const { c } = setup(collector, (async (u: string, i: RequestInit) => {
      if (!online) throw new TypeError('offline');
      return ok(u, i);
    }) as unknown as typeof fetch);
    await c.init();
    c.startScan();
    await settle(c);
    online = false;
    c.startScan();
    await settle(c);
    const ui = buildUiState(c, extras);
    expect(ui.actions[0]!.assessment).toMatchObject({ kind: 'assessed', historical: true });
  });

  it('pending results: "Check pending results" resubmits only pending items', async () => {
    let round = 0;
    const { fetchImpl, calls } = okCatalogueFetch((i) =>
      (i.identity as { id: string }).id === 'us.zoom.xos' && round === 0
        ? { key: i.key, state: 'pending', updateStatus: 'unknown', priority: 'unknown', checkedAt: '2026-12-17T15:00:00Z' }
        : { key: i.key, state: 'assessed', updateStatus: 'current', priority: 'none', checkedAt: '2026-12-17T15:00:00Z' },
    );
    const { c } = setup(scripted({ context: mac, reports: [report('mac-applications', 'complete', [ff('128.0'), zoom])] }), fetchImpl);
    await c.init();
    c.startScan();
    await settle(c);
    expect(buildUiState(c, extras).counts.appsPending).toBe(1);
    round = 1;
    c.refreshPending();
    await settle(c);
    expect(calls[1]!.body.items.map((i) => (i.identity as { id: string }).id)).toEqual(['us.zoom.xos']);
    expect(buildUiState(c, extras).counts.appsPending).toBe(0);
  });

  it('partial batch failure keeps those apps visibly unassessed', async () => {
    const many = Array.from({ length: 150 }, (_, i) => obs({ id: `a${i}`, version: `1.${i}`, publicId: { namespace: 'mac-bundle', id: 'org.mozilla.firefox' } }));
    let n = 0;
    const ok = okCatalogueFetch().fetchImpl;
    const { c } = setup(scripted({ context: mac, reports: [report('mac-applications', 'complete', many)] }), (async (u: string, i: RequestInit) =>
      ++n === 1 ? ok(u, i) : jsonResponse({ error: {} }, { status: 400 })) as unknown as typeof fetch);
    await c.init();
    c.startScan();
    await settle(c);
    const ui = buildUiState(c, extras);
    expect(ui.lookupOutcome).toBe('partial');
    expect(ui.lookupBatchesFailed).toBe(1);
    expect(ui.counts.appsChecked).toBe(100);
    expect(ui.counts.appsUnassessed).toBe(50);
  });

  it('a disk-full save never reports "saved" and keeps the previous file', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ct-coord-'));
    const collector = scripted({ context: mac, reports: [report('mac-applications', 'complete', [ff('128.0')])] });
    const store = new InventoryStore(dir, {
      writeTemp: async () => {
        throw Object.assign(new Error(), { code: 'ENOSPC' });
      },
      rename: async () => undefined,
    });
    const c = new ScanCoordinator({ store, collector, catalogue: null, canaries: { values: [] }, homeDir: '/h' });
    await c.init();
    c.startScan();
    await settle(c);
    expect(c.lastEvent?.kind).toBe('save_failed');
    expect(buildUiState(c, extras).saveFailed).toBe(true);
  });

  it('a corrupt store blocks scans until the user confirms a reset', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ct-coord-'));
    const { c, store } = setup(scripted({ context: mac, reports: [] }), null, dir);
    (await import('node:fs')).writeFileSync(store.file, '{broken');
    await c.init();
    expect(c.storeProblem).toBe('corrupt');
    expect(c.startScan()).toEqual({ accepted: false, reason: 'store_problem' });
    expect(await c.resetStore()).toBe(true);
    expect(c.startScan()).toEqual({ accepted: true });
    await settle(c);
  });

  it('never claims "up to date" when the catalogue is not configured; summary has null assessment and zero checked', async () => {
    const { c } = setup(scripted({ context: mac, reports: [report('mac-applications', 'complete', [ff('128.0'), internal])] }), null);
    await c.init();
    c.startScan();
    await settle(c);
    const ui = buildUiState(c, extras);
    expect(ui.lookupOutcome).toBe('not_configured');
    expect(ui.counts).toMatchObject({ appsChecked: 0, appsNeedingAction: 0, appsUnassessed: 2 });
    expect(summaryFromDoc(c.doc, ui.counts)).toMatchObject({ assessedAt: null, appsChecked: 0, appsNeedingAction: 0, appsUnassessed: 2 });
  });
});
