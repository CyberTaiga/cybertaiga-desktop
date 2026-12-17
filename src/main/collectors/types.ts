import type { OsContext, SourceReport } from '../../shared/contracts/observation';

export interface CollectorContext {
  signal: AbortSignal;
  /** Current user's home directory, used only to locate per-user inventory roots. Never sent. */
  homeDir: string;
}

export interface PlatformCollection {
  context: OsContext;
  reports: SourceReport[];
}

export type PlatformCollector = (ctx: CollectorContext) => Promise<PlatformCollection>;

export function cancelledReport(r: Pick<SourceReport, 'sourceId' | 'scope'>): SourceReport {
  return { ...r, status: 'cancelled', observations: [], reasons: ['cancelled'] };
}
