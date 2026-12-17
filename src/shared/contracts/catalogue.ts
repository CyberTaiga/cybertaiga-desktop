import { z } from 'zod';
import { PLATFORMS, type PublicNamespace } from './observation';

/**
 * Catalogue API v1 wire contract: POST /v1/catalogue/check
 * (desktop spec §7, backend spec §3 "Public lookup").
 *
 * The request schema is strict and mirrors the server's: unknown properties are
 * rejected, identity is exactly one of {namespace,id} or {name,publisher}, and every
 * string is limited to a safe character allowlist. Items that do not satisfy these
 * rules are never sent; they stay local as "could not be assessed".
 */

export const CATALOGUE_LIMITS = {
  maxItemsPerBatch: 100,
  maxInFlight: 2,
  requestTimeoutMs: 15_000,
  maxResponseBytes: 512 * 1024,
  maxRequestBytes: 128 * 1024,
  /** Total time budget for one user action, including one retry and Retry-After waits. */
  actionBudgetMs: 60_000,
} as const;

const NAMESPACE_ID_PATTERNS: Record<PublicNamespace, RegExp> = {
  'mac-bundle': /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/,
  'windows-appx': /^[A-Za-z0-9][A-Za-z0-9.-]{2,49}$/,
  winget: /^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9_+-]+)+$/,
  deb: /^[a-z0-9][a-z0-9.+-]{1,99}$/,
  rpm: /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/,
  flatpak: /^[A-Za-z_][A-Za-z0-9_-]*(\.[A-Za-z_][A-Za-z0-9_-]*){2,}$/,
};

export function isSafePublicId(namespace: PublicNamespace, id: string): boolean {
  return id.length <= 255 && NAMESPACE_ID_PATTERNS[namespace].test(id);
}

/** Debian epochs/revisions (1:2.3-1ubuntu1~22.04), RPM releases, plus signs, tildes. */
export const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+~:-]{0,63}$/;
const CHANNEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const ARCH_PATTERN = /^[A-Za-z0-9_]{1,16}$/;
const DISTRO_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const DISTRO_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
/** Approved name/publisher form: letters, digits and a few punctuation marks. No URLs, no paths. */
export const PUBLIC_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} .,_+&'()-]{0,99}$/u;

const namespacedIdentity = z
  .object({
    namespace: z.enum(['mac-bundle', 'windows-appx', 'winget', 'deb', 'rpm', 'flatpak']),
    id: z.string(),
  })
  .strict()
  .refine((v) => isSafePublicId(v.namespace, v.id), { message: 'unsafe_id' });

const namedIdentity = z
  .object({
    name: z.string().regex(PUBLIC_NAME_PATTERN),
    publisher: z.string().regex(PUBLIC_NAME_PATTERN),
  })
  .strict();

export const lookupIdentitySchema = z.union([namespacedIdentity, namedIdentity]);
export type LookupIdentity = z.infer<typeof lookupIdentitySchema>;

export const lookupItemSchema = z
  .object({
    key: z.string().regex(/^[1-9][0-9]{0,2}$/),
    platform: z.enum(PLATFORMS),
    identity: lookupIdentitySchema,
    installedVersion: z.string().regex(VERSION_PATTERN),
    channel: z.string().regex(CHANNEL_PATTERN).optional(),
    architecture: z.string().regex(ARCH_PATTERN).optional(),
    buildVersion: z.string().regex(VERSION_PATTERN).optional(),
    distroId: z.string().regex(DISTRO_ID_PATTERN).optional(),
    distroVersion: z.string().regex(DISTRO_VERSION_PATTERN).optional(),
  })
  .strict();
export type LookupItem = z.infer<typeof lookupItemSchema>;

export const checkRequestSchema = z
  .object({
    items: z.array(lookupItemSchema).min(1).max(CATALOGUE_LIMITS.maxItemsPerBatch),
  })
  .strict()
  .refine((r) => new Set(r.items.map((i) => i.key)).size === r.items.length, { message: 'duplicate_keys' });
export type CheckRequest = z.infer<typeof checkRequestSchema>;

/** Field-level validators the eligibility builder uses before constructing an item. */
export const fieldPatterns = {
  version: VERSION_PATTERN,
  channel: CHANNEL_PATTERN,
  architecture: ARCH_PATTERN,
  distroId: DISTRO_ID_PATTERN,
  distroVersion: DISTRO_VERSION_PATTERN,
} as const;

export const RESULT_STATES = ['assessed', 'pending', 'unsupported', 'ambiguous'] as const;
export type ResultState = (typeof RESULT_STATES)[number];
export const UPDATE_STATUSES = ['current', 'available', 'unknown'] as const;
export type UpdateStatus = (typeof UPDATE_STATUSES)[number];
export const PRIORITIES = ['urgent', 'security_update', 'routine', 'none', 'unknown'] as const;
export type Priority = (typeof PRIORITIES)[number];

const isoUtc = z
  .string()
  .max(40)
  .refine((s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(s) && !Number.isNaN(Date.parse(s)), {
    message: 'invalid_timestamp',
  });

/** Untrusted server text. Rendered inertly as plain text; never as HTML, never as a link. */
const serverText = (max: number) => z.string().max(max);

/**
 * One result row. Unknown extra properties in a row are stripped (forward-compatible)
 * and never used. A row that violates the contract is rejected for that key only.
 */
export const checkResultSchema = z
  .object({
    key: z.string().max(8),
    state: z.enum(RESULT_STATES),
    updateStatus: z.enum(UPDATE_STATUSES),
    priority: z.enum(PRIORITIES),
    checkedAt: isoUtc,
    latestApplicableVersion: serverText(128).optional(),
    minimumFixedVersion: serverText(128).optional(),
    summary: serverText(600).optional(),
    instructions: serverText(4000).optional(),
    vendorUrl: serverText(2048).optional(),
    evidenceUrl: serverText(2048).optional(),
    evidenceCheckedAt: isoUtc.optional(),
  })
  .refine((r) => r.state === 'assessed' || (r.updateStatus === 'unknown' && r.priority === 'unknown'), {
    message: 'non_assessed_must_be_unknown',
  });
export type CheckResult = z.infer<typeof checkResultSchema>;

export const checkResponseEnvelopeSchema = z.object({
  results: z.array(z.unknown()).max(CATALOGUE_LIMITS.maxItemsPerBatch * 2),
});
