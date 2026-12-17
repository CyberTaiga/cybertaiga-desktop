import { describe, expect, it } from 'vitest';
import { CatalogueClient, mapResults, parseRetryAfter } from '../../src/main/catalogue/client';
import type { LookupItem } from '../../src/shared/contracts/catalogue';
import { vetExternalLink } from '../../src/main/security/http';
import { jsonResponse } from './helpers';

const items = (n: number): LookupItem[] =>
  Array.from({ length: n }, (_, i) => ({ key: String(i + 1), platform: 'macos', identity: { namespace: 'mac-bundle', id: 'org.mozilla.firefox' }, installedVersion: `1.${i}` }));
const row = (key: string, extra: object = {}) => ({ key, state: 'assessed', updateStatus: 'current', priority: 'none', checkedAt: '2026-12-17T15:00:00Z', ...extra });
const noSleep = async () => undefined;

function client(fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof CatalogueClient>[0]> = {}) {
  return new CatalogueClient({ origin: 'https://catalogue.example', fetchImpl, sleep: noSleep, random: () => 0, ...extra });
}

describe('catalogue request', () => {
  it('POSTs the exact contract with no credentials, cookies, referrer or redirects', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const c = client((async (url: string, init: RequestInit) => {
      seen = { url, init };
      return jsonResponse({ results: [row('1')] });
    }) as unknown as typeof fetch);
    const out = await c.checkBatch(items(1), new AbortController().signal);
    expect(out.ok).toBe(true);
    expect(seen!.url).toBe('https://catalogue.example/v1/catalogue/check');
    expect(seen!.init.method).toBe('POST');
    expect(seen!.init.credentials).toBe('omit');
    expect(seen!.init.redirect).toBe('error');
    expect(seen!.init.referrerPolicy).toBe('no-referrer');
    const headers = Object.keys(seen!.init.headers as Record<string, string>).map((h) => h.toLowerCase()).sort();
    expect(headers).toEqual(['accept', 'content-type']);
    expect(JSON.parse(String(seen!.init.body))).toEqual({ items: items(1) });
  });

  it('refuses to send a batch over 100 items or one that violates the strict schema', async () => {
    let called = 0;
    const c = client((async () => {
      called++;
      return jsonResponse({ results: [] });
    }) as unknown as typeof fetch);
    expect(await c.checkBatch(items(101), new AbortController().signal)).toEqual({ ok: false, reason: 'rejected' });
    const bad = [{ ...items(1)[0]!, hostname: 'x' }] as unknown as LookupItem[];
    expect(await c.checkBatch(bad, new AbortController().signal)).toEqual({ ok: false, reason: 'rejected' });
    expect(called).toBe(0);
  });

  it('runs at most two requests in flight', async () => {
    let inFlight = 0;
    let max = 0;
    const c = client((async (_u: string, init: RequestInit) => {
      inFlight++;
      max = Math.max(max, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return jsonResponse({ results: JSON.parse(String(init.body)).items.map((i: LookupItem) => row(i.key)) });
    }) as unknown as typeof fetch);
    const out = await c.checkAll([items(3), items(3), items(3), items(3), items(3)], new AbortController().signal);
    expect(out.every((o) => o.ok)).toBe(true);
    expect(max).toBe(2);
  });
});

describe('catalogue retry policy', () => {
  it('honours Retry-After on 429 within the action budget, once', async () => {
    const waits: number[] = [];
    let n = 0;
    const c = client(
      (async () => (++n === 1 ? jsonResponse({ error: {} }, { status: 429, headers: { 'retry-after': '3' } }) : jsonResponse({ results: [row('1')] }))) as unknown as typeof fetch,
      { sleep: async (ms) => void waits.push(ms) },
    );
    const out = await c.checkBatch(items(1), new AbortController().signal);
    expect(out.ok).toBe(true);
    expect(waits).toEqual([3000]);
    expect(n).toBe(2);
  });

  it('gives up (for a later manual retry) when Retry-After exceeds the budget', async () => {
    let n = 0;
    const c = client((async () => {
      n++;
      return jsonResponse({}, { status: 429, headers: { 'retry-after': '3600' } });
    }) as unknown as typeof fetch);
    expect(await c.checkBatch(items(1), new AbortController().signal)).toMatchObject({ ok: false, reason: 'rate_limited', retryAfterMs: 3_600_000 });
    expect(n).toBe(1);
  });

  it('retries a transient failure at most once', async () => {
    let n = 0;
    const c = client((async () => {
      n++;
      return jsonResponse({}, { status: 503 });
    }) as unknown as typeof fetch);
    expect(await c.checkBatch(items(1), new AbortController().signal)).toEqual({ ok: false, reason: 'server_error' });
    expect(n).toBe(2);
    let m = 0;
    const net = client((async () => {
      m++;
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch);
    expect(await net.checkBatch(items(1), new AbortController().signal)).toEqual({ ok: false, reason: 'network' });
    expect(m).toBe(2);
  });

  it('never retries validation errors', async () => {
    for (const res of [() => jsonResponse({ error: {} }, { status: 400 }), () => jsonResponse('{"results": [', {}), () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } })]) {
      let n = 0;
      const c = client((async () => {
        n++;
        return res();
      }) as unknown as typeof fetch);
      const out = await c.checkBatch(items(1), new AbortController().signal);
      expect(out.ok).toBe(false);
      expect(n).toBe(1);
    }
  });

  it('times out with a finite per-request timeout', async () => {
    const c = client(
      ((_u: string, init: RequestInit) =>
        new Promise((_r, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('t', 'TimeoutError'))))) as unknown as typeof fetch,
      { timeoutMs: 20, actionBudgetMs: 10 },
    );
    expect(await c.checkBatch(items(1), new AbortController().signal)).toEqual({ ok: false, reason: 'timeout' });
  });

  it('stops on cancellation', async () => {
    const ac = new AbortController();
    const c = client(((_u: string, init: RequestInit) =>
      new Promise((_r, reject) => {
        init.signal!.addEventListener('abort', () => reject(new DOMException('a', 'AbortError')));
        setTimeout(() => ac.abort(), 5);
      })) as unknown as typeof fetch);
    expect(await c.checkBatch(items(1), ac.signal)).toEqual({ ok: false, reason: 'cancelled' });
  });

  it('rejects oversized responses', async () => {
    const big = JSON.stringify({ results: [row('1', { summary: 'x'.repeat(600_000) })] });
    const c = client((async () => jsonResponse(big)) as unknown as typeof fetch);
    expect(await c.checkBatch(items(1), new AbortController().signal)).toEqual({ ok: false, reason: 'invalid_response' });
  });

  it('parses Retry-After seconds and dates', () => {
    expect(parseRetryAfter('5', 0)).toBe(5000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 0)).toBe(10_000);
    expect(parseRetryAfter('soon', 0)).toBeUndefined();
  });
});

describe('response mapping', () => {
  const keys = new Set(['1', '2', '3', '4']);
  it('maps by key, ignores unsolicited keys, rejects duplicates and malformed rows, marks missing', () => {
    const out = mapResults(
      {
        results: [
          row('1'),
          row('2'),
          row('2', { updateStatus: 'available' }), // duplicate → key 2 invalid
          { ...row('3'), state: 'pending', updateStatus: 'current' }, // non-assessed must be unknown/unknown
          row('99'), // unsolicited
          'garbage',
        ],
      },
      keys,
    );
    if (!out.ok) throw new Error('expected ok');
    expect([...out.results.keys()]).toEqual(['1']);
    expect([...out.invalidKeys].sort()).toEqual(['2', '3']);
    expect([...out.missingKeys]).toEqual(['4']);
  });

  it('accepts every enum value and optional fields; strips unknown row fields', () => {
    const states = ['assessed', 'pending', 'unsupported', 'ambiguous'];
    for (const s of states) {
      const r = s === 'assessed' ? row('1', { priority: 'urgent', updateStatus: 'available' }) : row('1', { state: s, updateStatus: 'unknown', priority: 'unknown' });
      const out = mapResults({ results: [{ ...r, extra: '<script>', latestApplicableVersion: '2', summary: '<b>x</b>' }] }, new Set(['1']));
      expect(out.ok && out.results.get('1')).toBeTruthy();
      expect(out.ok && (out.results.get('1') as Record<string, unknown>)['extra']).toBeUndefined();
    }
    expect(mapResults({ results: [row('1', { priority: 'whatever' })] }, new Set(['1']))).toMatchObject({ ok: true, invalidKeys: new Set(['1']) });
    expect(mapResults({ nope: [] }, keys)).toEqual({ ok: false, reason: 'invalid_response' });
  });
});

describe('vendor link vetting', () => {
  it('only allows plain HTTPS links to DNS hosts', () => {
    expect(vetExternalLink('https://support.mozilla.org/kb/update')).toBe('https://support.mozilla.org/kb/update');
    for (const bad of [
      'http://support.mozilla.org',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://user:pw@example.com',
      'https://127.0.0.1/x',
      'https://[::1]/x',
      'https://localhost/x',
      'https://example.com:8443/x',
      'https://intranet/x',
      'https://printer.local/x',
      `https://example.com/${'a'.repeat(3000)}`,
    ]) {
      expect(vetExternalLink(bad)).toBeNull();
    }
  });
});
