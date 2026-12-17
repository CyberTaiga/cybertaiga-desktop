export class ResponseTooLarge extends Error {}

/** Read a response body as JSON without ever buffering more than `maxBytes`. */
export async function readLimitedJson(res: Response, maxBytes: number, signal: AbortSignal): Promise<unknown> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new ResponseTooLarge();
  }
  if (!res.body) return JSON.parse('');
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    if (signal.aborted) {
      await reader.cancel().catch(() => undefined);
      throw new DOMException('aborted', 'AbortError');
    }
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLarge();
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * Accept an origin for an API. Production: HTTPS only, no credentials/path/query.
 * Development builds may additionally use plain HTTP on loopback for the mock or a
 * locally running backend.
 */
export function validateOrigin(raw: string | undefined, allowLoopbackHttp: boolean): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return null;
    if (u.protocol === 'https:') return u.origin;
    if (allowLoopbackHttp && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')) {
      return u.origin;
    }
    return null;
  } catch {
    return null;
  }
}

export function isLoopbackOrigin(origin: string | null): boolean {
  if (!origin) return false;
  const h = new URL(origin).hostname;
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
}

/**
 * Vet a server-supplied vendor/evidence link before it may be opened in the system
 * browser: HTTPS, a DNS hostname (no IP literal, no localhost), default port, no
 * embedded credentials, bounded length.
 */
export function vetExternalLink(raw: string | undefined): string | null {
  if (!raw || raw.length > 2048) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return null;
    if (u.username || u.password || u.port) return null;
    const host = u.hostname.toLowerCase();
    if (!host.includes('.') || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return null;
    if (/^[0-9.]+$/.test(host) || host.startsWith('[')) return null;
    if (!/^[a-z0-9.-]+$/.test(host)) return null; // punycode is fine; raw unicode hosts are refused
    return u.toString();
  } catch {
    return null;
  }
}
