import { z } from 'zod';

/**
 * Local observations: what a collector saw on this computer. These are for local
 * display and reconciliation only. They are NEVER serialized into a network
 * request; the catalogue lookup item is built separately, field by field
 * (see src/main/catalogue/eligibility.ts).
 */

export const PLATFORMS = ['windows', 'macos', 'linux'] as const;
export type Platform = (typeof PLATFORMS)[number];

export const SOURCE_IDS = [
  'win-uninstall-hkcu',
  'win-uninstall-hklm-64',
  'win-uninstall-hklm-32',
  'win-appx-user',
  'mac-applications',
  'mac-system-applications',
  'mac-user-applications',
  'linux-dpkg',
  'linux-rpm',
  'linux-flatpak-user',
  'linux-flatpak-system',
  'linux-snap',
  'fixture',
] as const;
export type SourceId = (typeof SOURCE_IDS)[number];

export const SOURCE_SCOPES = ['user', 'machine', 'system'] as const;
export type SourceScope = (typeof SOURCE_SCOPES)[number];

export const SOURCE_STATUSES = ['complete', 'partial', 'unavailable', 'cancelled'] as const;
export type SourceStatus = (typeof SOURCE_STATUSES)[number];

/** Sanitized reason codes. Never raw error text, paths or command output. */
export const REASON_CODES = [
  'not_present', // the package system / directory does not exist on this computer
  'permission_denied',
  'timeout',
  'output_limit',
  'entry_limit',
  'read_failed',
  'parse_failed',
  'tool_failed',
  'tool_untrusted',
  'cancelled',
  'format_not_covered', // e.g. Snap: present but outside v1 coverage
  'some_entries_unreadable',
  'provenance_unavailable',
  'desktop_entries_unavailable',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export const PUBLIC_NAMESPACES = ['mac-bundle', 'windows-appx', 'winget', 'deb', 'rpm', 'flatpak'] as const;
export type PublicNamespace = (typeof PUBLIC_NAMESPACES)[number];

/**
 * How we know (or don't) that an identity is public software.
 * - verified: trustworthy provenance scoped to this installation (distro archive origin,
 *   signed vendor RPM, Flathub remote, Mac App Store receipt, Microsoft Store signature,
 *   SIP-protected system app).
 * - mapped: matched by the small reviewed identity map (src/main/catalogue/identity-map.ts).
 * - unverified: stays local unless the user opts in for one item.
 */
export const PROVENANCE = ['verified', 'mapped', 'unverified'] as const;
export type Provenance = (typeof PROVENANCE)[number];

const shortText = z.string().max(256);

export const nativeIdentitySchema = z
  .object({
    namespace: z.enum(PUBLIC_NAMESPACES),
    id: z.string().min(1).max(256),
  })
  .strict();
export type NativeIdentity = z.infer<typeof nativeIdentitySchema>;

export const observationSchema = z
  .object({
    /** Local installation identity: stable across scans for the same installation. Never sent. */
    id: z.string().min(1).max(600),
    sourceId: z.enum(SOURCE_IDS),
    name: shortText.min(1),
    /** Local display only. Never sent unless the user approves a one-time name/publisher lookup. */
    publisher: shortText.optional(),
    /** Raw version string as the OS reports it. Missing = unknown. */
    version: z.string().max(128).optional(),
    buildVersion: z.string().max(128).optional(),
    architecture: z.string().max(32).optional(),
    channel: z.string().max(64).optional(),
    /** app = user-facing application. component = library, runtime, framework, system component. */
    kind: z.enum(['app', 'component']),
    /** Candidate identity in a public namespace. Being present does NOT make it public. */
    nativeId: nativeIdentitySchema.optional(),
    provenance: z.enum(PROVENANCE),
    /** Short code for why provenance was decided, for the details view. */
    provenanceBasis: z.string().max(64),
    /** Public identity to use for lookup when provenance is verified/mapped. */
    publicId: nativeIdentitySchema.optional(),
  })
  .strict();
export type Observation = z.infer<typeof observationSchema>;

export interface SourceReport {
  sourceId: SourceId;
  scope: SourceScope;
  status: SourceStatus;
  observations: Observation[];
  reasons: ReasonCode[];
}

export const osContextSchema = z
  .object({
    platform: z.enum(PLATFORMS),
    /** Public distribution ID and release from os-release (Linux only). */
    distroId: z.string().max(64).optional(),
    distroVersion: z.string().max(64).optional(),
  })
  .strict();
export type OsContext = z.infer<typeof osContextSchema>;
