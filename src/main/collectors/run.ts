import { spawn } from 'node:child_process';
import { lstatSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ReasonCode } from '../../shared/contracts/observation';

/**
 * Fixed, read-only tool invocations. Rules (desktop spec §4):
 * - argv arrays only, `shell: false`, never interpolate observed text into a shell;
 * - executables resolved from fixed trusted directories, never from PATH;
 * - bounded runtime and output; child killed on abort/timeout;
 * - errors reduced to sanitized reason codes.
 */

const TRUSTED_DIRS: Partial<Record<NodeJS.Platform, string[]>> = {
  linux: ['/usr/bin', '/bin', '/usr/sbin', '/sbin'],
  darwin: ['/usr/bin', '/bin', '/usr/sbin'],
  win32: [],
};

export class ToolError extends Error {
  constructor(public readonly reason: ReasonCode, public readonly exitCode: number | null = null) {
    super(reason);
  }
}

/** Resolve a tool from trusted system directories. Rejects files writable by group/other or not root-owned. */
export function resolveTrustedTool(name: string, platform: NodeJS.Platform = process.platform): string | null {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return null;
  if (platform === 'win32') return resolveWindowsSystemTool(name);
  for (const dir of TRUSTED_DIRS[platform] ?? []) {
    const candidate = path.join(dir, name);
    try {
      // follow symlinks for the binary itself (e.g. /usr/bin/rpm → alternatives), but check the target
      const st = lstatSync(candidate, { throwIfNoEntry: false });
      if (!st) continue;
      if (isTrustedPosixFile(candidate)) return candidate;
    } catch {
      /* try next */
    }
  }
  return null;
}

function isTrustedPosixFile(file: string): boolean {
  const st = statSync(file);
  if (!st.isFile()) return false;
  if (st.uid !== 0) return false;
  if ((st.mode & 0o022) !== 0) return false; // not group/world writable
  return true;
}

function resolveWindowsSystemTool(name: string): string | null {
  // %SystemRoot% is validated to be a drive-rooted absolute path; fall back to the default.
  const raw = process.env['SystemRoot'] ?? 'C:\\Windows';
  const systemRoot = /^[A-Za-z]:\\[A-Za-z0-9 _\\.-]{1,100}$/.test(raw) ? raw : 'C:\\Windows';
  const known: Record<string, string> = {
    'powershell.exe': path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  };
  return known[name] ?? null;
}

export interface RunOptions {
  signal: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Exit codes that still mean "output is usable" (e.g. dpkg-query -S returns 1 for unowned paths). */
  okExitCodes?: number[];
  /** Line callback for streaming large outputs instead of buffering them. */
  onLine?: (line: string) => void;
  env?: Record<string, string>;
}

export interface RunResult {
  stdout: string;
  exitCode: number;
}

const BASE_ENV_POSIX = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C', LC_ALL: 'C' };

export function runTool(executable: string, args: readonly string[], opts: RunOptions): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const maxBytes = opts.maxOutputBytes ?? 16 * 1024 * 1024;
  const okExit = opts.okExitCodes ?? [0];
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) {
      reject(new ToolError('cancelled'));
      return;
    }
    const env =
      process.platform === 'win32'
        ? {
            SystemRoot: process.env['SystemRoot'] ?? 'C:\\Windows',
            ...(process.env['LOCALAPPDATA'] ? { LOCALAPPDATA: process.env['LOCALAPPDATA'] } : {}),
            ...(process.env['USERPROFILE'] ? { USERPROFILE: process.env['USERPROFILE'] } : {}),
            ...opts.env,
          }
        : { ...BASE_ENV_POSIX, ...(process.env['HOME'] ? { HOME: process.env['HOME'] } : {}), ...opts.env };
    let child;
    try {
      child = spawn(executable, [...args], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env,
      });
    } catch {
      reject(new ToolError('tool_failed'));
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let pending = '';
    let settled = false;
    const finish = (err: ToolError | null, result?: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      if (err) {
        child.kill('SIGKILL');
        reject(err);
      } else resolve(result!);
    };
    const onAbort = () => finish(new ToolError('cancelled'));
    opts.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish(new ToolError('timeout')), timeoutMs);
    child.stdout!.on('data', (buf: Buffer) => {
      bytes += buf.length;
      if (bytes > maxBytes) {
        finish(new ToolError('output_limit'));
        return;
      }
      if (opts.onLine) {
        pending += buf.toString('utf8');
        let idx: number;
        while ((idx = pending.indexOf('\n')) >= 0) {
          opts.onLine(pending.slice(0, idx));
          pending = pending.slice(idx + 1);
        }
      } else chunks.push(buf);
    });
    child.on('error', (e: NodeJS.ErrnoException) => {
      finish(new ToolError(e.code === 'ENOENT' ? 'not_present' : e.code === 'EACCES' ? 'permission_denied' : 'tool_failed'));
    });
    child.on('close', (code) => {
      if (settled) return;
      if (opts.onLine && pending) opts.onLine(pending);
      const exitCode = code ?? -1;
      if (!okExit.includes(exitCode)) finish(new ToolError('tool_failed', exitCode));
      else finish(null, { stdout: Buffer.concat(chunks).toString('utf8'), exitCode });
    });
  });
}

export function reasonFromError(e: unknown): ReasonCode {
  if (e instanceof ToolError) return e.reason;
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'EACCES' || code === 'EPERM') return 'permission_denied';
  if (code === 'ENOENT') return 'not_present';
  return 'read_failed';
}

/** Truncate and strip control characters from OS-provided display text. */
export function cleanText(value: unknown, max = 256): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  // eslint-disable-next-line no-control-regex
  const s = String(value).replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
  if (!s) return undefined;
  return s.length > max ? s.slice(0, max) : s;
}
