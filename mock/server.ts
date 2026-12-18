/**
 * DEVELOPMENT-ONLY loopback mock of the CyberTaiga backend contracts
 * (desktop spec §§7–8, backend spec §3). Never shipped in packaged builds, which
 * refuse non-HTTPS origins anyway.
 *
 * - Catalogue on http://127.0.0.1:4517  (POST /v1/catalogue/check). Separate origin from:
 * - Account   on http://127.0.0.1:4518  (organizations: create, confirm, sign-in, dashboard, invites, join, me).
 *   Emailed codes are exposed only through GET /__mock/outbox.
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
import { z } from 'zod';
import {
  createOrganizationInputSchema,
  emailSchema,
  MAX_INVITES_PER_REQUEST,
  normalizeInviteCode,
  scanSummarySchema,
  type ScanSummary,
} from '../src/shared/contracts/company';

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

type MemberStatus = 'awaiting_owner_confirmation' | 'invited' | 'invite_expired' | 'joined';
interface Member {
  memberId: string;
  email: string;
  code: string | null;
  invitedAt: number;
  inviteExpiresAt: number | null;
  inviteDelivery: 'queued' | 'sent' | 'failed' | null;
  joinedAt: number | null;
  /** Codes that were replaced by a newer one: they report invite_expired. */
  oldCodes: Set<string>;
  usedCode: string | null;
}
interface Org {
  name: string;
  ownerEmail: string;
  confirmed: boolean;
  createdAt: number;
  confirmCode: string;
  confirmExpiresAt: number;
  confirmAttempts: number;
  confirmResends: number;
  managementTokens: Map<string, number>;
  members: Map<string, Member>;
}
/** Emails the real backend would send. Exposed to tests via /__mock/outbox; never logged. */
interface MockEmail {
  to: string;
  kind: 'owner_confirmation' | 'owner_sign_in' | 'invite';
  organization: string;
  code: string;
}
const orgs: Org[] = [];
const outbox: MockEmail[] = [];
const accessTokens = new Map<string, { org: Org; member: string; expiresAt: number; revoked: boolean }>();
const signIns = new Map<string, { email: string; code: string; expiresAt: number; attempts: number; used: boolean }>();
const summaries = new Map<string, ScanSummary & { receivedAt: string }>();
const CODE_ALPHABET = 'BCDFGHJKMNPQRSTVWXZ23456789';
const randomCode = (n: number) => Array.from({ length: n }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
const newCode = () => randomCode(10);
const newOwnerCode = () => randomCode(8);
const dash = (code: string, at: number) => `${code.slice(0, at)}-${code.slice(at)}`;
const iso = (ms: number) => new Date(ms).toISOString();
const MEMBER_LIMIT = 1000;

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
    orgs.length = 0;
    outbox.length = 0;
    accessTokens.clear();
    signIns.clear();
    summaries.clear();
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/__mock/revoke' && req.method === 'POST') {
    for (const t of accessTokens.values()) t.revoked = true;
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/__mock/outbox') return send(res, 200, { emails: outbox });
  if (url.pathname === '/__mock/summaries') return send(res, 200, Object.fromEntries(summaries));
  error(res, 404, 'not_found');
}

// ---------------------------------------------------------------------------------------- account
/** Invites are held until the owner confirms their email, so the endpoint cannot be used to email strangers. */
function deliverInvite(org: Org, m: Member, now: number): void {
  if (!org.confirmed) return;
  if (m.code) m.oldCodes.add(m.code);
  m.code = newCode();
  m.inviteExpiresAt = now + 7 * 86_400_000;
  m.inviteDelivery = m.email.endsWith('.invalid') ? 'failed' : 'sent';
  outbox.push({ to: m.email, kind: 'invite', organization: org.name, code: dash(m.code, 5) });
}
function memberStatus(org: Org, m: Member, now: number): MemberStatus {
  if (m.joinedAt !== null && !m.code) return 'joined';
  if (!org.confirmed) return 'awaiting_owner_confirmation';
  if (m.code && (m.inviteExpiresAt ?? 0) > now) return 'invited';
  return m.joinedAt !== null ? 'joined' : 'invite_expired';
}
function memberEntry(org: Org, m: Member, now: number) {
  const status = memberStatus(org, m, now);
  const s = summaries.get(m.email);
  const live = status === 'invited';
  return {
    memberId: m.memberId,
    email: m.email,
    status,
    invitedAt: iso(m.invitedAt),
    inviteExpiresAt: m.inviteExpiresAt !== null ? iso(m.inviteExpiresAt) : null,
    inviteDelivery: live ? m.inviteDelivery : null,
    joinedAt: m.joinedAt !== null ? iso(m.joinedAt) : null,
    summary: s ?? null,
  };
}
function queueInvites(org: Org, emails: string[], now: number): number {
  let n = 0;
  for (const email of emails) {
    if (email === org.ownerEmail) continue;
    const existing = org.members.get(email);
    if (existing) {
      if (org.confirmed && memberStatus(org, existing, now) === 'invite_expired') {
        deliverInvite(org, existing, now);
        n++;
      }
      continue;
    }
    const m: Member = { memberId: randomBytes(12).toString('hex'), email, code: null, invitedAt: now, inviteExpiresAt: null, inviteDelivery: null, joinedAt: null, oldCodes: new Set(), usedCode: null };
    org.members.set(email, m);
    deliverInvite(org, m, now);
    n++;
  }
  return n;
}
async function jsonBody(req: IncomingMessage): Promise<unknown> {
  const body = await readBody(req);
  capture('account', req, body ?? '');
  try {
    return JSON.parse(body ?? '');
  } catch {
    return undefined;
  }
}
const ownerCodeOf = (v: unknown) => (typeof v === 'string' ? v.replace(/[\s-]/g, '').toUpperCase() : '');

function compareSummaries(a: ScanSummary, b: ScanSummary): number {
  const s = Date.parse(a.scannedAt) - Date.parse(b.scannedAt);
  if (s) return s;
  return (a.assessedAt ? Date.parse(a.assessedAt) : -Infinity) - (b.assessedAt ? Date.parse(b.assessedAt) : -Infinity);
}

function issueManagement(org: Org, now: number): { token: string; expiresAt: number } {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = org.confirmed ? now + 7 * 86_400_000 : now + 2 * 86_400_000;
  org.managementTokens.set(token, expiresAt);
  return { token, expiresAt };
}

async function account(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname.startsWith('/__mock/')) return control(req, res, url);
  const now = Date.now();
  const p = url.pathname;
  const m = req.method;
  const ownerOrg = () => {
    const token = bearer(req);
    return token ? orgs.find((o) => (o.managementTokens.get(token) ?? 0) > now) : undefined;
  };
  const memberGrant = () => {
    const token = bearer(req);
    const g = token ? accessTokens.get(token) : undefined;
    return g && !g.revoked && g.expiresAt > now && g.org.members.has(g.member) && orgs.includes(g.org) ? g : undefined;
  };

  if (p === '/v1/organizations' && m === 'POST') {
    const parsed = createOrganizationInputSchema.safeParse(await jsonBody(req));
    if (!parsed.success) return error(res, 400, 'invalid_request');
    if (orgs.some((o) => o.confirmed && o.ownerEmail === parsed.data.ownerEmail)) return error(res, 409, 'organization_exists');
    const org: Org = {
      name: parsed.data.name,
      ownerEmail: parsed.data.ownerEmail,
      confirmed: false,
      createdAt: now,
      confirmCode: newOwnerCode(),
      confirmExpiresAt: now + 86_400_000,
      confirmAttempts: 0,
      confirmResends: 0,
      managementTokens: new Map(),
      members: new Map(),
    };
    orgs.push(org);
    outbox.push({ to: org.ownerEmail, kind: 'owner_confirmation', organization: org.name, code: dash(org.confirmCode, 4) });
    const invitesQueued = queueInvites(org, [...new Set(parsed.data.inviteEmails)], now);
    const t = issueManagement(org, now);
    return send(res, 201, { organizationName: org.name, ownerConfirmation: 'email_sent', invitesQueued, managementToken: t.token, managementExpiresAt: iso(t.expiresAt) });
  }

  if (p === '/v1/organizations/owner/confirm' && m === 'POST') {
    const json = (await jsonBody(req)) as { code?: unknown } | undefined;
    const org = ownerOrg();
    if (!org) return error(res, 401, 'unauthorized');
    if (org.confirmed) return error(res, 409, 'already_confirmed');
    if (orgs.some((o) => o !== org && o.confirmed && o.ownerEmail === org.ownerEmail)) return error(res, 409, 'organization_exists');
    if (org.confirmExpiresAt <= now) return error(res, 410, 'code_expired');
    if (org.confirmAttempts >= 5) return error(res, 429, 'too_many_attempts');
    if (ownerCodeOf(json?.code) !== org.confirmCode) {
      org.confirmAttempts++;
      return error(res, 400, 'invalid_code');
    }
    org.confirmed = true;
    let invitesSent = 0;
    for (const member of org.members.values()) {
      deliverInvite(org, member, now);
      invitesSent++;
    }
    const expiresAt = now + 7 * 86_400_000;
    org.managementTokens.set(bearer(req)!, expiresAt);
    return send(res, 200, { organizationName: org.name, invitesSent, managementExpiresAt: iso(expiresAt) });
  }

  if (p === '/v1/organizations/owner/confirm/resend' && m === 'POST') {
    await jsonBody(req);
    const org = ownerOrg();
    if (!org) return error(res, 401, 'unauthorized');
    if (org.confirmed) return error(res, 409, 'already_confirmed');
    if (org.confirmResends >= 4) return error(res, 429, 'too_many_attempts');
    org.confirmResends++;
    org.confirmCode = newOwnerCode();
    org.confirmExpiresAt = now + 86_400_000;
    org.confirmAttempts = 0;
    outbox.push({ to: org.ownerEmail, kind: 'owner_confirmation', organization: org.name, code: dash(org.confirmCode, 4) });
    return send(res, 200, { ownerConfirmation: 'email_sent' });
  }

  if (p === '/v1/organizations/owner/sign-in' && m === 'POST') {
    const json = (await jsonBody(req)) as { email?: unknown } | undefined;
    const email = emailSchema.safeParse(json?.email);
    if (!email.success) return error(res, 400, 'invalid_email');
    const signInToken = randomBytes(32).toString('base64url');
    const code = newOwnerCode();
    const expiresAt = now + 15 * 60_000;
    signIns.set(signInToken, { email: email.data, code, expiresAt, attempts: 0, used: false });
    const org = orgs.find((o) => o.confirmed && o.ownerEmail === email.data);
    if (org) outbox.push({ to: email.data, kind: 'owner_sign_in', organization: org.name, code: dash(code, 4) });
    return send(res, 201, { signInToken, expiresAt: iso(expiresAt) });
  }

  if (p === '/v1/organizations/owner/sign-in/verify' && m === 'POST') {
    const json = (await jsonBody(req)) as { code?: unknown } | undefined;
    const token = bearer(req);
    const s = token ? signIns.get(token) : undefined;
    if (!s) return error(res, 401, 'unauthorized');
    if (s.used || s.expiresAt <= now) return error(res, 410, 'code_expired');
    if (s.attempts >= 5) return error(res, 429, 'too_many_attempts');
    const org = orgs.find((o) => o.confirmed && o.ownerEmail === s.email);
    if (!org || ownerCodeOf(json?.code) !== s.code) {
      s.attempts++;
      return error(res, 400, 'invalid_code');
    }
    s.used = true;
    const t = issueManagement(org, now);
    return send(res, 200, { organizationName: org.name, managementToken: t.token, managementExpiresAt: iso(t.expiresAt) });
  }

  if (p === '/v1/organizations/owner/sign-out' && m === 'POST') {
    await jsonBody(req);
    const org = ownerOrg();
    if (!org) return error(res, 401, 'unauthorized');
    org.managementTokens.delete(bearer(req)!);
    res.writeHead(204).end();
    return;
  }

  if (p === '/v1/organizations/owner' && (m === 'GET' || m === 'DELETE')) {
    capture('account', req, '');
    const org = ownerOrg();
    if (!org) return error(res, 401, 'unauthorized');
    if (m === 'DELETE') {
      orgs.splice(orgs.indexOf(org), 1);
      for (const email of org.members.keys()) summaries.delete(email);
      res.writeHead(204).end();
      return;
    }
    const members = [...org.members.values()].sort((a, b) => a.email.localeCompare(b.email)).map((x) => memberEntry(org, x, now));
    return send(res, 200, {
      organization: { name: org.name, ownerEmail: org.ownerEmail, confirmed: org.confirmed, createdAt: iso(org.createdAt), memberLimit: MEMBER_LIMIT },
      members,
    });
  }

  const memberRoute = /^\/v1\/organizations\/owner\/members\/([A-Za-z0-9_-]{1,64})(\/resend)?$/.exec(p);
  if (memberRoute && ((m === 'POST' && memberRoute[2]) || (m === 'DELETE' && !memberRoute[2]))) {
    if (m === 'POST') await jsonBody(req);
    else capture('account', req, '');
    const org = ownerOrg();
    if (!org) return error(res, 401, 'unauthorized');
    const member = [...org.members.values()].find((x) => x.memberId === memberRoute[1]);
    if (!member) return error(res, 404, 'not_found');
    if (m === 'DELETE') {
      org.members.delete(member.email);
      summaries.delete(member.email);
      for (const g of accessTokens.values()) if (g.org === org && g.member === member.email) g.revoked = true;
      res.writeHead(204).end();
      return;
    }
    if (!org.confirmed) return error(res, 403, 'confirmation_required');
    deliverInvite(org, member, now);
    return send(res, 200, memberEntry(org, member, now));
  }

  if (p === '/v1/organizations/invites' && m === 'POST') {
    const json = (await jsonBody(req)) as { emails?: unknown } | undefined;
    const org = ownerOrg();
    if (!org) return error(res, 401, 'unauthorized');
    const emails = z.array(emailSchema).min(1).max(MAX_INVITES_PER_REQUEST).safeParse(json?.emails);
    if (!emails.success) return error(res, 400, 'invalid_email');
    if (org.members.size + emails.data.length > MEMBER_LIMIT) return error(res, 409, 'member_limit');
    return send(res, 200, { invitesQueued: queueInvites(org, [...new Set(emails.data)], now) });
  }

  if (p === '/v1/organizations/join' && m === 'POST') {
    const json = (await jsonBody(req)) as { inviteCode?: unknown } | undefined;
    const code = typeof json?.inviteCode === 'string' ? normalizeInviteCode(json.inviteCode) : null;
    if (!code || code !== json?.inviteCode) return error(res, 400, 'invalid_request');
    for (const org of orgs) {
      if (!org.confirmed) continue;
      for (const member of org.members.values()) {
        if (member.usedCode === code) return error(res, 409, 'invite_used');
        if (member.oldCodes.has(code)) return error(res, 410, 'invite_expired');
        if (member.code !== code) continue;
        if ((member.inviteExpiresAt ?? 0) <= now) return error(res, 410, 'invite_expired');
        // A new code signs any earlier computer out.
        for (const g of accessTokens.values()) if (g.org === org && g.member === member.email) g.revoked = true;
        member.usedCode = code;
        member.code = null;
        member.inviteExpiresAt = null;
        member.inviteDelivery = null;
        member.joinedAt = now;
        const accessToken = randomBytes(32).toString('base64url');
        const expiresAt = now + 365 * 86_400_000;
        accessTokens.set(accessToken, { org, member: member.email, expiresAt, revoked: false });
        return send(res, 200, { organizationName: org.name, email: member.email, accessToken, expiresAt: iso(expiresAt) });
      }
    }
    return error(res, 404, 'invite_not_found');
  }

  if (p === '/v1/organizations/me' && (m === 'GET' || m === 'DELETE')) {
    capture('account', req, '');
    const grant = memberGrant();
    if (!grant) return error(res, 401, 'unauthorized');
    const member = grant.org.members.get(grant.member)!;
    if (m === 'DELETE') {
      grant.org.members.delete(grant.member);
      summaries.delete(grant.member);
      grant.revoked = true;
      res.writeHead(204).end();
      return;
    }
    return send(res, 200, { organizationName: grant.org.name, email: grant.member, joinedAt: iso(member.joinedAt ?? now), expiresAt: iso(grant.expiresAt) });
  }

  if (p === '/v1/organizations/me/scan-summary' && m === 'PUT') {
    const body = await readBody(req);
    capture('account', req, body ?? '');
    const grant = memberGrant();
    if (!grant) return error(res, 401, 'unauthorized');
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
        return same ? send(res, 200, { disposition: 'unchanged' }) : error(res, 409, 'summary_conflict');
      }
    }
    summaries.set(grant.member, { ...parsed.data, receivedAt: iso(now) });
    return send(res, 200, { disposition: 'stored' });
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
  console.log(`mock ready: catalogue http://127.0.0.1:${CATALOGUE_PORT}  account ${ACCOUNT_ORIGIN}  (emailed codes: ${ACCOUNT_ORIGIN}/__mock/outbox)`);
});
process.on('SIGTERM', () => process.exit(0));
