import { z } from 'zod';

/**
 * Organization channel wire contract (desktop spec §8). Completely separate from the
 * catalogue contract: no shared identifiers, headers or schemas.
 *
 * Flow:
 * 1. An owner creates an organization from the desktop with a name and their work email,
 *    optionally listing employee emails. The server emails the owner an 8-character
 *    confirmation code; once the owner enters it, each employee is emailed a 10-character
 *    invite code. The owner can later sign in on any computer with an emailed code.
 * 2. An employee enters their invite code in the desktop and receives a summary-only
 *    credential (stored with the OS credential store).
 * 3. The employee previews the six-number summary and chooses to share it.
 */

const isoUtc = z
  .string()
  .max(40)
  .refine((s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(s) && !Number.isNaN(Date.parse(s)));

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export const MAX_INVITES_PER_REQUEST = 50;

export const organizationNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((s) => !CONTROL.test(s), { message: 'control_characters' });

/** Deliberately simple: one @, no spaces or angle brackets, a dot in the domain. The server sends the email. */
export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:".]+$/);

/** Invite codes are 8–16 letters and digits; spaces and dashes typed by the user are ignored. */
export function normalizeInviteCode(input: string): string | null {
  const code = input.replace(/[\s-]/g, '').toUpperCase();
  return /^[A-Z0-9]{8,16}$/.test(code) ? code : null;
}

/** Owner confirmation and sign-in codes: 8 letters and digits, emailed as XXXX-XXXX. */
export function normalizeOwnerCode(input: string): string | null {
  const code = input.replace(/[\s-]/g, '').toUpperCase();
  return /^[A-Z0-9]{8}$/.test(code) ? code : null;
}

export const createOrganizationInputSchema = z
  .object({
    name: organizationNameSchema,
    ownerEmail: emailSchema,
    inviteEmails: z.array(emailSchema).max(MAX_INVITES_PER_REQUEST),
  })
  .strict();
export type CreateOrganizationInput = z.infer<typeof createOrganizationInputSchema>;

export const organizationCreatedSchema = z.object({
  organizationName: organizationNameSchema,
  /** The owner must confirm their email before any invite is sent or any code works. */
  ownerConfirmation: z.literal('email_sent'),
  invitesQueued: z.number().int().min(0).max(MAX_INVITES_PER_REQUEST),
  /** Owner credential. Before confirmation it only allows confirm, resend, dashboard, held invites and delete. */
  managementToken: z.string().min(16).max(2048),
  managementExpiresAt: isoUtc,
});
export type OrganizationCreated = z.infer<typeof organizationCreatedSchema>;

export const invitesQueuedSchema = z.object({ invitesQueued: z.number().int().min(0).max(MAX_INVITES_PER_REQUEST) });

export const organizationJoinedSchema = z.object({
  organizationName: organizationNameSchema,
  email: emailSchema,
  /** Summary-only credential for the invited member. Kept with the OS credential store. */
  accessToken: z.string().min(16).max(2048),
  expiresAt: isoUtc,
});
export type OrganizationJoined = z.infer<typeof organizationJoinedSchema>;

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

const token = z.string().min(16).max(2048);

export const ownerConfirmedSchema = z.object({
  organizationName: organizationNameSchema,
  invitesSent: z.number().int().min(0).max(100_000),
  managementExpiresAt: isoUtc,
});
export type OwnerConfirmed = z.infer<typeof ownerConfirmedSchema>;

export const confirmationResentSchema = z.object({ ownerConfirmation: z.literal('email_sent') });

export const signInStartedSchema = z.object({ signInToken: token, expiresAt: isoUtc });
export type SignInStarted = z.infer<typeof signInStartedSchema>;

export const signInVerifiedSchema = z.object({
  organizationName: organizationNameSchema,
  managementToken: token,
  managementExpiresAt: isoUtc,
});
export type SignInVerified = z.infer<typeof signInVerifiedSchema>;

export const memberStatusSchema = z.enum(['awaiting_owner_confirmation', 'invited', 'invite_expired', 'joined']);
export type MemberStatus = z.infer<typeof memberStatusSchema>;

export const sharedSummarySchema = z.object({
  scannedAt: isoUtc,
  assessedAt: isoUtc.nullable(),
  coverage: z.enum(['complete', 'partial']),
  appsChecked: z.number().int().min(0).max(100_000),
  appsNeedingAction: z.number().int().min(0).max(100_000),
  appsUnassessed: z.number().int().min(0).max(100_000),
  receivedAt: isoUtc,
});
export type SharedSummary = z.infer<typeof sharedSummarySchema>;

export const dashboardMemberSchema = z.object({
  memberId: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
  email: emailSchema,
  status: memberStatusSchema,
  invitedAt: isoUtc,
  inviteExpiresAt: isoUtc.nullable(),
  inviteDelivery: z.enum(['queued', 'sent', 'failed']).nullable(),
  joinedAt: isoUtc.nullable(),
  summary: sharedSummarySchema.nullable(),
});
export type DashboardMember = z.infer<typeof dashboardMemberSchema>;

export const dashboardSchema = z.object({
  organization: z.object({
    name: organizationNameSchema,
    ownerEmail: emailSchema,
    confirmed: z.boolean(),
    createdAt: isoUtc,
    memberLimit: z.number().int().min(0).max(1_000_000),
  }),
  members: z.array(dashboardMemberSchema).max(10_000),
});
export type Dashboard = z.infer<typeof dashboardSchema>;

export const membershipSchema = z.object({
  organizationName: organizationNameSchema,
  email: emailSchema,
  joinedAt: isoUtc,
  expiresAt: isoUtc,
});
export type Membership = z.infer<typeof membershipSchema>;

export const errorBodySchema = z.object({
  error: z.object({ code: z.string().max(64), message: z.string().max(1000).optional() }),
});
