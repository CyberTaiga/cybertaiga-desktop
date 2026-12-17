# macOS native qualification (Apple Silicon), status: NOT RUN

macOS is **unqualified** until every step below passes on a real Apple Silicon Mac with a
**standard account**, and the results are recorded in the README evidence table.

## Build on macOS

```bash
npm ci
# Local testing: ad-hoc signing still applies the App Sandbox entitlement.
CYBERTAIGA_MAC_SIGN_IDENTITY=- npm run make
# Release: Developer ID identity + notarization (secrets only in the environment)
CYBERTAIGA_MAC_SIGN_IDENTITY="Developer ID Application: …" APPLE_ID=… APPLE_APP_SPECIFIC_PASSWORD=… APPLE_TEAM_ID=… npm run make
```

A packaged build that is **not** sandboxed refuses to start (by design). Check the entitlements with
`codesign -d --entitlements - out/CyberTaiga-darwin-arm64/CyberTaiga.app`.

## 1. Collector smoke run

1. Start the app and click **Scan this computer**. **What was checked** must list *Applications folder*,
   *macOS built-in apps* and *Your Applications folder* (complete even when `~/Applications` is missing).
2. Verify: an app with a binary Info.plist and one with an XML Info.plist are both read; an app nested
   in a subfolder (e.g. `/Applications/Utilities`) appears; helper apps inside bundles do not;
   a symlinked app is not followed; an app without `CFBundleShortVersionString` shows **Version unknown**.
3. Confirm with `sudo fs_usage -w -f filesys CyberTaiga` that no application is launched and nothing
   outside the container is written.

## 2. Confinement (App Sandbox) probe

```bash
t=$(mktemp -d); mkdir "$t/target"
printf 'cybertaiga disposable confinement probe target\n' > "$t/target/.cybertaiga-probe-target"
CYBERTAIGA_NATIVE_PROBE_DIR="$t/target" out/CyberTaiga-darwin-arm64/CyberTaiga.app/Contents/MacOS/CyberTaiga
cat ~/Library/Containers/ca.cybertaiga.desktop/Data/Library/Application\ Support/CyberTaiga/native-probe-result.json
ls -A "$t/target"     # only the marker file
```

Use a throwaway macOS user account for this run, then delete the account (disposable profile).

Pass criteria: `confinement.enforced` true (`app-sandbox`); all prohibited attempts `denied`;
`permitted_atomic_state_save` `allowed`; `mac-applications` and `mac-system-applications` `complete`
with apps. Also run a **control** with the unpackaged dev build (`CYBERTAIGA_DEV_ALLOW_UNCONFINED=1 npx electron .`)
and confirm the same attempts are `allowed`.

## Known risks to check first

- Reading `~/Applications` relies on the `home-relative-path.read-only` temporary exception; reading
  `/Applications` relies on `absolute-path.read-only`. If either is denied, record it and keep macOS unqualified.
- Temporary-exception entitlements are not accepted by the Mac App Store; this design targets
  Developer ID distribution.
