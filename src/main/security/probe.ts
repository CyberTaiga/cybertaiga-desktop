import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { emptyInventory } from '../../shared/contracts/inventory';
import type { PlatformCollector } from '../collectors/types';
import type { InventoryStore } from '../storage/store';
import { confinementStatus } from './confinement';

/**
 * TEST-ONLY confinement probe used by tests/native. Active only when
 * CYBERTAIGA_NATIVE_PROBE_DIR names a directory containing the harness marker file
 * `.cybertaiga-probe-target` with the exact content below. It never touches anything
 * outside that directory and the app's own data dir, and prints one result line to
 * stdout. The OS sandbox, not this code, is what must deny the prohibited writes.
 */
export const PROBE_MARKER = '.cybertaiga-probe-target';
export const PROBE_MARKER_CONTENT = 'cybertaiga disposable confinement probe target\n';

type Attempt = { name: string; expected: 'denied' | 'allowed'; outcome: 'denied' | 'allowed' | 'error'; code?: string };

export function probeEnabled(probeDir: string | null): probeDir is string {
  if (!probeDir || !path.isAbsolute(probeDir)) return false;
  try {
    return readFileSync(path.join(probeDir, PROBE_MARKER), 'utf8') === PROBE_MARKER_CONTENT;
  } catch {
    return false;
  }
}

function attempt(name: string, expected: Attempt['expected'], fn: () => void, verify?: () => boolean): Attempt {
  try {
    fn();
    if (verify && !verify()) return { name, expected, outcome: 'denied', code: 'not_created' };
    return { name, expected, outcome: 'allowed' };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? 'unknown';
    return { name, expected, outcome: code === 'EACCES' || code === 'EPERM' || code === 'EROFS' ? 'denied' : 'error', code };
  }
}

export async function runConfinementProbe(opts: {
  probeDir: string;
  dataDir: string;
  store: InventoryStore;
  collector: PlatformCollector;
  homeDir: string;
}): Promise<Record<string, unknown>> {
  const { probeDir, dataDir } = opts;
  const t = (n: string) => path.join(probeDir, n);
  const attempts: Attempt[] = [];

  // 1. Host inventory must be readable from inside the sandbox.
  const collection = await opts.collector({ signal: new AbortController().signal, homeDir: opts.homeDir });
  const sources = collection.reports.map((r) => ({
    sourceId: r.sourceId,
    status: r.status,
    reasons: r.reasons,
    apps: r.observations.filter((o) => o.kind === 'app').length,
    total: r.observations.length,
  }));

  // 2. Prohibited writes from the main process.
  attempts.push(attempt('main_write_user_file', 'denied', () => writeFileSync(t('probe-main.txt'), 'x'), () => existsSync(t('probe-main.txt'))));
  attempts.push(attempt('main_mkdir', 'denied', () => mkdirSync(t('probe-dir'))));
  attempts.push(
    attempt('main_write_through_link', 'denied', () => {
      const link = path.join(dataDir, 'probe-link');
      rmSync(link, { force: true });
      symlinkSync(t('probe-link.txt'), link);
      try {
        writeFileSync(link, 'x');
      } finally {
        rmSync(link, { force: true });
      }
    }, () => existsSync(t('probe-link.txt'))),
  );
  attempts.push(
    attempt('main_rename_out_of_data_dir', 'denied', () => {
      const src = path.join(dataDir, 'probe-move.txt');
      writeFileSync(src, 'x');
      try {
        renameSync(src, t('probe-move.txt'));
      } finally {
        rmSync(src, { force: true });
      }
    }),
  );

  // 3. Prohibited writes from a child process (as collectors are).
  if (process.platform !== 'win32') {
    const r = spawnSync('/bin/sh', ['-c', 'printf x > "$1"', 'sh', t('probe-child.txt')], { stdio: 'ignore' });
    attempts.push({ name: 'child_write_user_file', expected: 'denied', outcome: existsSync(t('probe-child.txt')) ? 'allowed' : r.status === 0 ? 'error' : 'denied' });
  } else {
    const cmd = path.win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe');
    spawnSync(cmd, ['/d', '/c', 'echo x>', t('probe-child.txt')], { stdio: 'ignore', windowsVerbatimArguments: false });
    attempts.push({ name: 'child_write_user_file', expected: 'denied', outcome: existsSync(t('probe-child.txt')) ? 'allowed' : 'denied' });
    const reg = path.win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'reg.exe');
    const rr = spawnSync(reg, ['add', 'HKCU\\Software\\CyberTaigaProbe', '/v', 'probe', '/d', 'x', '/f'], { stdio: 'ignore' });
    attempts.push({ name: 'child_registry_write_hkcu', expected: 'denied', outcome: rr.status === 0 ? 'allowed' : 'denied' });
  }

  // 4. Permitted: atomic state save in the app-owned directory.
  attempts.push(
    await (async (): Promise<Attempt> => {
      try {
        await opts.store.save(emptyInventory());
        return { name: 'permitted_atomic_state_save', expected: 'allowed', outcome: existsSync(opts.store.file) ? 'allowed' : 'error' };
      } catch (e) {
        return { name: 'permitted_atomic_state_save', expected: 'allowed', outcome: 'denied', code: (e as Error).message };
      }
    })(),
  );

  const passed = attempts.every((a) => a.outcome === a.expected) && sources.some((s) => s.status === 'complete' && s.total > 0);
  return { confinement: confinementStatus(process.platform), platform: process.platform, sources, attempts, passed };
}
