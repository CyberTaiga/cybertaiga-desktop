import { describe, expect, it } from 'vitest';
import { assessmentKey, buildConsentItem, planLookup } from '../../src/main/catalogue/eligibility';
import { lookupItemSchema } from '../../src/shared/contracts/catalogue';
import type { OsContext } from '../../src/shared/contracts/observation';
import { stored } from './helpers';

const linux: OsContext = { platform: 'linux', distroId: 'ubuntu', distroVersion: '24.04' };
const mac: OsContext = { platform: 'macos' };
const canaries = { values: ['jdoe-laptop.corp.example', '/home/jdoe', 'jdoe', 'd3adb33fmachineid'] };
const ALLOWED_ITEM_KEYS = new Set(['key', 'platform', 'identity', 'installedVersion', 'channel', 'architecture', 'buildVersion', 'distroId', 'distroVersion']);

describe('public lookup items are built field by field from an allowlist', () => {
  it('sends only allowlisted fields and never local identifiers, names, publishers or paths', () => {
    const o = stored({
      id: 'linux-dpkg:gimp:amd64',
      sourceId: 'linux-dpkg',
      name: 'GIMP on jdoe-laptop.corp.example',
      publisher: 'Acme Internal IT /home/jdoe',
      version: '2.10.36-3ubuntu0.24.04.1',
      architecture: 'amd64',
      nativeId: { namespace: 'deb', id: 'gimp' },
      publicId: { namespace: 'deb', id: 'gimp' },
      provenance: 'verified',
    });
    const plan = planLookup([o], linux, canaries);
    expect(plan.batches).toHaveLength(1);
    const item = plan.batches[0]![0]!;
    expect(item).toEqual({
      key: '1',
      platform: 'linux',
      identity: { namespace: 'deb', id: 'gimp' },
      installedVersion: '2.10.36-3ubuntu0.24.04.1',
      architecture: 'amd64',
      distroId: 'ubuntu',
      distroVersion: '24.04',
    });
    for (const k of Object.keys(item)) expect(ALLOWED_ITEM_KEYS.has(k)).toBe(true);
    const wire = JSON.stringify(plan.batches);
    for (const c of [...canaries.values, 'linux-dpkg', 'Acme', 'GIMP']) expect(wire).not.toContain(c);
  });

  it('keeps unverified identities local by default ("Public software identity unverified")', () => {
    const plan = planLookup(
      [
        stored({ id: 'a', provenance: 'unverified', nativeId: { namespace: 'mac-bundle', id: 'com.acme.payroll' } }),
        stored({ id: 'b', provenance: 'unverified', name: 'Acme Payroll', publisher: 'Acme' }),
      ],
      mac,
      canaries,
    );
    expect(plan.batches).toEqual([]);
    expect([...plan.keptLocal.values()]).toEqual(['identity_unverified', 'identity_unverified']);
  });

  it('skips missing or unsafe versions locally and excludes components and stale entries', () => {
    const plan = planLookup(
      [
        stored({ id: 'nov', version: undefined, publicId: { namespace: 'mac-bundle', id: 'org.mozilla.firefox' } }),
        stored({ id: 'bad', version: '1.0 (build 7)', publicId: { namespace: 'mac-bundle', id: 'org.mozilla.firefox' } }),
        stored({ id: 'lib', kind: 'component', publicId: { namespace: 'deb', id: 'libssl3' } }),
        stored({ id: 'old', stale: true, publicId: { namespace: 'mac-bundle', id: 'us.zoom.xos' } }),
      ],
      mac,
      canaries,
    );
    expect(plan.batches).toEqual([]);
    expect(plan.keptLocal.get(assessmentKey(stored({ id: 'nov', version: undefined }), mac))).toBe('version_unknown');
    expect([...plan.keptLocal.values()]).toContain('version_format_unsupported');
    expect(plan.keptLocal.size).toBe(2); // component and stale are not "kept local", they are not candidates at all
  });

  it('drops any item that would contain a canary value (username, hostname, home path, machine id)', () => {
    const plan = planLookup(
      [stored({ id: 'x', version: '1.0-jdoe', publicId: { namespace: 'mac-bundle', id: 'org.mozilla.firefox' } })],
      mac,
      canaries,
    );
    expect(plan.batches).toEqual([]);
  });

  it('sends distro fields only for distro-managed packages, buildVersion only for mac bundles', () => {
    const plan = planLookup(
      [
        stored({ id: 'f', architecture: 'x86_64', channel: 'stable', version: '129.0.2', publicId: { namespace: 'flatpak', id: 'org.mozilla.firefox' } }),
      ],
      linux,
      canaries,
    );
    const item = plan.batches[0]![0]!;
    expect(item.distroId).toBeUndefined();
    expect(item.distroVersion).toBeUndefined();
    expect(item).toMatchObject({ channel: 'stable', architecture: 'x86_64' });
    const m = planLookup([stored({ id: 'm', buildVersion: '12824.6.25', architecture: 'arm64', publicId: { namespace: 'mac-bundle', id: 'org.mozilla.firefox' } })], mac, canaries);
    expect(m.batches[0]![0]).toEqual({ key: '1', platform: 'macos', identity: { namespace: 'mac-bundle', id: 'org.mozilla.firefox' }, installedVersion: '1.0', buildVersion: '12824.6.25' });
  });

  it('deduplicates identical public tuples while keeping installations distinct locally', () => {
    const a = stored({ id: 'copy1', publicId: { namespace: 'mac-bundle', id: 'org.mozilla.firefox' }, version: '128.0' });
    const b = stored({ id: 'copy2', publicId: { namespace: 'mac-bundle', id: 'org.mozilla.firefox' }, version: '128.0' });
    const plan = planLookup([a, b], mac, canaries);
    expect(plan.batches[0]).toHaveLength(1);
    expect(plan.targets.get('0:1')).toEqual([assessmentKey(a, mac), assessmentKey(b, mac)]);
  });

  it('batches at most 100 items with request-local keys; empty inventory means zero requests', () => {
    const many = Array.from({ length: 101 }, (_, i) => stored({ id: `a${i}`, version: `1.${i}`, publicId: { namespace: 'mac-bundle', id: 'org.mozilla.firefox' } }));
    const plan = planLookup(many, mac, canaries);
    expect(plan.batches.map((b) => b.length)).toEqual([100, 1]);
    expect(plan.batches[0]![0]!.key).toBe('1');
    expect(plan.batches[0]![99]!.key).toBe('100');
    expect(plan.batches[1]![0]!.key).toBe('1');
    expect(planLookup([], mac, canaries).batches).toEqual([]);
    for (const b of plan.batches) for (const i of b) expect(lookupItemSchema.safeParse(i).success).toBe(true);
  });

  it('builds the minimum one-time consent item: package ID if any, else name + publisher, never paths', () => {
    const withId = buildConsentItem(stored({ id: 'a', provenance: 'unverified', nativeId: { namespace: 'mac-bundle', id: 'com.acme.payroll' } }), mac);
    expect(withId).toEqual({ item: { platform: 'macos', identity: { namespace: 'mac-bundle', id: 'com.acme.payroll' }, installedVersion: '1.0' } });
    const named = buildConsentItem(stored({ id: 'b', provenance: 'unverified', name: 'Acme Payroll', publisher: 'Acme Corp' }), mac);
    expect(named).toEqual({ item: { platform: 'macos', identity: { name: 'Acme Payroll', publisher: 'Acme Corp' }, installedVersion: '1.0' } });
    expect(buildConsentItem(stored({ id: 'c', provenance: 'unverified', name: 'Tool', publisher: 'C:\\Users\\jdoe' }), mac)).toEqual({ reason: 'name_not_eligible' });
    expect(buildConsentItem(stored({ id: 'd', provenance: 'unverified', name: 'https://git.acme.internal/x', publisher: 'Acme' }), mac)).toEqual({ reason: 'name_not_eligible' });
  });

  it('binds assessments to version and context so they never transfer to a changed version', () => {
    const a = stored({ id: 'x', version: '1.0' });
    const b = stored({ id: 'x', version: '1.1' });
    const c = stored({ id: 'x', version: '1.0', channel: 'esr' });
    expect(new Set([assessmentKey(a, mac), assessmentKey(b, mac), assessmentKey(c, mac)]).size).toBe(3);
    const deb = stored({ id: 'linux-dpkg:x:amd64', sourceId: 'linux-dpkg' });
    expect(assessmentKey(deb, linux)).not.toBe(assessmentKey(deb, { ...linux, distroVersion: '24.10' }));
  });
});
