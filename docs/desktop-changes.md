# Desktop changes needed for the organization backend

Work list for `cybertaiga-desktop`, based on its commit `7b81fc9` ("updated design of user interface and flow of invitation").
The full API reference, with request and response bodies and error codes, is in [`organizations-api.md`](organizations-api.md).
The Mailgun and HTML email changes need nothing on the desktop.

**The biggest change: the desktop must remember tokens between launches.** Today `src/main/company/session.ts` keeps both tokens in memory only, and `shutdown()` drops them. That means an owner loses their dashboard and a member loses their membership every time the app closes. Desktop spec §8 also says memory-only, so update it too.

## 1. Shared contract: `src/shared/contracts/company.ts`

- **Join response:** add `email` to `organizationJoinedSchema`.
- **New response schemas:**
  - confirm: `organizationName`, `invitesSent`, `managementExpiresAt`
  - resend confirmation: `ownerConfirmation`
  - sign-in start: `signInToken`, `expiresAt`
  - sign-in verify: `organizationName`, `managementToken`, `managementExpiresAt`
  - dashboard: `organization` (`name`, `ownerEmail`, `confirmed`, `createdAt`, `memberLimit`) and `members`. Each member has `memberId`, `email`, `invitedAt`, `inviteExpiresAt`, `joinedAt` and the fields below.
    - `status`: `awaiting_owner_confirmation`, `invited`, `invite_expired` or `joined`
    - `inviteDelivery`: `queued`, `sent`, `failed` or null
    - `summary`: the six numbers plus `receivedAt`, or null
  - membership: `organizationName`, `email`, `joinedAt`, `expiresAt`
  - error body: `{ error: { code, message } }`
- **Codes:** `normalizeInviteCode` already accepts the 10-character invite codes (emailed as `XXXXX-XXXXX`). Add a normaliser for the 8-character confirmation and sign-in codes (emailed as `XXXX-XXXX`).

## 2. HTTP client: `src/main/company/client.ts`

- **`call()`:**
  - Support GET and DELETE with no body.
  - Accept `204` with an empty body; today anything other than 200 or 201 is `rejected`.
- **Errors:** read `error.code` from the response body instead of mapping by status alone.
  - `410` currently becomes `rejected`; it must mean "expired".
  - `403 confirmation_required` isn't a dead token, so it must not be treated as `unauthorized`.
- **New methods** (all under `/v1/organizations`):

  | Method | Request |
  | --- | --- |
  | `confirmOwner` | `POST /owner/confirm` |
  | `resendConfirmation` | `POST /owner/confirm/resend` |
  | `startSignIn` | `POST /owner/sign-in` |
  | `verifySignIn` | `POST /owner/sign-in/verify` |
  | `signOut` | `POST /owner/sign-out` |
  | `getDashboard` | `GET /owner` |
  | `resendInvite` | `POST /owner/members/:id/resend` |
  | `removeMember` | `DELETE /owner/members/:id` |
  | `deleteOrganization` | `DELETE /owner` |
  | `getMembership` | `GET /me` |
  | `leave` | `DELETE /me` |

## 3. Session logic: `src/main/company/session.ts`

- **Owner states:** today it goes `idle → creating → created`. It needs:
  - creation: `creating → awaiting_confirmation → confirming → signed_in`
  - sign-in: `signing_in` (email entered) → `awaiting_sign_in_code` → `signed_in`
- **Storing tokens:**
  - Keep the management token (7 days) and the member token (365 days) with Electron `safeStorage`, and restore them on launch.
  - `shutdown()` should cancel requests only, not forget tokens.
  - On any `401`, clear the stored token.
- **Member startup:** call `GET /me`. A `401` means they were removed, so clear the token and show the "removed" message.
- **`leave()`:** today it only forgets locally ("Nothing is sent"). It should call `DELETE /me`, which deletes their summary on the server, then clear the token.
- **Join errors:** today 404, 401 and `rejected` all become `invalid_code`. Split them:

  | Response | Meaning |
  | --- | --- |
  | `404 invite_not_found` | invalid code |
  | `410 invite_expired` | expired |
  | `409 invite_used` | already used |
  | `429 rate_limited` | too many attempts |

- **Create errors:** `409 organization_exists` should offer sign-in.
- **Invite errors:** handle `409 member_limit` and `429 invite_limit`. Before confirmation, invites are held, not sent.

## 4. IPC: `src/shared/contracts/ipc.ts`, `channels.ts`, `src/preload/preload.ts`

- **`CompanyView.owner`:** add the new states, the dashboard data and `confirmed`.
- **`CompanyView.member`:** add `email`.
- **`OrgError`:** add `invite_expired`, `invite_used`, `code_expired`, `too_many_attempts`, `organization_exists`, `member_limit`, `invite_limit`, `confirmation_required`.
- **New channels:** confirm, resend confirmation, sign-in start and verify, sign-out, refresh dashboard, resend invite, remove member, delete organization.
- **Existing channels:** `ct:org-leave` now calls the server, and `ct:org-end-setup` becomes sign-out.

## 5. Screens: `src/renderer/components/Organization.tsx` and `src/renderer/i18n/en.ts`

- **After creating** (`en.ts:296` currently says "We sent a confirmation link…"): replace it with "Enter the code we emailed to {email}", a code field and "Send a new code". Show messages for wrong code, expired code and too many attempts.
- **Owner sign-in:** add an "Already set up an organization? Sign in" entry, with an email screen then a code screen. Also link to it from the `organization_exists` error.
- **Owner dashboard** (replaces `OwnerPanel`):
  - Each member's email and status.
  - The six summary numbers, or "No scan shared yet".
  - A warning when an invite email failed to deliver.
  - Actions: send new code, remove (with a confirm dialog), invite more (reuse `EmailChips`), delete organization (with a confirm dialog), sign out.
  - Refresh on open and with a button.
  - While the organization is unconfirmed, show "Invites will be sent after you confirm your email".
- **Join screen:**
  - The invite email says *"Open CyberTaiga, choose Organization, then Join"*, so the nav label "Organization" and a button labelled **Join** must exist.
  - Accept the code with or without the dash.
  - Expired message: "This code has expired. Ask the person who invited you to send a new one."
- **Member panel:** show "Member of {org} as {email}" and a Leave button.
- **Messages at `en.ts:272–273`:** they say "Enter your invite code again". Codes are single-use now, so they should say "Ask your organization owner for a new code".
- **Privacy text at `en.ts:248`:** add that the owner sees your email address along with the summary.

## 6. Mock server: `mock/server.ts`

- Replace the confirmation link (`/confirm`, `/__mock/confirm`) with a code.
- Add the new routes, the error codes and `410`, and remove the `/dashboard` HTML page.
- Alternatively, point the desktop at the real backend in development. Run it on ports 4527/4528 with `MAIL_MODE=file`, and the codes appear in `var/mail/*.txt`.

## 7. Tests and docs

- **Tests:** update the desktop tests such as `tests/unit/company-ipc-config.test.ts`.
- **Docs:** update desktop spec §8 (the flow and the memory-only rule), plus `CLAUDE.md` and `README.md`.
- **Keep the schema names:** the backend's contract tests (`tests/contracts/organization.contract.test.ts`) import the desktop's `organizationCreatedSchema`, `organizationJoinedSchema`, `invitesQueuedSchema` and `summaryResponseSchema` and check real responses against them. If these are renamed, update the backend tests too.
