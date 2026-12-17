/**
 * Pure parsers for Linux inventory sources. Kept free of I/O so fixture tests can
 * exercise them exactly as they run on a native system.
 */

export interface OsRelease {
  id?: string;
  versionId?: string;
}

/** os-release(5): KEY=value with optional shell-style quoting. Only ID and VERSION_ID are used. */
export function parseOsRelease(text: string): OsRelease {
  const out: OsRelease = {};
  for (const raw of text.split('\n').slice(0, 200)) {
    const m = /^([A-Z_]+)=(.*)$/.exec(raw.trim());
    if (!m) continue;
    let v = m[2]!.trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    v = v.replace(/\\(["'$`\\])/g, '$1');
    if (m[1] === 'ID' && /^[a-z0-9._-]{1,32}$/.test(v)) out.id = v;
    if (m[1] === 'VERSION_ID' && /^[A-Za-z0-9._-]{1,32}$/.test(v)) out.versionId = v;
  }
  return out;
}

export interface DesktopEntry {
  name: string;
  visible: boolean;
}

/**
 * Parse a freedesktop .desktop file. Only [Desktop Entry] Type/Name/NoDisplay/Hidden
 * are read. Exec, TryExec and every other command-bearing key are ignored entirely.
 */
export function parseDesktopEntry(text: string): DesktopEntry | null {
  let inMain = false;
  let type: string | undefined;
  let name: string | undefined;
  let noDisplay = false;
  let hidden = false;
  for (const raw of text.split('\n').slice(0, 2000)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      inMain = line === '[Desktop Entry]';
      continue;
    }
    if (!inMain || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === 'Type') type = value;
    else if (key === 'Name') name = value;
    else if (key === 'NoDisplay') noDisplay = value === 'true';
    else if (key === 'Hidden') hidden = value === 'true';
    // Exec= and all other keys intentionally ignored.
  }
  if (type !== 'Application' || !name) return null;
  return { name, visible: !noDisplay && !hidden };
}

export interface DpkgPackage {
  /** binary:Package — may carry an :arch qualifier for Multi-Arch: same packages */
  binaryPackage: string;
  package: string;
  architecture: string;
  version: string;
  section: string;
}

export const DPKG_QUERY_FORMAT = '${db:Status-Abbrev}\\t${binary:Package}\\t${Package}\\t${Architecture}\\t${Version}\\t${Section}\\n';

/** Output of `dpkg-query -W -f=<DPKG_QUERY_FORMAT>`; only fully installed ("ii") packages. */
export function parseDpkgList(stdout: string): DpkgPackage[] {
  const out: DpkgPackage[] = [];
  for (const line of stdout.split('\n')) {
    const parts = line.split('\t');
    if (parts.length < 6) continue;
    const [status, binaryPackage, pkg, arch, version, section] = parts as [string, string, string, string, string, string];
    if (!status.startsWith('ii')) continue;
    if (!/^[a-z0-9][a-z0-9.+-]+(:[a-z0-9-]+)?$/.test(binaryPackage) || !pkg) continue;
    out.push({ binaryPackage, package: pkg, architecture: arch, version, section });
  }
  return out;
}

/** Output of `dpkg-query -S <path>...`: "pkg1, pkg2:arch: /path". Returns path → package names (no arch). */
export function parseDpkgSearch(stdout: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const line of stdout.split('\n')) {
    const idx = line.indexOf(': /');
    if (idx < 0) continue;
    const pkgs = line
      .slice(0, idx)
      .split(',')
      .map((p) => p.trim().replace(/:[a-z0-9-]+$/, ''))
      .filter((p) => /^[a-z0-9][a-z0-9.+-]+$/.test(p));
    if (line.startsWith('diversion by')) continue;
    out.set(line.slice(idx + 2), pkgs);
  }
  return out;
}

export interface AptPolicy {
  installed?: string;
  /** Origin URIs (scheme+host+path) that publish the installed version. */
  installedOrigins: string[];
}

/** Output of `LC_ALL=C apt-cache policy pkg...`. */
export function parseAptPolicy(stdout: string): Map<string, AptPolicy> {
  const out = new Map<string, AptPolicy>();
  let current: AptPolicy | null = null;
  let inInstalledVersion = false;
  for (const line of stdout.split('\n')) {
    const header = /^([a-z0-9][a-z0-9.+-]+)(:[a-z0-9-]+)?:$/.exec(line);
    if (header) {
      current = { installedOrigins: [] };
      out.set(header[1]!, current);
      inInstalledVersion = false;
      continue;
    }
    if (!current) continue;
    const installed = /^\s+Installed: (\S+)$/.exec(line);
    if (installed) {
      current.installed = installed[1] === '(none)' ? undefined : installed[1];
      continue;
    }
    const versionLine = /^ (\*\*\*| {3}) (\S+) -?\d+$/.exec(line);
    if (versionLine) {
      inInstalledVersion = versionLine[1] === '***';
      continue;
    }
    const origin = /^\s+-?\d+ (\S+)(\s|$)/.exec(line);
    if (origin && inInstalledVersion && origin[1] !== '/var/lib/dpkg/status') {
      current.installedOrigins.push(origin[1]!);
    }
  }
  return out;
}

/**
 * Official distribution archives only. A third-party or private repository is not
 * evidence that the package identity matches the distro's public package.
 */
const PUBLIC_DISTRO_ARCHIVE_HOSTS = [
  /^([a-z]{2}\.)?archive\.ubuntu\.com$/,
  /^security\.ubuntu\.com$/,
  /^old-releases\.ubuntu\.com$/, // official archive for end-of-life Ubuntu releases
  /^ports\.ubuntu\.com$/,
  /^deb\.debian\.org$/,
  /^security\.debian\.org$/,
  /^archive\.debian\.org$/, // official archive for end-of-life Debian releases
  /^ftp(\.[a-z]{2})?\.debian\.org$/,
];

export function isPublicDistroArchive(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    return PUBLIC_DISTRO_ARCHIVE_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

export interface RpmPackage {
  name: string;
  epoch?: string;
  version: string;
  release: string;
  arch: string;
  vendor?: string;
  signed: boolean;
}

export const RPM_QUERY_FORMAT = '%{NAME}\\t%{EPOCH}\\t%{VERSION}\\t%{RELEASE}\\t%{ARCH}\\t%{VENDOR}\\t%{SIGPGP:pgpsig}\\t%{RSAHEADER:pgpsig}\\n';

export function parseRpmList(stdout: string): RpmPackage[] {
  const out: RpmPackage[] = [];
  for (const line of stdout.split('\n')) {
    const p = line.split('\t');
    if (p.length < 8) continue;
    const [name, epoch, version, release, arch, vendor, sigpgp, rsaheader] = p as [
      string, string, string, string, string, string, string, string,
    ];
    if (!name || name === 'gpg-pubkey' || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(name)) continue;
    out.push({
      name,
      epoch: epoch && epoch !== '(none)' ? epoch : undefined,
      version,
      release,
      arch,
      vendor: vendor && vendor !== '(none)' ? vendor : undefined,
      signed: (sigpgp !== '(none)' && sigpgp !== '') || (rsaheader !== '(none)' && rsaheader !== ''),
    });
  }
  return out;
}

/** Full EVR as installed: preserves epoch and release. */
export function rpmEvr(p: RpmPackage): string {
  return `${p.epoch ? `${p.epoch}:` : ''}${p.version}-${p.release}`;
}

export const RPM_FILES_QUERY_FORMAT = '[%{FILENAMES}\\t%{NAME}\\t%{ARCH}\\n]';

const PUBLIC_RPM_VENDORS = new Set(['Fedora Project', 'Red Hat, Inc.', 'CentOS', 'AlmaLinux', 'Rocky Enterprise Software Foundation', 'openSUSE']);

export function isPublicRpmVendor(p: RpmPackage): boolean {
  return p.signed && p.vendor !== undefined && PUBLIC_RPM_VENDORS.has(p.vendor);
}

export interface FlatpakRef {
  application: string;
  branch: string;
  version?: string;
  arch: string;
  origin: string;
}

/** `flatpak list --app --columns=application,branch,version,arch,origin` (non-tty output is tab separated). */
export function parseFlatpakList(stdout: string): FlatpakRef[] {
  const out: FlatpakRef[] = [];
  for (const line of stdout.split('\n')) {
    const p = line.split('\t').map((s) => s.trim());
    if (p.length < 5) continue;
    const [application, branch, version, arch, origin] = p as [string, string, string, string, string];
    if (!/^[A-Za-z_][A-Za-z0-9_-]*(\.[A-Za-z_][A-Za-z0-9_-]*){2,}$/.test(application)) continue; // also skips headers
    out.push({ application, branch, version: version || undefined, arch, origin });
  }
  return out;
}

/** `flatpak remotes --columns=name,url` → remote name → URL. */
export function parseFlatpakRemotes(stdout: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const [name, url] = line.split('\t').map((s) => s.trim());
    if (name && url && /^[A-Za-z0-9._-]+$/.test(name)) out.set(name, url);
  }
  return out;
}

export function isFlathub(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'dl.flathub.org' || u.hostname === 'flathub.org');
  } catch {
    return false;
  }
}
