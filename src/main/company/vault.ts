import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

/**
 * Organization credentials that survive a restart: the owner's management token (7 days)
 * and the member's summary-only token (365 days). Encrypted with the OS credential store
 * (Electron safeStorage) into a file separate from inventory.json; never plain text.
 * When the OS offers no real encryption the vault keeps nothing (memory-only fallback).
 */
const storedSchema = z.object({
  v: z.literal(1),
  owner: z
    .object({ token: z.string().min(16).max(2048), expiresAt: z.number(), organizationName: z.string().max(120).optional(), ownerEmail: z.string().max(254).optional() })
    .optional(),
  member: z
    .object({ token: z.string().min(16).max(2048), expiresAt: z.number(), organizationName: z.string().max(120).optional(), email: z.string().max(254).optional() })
    .optional(),
});
export type StoredCredentials = Omit<z.infer<typeof storedSchema>, 'v'>;

export interface CredentialVault {
  load(): StoredCredentials;
  save(c: StoredCredentials): void;
}

export class MemoryVault implements CredentialVault {
  constructor(public data: StoredCredentials = {}) {}
  load(): StoredCredentials {
    return structuredClone(this.data);
  }
  save(c: StoredCredentials): void {
    this.data = structuredClone(c);
  }
}

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(s: string): Buffer;
  decryptString(b: Buffer): string;
}

export class SafeStorageVault implements CredentialVault {
  private readonly file: string;
  constructor(
    dir: string,
    private readonly safe: SafeStorageLike,
  ) {
    this.file = path.join(dir, 'organization-credentials.bin');
  }

  private available(): boolean {
    if (!this.safe.isEncryptionAvailable()) return false;
    // On Linux without a keyring Electron falls back to a hard-coded key: treat that as unavailable.
    const backend = this.safe.getSelectedStorageBackend?.();
    return backend !== 'basic_text';
  }

  load(): StoredCredentials {
    if (!this.available()) return {};
    try {
      if (lstatSync(this.file).isSymbolicLink()) return {};
      const r = storedSchema.safeParse(JSON.parse(this.safe.decryptString(readFileSync(this.file))));
      if (!r.success) return {};
      const { v: _v, ...rest } = r.data;
      return rest;
    } catch {
      return {};
    }
  }

  save(c: StoredCredentials): void {
    try {
      if (!c.owner && !c.member) {
        rmSync(this.file, { force: true });
        return;
      }
      if (!this.available()) return;
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, this.safe.encryptString(JSON.stringify({ v: 1, ...c })), { mode: 0o600, flag: 'w' });
      renameSync(tmp, this.file);
    } catch {
      /* keep working with in-memory credentials */
    }
  }
}
