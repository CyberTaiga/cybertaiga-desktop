import { randomBytes } from 'node:crypto';
import { constants as fsc, promises as fs } from 'node:fs';
import path from 'node:path';
import {
  INVENTORY_FORMAT_VERSION,
  emptyInventory,
  inventoryDocSchema,
  type InventoryDoc,
} from '../../shared/contracts/inventory';

/**
 * Sole persistent writer of inventory.json (desktop spec §5).
 * - per-user app data directory, owner-only permissions;
 * - rejects symlinks / reparse points for the directory and the state file;
 * - same-directory temp file (O_CREAT|O_EXCL, 0600) + fsync + atomic rename;
 * - writes serialized through one queue; schema validated on load and before save;
 * - corrupt or newer-schema files are reported, never silently overwritten.
 */

export const STATE_FILE = 'inventory.json';
const TMP_PREFIX = '.inventory.';
const TMP_SUFFIX = '.tmp';
const UNREADABLE_COPY = 'inventory.unreadable.json';
const MAX_STATE_BYTES = 64 * 1024 * 1024;

export type LoadResult =
  | { ok: true; doc: InventoryDoc; existed: boolean }
  | { ok: false; problem: 'corrupt' | 'newer_schema' | 'unsafe_path' };

export class StoreError extends Error {
  constructor(public readonly code: 'unsafe_path' | 'write_failed' | 'disk_full' | 'invalid_state') {
    super(code);
  }
}

/** Overridable I/O for fault-injection tests (disk full, crash mid-write). */
export interface StoreIo {
  writeTemp(handle: fs.FileHandle, data: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

const defaultIo: StoreIo = {
  writeTemp: async (h, data) => {
    await h.writeFile(data, 'utf8');
    await h.sync();
  },
  rename: (from, to) => fs.rename(from, to),
};

const isWindows = process.platform === 'win32';

export class InventoryStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    public readonly dir: string,
    private readonly io: StoreIo = defaultIo,
  ) {
    if (!path.isAbsolute(dir)) throw new StoreError('unsafe_path');
  }

  get file(): string {
    return path.join(this.dir, STATE_FILE);
  }

  /** Create (if needed) and validate the private directory. */
  async ensureDir(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const st = await fs.lstat(this.dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new StoreError('unsafe_path');
    if (!isWindows) {
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new StoreError('unsafe_path');
      if ((st.mode & 0o077) !== 0) await fs.chmod(this.dir, 0o700);
    }
  }

  async load(): Promise<LoadResult> {
    try {
      await this.ensureDir();
    } catch {
      return { ok: false, problem: 'unsafe_path' };
    }
    let raw: string;
    try {
      const st = await fs.lstat(this.file);
      if (st.isSymbolicLink() || !st.isFile()) return { ok: false, problem: 'unsafe_path' };
      if (st.size > MAX_STATE_BYTES) return { ok: false, problem: 'corrupt' };
      raw = await fs.readFile(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, doc: emptyInventory(), existed: false };
      return { ok: false, problem: 'corrupt' };
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return { ok: false, problem: 'corrupt' };
    }
    const version = (json as { formatVersion?: unknown } | null)?.formatVersion;
    if (typeof version === 'number' && version > INVENTORY_FORMAT_VERSION) return { ok: false, problem: 'newer_schema' };
    const parsed = inventoryDocSchema.safeParse(json);
    if (!parsed.success) return { ok: false, problem: 'corrupt' };
    return { ok: true, doc: parsed.data, existed: true };
  }

  /** Atomically replace the state. Rejects (never partially writes) on any failure. */
  save(doc: InventoryDoc): Promise<void> {
    const run = this.queue.then(() => this.writeAtomic(doc));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async writeAtomic(doc: InventoryDoc): Promise<void> {
    const parsed = inventoryDocSchema.safeParse(doc);
    if (!parsed.success) throw new StoreError('invalid_state');
    await this.ensureDir();
    // Refuse to replace a link/reparse point at the destination.
    try {
      const st = await fs.lstat(this.file);
      if (st.isSymbolicLink() || !st.isFile()) throw new StoreError('unsafe_path');
    } catch (e) {
      if (e instanceof StoreError) throw e;
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new StoreError('write_failed');
    }
    const tmp = path.join(this.dir, `${TMP_PREFIX}${randomBytes(8).toString('hex')}${TMP_SUFFIX}`);
    let handle: fs.FileHandle | undefined;
    try {
      // O_EXCL: never follows or reuses an existing path (including a planted symlink).
      handle = await fs.open(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | (fsc.O_NOFOLLOW ?? 0), 0o600);
      await this.io.writeTemp(handle, JSON.stringify(parsed.data));
      await handle.close();
      handle = undefined;
      await this.io.rename(tmp, this.file);
      await this.syncDir();
    } catch (e) {
      await handle?.close().catch(() => undefined);
      await fs.unlink(tmp).catch(() => undefined);
      if (e instanceof StoreError) throw e;
      const code = (e as NodeJS.ErrnoException).code;
      throw new StoreError(code === 'ENOSPC' || code === 'EDQUOT' ? 'disk_full' : 'write_failed');
    }
  }

  private async syncDir(): Promise<void> {
    if (isWindows) return;
    const h = await fs.open(this.dir, fsc.O_RDONLY).catch(() => undefined);
    await h?.sync().catch(() => undefined);
    await h?.close().catch(() => undefined);
  }

  /** Remove leftover temp files from an interrupted write. */
  async cleanupTemp(): Promise<void> {
    const names = await fs.readdir(this.dir).catch(() => [] as string[]);
    for (const n of names) {
      if (n.startsWith(TMP_PREFIX) && n.endsWith(TMP_SUFFIX)) await this.unlinkOwnedFile(n);
    }
  }

  /** "Clear local data": removes only app-owned state files, after validating each target. */
  clear(): Promise<void> {
    const run = this.queue.then(async () => {
      await this.cleanupTemp();
      await this.unlinkOwnedFile(STATE_FILE);
      await this.unlinkOwnedFile(UNREADABLE_COPY);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** After the user confirms, set aside an unreadable/newer file and start fresh. */
  resetUnreadable(): Promise<void> {
    const run = this.queue.then(async () => {
      await this.ensureDir();
      const st = await fs.lstat(this.file).catch(() => null);
      if (st?.isSymbolicLink()) await fs.unlink(this.file);
      else if (st?.isFile()) await fs.rename(this.file, path.join(this.dir, UNREADABLE_COPY));
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async unlinkOwnedFile(name: string): Promise<void> {
    if (name.includes('/') || name.includes('\\') || name === '..' || name === '.') throw new StoreError('unsafe_path');
    const target = path.join(this.dir, name);
    if (path.dirname(target) !== this.dir) throw new StoreError('unsafe_path');
    const st = await fs.lstat(target).catch(() => null);
    if (!st) return;
    // A link is removed itself (never its target); directories are never removed.
    if (st.isDirectory()) throw new StoreError('unsafe_path');
    await fs.unlink(target);
  }
}
