import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Observation, ReasonCode, SourceReport } from '../../../shared/contracts/observation';
import { cleanText, reasonFromError, resolveTrustedTool, runTool, ToolError } from '../run';
import { cancelledReport, type CollectorContext, type PlatformCollection } from '../types';
import {
  DPKG_QUERY_FORMAT,
  RPM_FILES_QUERY_FORMAT,
  RPM_QUERY_FORMAT,
  isFlathub,
  isPublicDistroArchive,
  isPublicRpmVendor,
  parseAptPolicy,
  parseDesktopEntry,
  parseDpkgList,
  parseDpkgSearch,
  parseFlatpakList,
  parseFlatpakRemotes,
  parseOsRelease,
  parseRpmList,
  rpmEvr,
  type AptPolicy,
  type OsRelease,
} from './parsers';

/** Package-owned desktop entries. Only these identify user-facing distro packages. */
const SYSTEM_DESKTOP_DIRS = ['/usr/share/applications'];
const MAX_DESKTOP_FILES = 5000;
const MAX_DESKTOP_BYTES = 64 * 1024;

export async function readOsRelease(): Promise<OsRelease> {
  for (const p of ['/etc/os-release', '/usr/lib/os-release']) {
    try {
      const st = await fs.stat(p);
      if (!st.isFile() || st.size > 64 * 1024) continue;
      return parseOsRelease(await fs.readFile(p, 'utf8'));
    } catch {
      /* try next */
    }
  }
  return {};
}

export interface DesktopIndex {
  /** absolute path → visible display name (only visible Application entries) */
  entries: Map<string, string>;
  complete: boolean;
}

async function indexDesktopEntries(signal: AbortSignal): Promise<DesktopIndex> {
  const entries = new Map<string, string>();
  let complete = true;
  let count = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    let names: import('node:fs').Dirent[];
    try {
      names = await fs.readdir(dir, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') complete = false;
      return;
    }
    for (const d of names) {
      if (signal.aborted) throw new ToolError('cancelled');
      if (++count > MAX_DESKTOP_FILES) {
        complete = false;
        return;
      }
      const full = path.join(dir, d.name);
      if (d.isSymbolicLink()) continue; // never traverse links
      if (d.isDirectory() && depth < 2) await walk(full, depth + 1);
      else if (d.isFile() && d.name.endsWith('.desktop')) {
        try {
          const st = await fs.lstat(full);
          if (st.size > MAX_DESKTOP_BYTES) continue;
          const parsed = parseDesktopEntry(await fs.readFile(full, 'utf8'));
          const name = parsed?.visible ? cleanText(parsed.name, 120) : undefined;
          if (name) entries.set(full, name);
        } catch {
          complete = false;
        }
      }
    }
  };
  for (const dir of SYSTEM_DESKTOP_DIRS) await walk(dir, 0);
  return { entries, complete };
}

/** Host I/O used by the Linux collector; replaced by fixtures in tests. */
export interface LinuxHost {
  resolveTool(name: string): string | null;
  run: typeof runTool;
  osRelease(): Promise<OsRelease>;
  desktopIndex(signal: AbortSignal): Promise<DesktopIndex>;
  snapPresent(): Promise<boolean>;
}

export const realLinuxHost: LinuxHost = {
  resolveTool: (name) => resolveTrustedTool(name),
  run: runTool,
  osRelease: readOsRelease,
  desktopIndex: indexDesktopEntries,
  snapPresent: async () => {
    for (const p of ['/var/lib/snapd/snaps', '/snap/bin']) {
      try {
        await fs.access(p);
        return true;
      } catch {
        /* not present */
      }
    }
    return false;
  },
};

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function collectDpkg(ctx: CollectorContext, desktop: DesktopIndex, os: OsRelease, host: LinuxHost): Promise<SourceReport> {
  const base = { sourceId: 'linux-dpkg' as const, scope: 'system' as const };
  const exe = host.resolveTool('dpkg-query');
  if (!exe) return { ...base, status: 'unavailable', observations: [], reasons: ['not_present'] };
  const reasons: ReasonCode[] = [];
  let packages;
  try {
    const { stdout } = await host.run(exe, ['-W', `-f=${DPKG_QUERY_FORMAT}`], { signal: ctx.signal, timeoutMs: 30_000 });
    packages = parseDpkgList(stdout);
  } catch (e) {
    const reason = reasonFromError(e);
    if (reason === 'cancelled') return cancelledReport(base);
    return { ...base, status: 'unavailable', observations: [], reasons: [reason] };
  }

  // Map desktop entries to owning packages (argv only; paths are absolute so cannot be options).
  const appNames = new Map<string, string>();
  let ownershipComplete = desktop.complete;
  for (const paths of chunk([...desktop.entries.keys()], 300)) {
    try {
      const { stdout } = await host.run(exe, ['-S', ...paths], { signal: ctx.signal, okExitCodes: [0, 1], timeoutMs: 30_000 });
      for (const [p, pkgs] of parseDpkgSearch(stdout)) {
        const name = desktop.entries.get(p);
        for (const pkg of pkgs) if (name && !appNames.has(pkg)) appNames.set(pkg, name);
      }
    } catch (e) {
      if (reasonFromError(e) === 'cancelled') return cancelledReport(base);
      ownershipComplete = false;
    }
  }
  if (!ownershipComplete) reasons.push('desktop_entries_unavailable');

  // Provenance for user-facing packages: installed version must come from an official distro archive.
  const appPkgs = [...new Set(packages.filter((p) => appNames.has(p.package)).map((p) => p.package))];
  const policies = new Map<string, AptPolicy>();
  const apt = host.resolveTool('apt-cache');
  let provenanceKnown = apt !== null;
  if (apt) {
    for (const names of chunk(appPkgs, 200)) {
      try {
        const { stdout } = await host.run(apt, ['policy', '--', ...names], { signal: ctx.signal, timeoutMs: 30_000 });
        for (const [k, v] of parseAptPolicy(stdout)) policies.set(k, v);
      } catch (e) {
        if (reasonFromError(e) === 'cancelled') return cancelledReport(base);
        provenanceKnown = false;
      }
    }
  }
  if (!provenanceKnown) reasons.push('provenance_unavailable');

  const observations: Observation[] = packages.map((p) => {
    const displayName = appNames.get(p.package);
    const kind = displayName ? 'app' : 'component';
    const nativeId = { namespace: 'deb' as const, id: p.package };
    const policy = policies.get(p.package);
    const verified =
      kind === 'app' && policy?.installed === p.version && policy.installedOrigins.some(isPublicDistroArchive) && !!os.id;
    return {
      id: `linux-dpkg:${p.package}:${p.architecture}`,
      sourceId: 'linux-dpkg',
      name: displayName ?? p.package,
      version: cleanText(p.version, 128),
      architecture: cleanText(p.architecture, 32),
      kind,
      nativeId,
      provenance: verified ? 'verified' : 'unverified',
      provenanceBasis: kind === 'component' ? 'component' : verified ? 'distro-archive' : policy ? 'not-from-distro-archive' : 'provenance-unavailable',
      ...(verified ? { publicId: nativeId } : {}),
    } satisfies Observation;
  });
  return { ...base, status: ownershipComplete ? 'complete' : 'partial', observations, reasons };
}

async function collectRpm(ctx: CollectorContext, desktop: DesktopIndex, os: OsRelease, host: LinuxHost): Promise<SourceReport> {
  const base = { sourceId: 'linux-rpm' as const, scope: 'system' as const };
  const exe = host.resolveTool('rpm');
  if (!exe) return { ...base, status: 'unavailable', observations: [], reasons: ['not_present'] };
  let packages;
  try {
    const { stdout } = await host.run(exe, ['-qa', '--qf', RPM_QUERY_FORMAT], { signal: ctx.signal, timeoutMs: 60_000 });
    packages = parseRpmList(stdout);
  } catch (e) {
    const reason = reasonFromError(e);
    if (reason === 'cancelled') return cancelledReport(base);
    return { ...base, status: 'unavailable', observations: [], reasons: [reason] };
  }
  // An rpm binary on a dpkg system with an empty database is not an RPM system.
  if (packages.length === 0) return { ...base, status: 'unavailable', observations: [], reasons: ['not_present'] };

  const reasons: ReasonCode[] = [];
  const appNames = new Map<string, string>(); // "name.arch" → display name
  let ownershipComplete = desktop.complete;
  try {
    await host.run(exe, ['-qa', '--qf', RPM_FILES_QUERY_FORMAT], {
      signal: ctx.signal,
      timeoutMs: 90_000,
      maxOutputBytes: 256 * 1024 * 1024,
      onLine: (line) => {
        if (!line.includes('/applications/')) return;
        const [file, name, arch] = line.split('\t');
        const display = file ? desktop.entries.get(file) : undefined;
        if (display && name && !appNames.has(`${name}.${arch}`)) appNames.set(`${name}.${arch}`, display);
      },
    });
  } catch (e) {
    if (reasonFromError(e) === 'cancelled') return cancelledReport(base);
    ownershipComplete = false;
  }
  if (!ownershipComplete) reasons.push('desktop_entries_unavailable');

  const observations: Observation[] = packages.map((p) => {
    const displayName = appNames.get(`${p.name}.${p.arch}`);
    const kind = displayName ? 'app' : 'component';
    const nativeId = { namespace: 'rpm' as const, id: p.name };
    const verified = kind === 'app' && isPublicRpmVendor(p) && !!os.id;
    const evr = rpmEvr(p);
    return {
      // Parallel installs (kernels, multilib) stay distinct locally.
      id: `linux-rpm:${p.name}:${evr}:${p.arch}`,
      sourceId: 'linux-rpm',
      name: displayName ?? p.name,
      version: cleanText(evr, 128),
      architecture: cleanText(p.arch, 32),
      publisher: kind === 'app' ? cleanText(p.vendor, 120) : undefined,
      kind,
      nativeId,
      provenance: verified ? 'verified' : 'unverified',
      provenanceBasis: kind === 'component' ? 'component' : verified ? 'distro-signed' : 'not-distro-signed',
      ...(verified ? { publicId: nativeId } : {}),
    } satisfies Observation;
  });
  return { ...base, status: ownershipComplete ? 'complete' : 'partial', observations, reasons };
}

async function collectFlatpak(ctx: CollectorContext, installation: 'user' | 'system', host: LinuxHost): Promise<SourceReport> {
  const base = {
    sourceId: installation === 'user' ? ('linux-flatpak-user' as const) : ('linux-flatpak-system' as const),
    scope: installation === 'user' ? ('user' as const) : ('system' as const),
  };
  const exe = host.resolveTool('flatpak');
  if (!exe) return { ...base, status: 'unavailable', observations: [], reasons: ['not_present'] };
  try {
    const flag = `--${installation}`;
    const list = await host.run(exe, ['list', '--app', flag, '--columns=application,branch,version,arch,origin'], {
      signal: ctx.signal,
      timeoutMs: 30_000,
    });
    let remotes = new Map<string, string>();
    const reasons: ReasonCode[] = [];
    try {
      remotes = parseFlatpakRemotes((await host.run(exe, ['remotes', flag, '--columns=name,url'], { signal: ctx.signal })).stdout);
    } catch (e) {
      if (reasonFromError(e) === 'cancelled') return cancelledReport(base);
      reasons.push('provenance_unavailable');
    }
    const observations: Observation[] = parseFlatpakList(list.stdout).map((ref) => {
      const nativeId = { namespace: 'flatpak' as const, id: ref.application };
      const verified = isFlathub(remotes.get(ref.origin));
      return {
        id: `${base.sourceId}:${ref.application}/${ref.arch}/${ref.branch}`,
        sourceId: base.sourceId,
        name: ref.application.split('.').pop() ?? ref.application,
        version: cleanText(ref.version, 128),
        architecture: cleanText(ref.arch, 32),
        channel: cleanText(ref.branch, 64),
        kind: 'app',
        nativeId,
        provenance: verified ? 'verified' : 'unverified',
        provenanceBasis: verified ? 'flathub' : 'non-flathub-remote',
        ...(verified ? { publicId: nativeId } : {}),
      } satisfies Observation;
    });
    return { ...base, status: 'complete', observations, reasons };
  } catch (e) {
    const reason = reasonFromError(e);
    if (reason === 'cancelled') return cancelledReport(base);
    return { ...base, status: 'unavailable', observations: [], reasons: [reason] };
  }
}

export async function collectLinux(ctx: CollectorContext, host: LinuxHost = realLinuxHost): Promise<PlatformCollection> {
  const os = await host.osRelease();
  let desktop: DesktopIndex;
  try {
    desktop = await host.desktopIndex(ctx.signal);
  } catch (e) {
    if (reasonFromError(e) !== 'cancelled') throw e;
    desktop = { entries: new Map(), complete: false };
  }
  const [dpkg, rpm, fpUser, fpSystem, snap] = await Promise.all([
    collectDpkg(ctx, desktop, os, host),
    collectRpm(ctx, desktop, os, host),
    collectFlatpak(ctx, 'user', host),
    collectFlatpak(ctx, 'system', host),
    host.snapPresent(),
  ]);
  return {
    context: { platform: 'linux', ...(os.id ? { distroId: os.id } : {}), ...(os.versionId ? { distroVersion: os.versionId } : {}) },
    reports: [
      dpkg,
      rpm,
      fpUser,
      fpSystem,
      ...(snap ? [{ sourceId: 'linux-snap' as const, scope: 'system' as const, status: 'unavailable' as const, observations: [], reasons: ['format_not_covered' as const] }] : []),
    ],
  };
}
