import {
  CATALOGUE_LIMITS,
  PUBLIC_NAME_PATTERN,
  fieldPatterns,
  isSafePublicId,
  lookupItemSchema,
  type LookupIdentity,
  type LookupItem,
} from '../../shared/contracts/catalogue';
import type { StoredObservation } from '../../shared/contracts/inventory';
import type { NotAssessedReason } from '../../shared/contracts/ipc';
import type { NativeIdentity, Observation, OsContext } from '../../shared/contracts/observation';

/**
 * Disclosure policy (desktop spec §6). The lookup item is a NEW object built field by
 * field from the allowlist below. Raw observations are never spread or serialized.
 *
 * Sent:      platform, public identity, raw installed version, and only where relevant
 *            channel, architecture, buildVersion, distroId, distroVersion.
 * Never sent: local installation id, name/publisher (unless one-time consent), paths,
 *            registry keys/GUIDs, hostnames, usernames, machine/device/account ids.
 */

/** Installation identity plus the assessed version/context: an assessment never transfers to a changed version. */
export function assessmentKey(obs: Observation, context: OsContext | null): string {
  const distro =
    obs.sourceId === 'linux-dpkg' || obs.sourceId === 'linux-rpm'
      ? `${context?.distroId ?? ''}/${context?.distroVersion ?? ''}`
      : '';
  return [obs.id, obs.version ?? '', obs.channel ?? '', obs.architecture ?? '', obs.buildVersion ?? '', distro].join('|');
}

export interface DisclosureCanaries {
  /** Values that must never appear in an outgoing request (username, hostname, home dir...). */
  values: string[];
}

export interface LookupPlan {
  /** Deduplicated items, already split into transport batches with request-local keys "1".."100". */
  batches: LookupItem[][];
  /** batchIndex:key → assessment keys of every local installation sharing that tuple. */
  targets: Map<string, string[]>;
  /** assessmentKey → why this app is kept local (not looked up). */
  keptLocal: Map<string, NotAssessedReason>;
  eligibleAssessmentKeys: string[];
}

type ItemWithoutKey = Omit<LookupItem, 'key'>;

function includesCanary(item: ItemWithoutKey, canaries: DisclosureCanaries): boolean {
  const text = JSON.stringify(item).toLowerCase();
  return canaries.values.some((c) => c.length >= 4 && text.includes(c.toLowerCase()));
}

/** Build the item for a public namespaced identity. Returns a reason instead when it must stay local. */
export function buildPublicItem(
  obs: Observation,
  identity: NativeIdentity,
  context: OsContext,
): { item: ItemWithoutKey } | { reason: NotAssessedReason } {
  if (!obs.version) return { reason: 'version_unknown' };
  if (!fieldPatterns.version.test(obs.version)) return { reason: 'version_format_unsupported' };
  if (!isSafePublicId(identity.namespace, identity.id)) return { reason: 'identity_unverified' };

  const item: ItemWithoutKey = {
    platform: context.platform,
    identity: { namespace: identity.namespace, id: identity.id },
    installedVersion: obs.version,
  };
  if (obs.channel && fieldPatterns.channel.test(obs.channel)) item.channel = obs.channel;
  const packageNamespace = identity.namespace === 'deb' || identity.namespace === 'rpm';
  if ((packageNamespace || identity.namespace === 'flatpak') && obs.architecture && fieldPatterns.architecture.test(obs.architecture)) {
    item.architecture = obs.architecture;
  }
  if (identity.namespace === 'mac-bundle' && obs.buildVersion && fieldPatterns.version.test(obs.buildVersion)) {
    item.buildVersion = obs.buildVersion;
  }
  if (packageNamespace) {
    // Distro release matters for backports; it is not sent for unrelated lookups.
    if (!context.distroId || !fieldPatterns.distroId.test(context.distroId)) return { reason: 'identity_unverified' };
    item.distroId = context.distroId;
    if (context.distroVersion && fieldPatterns.distroVersion.test(context.distroVersion)) item.distroVersion = context.distroVersion;
  }
  return { item };
}

/**
 * Item for a single explicitly approved, one-time lookup of an unverified app. Uses the
 * minimum identity: its native package/bundle ID if it has one, else name + publisher.
 */
export function buildConsentItem(
  obs: Observation,
  context: OsContext,
): { item: ItemWithoutKey } | { reason: 'version_unknown' | 'version_format_unsupported' | 'name_not_eligible' } {
  if (!obs.version) return { reason: 'version_unknown' };
  if (!fieldPatterns.version.test(obs.version)) return { reason: 'version_format_unsupported' };
  if (obs.nativeId && isSafePublicId(obs.nativeId.namespace, obs.nativeId.id)) {
    const r = buildPublicItem(obs, obs.nativeId, context);
    if ('item' in r) return r;
  }
  if (!obs.publisher || !PUBLIC_NAME_PATTERN.test(obs.name) || !PUBLIC_NAME_PATTERN.test(obs.publisher)) {
    return { reason: 'name_not_eligible' };
  }
  const identity: LookupIdentity = { name: obs.name, publisher: obs.publisher };
  return { item: { platform: context.platform, identity, installedVersion: obs.version } };
}

export function planLookup(
  observations: readonly StoredObservation[],
  context: OsContext | null,
  canaries: DisclosureCanaries,
  opts: { onlyAssessmentKeys?: ReadonlySet<string>; consentObservationId?: string } = {},
): LookupPlan {
  const keptLocal = new Map<string, NotAssessedReason>();
  const tuples = new Map<string, { item: ItemWithoutKey; targets: string[] }>();
  const eligible: string[] = [];

  for (const obs of observations) {
    if (obs.kind !== 'app' || obs.stale) continue;
    const ak = assessmentKey(obs, context);
    if (opts.onlyAssessmentKeys && !opts.onlyAssessmentKeys.has(ak)) continue;
    if (opts.consentObservationId !== undefined && obs.id !== opts.consentObservationId) continue;
    if (!context) {
      keptLocal.set(ak, 'identity_unverified');
      continue;
    }
    let built: { item: ItemWithoutKey } | { reason: NotAssessedReason };
    if (opts.consentObservationId !== undefined) built = buildConsentItem(obs, context) as typeof built;
    else if (obs.provenance === 'unverified' || !obs.publicId) built = { reason: obs.version ? 'identity_unverified' : 'version_unknown' };
    else built = buildPublicItem(obs, obs.publicId, context);

    if ('reason' in built) {
      keptLocal.set(ak, built.reason === ('name_not_eligible' as NotAssessedReason) ? 'identity_unverified' : built.reason);
      continue;
    }
    // Final guard: re-validate against the strict wire schema and scan for canaries.
    const check = lookupItemSchema.safeParse({ key: '1', ...built.item });
    if (!check.success || includesCanary(built.item, canaries)) {
      keptLocal.set(ak, 'identity_unverified');
      continue;
    }
    eligible.push(ak);
    const tupleKey = JSON.stringify(built.item);
    const existing = tuples.get(tupleKey);
    if (existing) existing.targets.push(ak);
    else tuples.set(tupleKey, { item: built.item, targets: [ak] });
  }

  const batches: LookupItem[][] = [];
  const targets = new Map<string, string[]>();
  let current: LookupItem[] = [];
  for (const { item, targets: t } of tuples.values()) {
    if (current.length === CATALOGUE_LIMITS.maxItemsPerBatch) {
      batches.push(current);
      current = [];
    }
    const key = String(current.length + 1);
    current.push({ key, ...item });
    targets.set(`${batches.length}:${key}`, t);
  }
  if (current.length) batches.push(current);
  return { batches, targets, keptLocal, eligibleAssessmentKeys: eligible };
}
