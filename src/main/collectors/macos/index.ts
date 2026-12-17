import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Observation, ReasonCode, SourceId, SourceReport, SourceScope } from '../../../shared/contracts/observation';
import { mapMacBundle } from '../../catalogue/identity-map';
import { cleanText, reasonFromError, ToolError } from '../run';
import { cancelledReport, type CollectorContext, type PlatformCollection } from '../types';
import { isDict, parsePlist, plistString } from './plist';

const MAX_DEPTH = 3; // e.g. /Applications/Vendor/Suite/App.app
const MAX_ENTRIES_PER_ROOT = 5000;
const MAX_PLIST_BYTES = 1024 * 1024;
/** Directory extensions that are bundles we must not descend into or report. */
const NON_APP_BUNDLE_EXT = /\.(framework|bundle|plugin|appex|xpc|kext|prefPane|qlgenerator|mdimporter|component|saver|wdgt)$/i;

export interface MacRoot {
  sourceId: Extract<SourceId, 'mac-applications' | 'mac-system-applications' | 'mac-user-applications'>;
  scope: SourceScope;
  dir: string;
}

export function macRoots(homeDir: string): MacRoot[] {
  return [
    { sourceId: 'mac-applications', scope: 'machine', dir: '/Applications' },
    { sourceId: 'mac-system-applications', scope: 'system', dir: '/System/Applications' },
    { sourceId: 'mac-user-applications', scope: 'user', dir: path.join(homeDir, 'Applications') },
  ];
}

export interface BundleInfo {
  bundleId?: string;
  name: string;
  version?: string;
  buildVersion?: string;
  masReceipt: boolean;
  plistReadable: boolean;
}

export async function readBundle(bundleDir: string): Promise<BundleInfo> {
  const fallbackName = path.basename(bundleDir).replace(/\.app$/i, '');
  const plistPath = path.join(bundleDir, 'Contents', 'Info.plist');
  let masReceipt = false;
  try {
    const st = await fs.lstat(path.join(bundleDir, 'Contents', '_MASReceipt', 'receipt'));
    masReceipt = st.isFile();
  } catch {
    /* no receipt */
  }
  try {
    const st = await fs.lstat(plistPath);
    if (!st.isFile() || st.size > MAX_PLIST_BYTES) return { name: fallbackName, masReceipt, plistReadable: false };
    const value = parsePlist(await fs.readFile(plistPath));
    if (!isDict(value)) return { name: fallbackName, masReceipt, plistReadable: false };
    return {
      bundleId: cleanText(plistString(value, 'CFBundleIdentifier'), 255),
      name:
        cleanText(plistString(value, 'CFBundleDisplayName'), 120) ??
        cleanText(plistString(value, 'CFBundleName'), 120) ??
        fallbackName,
      version: cleanText(plistString(value, 'CFBundleShortVersionString'), 128),
      buildVersion: cleanText(plistString(value, 'CFBundleVersion'), 128),
      masReceipt,
      plistReadable: true,
    };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EACCES' || (e as NodeJS.ErrnoException).code === 'EPERM') throw e;
    return { name: fallbackName, masReceipt, plistReadable: false };
  }
}

function localId(sourceId: string, bundleId: string | undefined, relPath: string): string {
  // The relative path only distinguishes parallel copies; it is hashed so no path is stored.
  const h = createHash('sha256').update(relPath).digest('hex').slice(0, 12);
  return `${sourceId}:${bundleId ?? 'unknown'}:${h}`;
}

export function bundleObservation(root: MacRoot, relPath: string, info: BundleInfo): Observation {
  const mapped = mapMacBundle(info.bundleId, info.version);
  const nativeId = info.bundleId && /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/.test(info.bundleId)
    ? { namespace: 'mac-bundle' as const, id: info.bundleId }
    : undefined;
  let provenance: Observation['provenance'] = 'unverified';
  let basis = nativeId ? 'bundle-id-unverified' : 'no-bundle-id';
  if (nativeId && root.sourceId === 'mac-system-applications' && nativeId.id.startsWith('com.apple.')) {
    provenance = 'verified';
    basis = 'apple-system-volume';
  } else if (nativeId && info.masReceipt) {
    provenance = 'verified';
    basis = 'mac-app-store-receipt';
  } else if (mapped) {
    provenance = 'mapped';
    basis = 'reviewed-identity-map';
  }
  return {
    id: localId(root.sourceId, info.bundleId, relPath),
    sourceId: root.sourceId,
    name: info.name,
    version: info.version,
    buildVersion: info.buildVersion,
    channel: mapped?.channel,
    kind: 'app',
    nativeId,
    provenance,
    provenanceBasis: basis,
    ...(provenance !== 'unverified' && nativeId ? { publicId: mapped?.publicId ?? nativeId } : {}),
  };
}

export async function walkRoot(root: MacRoot, signal: AbortSignal): Promise<SourceReport> {
  const observations: Observation[] = [];
  const reasons = new Set<ReasonCode>();
  let entries = 0;
  try {
    const st = await fs.lstat(root.dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { sourceId: root.sourceId, scope: root.scope, status: 'complete', observations: [], reasons: [] };
    }
  } catch (e) {
    const reason = reasonFromError(e);
    // A missing optional user Applications directory is empty coverage.
    if (reason === 'not_present') return { sourceId: root.sourceId, scope: root.scope, status: 'complete', observations: [], reasons: [] };
    return { sourceId: root.sourceId, scope: root.scope, status: 'unavailable', observations: [], reasons: [reason] };
  }

  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    let list: import('node:fs').Dirent[];
    try {
      list = await fs.readdir(dir, { withFileTypes: true });
    } catch (e) {
      reasons.add(reasonFromError(e) === 'permission_denied' ? 'permission_denied' : 'some_entries_unreadable');
      return;
    }
    for (const d of list) {
      if (signal.aborted) throw new ToolError('cancelled');
      if (++entries > MAX_ENTRIES_PER_ROOT) {
        reasons.add('entry_limit');
        return;
      }
      if (d.isSymbolicLink() || !d.isDirectory() || d.name.startsWith('.')) continue;
      const full = path.join(dir, d.name);
      const relPath = rel ? `${rel}/${d.name}` : d.name;
      if (/\.app$/i.test(d.name)) {
        // Bundle boundary: read its Info.plist and stop. Helper apps inside are never visited.
        try {
          observations.push(bundleObservation(root, relPath, await readBundle(full)));
        } catch (e) {
          reasons.add(reasonFromError(e) === 'permission_denied' ? 'permission_denied' : 'some_entries_unreadable');
        }
      } else if (!NON_APP_BUNDLE_EXT.test(d.name) && depth < MAX_DEPTH) {
        await walk(full, relPath, depth + 1);
      }
    }
  };

  try {
    await walk(root.dir, '', 1);
  } catch (e) {
    if (reasonFromError(e) === 'cancelled') return cancelledReport(root);
    throw e;
  }
  const r = [...reasons];
  return { sourceId: root.sourceId, scope: root.scope, status: r.length ? 'partial' : 'complete', observations, reasons: r };
}

export async function collectMacos(ctx: CollectorContext): Promise<PlatformCollection> {
  const reports = await Promise.all(macRoots(ctx.homeDir).map((root) => walkRoot(root, ctx.signal)));
  return { context: { platform: 'macos' }, reports };
}
