import { BrowserWindow, Menu, app, dialog, ipcMain, safeStorage, shell } from 'electron';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CreateOrganizationInput } from '../shared/contracts/company';
import { IPC, type InvokeChannel, type UiState } from '../shared/contracts/ipc';
import { CatalogueClient } from './catalogue/client';
import { fixtureCollector, platformCollector } from './collectors';
import { CompanyClient } from './company/client';
import { CompanySession } from './company/session';
import { SafeStorageVault } from './company/vault';
import { loadConfig } from './config';
import { ScanCoordinator } from './scan/coordinator';
import { buildUiState, resolveLink } from './scan/view';
import { confinementStatus, findLauncher, launchDecision } from './security/confinement';
import { IpcRejected, validateInvocation } from './security/ipc';
import { probeEnabled, runConfinementProbe } from './security/probe';
import { createMainWindow, installGlobalGuards, rendererIndex } from './security/window';
import { InventoryStore } from './storage/store';

const config = loadConfig(app.isPackaged, process.resourcesPath);
const appRoot = app.getAppPath();

// --- Private data directory and Electron profile paths (all inside the permitted tree) ----------
const dataDir = path.resolve(config.devDataDir ?? path.join(app.getPath('appData'), 'CyberTaiga'));
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const electronDir = path.join(dataDir, 'electron');
app.setPath('userData', electronDir);
app.setPath('sessionData', electronDir);
app.setPath('crashDumps', path.join(electronDir, 'crashes'));
app.setPath('logs', path.join(electronDir, 'logs'));
// No telemetry, crash upload, auto-update or persistent caches. (crashReporter is never started.)
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
app.commandLine.appendSwitch('disable-features', 'SpareRendererForSitePerProcess,MediaRouter,DialMediaRouteProvider');
if (process.platform === 'linux') {
  // Avoids needing write access to GPU device nodes under Landlock; the UI is simple.
  app.disableHardwareAcceleration();
}

// --- Windows installer lifecycle (Squirrel): shortcuts only, then quit. No startup entry, no scan. ---
let proceed = true;
const squirrelEvent = process.platform === 'win32' ? process.argv.find((a) => a.startsWith('--squirrel-')) : undefined;
if (squirrelEvent) {
  proceed = false;
  const updateExe = path.resolve(path.dirname(process.execPath), '..', 'Update.exe');
  const exeName = path.basename(process.execPath);
  const action =
    squirrelEvent === '--squirrel-install' || squirrelEvent === '--squirrel-updated'
      ? ['--createShortcut', exeName]
      : squirrelEvent === '--squirrel-uninstall'
        ? ['--removeShortcut', exeName]
        : null;
  if (action) {
    spawn(updateExe, action, { detached: true, stdio: 'ignore' }).on('close', () => app.quit()).on('error', () => app.quit());
  } else app.quit();
}

// --- Re-exec through the OS confinement launcher before doing anything else ---------------------
const decision: ReturnType<typeof launchDecision> = squirrelEvent ? { action: 'continue' } : launchDecision({
  platform: process.platform,
  env: process.env,
  packaged: app.isPackaged,
  allowUnconfined: config.allowUnconfined,
  launcher: findLauncher(process.platform, process.resourcesPath, appRoot, app.isPackaged),
  dataDir,
  execPath: process.execPath,
  argv: process.argv,
});
if (decision.action === 'relaunch') {
  app.relaunch({ execPath: decision.launcher, args: decision.args });
  app.exit(0);
  proceed = false;
} else if (decision.action === 'refuse') {
  proceed = false;
  void app.whenReady().then(() => {
    dialog.showErrorBox(
      'CyberTaiga cannot start safely',
      'CyberTaiga could not turn on its write protection on this computer, so it will not run. Please reinstall CyberTaiga or contact your IT support.',
    );
    app.exit(1);
  });
}

if (proceed && !app.requestSingleInstanceLock()) {
  // One instance = one writer of inventory.json.
  proceed = false;
  app.exit(0);
}

function canaries(): string[] {
  const values = [os.hostname(), os.homedir()];
  try {
    values.push(os.userInfo().username);
  } catch {
    /* ignore */
  }
  for (const k of ['USER', 'USERNAME', 'LOGNAME', 'COMPUTERNAME', 'USERDOMAIN', 'HOSTNAME']) {
    const v = process.env[k];
    if (v) values.push(v);
  }
  try {
    values.push(readFileSync('/etc/machine-id', 'utf8').trim());
  } catch {
    /* not on this OS */
  }
  return [...new Set(values.filter((v) => v && v.length >= 4))];
}

async function start(): Promise<void> {
  await app.whenReady();
  installGlobalGuards();
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);

  const store = new InventoryStore(dataDir);
  const collector = config.devInventoryFixture ? fixtureCollector(config.devInventoryFixture) : platformCollector();
  const homeDir = os.homedir();

  if (probeEnabled(config.probeDir)) {
    const result = await runConfinementProbe({ probeDir: config.probeDir, dataDir, store, collector, homeDir });
    const line = `CYBERTAIGA_PROBE_RESULT ${JSON.stringify(result)}\n`;
    process.stdout.write(line);
    // Also inside the data dir (the only writable place): a relaunched confined process has no stdout pipe.
    writeFileSync(path.join(dataDir, 'native-probe-result.json'), JSON.stringify(result), { mode: 0o600 });
    app.exit(0);
    return;
  }

  let win: BrowserWindow | null = null;
  let pushTimer: NodeJS.Timeout | null = null;
  const confinement = confinementStatus(process.platform);
  const platform: UiState['platform'] = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';

  const company = new CompanySession(
    config.accountOrigin ? new CompanyClient(config.accountOrigin) : null,
    () => schedulePush(),
    Date.now,
    new SafeStorageVault(dataDir, safeStorage),
  );
  const coordinator = new ScanCoordinator({
    store,
    collector,
    catalogue: config.catalogueOrigin ? new CatalogueClient({ origin: config.catalogueOrigin }) : null,
    canaries: { values: canaries() },
    homeDir,
    onChange: () => schedulePush(),
  });
  const state = (): UiState => buildUiState(coordinator, { company: company.view(), confinement, mockMode: config.mockMode, platform });

  function schedulePush(): void {
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      if (win && !win.isDestroyed()) win.webContents.send(IPC.stateChanged, state());
    }, 50);
  }

  await coordinator.init(); // loads saved results only; never starts a scan
  void company.init(); // restores stored organization credentials and checks them; never starts a scan

  const rendererUrlPrefix = pathToFileURL(rendererIndex(appRoot)).toString();
  const handle = (channel: InvokeChannel, fn: (...args: never[]) => unknown) => {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      let valid: unknown[];
      try {
        valid = validateInvocation(channel, event, args, { webContents: () => win?.webContents ?? null, rendererUrlPrefix });
      } catch (e) {
        if (e instanceof IpcRejected) throw new Error('rejected');
        throw e;
      }
      return (fn as (...a: unknown[]) => unknown)(...valid);
    });
  };

  handle(IPC.getState, () => state());
  handle(IPC.startScan, () => coordinator.startScan());
  handle(IPC.cancelScan, () => coordinator.cancel());
  handle(IPC.refreshPending, () => coordinator.refreshPending());
  handle(IPC.previewLookup, () => coordinator.previewLookup());
  handle(IPC.previewItemLookup, (id: string) => coordinator.previewItem(id));
  handle(IPC.checkItemOnce, (id: string) => coordinator.checkItemOnce(id));
  handle(IPC.markDisclosureSeen, () => coordinator.markDisclosureSeen());
  handle(IPC.openLink, async (target: { kind: 'vendor' | 'evidence'; observationId: string }) => {
    const url = resolveLink(coordinator.doc, target.observationId, target.kind);
    if (!url) return false;
    await shell.openExternal(url, { activate: true });
    return true;
  });
  handle(IPC.createOrganization, async (input: CreateOrganizationInput) => ({ ok: await company.createOrganization(input) }));
  handle(IPC.inviteToOrganization, async (emails: string[]) => ({ ok: await company.invite(emails) }));
  handle(IPC.ownerSignOut, () => company.signOut());
  handle(IPC.confirmOwner, async (code: string) => ({ ok: await company.confirm(code) }));
  handle(IPC.resendConfirmation, async () => ({ ok: await company.resendConfirmation() }));
  handle(IPC.startSignIn, async (email: string) => ({ ok: await company.startSignIn(email) }));
  handle(IPC.verifySignIn, async (code: string) => ({ ok: await company.verifySignIn(code) }));
  handle(IPC.refreshDashboard, async () => ({ ok: await company.refreshDashboard() }));
  handle(IPC.resendInvite, async (id: string) => ({ ok: await company.resendInvite(id) }));
  handle(IPC.removeMember, async (id: string) => ({ ok: await company.removeMember(id) }));
  handle(IPC.deleteOrganization, async () => ({ ok: await company.deleteOrganization() }));
  handle(IPC.joinOrganization, async (code: string) => ({ ok: await company.join(code) }));
  handle(IPC.leaveOrganization, async () => ({ ok: await company.leave() }));
  handle(IPC.shareSummary, async () => {
    const preview = state().summaryPreview;
    if (!preview || coordinator.busy) return { ok: false };
    return { ok: await company.share(preview) };
  });
  handle(IPC.clearData, async () => ({ ok: await coordinator.clearData() }));
  handle(IPC.resetStore, async () => ({ ok: await coordinator.resetStore() }));

  win = createMainWindow(appRoot, path.join(__dirname, '..', 'preload', 'preload.cjs'));
  win.on('closed', () => {
    win = null;
  });
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.on('window-all-closed', () => {
    company.shutdown(); // cancels requests; stored credentials are kept
    app.quit();
  });
}

if (proceed) {
  start().catch(() => {
    dialog.showErrorBox('CyberTaiga', 'CyberTaiga could not start.');
    app.exit(1);
  });
}
