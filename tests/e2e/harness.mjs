// Shared E2E harness: launches the built app through Playwright's Electron driver.
// On Linux the app runs inside the real Landlock launcher, exactly as packaged builds do.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _electron } from 'playwright-core';

export const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const SCRATCH = process.env.CYBERTAIGA_TEST_TMP ?? os.tmpdir();
// Override with MOCK_CATALOGUE_PORT / MOCK_ACCOUNT_PORT when the defaults are taken (e.g. by `npm run dev:mock`).
const CATALOGUE_PORT = process.env.MOCK_CATALOGUE_PORT ?? '4517';
const ACCOUNT_PORT = process.env.MOCK_ACCOUNT_PORT ?? '4518';
export const CATALOGUE = `http://127.0.0.1:${CATALOGUE_PORT}`;
export const ACCOUNT = `http://127.0.0.1:${ACCOUNT_PORT}`;

export function tempDir(prefix) {
  mkdirSync(SCRATCH, { recursive: true });
  return mkdtempSync(path.join(SCRATCH, prefix));
}

export async function startMock() {
  const proc = spawn(process.execPath, ['--import', 'tsx', 'mock/server.ts'], {
    cwd: ROOT,
    env: { ...process.env, MOCK_CAPTURE: '1', MOCK_CATALOGUE_PORT: CATALOGUE_PORT, MOCK_ACCOUNT_PORT: ACCOUNT_PORT },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    proc.stdout.on('data', (b) => String(b).includes('mock ready') && resolve());
    proc.on('exit', () => reject(new Error('mock exited')));
  });
  return {
    stop: () => proc.kill(),
    reset: () => fetch(`${CATALOGUE}/__mock/reset`, { method: 'POST' }),
    fault: (mode, count) => fetch(`${CATALOGUE}/__mock/fault`, { method: 'POST', body: JSON.stringify({ mode, count }) }),
    requests: async () => (await (await fetch(`${CATALOGUE}/__mock/requests`)).json()).captured,
    revoke: () => fetch(`${ACCOUNT}/__mock/revoke`, { method: 'POST' }),
    summaries: async () => (await fetch(`${ACCOUNT}/__mock/summaries`)).json(),
    /** Emails the backend would have sent (owner confirmation links, invite codes). */
    outbox: async () => (await (await fetch(`${ACCOUNT}/__mock/outbox`)).json()).emails,
    /** Simulates the owner clicking the confirmation link. */
    confirm: (organization) => fetch(`${ACCOUNT}/__mock/confirm`, { method: 'POST', body: JSON.stringify({ organization }) }),
  };
}

export async function launch({ dataDir, fixture, env = {}, catalogue = CATALOGUE, account = ACCOUNT }) {
  const electronBin = (await import('electron')).default;
  const launcher = path.join(ROOT, 'build/bin/cybertaiga-landlock');
  const confined = process.platform === 'linux' && existsSync(launcher);
  const baseEnv = {
    ...process.env,
    CYBERTAIGA_DEV_DATA_DIR: dataDir,
    ...(catalogue ? { CYBERTAIGA_CATALOGUE_ORIGIN: catalogue } : {}),
    ...(account ? { CYBERTAIGA_ACCOUNT_ORIGIN: account } : {}),
    ...(fixture ? { CYBERTAIGA_DEV_INVENTORY_FIXTURE: fixture } : {}),
    ...(confined ? {} : { CYBERTAIGA_DEV_ALLOW_UNCONFINED: '1' }),
    ...env,
  };
  // chromiumSandbox: true stops Playwright from adding --no-sandbox: the renderer sandbox stays on in tests.
  const loader = path.join(ROOT, 'node_modules/playwright-core/lib/server/electron/loader.js');
  const app = await _electron.launch(
    confined
      ? { executablePath: launcher, args: ['--write', dataDir, '--', electronBin, '-r', loader, ROOT], env: baseEnv, cwd: ROOT, chromiumSandbox: true }
      : { executablePath: electronBin, args: ['-r', loader, ROOT], env: baseEnv, cwd: ROOT, chromiumSandbox: true },
  );
  const page = await app.firstWindow();
  await page.waitForSelector('main');
  // Never open a real browser from tests: record the URL instead.
  await app.evaluate(({ shell }) => {
    globalThis.__opened = [];
    shell.openExternal = async (url) => {
      globalThis.__opened.push(url);
    };
  });
  return { app, page, confined };
}

export const openedUrls = (app) => app.evaluate(() => globalThis.__opened);
