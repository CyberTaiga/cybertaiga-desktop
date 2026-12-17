import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ConfinementView } from '../../shared/contracts/ipc';

/**
 * Per-OS runtime write boundary (desktop spec §5). This module only *reports* and
 * *arranges* confinement; enforcement is done by the OS:
 * - Linux: Landlock, applied by tools/sandbox/linux/cybertaiga-landlock before exec.
 * - Windows: AppContainer, applied by tools/sandbox/windows/appcontainer-launcher.c.
 * - macOS: App Sandbox entitlement (build/entitlements.mac.plist), applied at signing.
 * A platform is "qualified" only after tests/native proves OS denial on that platform.
 */

export function confinementStatus(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): ConfinementView {
  if (platform === 'linux') {
    const abi = env['CYBERTAIGA_LANDLOCK_ABI'];
    return abi && /^\d+$/.test(abi)
      ? { mechanism: 'landlock', enforced: true, detail: `Landlock ABI ${abi}` }
      : { mechanism: 'none', enforced: false, detail: 'Landlock launcher not active' };
  }
  if (platform === 'darwin') {
    return env['APP_SANDBOX_CONTAINER_ID']
      ? { mechanism: 'app-sandbox', enforced: true, detail: 'App Sandbox container' }
      : { mechanism: 'none', enforced: false, detail: 'App Sandbox not active (unsigned or development build)' };
  }
  if (platform === 'win32') {
    return env['CYBERTAIGA_APPCONTAINER'] === '1'
      ? { mechanism: 'appcontainer', enforced: true, detail: 'AppContainer (launcher-reported)' }
      : { mechanism: 'none', enforced: false, detail: 'AppContainer launcher not active' };
  }
  return { mechanism: 'none', enforced: false, detail: 'unsupported platform' };
}

const LAUNCHER_FILE: Partial<Record<NodeJS.Platform, string>> = {
  linux: 'cybertaiga-landlock',
  win32: 'cybertaiga-appcontainer.exe',
};
/** Environment marker set by each launcher after it has applied the OS sandbox. */
const CONFINED_MARKER: Partial<Record<NodeJS.Platform, string>> = {
  linux: 'CYBERTAIGA_LANDLOCK_ABI',
  win32: 'CYBERTAIGA_APPCONTAINER',
  darwin: 'APP_SANDBOX_CONTAINER_ID',
};

/** Locate the platform launcher: packaged resources, or the dev build output. */
export function findLauncher(platform: NodeJS.Platform, resourcesPath: string, appRoot: string, packaged: boolean): string | null {
  const file = LAUNCHER_FILE[platform];
  if (!file) return null;
  const candidate = packaged ? path.join(resourcesPath, file) : path.join(appRoot, 'build', 'bin', file);
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return null;
    // POSIX: must be executable and not writable by group/other. (Windows: ACLs from the installer.)
    if (platform !== 'win32' && ((st.mode & 0o111) === 0 || (st.mode & 0o022) !== 0)) return null;
    return candidate;
  } catch {
    return null;
  }
}

export type LaunchDecision =
  | { action: 'continue' }
  | { action: 'relaunch'; launcher: string; args: string[] }
  | { action: 'refuse'; reason: 'launcher_missing' | 'sandbox_inactive' };

/**
 * Decide whether this process must re-exec itself through the OS confinement launcher.
 * - Linux/Windows: packaged builds never run unconfined; they relaunch through the
 *   launcher, or refuse to start if it is missing.
 * - macOS: the App Sandbox comes from the code signature; a packaged build that is not
 *   sandboxed refuses to start.
 * - Unpackaged development runs may opt out with CYBERTAIGA_DEV_ALLOW_UNCONFINED=1.
 */
export function launchDecision(opts: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  packaged: boolean;
  allowUnconfined: boolean;
  launcher: string | null;
  dataDir: string;
  execPath: string;
  argv: string[];
}): LaunchDecision {
  const marker = CONFINED_MARKER[opts.platform];
  if (marker && opts.env[marker]) return { action: 'continue' };
  if (!opts.packaged && (opts.allowUnconfined || !opts.launcher)) return { action: 'continue' };
  if (opts.platform === 'darwin') return opts.packaged ? { action: 'refuse', reason: 'sandbox_inactive' } : { action: 'continue' };
  if (!opts.launcher || !existsSync(opts.launcher)) return { action: 'refuse', reason: 'launcher_missing' };
  return { action: 'relaunch', launcher: opts.launcher, args: ['--write', opts.dataDir, '--', opts.execPath, ...opts.argv.slice(1)] };
}
