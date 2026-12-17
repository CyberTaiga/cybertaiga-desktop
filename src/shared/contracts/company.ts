import { z } from 'zod';

/**
 * Company channel wire contract (desktop spec §8, backend spec §3 "Pairing and
 * voluntary summary"). Completely separate from the catalogue contract: no shared
 * identifiers, headers or schemas.
 */

const isoUtc = z
  .string()
  .max(40)
  .refine((s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(s) && !Number.isNaN(Date.parse(s)));

export const pairingCreatedSchema = z.object({
  verificationUrl: z.string().max(2048),
  displayCode: z.string().regex(/^[A-Z0-9-]{4,16}$/),
  pollingToken: z.string().min(16).max(512),
  expiresAt: isoUtc,
  intervalSeconds: z.number().int().min(1).max(60),
});
export type PairingCreated = z.infer<typeof pairingCreatedSchema>;

export const pairingStatusSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending') }),
  z.object({ status: z.literal('denied') }),
  z.object({ status: z.literal('expired') }),
  z.object({
    status: z.literal('approved'),
    companyName: z.string().min(1).max(120),
    accessToken: z.string().min(16).max(2048),
    expiresAt: isoUtc,
  }),
]);
export type PairingStatus = z.infer<typeof pairingStatusSchema>;

/** The six summary fields. Nothing else: no software list, device label or IDs. */
export const scanSummarySchema = z
  .object({
    scannedAt: isoUtc,
    assessedAt: isoUtc.nullable(),
    coverage: z.enum(['complete', 'partial']),
    appsChecked: z.number().int().min(0).max(100_000),
    appsNeedingAction: z.number().int().min(0).max(100_000),
    appsUnassessed: z.number().int().min(0).max(100_000),
  })
  .strict()
  .refine((s) => s.appsNeedingAction <= s.appsChecked, { message: 'needing_action_exceeds_checked' })
  .refine((s) => s.assessedAt !== null || (s.appsChecked === 0 && s.appsNeedingAction === 0), {
    message: 'null_assessment_requires_zero_counts',
  });
export type ScanSummary = z.infer<typeof scanSummarySchema>;

export const summaryResponseSchema = z.object({
  disposition: z.enum(['stored', 'unchanged', 'older_ignored']),
});
export type SummaryDisposition = z.infer<typeof summaryResponseSchema>['disposition'];
