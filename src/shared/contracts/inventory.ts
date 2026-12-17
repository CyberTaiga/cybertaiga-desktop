import { z } from 'zod';
import {
  PRIORITIES,
  RESULT_STATES,
  UPDATE_STATUSES,
} from './catalogue';
import {
  REASON_CODES,
  SOURCE_IDS,
  SOURCE_SCOPES,
  SOURCE_STATUSES,
  observationSchema,
  osContextSchema,
} from './observation';

/**
 * inventory.json, format version 1 (desktop spec §5, §9).
 * Holds no secrets: company credentials live in memory only.
 */
export const INVENTORY_FORMAT_VERSION = 1;

const iso = z.string().max(40);

export const storedObservationSchema = observationSchema.extend({
  /** UTC time this observation was last confirmed by a complete or partial enumeration. */
  lastSeenAt: iso,
  /** True when the source's latest enumeration was partial/failed and this entry was not re-seen. */
  stale: z.boolean(),
});
export type StoredObservation = z.infer<typeof storedObservationSchema>;

export const sourceSnapshotSchema = z
  .object({
    scope: z.enum(SOURCE_SCOPES),
    lastStatus: z.enum(SOURCE_STATUSES),
    lastReasons: z.array(z.enum(REASON_CODES)).max(20),
    lastAttemptAt: iso,
    lastCompleteAt: iso.nullable(),
    observations: z.array(storedObservationSchema).max(50_000),
  })
  .strict();
export type SourceSnapshot = z.infer<typeof sourceSnapshotSchema>;

/** A catalogue result as stored locally, bound to the exact version/context it assessed. */
export const storedAssessmentSchema = z
  .object({
    state: z.enum(RESULT_STATES),
    updateStatus: z.enum(UPDATE_STATUSES),
    priority: z.enum(PRIORITIES),
    checkedAt: iso,
    /** Scan run that received this result; differs from lastScan.id → shown as "last checked previously". */
    receivedInScanId: z.string().max(64),
    latestApplicableVersion: z.string().max(128).optional(),
    minimumFixedVersion: z.string().max(128).optional(),
    summary: z.string().max(600).optional(),
    instructions: z.string().max(4000).optional(),
    vendorUrl: z.string().max(2048).optional(),
    evidenceUrl: z.string().max(2048).optional(),
    evidenceCheckedAt: iso.optional(),
  })
  .strict();
export type StoredAssessment = z.infer<typeof storedAssessmentSchema>;

export const lookupOutcomeSchema = z.enum([
  'complete', // every eligible batch answered
  'partial', // some batches failed
  'failed', // no batch answered (offline / outage)
  'not_configured', // no catalogue origin configured in this build
  'nothing_to_check', // zero eligible items → zero requests
]);
export type LookupOutcome = z.infer<typeof lookupOutcomeSchema>;

export const resolvedUpdateSchema = z
  .object({
    observationId: z.string().max(600),
    name: z.string().max(256),
    fromVersion: z.string().max(128),
    toVersion: z.string().max(128),
    at: iso,
  })
  .strict();
export type ResolvedUpdate = z.infer<typeof resolvedUpdateSchema>;

export const removedAppSchema = z
  .object({ observationId: z.string().max(600), name: z.string().max(256), at: iso })
  .strict();

export const inventoryDocSchema = z
  .object({
    formatVersion: z.literal(INVENTORY_FORMAT_VERSION),
    preferences: z
      .object({
        /** User has seen "What gets shared?" at least once. */
        disclosureSeen: z.boolean(),
      })
      .strict(),
    context: osContextSchema.nullable(),
    sources: z.partialRecord(z.enum(SOURCE_IDS), sourceSnapshotSchema),
    lastScan: z
      .object({
        id: z.string().max(64),
        startedAt: iso,
        completedAt: iso,
        coverage: z.enum(['complete', 'partial']),
      })
      .strict()
      .nullable(),
    lastLookup: z
      .object({
        /** Time of the last successful online assessment (any batch answered). Null if never. */
        assessedAt: iso.nullable(),
        attemptedAt: iso,
        outcome: lookupOutcomeSchema,
        batchesFailed: z.number().int().min(0),
        batchesTotal: z.number().int().min(0),
      })
      .strict()
      .nullable(),
    /** Keyed by assessmentKey(observation): installation identity + assessed version/context. */
    assessments: z.record(z.string().max(900), storedAssessmentSchema),
    resolved: z.array(resolvedUpdateSchema).max(500),
    removed: z.array(removedAppSchema).max(500),
  })
  .strict();
export type InventoryDoc = z.infer<typeof inventoryDocSchema>;

export function emptyInventory(): InventoryDoc {
  return {
    formatVersion: INVENTORY_FORMAT_VERSION,
    preferences: { disclosureSeen: false },
    context: null,
    sources: {},
    lastScan: null,
    lastLookup: null,
    assessments: {},
    resolved: [],
    removed: [],
  };
}
