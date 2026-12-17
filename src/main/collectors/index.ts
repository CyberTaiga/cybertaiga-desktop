import { promises as fs } from 'node:fs';
import { z } from 'zod';
import { observationSchema, osContextSchema, type SourceReport } from '../../shared/contracts/observation';
import { collectLinux } from './linux';
import { collectMacos } from './macos';
import type { PlatformCollector } from './types';
import { collectWindows } from './windows';

export function platformCollector(platform: NodeJS.Platform = process.platform): PlatformCollector {
  switch (platform) {
    case 'win32':
      return collectWindows;
    case 'darwin':
      return collectMacos;
    case 'linux':
      return collectLinux;
    default:
      return async () => ({ context: { platform: 'linux' }, reports: [] });
  }
}

const fixtureSchema = z.object({
  context: osContextSchema,
  reports: z.array(
    z.object({
      sourceId: z.literal('fixture'),
      scope: z.enum(['user', 'machine', 'system']),
      status: z.enum(['complete', 'partial', 'unavailable', 'cancelled']),
      reasons: z.array(z.any()).default([]),
      observations: z.array(observationSchema.omit({ sourceId: true })),
    }),
  ),
  /** Optional artificial delay so cancellation can be exercised end-to-end. */
  delayMs: z.number().int().min(0).max(60_000).default(0),
});

/**
 * DEVELOPMENT/TEST ONLY: replays a JSON inventory fixture instead of reading the OS.
 * main.ts refuses to enable this in a packaged build (see config.ts), so a production
 * build can never show fixture inventory.
 */
export function fixtureCollector(file: string): PlatformCollector {
  return async ({ signal }) => {
    const fx = fixtureSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')));
    if (fx.delayMs) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, fx.delayMs);
        signal.addEventListener('abort', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    const reports: SourceReport[] = fx.reports.map((r) => ({
      sourceId: 'fixture',
      scope: r.scope,
      status: signal.aborted ? 'cancelled' : r.status,
      reasons: [],
      observations: signal.aborted ? [] : r.observations.map((o) => ({ ...o, sourceId: 'fixture' as const })),
    }));
    return { context: fx.context, reports };
  };
}
