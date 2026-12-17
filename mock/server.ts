/**
 * DEVELOPMENT-ONLY loopback mock of the CyberTaiga backend contracts
 * (desktop spec §§7–8, backend spec §3). Never shipped in packaged builds, which
 * refuse non-HTTPS origins anyway.
 *
 * - Catalogue on http://127.0.0.1:4517  (POST /v1/catalogue/check). Separate origin from:
 * - Account   on http://127.0.0.1:4518  (pairings, scan summary, /pair page, /dashboard).
 * - Binds to 127.0.0.1 only. No request-body or IP logging; the same requirement applies
 *   to the production API and its proxies.
 * - Test hooks under /__mock/* (fault injection, request capture for disclosure tests).
 *   Capture is in memory only and only when MOCK_CAPTURE=1.
 */
import { randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRequestSchema, type CheckResult, type LookupItem } from '../src/shared/contracts/catalogue';
import { scanSummarySchema, type ScanSummary } from '../src/shared/contracts/company';

const here = path.dirname(fileURLToPath(import.meta.url));
const CATALOGUE_PORT = Number(process.env['MOCK_CATALOGUE_PORT'] ?? 4517);
const ACCOUNT_PORT = Number(process.env['MOCK_ACCOUNT_PORT'] ?? 4518);
const ACCOUNT_ORIGIN = `http://127.0.0.1:${ACCOUNT_PORT}`;
const CAPTURE = process.env['MOCK_CAPTURE'] === '1';
const MAX_BODY = 128 * 1024;

interface FixtureEntry {
  latest: string;
  /** installed versions considered current (exact match), in addition to `latest` */
  alsoCurrent?: string[];
  priorityIfOlder: 'urgent' | 'security_update' | 'routine' | 'unknown';
  minimumFixedVersion?: string;
  summary?: string;
  instructions?: string;
  vendorUrl?: string;
  evidenceUrl?: string;
  evidenceCheckedAt?: string;
  /** first N lookups return "pending" (simulated discovery) */
  pendingChecks?: number;
}
const fixture = JSON.parse(readFileSync(path.join(here, 'catalogue-fixture.json'), 'utf8')) as {
  entries: Record<string, FixtureEntry>;
};

// ---------------------------------------------------------------------------------------- state
type Fault = 'none' | 'offline' | '429' | '500' | 'invalid_json' | 'duplicate_rows' | 'missing_rows' | 'slow' | 'bad_rows';
let fault: Fault = 'none';
let faultRemaining = Infinity;
const captured: { origin: 'catalogue' | 'account'; method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string }[] = [];
const pendingCounts = new Map<string, number>();

interface Pairing {
  pollingToken: string;
  displayCode: string;
  expiresAt: number;
  decision: 'pending' | 'denied' | 'approved';
  member?: string;
  consumed: boolean;
}
const pairings = new Map<string, Pairing>();
const accessTokens = new Map<string, { member: string; expiresAt: number; revoked: boolean }>();
const MEMBERS = ['alex@example.test', 'sam@example.test'];
const summaries = new Map<string, ScanSummary & { receivedAt: string }>();
let pairingTtlMs = 10 * 60_000;

// ---------------------------------------------------------------------------------------- utils
function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(text);
}
const error = (res: ServerResponse, status: number, code: string) =>
  send(res, status, { error: { code, message: 'The request could not be processed.' } });

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        resolve(null);
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function compareDotted(a: string, b: string): number {
  // Mock-only comparator for dotted numeric versions. The real service uses per-scheme comparators.
  const pa = a.split(/[.\-+~:]/).map((x) => parseInt(x, 10) || 0);
  const pb = b.split(/[.\-+~:]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

function assess(item: LookupItem, now: string): CheckResult {
  const base = { key: item.key, checkedAt: now };
  if ('name' in item.identity) {
    return { ...base, state: 'ambiguous', updateStatus: 'unknown', priority: 'unknown', summary: 'We could not confirm which application this is.' };
  }
  const id = `${item.identity.namespace}:${item.identity.id}`;
  const entry = fixture.entries[id];
  if (!entry || entry.pendingChecks) {
    const seen = (pendingCounts.get(id) ?? 0) + 1;
    pendingCounts.set(id, seen);
    if (!entry && seen > 1) {
      return { ...base, state: 'unsupported', updateStatus: 'unknown', priority: 'unknown', summary: 'We don’t have reliable release information for this app yet.' };
    }
    if (!entry || seen <= (entry.pendingChecks ?? 0)) {
      return { ...base, state: 'pending', updateStatus: 'unknown', priority: 'unknown', summary: 'We are checking the publisher’s release information.' };
    }
  }
  const e = entry!;
  const current = item.installedVersion === e.latest || (e.alsoCurrent ?? []).includes(item.installedVersion) || compareDotted(item.installedVersion, e.latest) >= 0;
  const extra = {
    latestApplicableVersion: e.latest,
    ...(e.evidenceUrl ? { evidenceUrl: e.evidenceUrl } : {}),
    ...(e.evidenceCheckedAt ? { evidenceCheckedAt: e.evidenceCheckedAt } : {}),
  };
  if (current) return { ...base, ...extra, state: 'assessed', updateStatus: 'current', priority: 'none' };
  return {
    ...base,
    ...extra,
    state: 'assessed',
    updateStatus: 'available',
    priority: e.priorityIfOlder,
    ...(e.minimumFixedVersion ? { minimumFixedVersion: e.minimumFixedVersion } : {}),
    ...(e.summary ? { summary: e.summary } : {}),
    ...(e.instructions ? { instructions: e.instructions } : {}),
    ...(e.vendorUrl ? { vendorUrl: e.vendorUrl } : {}),
  };
}

function bearer(req: IncomingMessage): string | null {
  const h = req.headers['authorization'];
  return typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7) : null;
}

function capture(origin: 'catalogue' | 'account', req: IncomingMessage, body: string): void {
  if (CAPTURE) captured.push({ origin, method: req.method ?? '', url: req.url ?? '', headers: { ...req.headers }, body });
}

function takeFault(): Fault {
  if (fault === 'none' || faultRemaining <= 0) return 'none';
  faultRemaining--;
  return fault;
}

// ---------------------------------------------------------------------------------------- catalogue
async function catalogue(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname.startsWith('/__mock/')) return control(req, res, url);
  if (url.pathname !== '/v1/catalogue/check') return error(res, 404, 'not_found');
  if (req.method !== 'POST') return error(res, 405, 'method_not_allowed');
  const body = await readBody(req);
  if (body === null) return error(res, 413, 'payload_too_large');
  capture('catalogue', req, body);
  // The public endpoint rejects credentials outright.
  if (req.headers['authorization'] || req.headers['cookie']) return error(res, 400, 'credentials_not_accepted');
  if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return error(res, 400, 'invalid_request');
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return error(res, 400, 'invalid_request');
  }
  const parsed = checkRequestSchema.safeParse(json);
  if (!parsed.success) return error(res, 400, 'invalid_request');

  const f = takeFault();
  if (f === 'offline') {
    req.socket.destroy();
    return;
  }
  if (f === '429') return send(res, 429, { error: { code: 'rate_limited', message: 'The request could not be processed.' } }, { 'retry-after': '1' });
  if (f === '500') return error(res, 503, 'unavailable');
  if (f === 'slow') await new Promise((r) => setTimeout(r, 20_000));
  if (f === 'invalid_json') return send(res, 200, '{"results": [', { 'content-type': 'application/json' });
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  let results: unknown[] = parsed.data.items.map((i) => assess(i, now));
  if (f === 'duplicate_rows' && results.length) results = [...results, results[0]];
  if (f === 'missing_rows') results = results.slice(1);
  if (f === 'bad_rows') results = results.map((r, i) => (i === 0 ? { ...(r as object), state: 'pending', updateStatus: 'current' } : r));
  results.push({ key: '999', state: 'assessed', updateStatus: 'current', priority: 'none', checkedAt: now }); // unsolicited
  send(res, 200, { results });
}

async function control(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (url.pathname === '/__mock/fault' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) ?? '{}') as { mode?: Fault; count?: number };
    fault = body.mode ?? 'none';
    faultRemaining = body.count ?? Infinity;
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/__mock/requests') return send(res, 200, { captured });
  if (url.pathname === '/__mock/reset' && req.method === 'POST') {
    captured.length = 0;
    fault = 'none';
    pendingCounts.clear();
    pairings.clear();
    accessTokens.clear();
    summaries.clear();
    pairingTtlMs = 10 * 60_000;
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/__mock/revoke' && req.method === 'POST') {
    for (const t of accessTokens.values()) t.revoked = true;
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/__mock/pairing-ttl' && req.method === 'POST') {
    pairingTtlMs = Number(JSON.parse((await readBody(req)) ?? '{}').ms ?? pairingTtlMs);
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/__mock/decide' && req.method === 'POST') {
    const b = JSON.parse((await readBody(req)) ?? '{}') as { code: string; member: string; decision: 'approved' | 'denied' };
    const p = [...pairings.values()].find((x) => x.displayCode === b.code && x.decision === 'pending');
    if (!p) return error(res, 404, 'not_found');
    p.decision = b.decision;
    p.member = b.member;
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/__mock/summaries') return send(res, 200, Object.fromEntries(summaries));
  error(res, 404, 'not_found');
}

// ---------------------------------------------------------------------------------------- account
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui;max-width:640px;margin:2rem auto;padding:0 1rem}button{font:inherit;padding:.4rem 1rem;margin-right:.5rem}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ccc;padding:.4rem;text-align:left}.mock{background:#fdf1d6;padding:.5rem}</style>
</head><body><p class="mock">Development mock. Not a real company account.</p>${body}</body></html>`;
}

function compareSummaries(a: ScanSummary, b: ScanSummary): number {
  const s = Date.parse(a.scannedAt) - Date.parse(b.scannedAt);
  if (s) return s;
  return (a.assessedAt ? Date.parse(a.assessedAt) : -Infinity) - (b.assessedAt ? Date.parse(b.assessedAt) : -Infinity);
}

async function account(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname.startsWith('/__mock/')) return control(req, res, url);
  const now = Date.now();

  if (url.pathname === '/v1/company/pairings' && req.method === 'POST') {
    const body = await readBody(req);
    capture('account', req, body ?? '');
    if (body === null || (body.trim() !== '{}' && body.trim() !== '')) return error(res, 400, 'invalid_request');
    const p: Pairing = {
      pollingToken: randomBytes(24).toString('base64url'),
      displayCode: `${randomInt(1000, 9999)}-${randomInt(1000, 9999)}`,
      expiresAt: now + pairingTtlMs,
      decision: 'pending',
      consumed: false,
    };
    pairings.set(p.pollingToken, p);
    return send(res, 201, {
      verificationUrl: `${ACCOUNT_ORIGIN}/pair`,
      displayCode: p.displayCode,
      pollingToken: p.pollingToken,
      expiresAt: new Date(p.expiresAt).toISOString(),
      intervalSeconds: 2,
    });
  }

  if (url.pathname === '/v1/company/pairings/status' && req.method === 'POST') {
    capture('account', req, (await readBody(req)) ?? '');
    const token = bearer(req);
    const p = token ? pairings.get(token) : undefined;
    if (!p || p.consumed || p.expiresAt <= now) return send(res, 200, { status: 'expired' });
    if (p.decision === 'pending') return send(res, 200, { status: 'pending' });
    if (p.decision === 'denied') return send(res, 200, { status: 'denied' });
    p.consumed = true; // single use
    const accessToken = randomBytes(32).toString('base64url');
    const expiresAt = now + 30 * 60_000;
    accessTokens.set(accessToken, { member: p.member!, expiresAt, revoked: false });
    return send(res, 200, { status: 'approved', companyName: 'Example Co (mock)', accessToken, expiresAt: new Date(expiresAt).toISOString() });
  }

  if (url.pathname === '/v1/company/me/scan-summary' && req.method === 'PUT') {
    const body = await readBody(req);
    capture('account', req, body ?? '');
    const token = bearer(req);
    const grant = token ? accessTokens.get(token) : undefined;
    if (!grant || grant.revoked || grant.expiresAt <= now) return error(res, 401, 'unauthorized');
    let json: unknown;
    try {
      json = JSON.parse(body ?? '');
    } catch {
      return error(res, 400, 'invalid_request');
    }
    const parsed = scanSummarySchema.safeParse(json);
    if (!parsed.success) return error(res, 400, 'invalid_request');
    if (Date.parse(parsed.data.scannedAt) > now + 5 * 60_000) return error(res, 400, 'invalid_request');
    const existing = summaries.get(grant.member);
    if (existing) {
      const cmp = compareSummaries(parsed.data, existing);
      if (cmp < 0) return send(res, 200, { disposition: 'older_ignored' });
      if (cmp === 0) {
        const same = (['coverage', 'appsChecked', 'appsNeedingAction', 'appsUnassessed'] as const).every((k) => existing[k] === parsed.data[k]);
        return same ? send(res, 200, { disposition: 'unchanged' }) : error(res, 409, 'conflict');
      }
    }
    summaries.set(grant.member, { ...parsed.data, receivedAt: new Date(now).toISOString() });
    return send(res, 200, { disposition: 'stored' });
  }

  if (url.pathname === '/pair' && req.method === 'GET') {
    const pending = [...pairings.values()].filter((p) => p.decision === 'pending' && p.expiresAt > now);
    return send(res, 200, page('Connect CyberTaiga', `
<h1>Connect CyberTaiga to Example Co</h1>
<p>Signed in (mock) as a member. Enter the code shown in CyberTaiga, then approve. CyberTaiga will only be able to share a summary of your scans.</p>
<form method="post" action="/pair">
<label>Code <input name="code" autocomplete="off" required></label>
<label>Member <select name="member">${MEMBERS.map((m) => `<option>${escapeHtml(m)}</option>`).join('')}</select></label>
<p><button name="decision" value="approved">Approve</button><button name="decision" value="denied">Deny</button></p></form>
<p>${pending.length} pending request(s).</p>`));
  }
  if (url.pathname === '/pair' && req.method === 'POST') {
    const form = new URLSearchParams((await readBody(req)) ?? '');
    const p = [...pairings.values()].find((x) => x.displayCode === form.get('code') && x.decision === 'pending' && x.expiresAt > now);
    const member = form.get('member') ?? '';
    if (!p || !MEMBERS.includes(member)) return send(res, 400, page('Not found', '<p>That code is not valid or has expired.</p>'));
    p.decision = form.get('decision') === 'approved' ? 'approved' : 'denied';
    p.member = member;
    return send(res, 200, page('Done', `<p>${p.decision === 'approved' ? 'Approved' : 'Denied'}. You can return to CyberTaiga.</p>`));
  }
  if (url.pathname === '/dashboard') {
    const rows = MEMBERS.map((m) => {
      const s = summaries.get(m);
      return `<tr><td>${escapeHtml(m)}</td><td>${s ? `${s.appsNeedingAction} need an update · ${s.appsChecked} checked · ${s.appsUnassessed} not assessed · scanned ${escapeHtml(s.scannedAt)} · ${s.coverage}` : 'No scan shared'}</td></tr>`;
    }).join('');
    return send(res, 200, page('Owner dashboard (mock)', `<h1>Example Co: members</h1><table><tr><th>Member</th><th>Latest shared summary</th></tr>${rows}</table>`));
  }
  error(res, 404, 'not_found');
}

const handle = (fn: (req: IncomingMessage, res: ServerResponse) => Promise<void>) => (req: IncomingMessage, res: ServerResponse) => {
  fn(req, res).catch(() => {
    if (!res.headersSent) error(res, 500, 'internal');
  });
};
const servers = [
  http.createServer(handle(catalogue)).listen(CATALOGUE_PORT, '127.0.0.1'),
  http.createServer(handle(account)).listen(ACCOUNT_PORT, '127.0.0.1'),
];
Promise.all(servers.map((s) => new Promise((r) => s.once('listening', r)))).then(() => {
  // Deliberately no per-request logging.
  console.log(`mock ready: catalogue http://127.0.0.1:${CATALOGUE_PORT}  account ${ACCOUNT_ORIGIN}  (dashboard ${ACCOUNT_ORIGIN}/dashboard)`);
});
process.on('SIGTERM', () => process.exit(0));
