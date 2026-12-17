import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectLinux, type LinuxHost } from '../../src/main/collectors/linux';
import {
  isPublicDistroArchive,
  parseAptPolicy,
  parseDesktopEntry,
  parseDpkgList,
  parseDpkgSearch,
  parseFlatpakList,
  parseOsRelease,
  parseRpmList,
  rpmEvr,
} from '../../src/main/collectors/linux/parsers';
import { ToolError } from '../../src/main/collectors/run';

const fx = (name: string) => readFileSync(path.join(__dirname, '..', 'fixtures', 'linux', name), 'utf8');

describe('Linux parsers', () => {
  it('reads public distro ID and release from os-release', () => {
    expect(parseOsRelease(fx('os-release.ubuntu'))).toEqual({ id: 'ubuntu', versionId: '24.04' });
    expect(parseOsRelease(fx('os-release.fedora'))).toEqual({ id: 'fedora', versionId: '41' });
    expect(parseOsRelease('ID="bad id; rm -rf"\nVERSION_ID=1')).toEqual({ versionId: '1' });
  });

  it('parses desktop entries and ignores Exec entirely', () => {
    const e = parseDesktopEntry(fx('gimp.desktop'));
    expect(e).toEqual({ name: 'GNU Image Manipulation Program', visible: true });
    expect(JSON.stringify(e)).not.toContain('rm -rf');
    expect(JSON.stringify(e)).not.toContain('evil');
    expect(parseDesktopEntry(fx('hidden.desktop'))).toEqual({ name: 'Helper', visible: false });
    expect(parseDesktopEntry('[Desktop Entry]\nType=Link\nName=x')).toBeNull();
  });

  it('keeps only installed dpkg packages and preserves Debian epochs and revisions', () => {
    const pkgs = parseDpkgList(fx('dpkg-query-W.txt'));
    expect(pkgs.map((p) => p.binaryPackage)).toEqual(['firefox', 'libssl3t64:amd64', 'libssl3t64:i386', 'gimp', 'acme-internal', 'vlc']);
    expect(pkgs[0]!.version).toBe('1:1snap1-0ubuntu5');
    expect(pkgs.find((p) => p.package === 'gimp')!.version).toBe('2.10.36-3ubuntu0.24.04.1');
  });

  it('maps desktop files to owning packages', () => {
    const m = parseDpkgSearch(fx('dpkg-query-S.txt'));
    expect(m.get('/usr/share/applications/gimp.desktop')).toEqual(['gimp']);
    expect(m.get('/usr/share/applications/vlc.desktop')).toEqual(['vlc-bin', 'vlc']);
    expect(m.has('/usr/share/applications/x.desktop')).toBe(false);
  });

  it('reads apt origins of the installed version only', () => {
    const p = parseAptPolicy(fx('apt-cache-policy.txt'));
    expect(p.get('gimp')!.installedOrigins.every(isPublicDistroArchive)).toBe(true);
    expect(p.get('acme-internal')!.installedOrigins).toEqual(['https://apt.acme.internal/debian']);
    expect(p.get('vlc')!.installedOrigins).toEqual([]); // installed version is a local build not in the archive
    expect(isPublicDistroArchive('http://old-releases.ubuntu.com/ubuntu')).toBe(true);
    expect(isPublicDistroArchive('http://ppa.launchpadcontent.net/x/y/ubuntu')).toBe(false);
    expect(isPublicDistroArchive('http://user:pw@archive.ubuntu.com/ubuntu')).toBe(false);
  });

  it('parses RPM with epoch, release and parallel installs', () => {
    const pkgs = parseRpmList(fx('rpm-qa.txt'));
    expect(pkgs.some((p) => p.name === 'gpg-pubkey')).toBe(false);
    const perl = pkgs.find((p) => p.name === 'perl-Time-Local')!;
    expect(rpmEvr(perl)).toBe('2:1.350-511.fc41');
    expect(pkgs.filter((p) => p.name === 'kernel-core').map(rpmEvr)).toEqual(['6.11.4-301.fc41', '6.11.5-300.fc41']);
    expect(pkgs.find((p) => p.name === 'acme-tool')!.signed).toBe(false);
  });

  it('parses flatpak lists including branch and missing version', () => {
    const refs = parseFlatpakList(fx('flatpak-list-user.txt'));
    expect(refs).toHaveLength(3);
    expect(refs[1]).toMatchObject({ application: 'org.mozilla.firefox', branch: 'beta', version: '130.0b3' });
    expect(refs[2]!.version).toBeUndefined();
    expect(parseFlatpakList('Application ID\tBranch\tVersion\tArch\tOrigin\n')).toEqual([]);
  });
});

/** Fixture host: answers fixed argv invocations with recorded outputs. */
function fixtureHost(opts: {
  tools: string[];
  osRelease?: string;
  desktop?: Record<string, string>;
  desktopComplete?: boolean;
  fail?: Record<string, ToolError>;
  snap?: boolean;
}): LinuxHost & { calls: string[][] } {
  const calls: string[][] = [];
  const outputs: [RegExp, string][] = [
    [/^dpkg-query -W/, fx('dpkg-query-W.txt')],
    [/^dpkg-query -S/, fx('dpkg-query-S.txt')],
    [/^apt-cache policy/, fx('apt-cache-policy.txt')],
    [/^rpm -qa --qf %\{NAME\}/, fx('rpm-qa.txt')],
    [/^rpm -qa --qf \[/, fx('rpm-files.txt')],
    [/^flatpak list --app --user/, fx('flatpak-list-user.txt')],
    [/^flatpak list --app --system/, fx('flatpak-list-system.txt')],
    [/^flatpak remotes/, fx('flatpak-remotes.txt')],
  ];
  return {
    calls,
    resolveTool: (n) => (opts.tools.includes(n) ? n : null),
    osRelease: async () => parseOsRelease(opts.osRelease ?? fx('os-release.ubuntu')),
    desktopIndex: async () => ({ entries: new Map(Object.entries(opts.desktop ?? {})), complete: opts.desktopComplete ?? true }),
    snapPresent: async () => opts.snap ?? false,
    run: async (exe, args, o) => {
      calls.push([exe, ...args]);
      const line = [exe, ...args].join(' ');
      const failure = Object.entries(opts.fail ?? {}).find(([k]) => line.startsWith(k));
      if (failure) throw failure[1];
      const out = outputs.find(([re]) => re.test(line))?.[1] ?? '';
      if (o.onLine) out.split('\n').forEach(o.onLine);
      return { stdout: out, exitCode: 0 };
    },
  };
}

const signal = new AbortController().signal;

describe('Linux collector (fixture host)', () => {
  it('identifies user-facing apps, filters libraries, and verifies provenance (Debian family)', async () => {
    const host = fixtureHost({
      tools: ['dpkg-query', 'apt-cache'],
      desktop: {
        '/usr/share/applications/gimp.desktop': 'GIMP',
        '/usr/share/applications/acme.desktop': 'Acme Payroll',
        '/usr/share/applications/vlc.desktop': 'VLC media player',
      },
      snap: true,
    });
    const r = await collectLinux({ signal, homeDir: '/home/x' }, host);
    expect(r.context).toEqual({ platform: 'linux', distroId: 'ubuntu', distroVersion: '24.04' });
    const dpkg = r.reports.find((x) => x.sourceId === 'linux-dpkg')!;
    expect(dpkg.status).toBe('complete');
    const byPkg = Object.fromEntries(dpkg.observations.map((o) => [o.id, o]));
    expect(byPkg['linux-dpkg:gimp:amd64']).toMatchObject({ kind: 'app', name: 'GIMP', provenance: 'verified', publicId: { namespace: 'deb', id: 'gimp' } });
    expect(byPkg['linux-dpkg:libssl3t64:amd64']).toMatchObject({ kind: 'component' }); // library filtered from app list
    expect(byPkg['linux-dpkg:libssl3t64:i386']).toBeDefined(); // multiarch kept distinct
    expect(byPkg['linux-dpkg:acme-internal:all']).toMatchObject({ kind: 'app', provenance: 'unverified' });
    expect(byPkg['linux-dpkg:acme-internal:all']!.publicId).toBeUndefined();
    expect(byPkg['linux-dpkg:vlc:amd64']).toMatchObject({ kind: 'app', provenance: 'unverified' }); // installed build not from archive
    expect(r.reports.find((x) => x.sourceId === 'linux-rpm')).toMatchObject({ status: 'unavailable', reasons: ['not_present'] });
    expect(r.reports.find((x) => x.sourceId === 'linux-snap')).toMatchObject({ status: 'unavailable', reasons: ['format_not_covered'] });
    // argv only; desktop paths passed as separate arguments; package names after "--"
    const apt = host.calls.find((c) => c[0] === 'apt-cache')!;
    expect(apt.slice(0, 3)).toEqual(['apt-cache', 'policy', '--']);
  });

  it('marks the dpkg source partial (not complete) when app identification fails', async () => {
    const host = fixtureHost({ tools: ['dpkg-query', 'apt-cache'], desktopComplete: false, desktop: {} });
    const r = await collectLinux({ signal, homeDir: '/h' }, host);
    expect(r.reports.find((x) => x.sourceId === 'linux-dpkg')).toMatchObject({ status: 'partial', reasons: ['desktop_entries_unavailable'] });
  });

  it('reports a denied source as unavailable with a sanitized reason', async () => {
    const host = fixtureHost({ tools: ['dpkg-query'], fail: { 'dpkg-query -W': new ToolError('permission_denied') } });
    const r = await collectLinux({ signal, homeDir: '/h' }, host);
    expect(r.reports.find((x) => x.sourceId === 'linux-dpkg')).toMatchObject({ status: 'unavailable', reasons: ['permission_denied'], observations: [] });
  });

  it('handles RPM systems: epochs/releases, parallel kernels, signed vendor provenance', async () => {
    const host = fixtureHost({
      tools: ['rpm'],
      osRelease: fx('os-release.fedora'),
      desktop: { '/usr/share/applications/org.mozilla.firefox.desktop': 'Firefox', '/usr/share/applications/acme.desktop': 'Acme' },
    });
    const r = await collectLinux({ signal, homeDir: '/h' }, host);
    const rpm = r.reports.find((x) => x.sourceId === 'linux-rpm')!;
    expect(rpm.status).toBe('complete');
    const ff = rpm.observations.find((o) => o.nativeId?.id === 'firefox')!;
    expect(ff).toMatchObject({ kind: 'app', version: '132.0-1.fc41', provenance: 'verified', architecture: 'x86_64' });
    expect(rpm.observations.filter((o) => o.nativeId?.id === 'kernel-core')).toHaveLength(2);
    expect(rpm.observations.find((o) => o.nativeId?.id === 'glibc')!.kind).toBe('component');
    expect(rpm.observations.find((o) => o.nativeId?.id === 'acme-tool')).toMatchObject({ kind: 'app', provenance: 'unverified' });
    expect(rpm.observations.find((o) => o.nativeId?.id === 'perl-Time-Local')!.version).toBe('2:1.350-511.fc41');
  });

  it('enumerates user and system Flatpak separately with branch and Flathub provenance', async () => {
    const host = fixtureHost({ tools: ['flatpak'] });
    const r = await collectLinux({ signal, homeDir: '/h' }, host);
    const user = r.reports.find((x) => x.sourceId === 'linux-flatpak-user')!;
    const system = r.reports.find((x) => x.sourceId === 'linux-flatpak-system')!;
    expect(user).toMatchObject({ status: 'complete', scope: 'user' });
    expect(system).toMatchObject({ status: 'complete', scope: 'system' });
    expect(user.observations.map((o) => o.channel)).toEqual(['stable', 'beta', 'stable']);
    expect(user.observations[0]).toMatchObject({ provenance: 'verified', publicId: { namespace: 'flatpak', id: 'org.mozilla.firefox' } });
    expect(user.observations[2]).toMatchObject({ provenance: 'unverified', version: undefined });
    expect(new Set(user.observations.map((o) => o.id)).size).toBe(3); // parallel branches stay distinct
    expect(system.observations.find((o) => o.nativeId?.id === 'org.libreoffice.LibreOffice')!.architecture).toBe('aarch64');
  });

  it('propagates cancellation as a cancelled source', async () => {
    const ac = new AbortController();
    ac.abort();
    const host = fixtureHost({ tools: ['dpkg-query'], fail: { 'dpkg-query -W': new ToolError('cancelled') } });
    const r = await collectLinux({ signal: ac.signal, homeDir: '/h' }, host);
    expect(r.reports.find((x) => x.sourceId === 'linux-dpkg')!.status).toBe('cancelled');
  });
});
