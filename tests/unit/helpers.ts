import type { StoredObservation } from '../../src/shared/contracts/inventory';
import type { Observation } from '../../src/shared/contracts/observation';

export function obs(over: Partial<Observation> & { id: string }): Observation {
  return {
    sourceId: 'fixture',
    name: over.id,
    kind: 'app',
    provenance: 'verified',
    provenanceBasis: 'test',
    version: '1.0',
    ...over,
  };
}

export function stored(over: Partial<StoredObservation> & { id: string }): StoredObservation {
  return { ...obs(over), lastSeenAt: '2026-12-01T00:00:00.000Z', stale: false, ...over };
}

export function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}

/** Catalogue that answers every item as assessed/current unless overridden. */
export function okCatalogueFetch(override?: (item: { key: string; identity: unknown; installedVersion: string }) => object | null) {
  const calls: { url: string; init: RequestInit; body: { items: { key: string; identity: unknown; installedVersion: string }[] } }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, init, body });
    const results = body.items
      .map((i: { key: string; identity: unknown; installedVersion: string }) =>
        override ? override(i) : { key: i.key, state: 'assessed', updateStatus: 'current', priority: 'none', checkedAt: '2026-12-17T15:00:00Z' },
      )
      .filter(Boolean);
    return jsonResponse({ results });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}
