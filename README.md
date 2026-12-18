# CyberTaiga Desktop

An on-demand installed-software update checker for Windows, macOS and Linux. When the employee
clicks **Scan my computer**, it reads installed-app inventory locally, sends a minimized public
lookup to the CyberTaiga catalogue API, and shows which apps need an update and how to update
them. Optionally, an owner sets up an organization from the app and invites employees by email; each
employee joins with their emailed invite code and can share a six-number summary, only after previewing it.

The contract is `CyberTaiga_Desktop_Specification.md`. The production backend lives in a separate
repository. This repository contains the client, contract fixtures, and a **development-only
loopback mock** of the catalogue and account APIs.

> **Release status: not releasable.** Linux x64 has passed native confinement qualification on one
> host (Ubuntu 23.04, below). Windows and macOS are **unqualified**: their confinement and real-scan
> procedures are implemented and documented but have **not been run**. No build is signed.

## Requirements

- Node.js ≥ 22.13 and npm (the lockfile is committed; use `npm ci`).
- Linux: `gcc` (builds the Landlock launcher); `dpkg-deb`/`fakeroot` for .deb; `rpmbuild` for .rpm.
- Windows: a mingw-w64 `gcc` on PATH to build the AppContainer launcher; Windows 11 x64.
- macOS: Xcode command-line tools; an Apple Developer ID for signed/notarized builds.

## Commands

| Task | Command |
| --- | --- |
| Install | `npm ci` |
| Type check | `npm run typecheck` |
| Build (main, preload, renderer, OS launcher) | `npm run build` |
| Run the app with no backend (local scan only; apps are listed but not checked) | `npm start` |
| Run the app against the **mock** | `npm run dev:mock` |
| Run only the mock (catalogue :4517, account :4518) | `npm run mock` |
| Unit, fixture, contract, privacy and IPC tests (Vitest) | `npm test` |
| End-to-end journey tests (Electron and the mock; Linux: inside Landlock) | `npm run test:e2e` |
| All of the above | `npm run verify` |
| Native confinement and real-scan qualification (Linux automated) | `npm run test:native` |
| Package for the current OS | `npm run package` |
| Build installers for the current OS | `npm run make` |

### Run against the mock

```bash
npm run dev:mock
# Optional: replay a fixed inventory instead of this computer's apps (development only):
CYBERTAIGA_DEV_INVENTORY_FIXTURE=tests/fixtures/inventory/demo-macos.json npm run dev:mock
```

Whenever the app points at a loopback origin, the header shows a **Sample results** tag
("Development mode: using the local test service. These results are not real."). Mock hooks
(for manual testing) are on the mock's own ports:

```bash
curl -X POST 127.0.0.1:4517/__mock/fault -d '{"mode":"offline"}'   # offline|429|500|invalid_json|duplicate_rows|missing_rows|slow|bad_rows|none
curl 127.0.0.1:4518/__mock/outbox      # emails the backend would send: owner confirmation/sign-in codes, invite codes
curl -X POST 127.0.0.1:4518/__mock/revoke

# If 4517/4518 are taken (e.g. by a running dev:mock), the e2e suite can use other ports:
MOCK_CATALOGUE_PORT=4617 MOCK_ACCOUNT_PORT=4618 npm run test:e2e
```

### Run against a real backend

Development (unpackaged) runs read the origins from the environment. HTTPS is required, except
for plain-HTTP loopback for a backend running locally:

```bash
CYBERTAIGA_CATALOGUE_ORIGIN=https://catalogue.example.com \
CYBERTAIGA_ACCOUNT_ORIGIN=https://account.example.com \
npm start
```

To develop against the local backend repo instead of the mock, run it on ports 4527/4528 with
`MAIL_MODE=file`; the emailed codes then appear in its `var/mail/*.txt`:

```bash
CYBERTAIGA_CATALOGUE_ORIGIN=http://127.0.0.1:4527 CYBERTAIGA_ACCOUNT_ORIGIN=http://127.0.0.1:4528 npm start
```

Packaged builds read `resources/cybertaiga-config.json`, which is bundled at packaging time from
`build/cybertaiga-config.json` if that file exists:

```json
{ "catalogueOrigin": "https://catalogue.example.com", "accountOrigin": "https://account.example.com" }
```

Packaged builds accept **HTTPS only**, so they can never reach the mock. If no catalogue origin
is configured, the app still scans but says it "is not connected to an update service, so apps were
listed but not checked". It never shows mock data.

### Package each target

Each target is built **on its own OS**; cross-building is not supported.

```bash
# Linux x64  → out/make/deb/x64/*.deb, out/make/rpm/x64/*.rpm, out/make/zip/linux/x64/*.zip
npm run make
# Windows 11 x64 → out/make/squirrel.windows/x64/ (signed if WINDOWS_CERTIFICATE_FILE/PASSWORD are set)
npm run make
# macOS (Apple Silicon) → out/make/*.dmg + zip; App Sandbox entitlements require signing:
CYBERTAIGA_MAC_SIGN_IDENTITY=- npm run make                        # ad-hoc, local testing
CYBERTAIGA_MAC_SIGN_IDENTITY="Developer ID Application: …" \
  APPLE_ID=… APPLE_APP_SPECIFIC_PASSWORD=… APPLE_TEAM_ID=… npm run make   # release
```

Signing secrets come from the environment only. On Linux you can compile-check the Windows
launcher with `node tools/build-sandbox.mjs --windows-cross` (requires `x86_64-w64-mingw32-gcc`).

## Evidence by platform

Only checks that were actually performed are marked done. Date: 2026-12-17.

| Check | Linux x64 | Windows 11 x64 | macOS Apple Silicon |
| --- | --- | --- | --- |
| Collector fixture tests (`npm test`) | ✅ dpkg/apt, RPM, Flatpak, os-release, desktop entries | ✅ registry/AppX JSON parsing (run on Linux; the PowerShell script itself is not executed) | ✅ binary/XML plist, bundle mapping (run on Linux) |
| End-to-end journey with the mock (`npm run test:e2e`) | ✅ 20/20, run inside Landlock | ❌ not run | ❌ not run |
| Real scan of a real computer | ✅ Ubuntu 23.04: dpkg complete (2,783 packages, 80 apps). RPM/Flatpak absent; snap reported as not covered | ❌ not run | ❌ not run |
| Packaged build | ✅ .deb, .rpm and .zip built; fuses verified with `@electron/fuses read` | ⚠️ launcher **cross-compiled only**; the installer has not been built | ❌ not built |
| Confinement verification (OS-enforced) | ✅ Landlock ABI 3: dev, packaged and extracted-.deb runs; control run proves the probes detect writes; a packaged build with the launcher removed refuses to start | ❌ AppContainer launcher implemented, **unqualified** (`tests/native/windows/README.md`) | ❌ App Sandbox entitlements written, **unqualified** (`tests/native/macos/README.md`) |
| Installed from the package manager | ❌ not done (needs root; the .deb payload was extracted and run instead) | ❌ | ❌ |
| Code signing / notarization | ❌ unsigned | ❌ unsigned | ❌ unsigned, not notarized |
| Real backend (non-mock) | ❌ not run: no backend was available | ❌ | ❌ |

Linux qualification host: Ubuntu 23.04 (EOL), kernel 6.2, LSMs `lockdown,capability,landlock,yama,apparmor`,
Electron 45.8.1. Results JSON: `tests/native/results/linux-*.json`. Qualify at least one current LTS
(Ubuntu 24.04, Fedora) before release: Ubuntu 24.04's AppArmor restriction on unprivileged user
namespaces may affect Chromium's sandbox (see Known limits).

## How confinement works

| OS | Mechanism | Runtime-writable | How it is applied |
| --- | --- | --- | --- |
| Linux | Landlock (write-type rights; reads/exec unrestricted, so collectors can read package DBs) | the app data dir (`~/.config/CyberTaiga`), a private TMPDIR, `/dev/shm`, plus write-only `/dev/null`, `/dev/tty`, `/dev/pts`, `/proc` | `resources/cybertaiga-landlock` (C, `no_new_privs`). The packaged app re-execs itself through it and **refuses to run** if it is missing or the kernel lacks Landlock |
| Windows | AppContainer `CyberTaiga.Desktop`, `internetClient` capability only | `%APPDATA%\CyberTaiga` | `resources\cybertaiga-appcontainer.exe`. **Broker writes** (separate from runtime writes): it grants ACLs on the data dir (full) and the install dir (read/execute) |
| macOS | App Sandbox | the app container | Entitlements in `build/entitlements.mac.plist`; read-only exceptions for `/Applications`, `/System/Applications`, `~/Applications`. A packaged build that is not sandboxed refuses to start |

Native qualification uses a **test-only probe**. It runs only when `CYBERTAIGA_NATIVE_PROBE_DIR`
names a directory containing the exact harness marker file, and then writes only into that
directory and the data dir. The probe reads real inventory, then tries to write in the main
process, create a directory, write through a symlink, rename a file out of the data dir, and
write from a child process (on Windows also to `HKCU`). It also makes one permitted atomic
state save. A control run without confinement must show those writes succeeding.

Electron fuses in packaged builds: RunAsNode, NODE_OPTIONS and `--inspect` off; app loaded only
from an integrity-checked asar; cookie encryption on.

## Architecture

```
src/
  shared/contracts/   zod schemas + types used on both sides of every boundary
                      (observation, catalogue, company, inventory, ipc, channels)
  main/
    collectors/       windows/ (registry + AppX via fixed PowerShell script), macos/ (bounded walk,
                      plist parser), linux/ (dpkg/apt, rpm, flatpak, os-release); run.ts = trusted
                      tool resolution, no shell, bounded time/output, kill on abort
    catalogue/        eligibility.ts (allowlisted lookup items), identity-map.ts, client.ts
    company/          client.ts + session.ts + vault.ts (organization setup, confirm, sign-in, dashboard, join, summary upload, stored credentials)
    scan/             coordinator.ts (one active action, generation guard), reconcile.ts, view.ts
    storage/          store.ts (inventory.json: atomic, 0600, no symlinks, single writer)
    security/         window.ts (CSP, navigation/permission blocks), ipc.ts (sender + arg
                      validation), http.ts, confinement.ts, probe.ts (test-only)
  preload/            the `window.cybertaiga` bridge with fixed operations only
  renderer/           React UI; all strings in i18n/en.ts
mock/                 development-only loopback mock (never packaged)
tools/                dev runner, launcher build, sandbox launchers (C)
tests/                unit/ (Vitest), e2e/ (Playwright-Electron), native/, fixtures/
```

## Decisions (reversible, documented here)

- **Validation**: zod 4 schemas in `src/shared/contracts` are the executable contract for IPC, the
  catalogue, company requests and `inventory.json`. The preload imports only the dependency-free
  `channels.ts`, so it stays self-contained (`require("electron")` only).
- **Lookup items are built field by field** (`eligibility.ts`). Only `verified` or reviewed `mapped`
  identities are sent. Before sending, every request is re-validated against the strict schema and
  scanned for local canaries (hostname, username, home dir, machine-id). Unverified apps are sent
  only through a per-item **"Check this app once"** dialog that shows the exact JSON first.
- **Linux public identity**: a dpkg package counts as public only when `apt-cache policy` shows it
  installed from an official Ubuntu/Debian archive (`archive`/`security`/`old-releases.ubuntu.com`,
  `deb.debian.org` and similar). An RPM counts only when it is signed by a known distribution vendor.
  Flatpak counts only from Flathub. Packages from vendor repositories (e.g. Chrome's apt repo) stay
  local for now, pending a reviewed mapping list.
- **"App" vs. component on Linux**: a package is an app only if it owns a visible `.desktop` entry
  (`Exec=` lines are never parsed or run). Everything else is under "Show system components".
- **Snap** is reported as `format_not_covered`, never as "no apps".
- **Assessment key** = installation + version + channel + architecture + build + distro, so an old
  assessment can never attach to a changed version or channel.
- **Never "everything is up to date"**: the best headline is "No updates found among the apps we
  could check". A failed lookup shows "We couldn't check your apps for updates this time".
- **"Confirmed updated"** requires a fresh assessment in this scan reporting `current` for an item
  that previously needed action. A missing app after a complete source enumeration is "no longer
  found", never "fixed".
- **Organization credentials** (the owner's 7-day management token and the member's 365-day summary-only
  token) are encrypted with Electron `safeStorage` into `organization-credentials.bin` in the data dir and
  restored on launch; any `401` discards them. Without real OS encryption (e.g. Linux with no keyring)
  they stay in memory only. Codes are never written to disk.
- **Organization setup is unauthenticated, so the owner must confirm their email** (an emailed 8-character
  code entered in the app) before any invite is
  emailed or any code works. Otherwise the endpoint could be used to send mail to arbitrary addresses.
- **Invite codes are per invitee** (the server binds each code to one invited email), so a shared summary
  is attributed to the right person and a forwarded code can't impersonate a colleague.
- **No auto-update**: the Squirrel handler only creates and removes shortcuts. No update feed is configured.
- **GPU acceleration is off on Linux**, because the GPU process needs writes Landlock denies.
  The UI is simple enough to render in software.

## Known limits and open risks

- Windows and macOS **confinement is unqualified**. Specific risks to check first are listed in
  each native README, for example whether Chromium's renderer sandbox starts inside an AppContainer
  and whether PowerShell/AppX enumeration works from inside it. If either fails, the design must
  change; do not add `--no-sandbox` and do not run unconfined.
- Linux confinement restricts **writes only** (the spec's boundary). Reads remain unrestricted so
  that package databases can be read. Network is not restricted by Landlock ABI 3.
- On Linux, writes to `/dev/shm` (Chromium shared memory) and write-only access to `/proc` (Chromium
  OOM-score adjustment) are allowed. Probe coverage does not include `/dev/shm`.
- Ubuntu 24.04+ restricts unprivileged user namespaces via AppArmor; the deb ships Electron's
  setuid `chrome-sandbox` for this case, but this was **not tested** on 24.04.
- The mock's version comparator is crude and its catalogue is fictional; it is for contract and
  UX testing only, and says nothing about real catalogue coverage.
- `npm audit` reports 16 advisories (11 moderate, 5 high), all in **packaging tooling**
  (Electron Forge → node-gyp/tar, glob, image-size). Runtime dependencies: 0 (`npm audit --omit=dev`).
- Only English strings exist so far. Every string is in `src/renderer/i18n/en.ts`, ready for fr-CA.
