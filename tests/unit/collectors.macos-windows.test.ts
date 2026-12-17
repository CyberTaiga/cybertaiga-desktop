import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { walkRoot, type MacRoot } from '../../src/main/collectors/macos';
import { isDict, parsePlist, PlistError } from '../../src/main/collectors/macos/plist';
import { WINDOWS_INVENTORY_SCRIPT, parseWindowsOutput } from '../../src/main/collectors/windows';

const fxDir = path.join(__dirname, '..', 'fixtures');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'ct-mac-'));
afterAll(() => {
  try {
    chmodSync(path.join(tmp, 'Applications', 'Locked'), 0o755);
  } catch {
    /* ignore */
  }
});

describe('plist parser', () => {
  for (const kind of ['binary', 'xml']) {
    it(`parses ${kind} plists`, () => {
      const v = parsePlist(readFileSync(path.join(fxDir, 'macos', `Info.${kind}.plist`)));
      expect(isDict(v)).toBe(true);
      if (!isDict(v)) return;
      expect(v['CFBundleIdentifier']).toBe('org.mozilla.firefox');
      expect(v['CFBundleShortVersionString']).toBe('128.0');
      expect(v['CFBundleVersion']).toBe('12824.6.25');
      expect(v['Unicode']).toBe('Café ünïcødé ✓');
      expect(v['Count']).toBe(42);
      expect(v['NSHighResolutionCapable']).toBe(true);
      expect(Array.isArray(v['CFBundleURLTypes'])).toBe(true);
      expect(v['Data']).toBeInstanceOf(Uint8Array);
    });
  }
  it('rejects malformed and truncated input', () => {
    expect(() => parsePlist(Buffer.from('bplist00garbage'))).toThrow(PlistError);
    expect(() => parsePlist(Buffer.from('<plist><dict><key>a</key>'))).toThrow(PlistError);
    expect(() => parsePlist(Buffer.from('not a plist'))).toThrow(PlistError);
    const bin = readFileSync(path.join(fxDir, 'macos', 'Info.binary.plist'));
    expect(() => parsePlist(bin.subarray(0, bin.length - 10))).toThrow();
  });
});

function makeApp(root: string, rel: string, plist: string | null) {
  const contents = path.join(root, rel, 'Contents');
  mkdirSync(contents, { recursive: true });
  if (plist) copyFileSync(path.join(fxDir, 'macos', plist), path.join(contents, 'Info.plist'));
  return contents;
}

describe('macOS bundle walker', () => {
  const apps = path.join(tmp, 'Applications');
  makeApp(apps, 'Firefox.app', 'Info.binary.plist');
  makeApp(apps, 'Vendor/Suite/Firefox Copy.app', 'Info.xml.plist'); // common subfolder, duplicate identity
  const inner = makeApp(apps, 'Internal Tool.app', 'Info.noversion.binary.plist');
  makeApp(path.dirname(inner), 'Helpers/Helper.app', 'Info.xml.plist'); // helper inside a bundle: must not be visited
  makeApp(apps, 'NoPlist.app', null);
  const store = makeApp(apps, 'Store App.app', 'Info.xml.plist');
  mkdirSync(path.join(store, '_MASReceipt'));
  writeFileSync(path.join(store, '_MASReceipt', 'receipt'), 'x');
  mkdirSync(path.join(tmp, 'elsewhere'), { recursive: true });
  makeApp(path.join(tmp, 'elsewhere'), 'Linked.app', 'Info.xml.plist');
  symlinkSync(path.join(tmp, 'elsewhere', 'Linked.app'), path.join(apps, 'Linked.app'));
  symlinkSync(path.join(tmp, 'elsewhere'), path.join(apps, 'LinkedDir'));
  makeApp(apps, 'a/b/c/d/TooDeep.app', 'Info.xml.plist');

  const root: MacRoot = { sourceId: 'mac-applications', scope: 'machine', dir: apps };

  it('reads bundles, stops at bundle boundaries, skips symlinks, bounds depth', async () => {
    const r = await walkRoot(root, new AbortController().signal);
    expect(r.status).toBe('complete');
    const names = r.observations.map((o) => o.name).sort();
    expect(names).toEqual(['Firefox', 'Firefox', 'Firefox', 'Internal Tool', 'NoPlist']);
    const ff = r.observations.filter((o) => o.nativeId?.id === 'org.mozilla.firefox');
    expect(new Set(ff.map((o) => o.id)).size).toBe(3); // distinct installs share identity but stay distinct
    expect(ff.every((o) => o.version === '128.0' && o.buildVersion === '12824.6.25')).toBe(true);
    const tool = r.observations.find((o) => o.name === 'Internal Tool')!;
    expect(tool).toMatchObject({ version: undefined, provenance: 'unverified' });
    expect(r.observations.some((o) => o.id.includes(tmp))).toBe(false); // no paths stored
    expect(r.observations.filter((o) => o.provenanceBasis === 'mac-app-store-receipt')).toHaveLength(1);
    expect(r.observations.filter((o) => o.provenanceBasis === 'reviewed-identity-map')).toHaveLength(2);
  });

  it('treats a missing user Applications folder as complete empty coverage', async () => {
    const r = await walkRoot({ sourceId: 'mac-user-applications', scope: 'user', dir: path.join(tmp, 'nope') }, new AbortController().signal);
    expect(r).toMatchObject({ status: 'complete', observations: [] });
  });

  it.skipIf(process.getuid?.() === 0)('reports a permission denial as partial coverage', async () => {
    const locked = path.join(apps, 'Locked');
    makeApp(locked, 'Hidden.app', 'Info.xml.plist');
    chmodSync(locked, 0o000);
    const r = await walkRoot(root, new AbortController().signal);
    chmodSync(locked, 0o755);
    expect(r.status).toBe('partial');
    expect(r.reasons).toContain('permission_denied');
  });

  it('only verifies com.apple.* on the sealed system volume', async () => {
    const sys = path.join(tmp, 'System', 'Applications');
    const c = makeApp(sys, 'Calculator.app', null);
    writeFileSync(
      path.join(c, 'Info.plist'),
      '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.apple.calculator</string><key>CFBundleShortVersionString</key><string>11.0</string></dict></plist>',
    );
    const r = await walkRoot({ sourceId: 'mac-system-applications', scope: 'system', dir: sys }, new AbortController().signal);
    expect(r.observations[0]).toMatchObject({ provenance: 'verified', provenanceBasis: 'apple-system-volume' });
    const fake = await walkRoot({ sourceId: 'mac-applications', scope: 'machine', dir: sys }, new AbortController().signal);
    expect(fake.observations[0]).toMatchObject({ provenance: 'unverified' });
  });
});

describe('Windows collector output', () => {
  const sample = readFileSync(path.join(fxDir, 'windows', 'inventory.json'), 'utf8');

  it('never uses Win32_Product and reads both registry views and AppX for the current user', () => {
    expect(WINDOWS_INVENTORY_SCRIPT).not.toMatch(/Win32_Product/i);
    expect(WINDOWS_INVENTORY_SCRIPT).not.toMatch(/winget/i);
    expect(WINDOWS_INVENTORY_SCRIPT).toMatch(/Registry64/);
    expect(WINDOWS_INVENTORY_SCRIPT).toMatch(/Registry32/);
    expect(WINDOWS_INVENTORY_SCRIPT).toMatch(/'CurrentUser'/);
    expect(WINDOWS_INVENTORY_SCRIPT).toMatch(/Get-AppxPackage\)/); // no -AllUsers
    expect(WINDOWS_INVENTORY_SCRIPT).not.toMatch(/AllUsers|Set-|Remove-|New-Item|\$args|\$env:/);
  });

  it('records per-user, machine 64/32-bit and AppX coverage separately', () => {
    const reports = parseWindowsOutput(sample);
    expect(reports.map((r) => [r.sourceId, r.scope, r.status])).toEqual([
      ['win-uninstall-hkcu', 'user', 'complete'],
      ['win-uninstall-hklm-64', 'machine', 'complete'],
      ['win-uninstall-hklm-32', 'machine', 'partial'],
      ['win-appx-user', 'user', 'complete'],
    ]);
    const all = reports.flatMap((r) => r.observations);
    const ff = all.find((o) => o.name.startsWith('Mozilla Firefox'))!;
    expect(ff).toMatchObject({ kind: 'app', provenance: 'mapped', publicId: { namespace: 'winget', id: 'Mozilla.Firefox' }, version: '128.0' });
    expect(all.find((o) => o.name === 'Microsoft Visual C++ 2022 X64 Minimum Runtime')!.kind).toBe('component');
    expect(all.find((o) => o.name === 'Security Update for Acme (KB123)')!.kind).toBe('component');
    expect(all.find((o) => o.name === 'Acme Payroll')).toMatchObject({ provenance: 'unverified', kind: 'app' });
    expect(all.find((o) => o.name === 'Microsoft.WindowsTerminal')).toMatchObject({ provenance: 'verified', publicId: { namespace: 'windows-appx', id: 'Microsoft.WindowsTerminal' } });
    expect(all.find((o) => o.name === 'Microsoft.VCLibs.140.00')!.kind).toBe('component');
    expect(all.find((o) => o.name === 'Microsoft.Windows.ShellExperienceHost')!.kind).toBe('component');
    expect(all.find((o) => o.name === 'Missing Version App')!.version).toBeUndefined();
    // The installer GUID stays in the local id only and is never a public identity.
    const msi = all.find((o) => o.id.includes('{'))!;
    expect(msi.publicId?.id ?? '').not.toContain('{');
  });

  it('handles single-object JSON (PowerShell collapses one-element arrays) and 32-bit Windows', () => {
    const one = JSON.stringify({
      is64: false,
      sources: {
        hkcu: { status: 'complete', reasons: [], items: { k: 'X', n: 'Only App', v: '1.0', p: 'Pub' } },
        hklm32: { status: 'unavailable', reasons: 'permission_denied', items: [] },
        appx: { status: 'unavailable', reasons: ['read_failed'] },
      },
    });
    const r = parseWindowsOutput('\uFEFF' + one);
    expect(r[0]!.observations).toHaveLength(1);
    expect(r[1]).toMatchObject({ sourceId: 'win-uninstall-hklm-64', status: 'unavailable', reasons: ['not_present'] });
    expect(r[2]).toMatchObject({ status: 'unavailable', reasons: ['permission_denied'] });
  });
});
