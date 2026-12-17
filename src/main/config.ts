import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { isLoopbackOrigin, validateOrigin } from './security/http';

/**
 * Runtime configuration. Decisions:
 * - Origins come from a release config file bundled at package time
 *   (resources/cybertaiga-config.json) or from environment variables.
 * - Packaged builds accept HTTPS origins only. Plain-HTTP loopback (the dev mock or a
 *   locally running backend) is accepted only in unpackaged development runs, so a
 *   production build can never talk to the mock.
 * - The inventory fixture collector and data-dir override are development-only and
 *   ignored in packaged builds.
 */
export interface AppConfig {
  packaged: boolean;
  catalogueOrigin: string | null;
  accountOrigin: string | null;
  mockMode: boolean;
  devInventoryFixture: string | null;
  devDataDir: string | null;
  allowUnconfined: boolean;
  probeDir: string | null;
}

const releaseConfigSchema = z
  .object({ catalogueOrigin: z.string().optional(), accountOrigin: z.string().optional() })
  .strict();

export function loadConfig(packaged: boolean, resourcesPath: string, env: NodeJS.ProcessEnv = process.env): AppConfig {
  let release: z.infer<typeof releaseConfigSchema> = {};
  const releaseFile = path.join(resourcesPath, 'cybertaiga-config.json');
  if (packaged && existsSync(releaseFile)) {
    const parsed = releaseConfigSchema.safeParse(JSON.parse(readFileSync(releaseFile, 'utf8')));
    if (parsed.success) release = parsed.data;
  }
  const allowLoopback = !packaged;
  const catalogueOrigin = validateOrigin(env['CYBERTAIGA_CATALOGUE_ORIGIN'] ?? release.catalogueOrigin, allowLoopback);
  const accountOrigin = validateOrigin(env['CYBERTAIGA_ACCOUNT_ORIGIN'] ?? release.accountOrigin, allowLoopback);
  return {
    packaged,
    catalogueOrigin,
    accountOrigin,
    mockMode: !packaged && (isLoopbackOrigin(catalogueOrigin) || isLoopbackOrigin(accountOrigin)),
    devInventoryFixture: packaged ? null : (env['CYBERTAIGA_DEV_INVENTORY_FIXTURE'] ?? null),
    devDataDir: packaged ? null : (env['CYBERTAIGA_DEV_DATA_DIR'] ?? null),
    allowUnconfined: !packaged && env['CYBERTAIGA_DEV_ALLOW_UNCONFINED'] === '1',
    probeDir: env['CYBERTAIGA_NATIVE_PROBE_DIR'] ?? null,
  };
}
