import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { InventoryStore, StoreError } from '../../src/main/storage/store';
import { emptyInventory } from '../../src/shared/contracts/inventory';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'ct-store-'));
const docWith = (completedAt: string) => ({ ...emptyInventory(), lastScan: { id: 's', startedAt: completedAt, completedAt, coverage: 'complete' as const } });

describe('inventory store', () => {
  it('round-trips with owner-only permissions via atomic replacement', async () => {
    const dir = path.join(tmp(), 'CyberTaiga');
    const s = new InventoryStore(dir);
    expect(await s.load()).toEqual({ ok: true, doc: emptyInventory(), existed: false });
    await s.save(docWith('2026-12-17T10:00:00.000Z'));
    const loaded = await s.load();
    expect(loaded.ok && loaded.doc.lastScan?.completedAt).toBe('2026-12-17T10:00:00.000Z');
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(s.file).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(readFileSync(s.file, 'utf8')).not.toMatch(/token|secret|password/i);
  });

  it('reports corrupt and newer-schema files instead of overwriting them', async () => {
    const dir = tmp();
    const s = new InventoryStore(dir);
    writeFileSync(s.file, '{"formatVersion": 1, "sources": ');
    expect(await s.load()).toEqual({ ok: false, problem: 'corrupt' });
    writeFileSync(s.file, JSON.stringify({ formatVersion: 99, anything: true }));
    expect(await s.load()).toEqual({ ok: false, problem: 'newer_schema' });
    writeFileSync(s.file, JSON.stringify({ ...emptyInventory(), unexpected: 1 }));
    expect(await s.load()).toEqual({ ok: false, problem: 'corrupt' });
    // Only after explicit confirmation: set aside and start fresh
    await s.resetUnreadable();
    expect(await s.load()).toMatchObject({ ok: true, existed: false });
    expect(readdirSync(dir)).toContain('inventory.unreadable.json');
  });

  it('preserves the previous completed state when the disk is full', async () => {
    const dir = tmp();
    const good = new InventoryStore(dir);
    await good.save(docWith('2026-12-17T10:00:00.000Z'));
    const full = new InventoryStore(dir, {
      writeTemp: async () => {
        throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      },
      rename: async () => undefined,
    });
    await expect(full.save(docWith('2026-12-17T11:00:00.000Z'))).rejects.toMatchObject({ code: 'disk_full' });
    const loaded = await good.load();
    expect(loaded.ok && loaded.doc.lastScan?.completedAt).toBe('2026-12-17T10:00:00.000Z');
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('survives a crash between temp write and rename (reopen after interruption)', async () => {
    const dir = tmp();
    const s = new InventoryStore(dir);
    await s.save(docWith('2026-12-17T10:00:00.000Z'));
    const crashing = new InventoryStore(dir, {
      writeTemp: async (h, data) => {
        await h.writeFile(data.slice(0, 20)); // partial write, then "crash"
      },
      rename: async () => {
        throw Object.assign(new Error('killed'), { code: 'EIO' });
      },
    });
    await expect(crashing.save(docWith('2026-12-17T11:00:00.000Z'))).rejects.toBeInstanceOf(StoreError);
    writeFileSync(path.join(dir, '.inventory.deadbeef.tmp'), '{"partial'); // leftover from a real crash
    const reopened = new InventoryStore(dir);
    const loaded = await reopened.load();
    expect(loaded.ok && loaded.doc.lastScan?.completedAt).toBe('2026-12-17T10:00:00.000Z');
    await reopened.cleanupTemp();
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('rejects a symlinked state file and a symlinked data directory', async () => {
    const dir = tmp();
    const outside = path.join(tmp(), 'victim.json');
    writeFileSync(outside, 'do not touch');
    symlinkSync(outside, path.join(dir, 'inventory.json'));
    const s = new InventoryStore(dir);
    expect(await s.load()).toEqual({ ok: false, problem: 'unsafe_path' });
    await expect(s.save(emptyInventory())).rejects.toMatchObject({ code: 'unsafe_path' });
    expect(readFileSync(outside, 'utf8')).toBe('do not touch');

    const realDir = tmp();
    const linkDir = path.join(tmp(), 'linked');
    symlinkSync(realDir, linkDir);
    expect(await new InventoryStore(linkDir).load()).toEqual({ ok: false, problem: 'unsafe_path' });
  });

  it('clears only app-owned files and never follows links', async () => {
    const dir = tmp();
    const s = new InventoryStore(dir);
    await s.save(emptyInventory());
    mkdirSync(path.join(dir, 'electron'));
    writeFileSync(path.join(dir, 'electron', 'keep'), 'x');
    const outside = path.join(tmp(), 'other.txt');
    writeFileSync(outside, 'keep me');
    await s.clear();
    expect(readdirSync(dir).sort()).toEqual(['electron']);
    expect(readFileSync(outside, 'utf8')).toBe('keep me');
  });

  it('serializes concurrent saves (single writer); the last save wins intact', async () => {
    const s = new InventoryStore(tmp());
    await Promise.all(Array.from({ length: 10 }, (_, i) => s.save(docWith(`2026-12-17T10:00:0${i}.000Z`))));
    const loaded = await s.load();
    expect(loaded.ok && loaded.doc.lastScan?.completedAt).toBe('2026-12-17T10:00:09.000Z');
  });

  it('refuses to save an invalid document', async () => {
    const s = new InventoryStore(tmp());
    await expect(s.save({ ...emptyInventory(), formatVersion: 2 } as never)).rejects.toMatchObject({ code: 'invalid_state' });
  });
});
