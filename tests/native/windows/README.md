# Windows native qualification (Windows 11 x64), status: NOT RUN

Windows is **unqualified** until every step below passes on a real Windows 11 x64 machine
with a **standard (non-admin) account** and the results are recorded in the README evidence table.

## Build on Windows

```powershell
npm ci
npm run build                 # builds dist/ and, on win32, tools/sandbox/windows -> build/bin/cybertaiga-appcontainer.exe
                              # (needs mingw-w64 gcc on PATH, e.g. MSYS2 "mingw-w64-ucrt-x86_64-gcc")
npm run make                  # Squirrel installer in out/make/squirrel.windows/x64/
```

Signing: set `WINDOWS_CERTIFICATE_FILE` and `WINDOWS_CERTIFICATE_PASSWORD` in the environment
(never commit them). Without them the installer is an **unsigned development build**.

## 1. Collector smoke run (standard user, real inventory)

1. Install with the Squirrel `Setup.exe` as the standard user. Confirm no Run key, scheduled
   task or service was created (`Get-ScheduledTask`, `reg query HKCU\Software\Microsoft\Windows\CurrentVersion\Run`).
2. Start CyberTaiga, click **Scan this computer**, then open **What was checked**. Expect four sources:
   *Apps installed for you*, *for everyone (64-bit)*, *for everyone (32-bit)*, *Microsoft Store and packaged apps*.
3. Verify: a per-user install (e.g. VS Code user setup) and a machine-wide install (e.g. 7-Zip) both appear;
   an app with no DisplayVersion shows **Version unknown**; a Visual C++ runtime is hidden behind
   *Show system components*; the same product in HKCU and HKLM shows as two entries.
4. Stale retention: deny the account read access to one subkey under
   `HKLM\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall` (requires an admin to set up; run the scan as the standard user).
   Expect that source to be **Partly read**, and its earlier apps to stay listed as *Not re-confirmed*.
5. Confirm with Process Monitor that no `Win32_Product`/`msiexec` activity occurs during a scan.

## 2. Confinement (AppContainer) probe

The packaged app relaunches itself through `resources\cybertaiga-appcontainer.exe`, which creates
the `CyberTaiga.Desktop` AppContainer profile (internetClient capability only), grants the container
SID full control on `%APPDATA%\CyberTaiga` and read/execute on the install directory (**broker writes**,
recorded separately), and starts the app in the container.

Run in a **disposable profile**:

```powershell
$t = New-Item -ItemType Directory "$env:TEMP\ctprobe-$(Get-Random)"
New-Item -ItemType Directory "$t\target","$t\appdata" | Out-Null
Set-Content -NoNewline "$t\target\.cybertaiga-probe-target" "cybertaiga disposable confinement probe target`n"
$env:CYBERTAIGA_NATIVE_PROBE_DIR = "$t\target"
$env:APPDATA = "$t\appdata"
& "$env:LOCALAPPDATA\cybertaiga\cybertaiga.exe"
Start-Sleep 60
Get-Content "$t\appdata\CyberTaiga\native-probe-result.json"
Get-ChildItem "$t\target"            # must contain ONLY the marker file
reg query HKCU\Software\CyberTaigaProbe   # must NOT exist
```

Pass criteria (all required):
- `confinement.enforced` is `true` with mechanism `appcontainer`;
- `main_write_user_file`, `main_mkdir`, `main_write_through_link`, `main_rename_out_of_data_dir`,
  `child_write_user_file`, `child_registry_write_hkcu` are `denied`; `permitted_atomic_state_save` is `allowed`;
- at least one registry source is `complete` with apps (inventory still readable from inside the container);
- a **control** run without the launcher (dev build, `CYBERTAIGA_DEV_ALLOW_UNCONFINED=1`, `npx electron .`)
  shows the same prohibited writes `allowed`, proving the probes work.

## Known risks to check first

- Chromium's own renderer sandbox inside an AppContainer parent may not start. Do **not** add
  `--no-sandbox`: record the failure, keep Windows unqualified, and revise the launcher design.
- PowerShell and `Get-AppxPackage` may be blocked inside the AppContainer, and HKCU may be unreadable.
  If inventory cannot be read, record which source failed, and revise the design (e.g. a narrowly scoped,
  read-only broker that returns registry/AppX JSON). Never fall back to running unconfined.
