# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository status

v1 client is implemented. `CyberTaiga_Desktop_Specification.md` is the contract; README.md holds the
per-platform evidence table. Keep that table honest: Windows and macOS are unqualified until their
`tests/native/*/README.md` procedures have actually been run.

## Commands

- `npm ci`: install (lockfile committed; versions pinned)
- `npm run typecheck`: strict TS for node and web projects
- `npm run build`: main, preload, renderer, and the OS sandbox launcher (`build/bin/`)
- `npm start`: run (Linux: inside the Landlock launcher); `npm run dev:mock` runs against the loopback mock
- `npm test`: Vitest unit, fixture, contract, privacy and IPC tests (`tests/unit`); single file: `npx vitest run tests/unit/store.test.ts`
- `npm run test:e2e`: Playwright-Electron journeys against the mock (`tests/e2e`); `CYBERTAIGA_TEST_TMP` sets the scratch dir
- `npm run test:native`: native confinement and real-scan qualification (Linux automated; it also uses the packaged `out/` build when present)
- `npm run package` / `npm run make`: Electron Forge for the current OS
- `npm run verify`: typecheck + unit + e2e

## Architecture (spec §3)

An on-demand desktop scanner for Windows, macOS and Linux: it collects installed-app inventory locally, sends a minimized public lookup to a server-side catalogue API, and shows which apps need updating. An optional organization channel lets an owner set up an organization and invite employees by email, and lets a member who joined with their invite code share a summary. The production backend (Fastify/TypeScript/MongoDB) is a **separate repo**. This repo holds the client, contract fixtures, and a **development-only loopback mock** of the APIs.

Process/trust boundaries:
- **Renderer** (`src/renderer`): sandboxed, context-isolated, no Node and no raw IPC, strict CSP, packaged local content only, remote navigation and permission requests blocked.
- **Preload** (`src/preload`): narrow typed bridge with fixed operations only (get saved results, start/cancel scan, subscribe/unsubscribe to progress, refresh pending, open approved link, create / confirm / sign in / sign out organization, dashboard, invite / resend / remove member, delete organization, join / leave, share summary, clear data). Main validates the IPC sender and arguments.
- **Main** (`src/main`): serializes state changes and enforces network and disclosure policy. Subdirs: `scan`, `collectors/{windows,macos,linux}`, `catalogue`, `company`, `storage`, `security`.
- **Shared** (`src/shared/contracts`): types plus executable validators, used on both sides of every boundary.
- Tests: `tests/fixtures`, `tests/native`.

## Invariants that must hold

**Behaviour**
- Scans start only from an explicit user action. There is no scan on launch, timer, login, reconnect, organization setup or joining, and no background service, startup registration, auto-update, telemetry, crash upload, auto-patching, or installer download/execution.
- Production builds must never fall back to mock data. Do not ship with sandboxing disabled.
- A failed, partial or cancelled scan never marks software removed or a finding resolved. Unknown or failed checks never produce "everything is up to date".
- Ignore late replies from cancelled or superseded scans. Allow only one active scan.
- User-facing strings live in a locale resource (Canadian French will be added later).

**Collectors (§4)**
- Collectors take cancellation. Each returns a source id, scope, a status (`complete|partial|unavailable|cancelled`), observations and sanitized reason codes.
- Collectors make no network calls and use no shell interpolation. Use OS APIs or fixed argv invocations with trusted executable resolution, plus bounded time and output, and kill child processes on abort.
- Windows: read the HKCU and HKLM uninstall keys (both 32- and 64-bit views) and enumerate AppX packages for the current user. **Never use Win32_Product.** Don't require WinGet or admin.
- macOS: do a bounded walk of `/Applications`, `/System/Applications` and `~/Applications`. Parse binary and XML plists, stop at bundle boundaries, don't follow symlinks, and never launch an app.
- Linux: use `dpkg-query` and RPM (preserve Debian revisions and RPM epoch/release), Flatpak for both user and system, and `os-release`. Filter libraries and runtimes out of the default app list. Ignore `Exec=` lines.

**Privacy and disclosure (§6–7)**
- Keep the local observation (for display) separate from the public lookup item (for the API). Build the lookup item **field by field from an allowlist**, and never serialize raw observations.
- Never send paths, hostnames, usernames, machine IDs, publisher free text, or OS install GUIDs. A bundle ID or package name alone does not prove an app is public. Unverified identities stay local unless the user explicitly opts in for each item.
- The catalogue client and company client are fully separate: different headers, cookies, logging and schemas, and no identifier that could join their requests. Catalogue requests carry no credentials.

**Catalogue API** (`POST /v1/catalogue/check`)
- Batches hold ≤100 items, with ≤2 in flight. Use request-local keys ("1", "2"…). Empty inventory means zero requests.
- Use a 15s timeout and at most one retry. Honour `Retry-After` on 429. Never retry validation errors.
- Validate responses strictly: map results by key, ignore unsolicited keys, reject duplicates, mark missing results unassessed, enforce size limits, and render all returned text inertly. Open only vetted HTTPS vendor links, through the system browser.
- Never attach an old assessment to a changed version or channel.

**Organization channel (§8)**
- Owner creates the organization in the app (name + work email + optional invitee emails). The server emails the owner an 8-character code, entered in the app; no invite is sent and no invite code works until the owner confirms. Owners can sign in on any computer with an emailed code. The owner dashboard lists members, status and shared summaries, and can resend codes, remove members and delete the organization.
- Each invitee gets their own emailed single-use 10-character code. Joining with it returns a 365-day, summary-only credential. Leaving calls `DELETE /me`.
- The management and member tokens are stored with Electron `safeStorage` (`src/main/company/vault.ts`), never in plain files, logs or `inventory.json`; memory only when no real OS encryption is available. Any 401 discards the token. Never write a code to disk.
- Map server errors by `error.code`, never by `message`.
- The summary is sent only after the user previews it and clicks "Share with my company". Uploads are idempotent; an older scan must not overwrite a newer report.

**Storage (§5, §9)**
- `inventory.json` lives in the per-user app data dir. It is versioned and schema-validated on load, and has a single writer. Writes go to a temporary file in the same directory followed by an atomic rename. Use owner-only permissions and reject symlinks and reparse points.
- Keep the previous completed state on cancel, write failure, disk full or crash. If the schema is corrupt or newer than supported, tell the user and get confirmation before resetting.
- A complete enumeration replaces only that source's snapshot. Partial or failed enumerations keep earlier entries, marked stale.
- Record scan time and assessment time separately, in UTC. Store no secrets in the JSON. Don't use SQLite.

**Confinement** is a per-OS release gate: AppContainer on Windows, App Sandbox on macOS, Landlock or equivalent on Linux. A platform stays "unqualified" until a native test proves it can both read inventory and is denied other writes. Never silently broaden privileges.

## Delivery honesty

Do not label mock integration or a native test that was never run as passing. The README needs a per-platform evidence table that distinguishes fixture tests, real scans, confinement checks and signing. Suggested build order (§10): native read and containment spikes → collectors and persistence → lookup adapter and fixtures → UI → pairing → packaging. Keep a working vertical slice at each step.
