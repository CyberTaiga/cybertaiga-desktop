import { describe, expect, it } from 'vitest';
import { CompanyClient } from '../../src/main/company/client';
import { CompanySession } from '../../src/main/company/session';
import { loadConfig } from '../../src/main/config';
import { confinementStatus, launchDecision } from '../../src/main/security/confinement';
import { IpcRejected, validateInvocation } from '../../src/main/security/ipc';
import { createOrganizationInputSchema, normalizeInviteCode, normalizeOwnerCode, scanSummarySchema } from '../../src/shared/contracts/company';
import { MemoryVault } from '../../src/main/company/vault';
import { IPC, ipcArgSchemas } from '../../src/shared/contracts/ipc';
import { jsonResponse } from './helpers';

const ORIGIN = 'https://account.example';
const summary = { scannedAt: '2026-12-17T15:00:00Z', assessedAt: '2026-12-17T15:00:05Z', coverage: 'complete' as const, appsChecked: 18, appsNeedingAction: 3, appsUnassessed: 2 };

/** Script keys are "METHOD /path" or just "/path". */
function fakeAccount(script: Record<string, (init: RequestInit) => Response>) {
  const calls: { path: string; method: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const p = new URL(url).pathname;
    const method = init.method ?? 'GET';
    calls.push({ path: p, method, init });
    const fn = script[`${method} ${p}`] ?? script[p];
    if (!fn) throw new Error(`unscripted ${method} ${p}`);
    return fn(init);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}
const err = (status: number, code: string) => jsonResponse({ error: { code, message: 'x' } }, { status });
const noContent = () => new Response(null, { status: 204 });
const later = (ms: number) => new Date(Date.now() + ms).toISOString();
const DAY = 86_400_000;

const input = { name: 'Northline Studio', ownerEmail: 'owner@example.com', inviteEmails: ['maya@example.com', 'sam@example.com'] };
const created = () =>
  jsonResponse(
    { organizationName: 'Northline Studio', ownerConfirmation: 'email_sent', invitesQueued: 2, managementToken: 'owner-management-token-0123', managementExpiresAt: later(2 * DAY) },
    { status: 201 },
  );
const joined = () =>
  jsonResponse({ organizationName: 'Northline Studio', email: 'maya@example.com', accessToken: 'summary-only-token-abcdefgh', expiresAt: later(365 * DAY) });
const dashboard = (confirmed: boolean) => () =>
  jsonResponse({
    organization: { name: 'Northline Studio', ownerEmail: 'owner@example.com', confirmed, createdAt: later(0), memberLimit: 1000 },
    members: [
      { memberId: 'm1', email: 'maya@example.com', status: 'joined', invitedAt: later(0), inviteExpiresAt: null, inviteDelivery: null, joinedAt: later(0), summary: { ...summary, receivedAt: later(0) } },
      { memberId: 'm2', email: 'sam@example.com', status: confirmed ? 'invited' : 'awaiting_owner_confirmation', invitedAt: later(0), inviteExpiresAt: later(DAY), inviteDelivery: confirmed ? 'failed' : null, joinedAt: null, summary: null },
    ],
  });
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('owner: create, confirm, dashboard, sign in', () => {
  it('creates, then confirms with the emailed code; the token is stored and never exposed', async () => {
    const { fetchImpl, calls } = fakeAccount({
      '/v1/organizations': created,
      '/v1/organizations/owner/confirm': () => jsonResponse({ organizationName: 'Northline Studio', invitesSent: 2, managementExpiresAt: later(7 * DAY) }),
      'GET /v1/organizations/owner': dashboard(true),
      '/v1/organizations/invites': () => jsonResponse({ invitesQueued: 1 }),
    });
    const vault = new MemoryVault();
    const s = new CompanySession(new CompanyClient(ORIGIN, fetchImpl), () => undefined, Date.now, vault);
    expect(await s.createOrganization({ ...input, inviteEmails: ['maya@example.com', 'maya@example.com', 'sam@example.com'] })).toBe(true);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(input); // de-duplicated, nothing else
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBeNull();
    expect(s.view().owner).toMatchObject({ state: 'awaiting_confirmation', organizationName: 'Northline Studio', ownerEmail: 'owner@example.com', confirmed: false });
    expect(vault.data.owner?.token).toBe('owner-management-token-0123');
    expect(JSON.stringify(s.view())).not.toContain('owner-management-token');

    expect(await s.confirm('bad')).toBe(false); // malformed: never sent
    expect(s.view().owner.error).toBe('invalid_code');
    expect(calls).toHaveLength(1);
    expect(await s.confirm('bcdf-ghjk')).toBe(true);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ code: 'BCDFGHJK' });
    expect(new Headers(calls[1]!.init.headers).get('authorization')).toBe('Bearer owner-management-token-0123');
    await tick();
    const v = s.view().owner;
    expect(v).toMatchObject({ state: 'signed_in', confirmed: true });
    expect(v.dashboard?.members.map((m) => [m.email, m.status, m.inviteDelivery])).toEqual([
      ['maya@example.com', 'joined', null],
      ['sam@example.com', 'invited', 'failed'],
    ]);
    const get = calls.find((c) => c.method === 'GET')!;
    expect(get.init.body).toBeUndefined();
    expect(await s.invite(['lee@example.com'])).toBe(true);
    expect(s.view().owner.notice).toBe('invites_sent');
  });

  it('maps confirmation errors by code', async () => {
    let next = err(400, 'invalid_code');
    const { fetchImpl } = fakeAccount({ '/v1/organizations': created, '/v1/organizations/owner/confirm': () => next, '/v1/organizations/owner/confirm/resend': () => jsonResponse({ ownerConfirmation: 'email_sent' }) });
    const s = new CompanySession(new CompanyClient(ORIGIN, fetchImpl), () => undefined);
    await s.createOrganization(input);
    expect(await s.confirm('BCDFGHJK')).toBe(false);
    expect(s.view().owner).toMatchObject({ state: 'awaiting_confirmation', error: 'invalid_code' });
    next = err(410, 'code_expired');
    await s.confirm('BCDFGHJK');
    expect(s.view().owner.error).toBe('code_expired');
    next = err(429, 'too_many_attempts');
    await s.confirm('BCDFGHJK');
    expect(s.view().owner.error).toBe('too_many_attempts');
    expect(await s.resendConfirmation()).toBe(true);
    expect(s.view().owner).toMatchObject({ notice: 'code_resent' });
    expect(s.view().owner.error).toBeUndefined();
  });

  it('organization_exists on create offers sign-in; rate limits are reported', async () => {
    const exists = new CompanySession(new CompanyClient(ORIGIN, fakeAccount({ '/v1/organizations': () => err(409, 'organization_exists') }).fetchImpl), () => undefined);
    expect(await exists.createOrganization(input)).toBe(false);
    expect(exists.view().owner).toMatchObject({ state: 'idle', error: 'organization_exists' });
    const limited = new CompanySession(new CompanyClient(ORIGIN, fakeAccount({ '/v1/organizations': () => err(429, 'rate_limited') }).fetchImpl), () => undefined);
    await limited.createOrganization(input);
    expect(limited.view().owner.error).toBe('rate_limited');
    const bad = new CompanySession(new CompanyClient(ORIGIN, fakeAccount({ '/v1/organizations': () => jsonResponse({ organizationName: 'x' }, { status: 201 }) }).fetchImpl), () => undefined);
    await bad.createOrganization(input);
    expect(bad.view().owner.error).toBe('invalid_response');
  });

  it('signs in with an emailed code, then signs out', async () => {
    const { fetchImpl, calls } = fakeAccount({
      '/v1/organizations/owner/sign-in': () => jsonResponse({ signInToken: 'sign-in-token-0123456789', expiresAt: later(900_000) }, { status: 201 }),
      '/v1/organizations/owner/sign-in/verify': () => jsonResponse({ organizationName: 'Northline Studio', managementToken: 'owner-management-token-0123', managementExpiresAt: later(7 * DAY) }),
      'GET /v1/organizations/owner': dashboard(true),
      '/v1/organizations/owner/sign-out': noContent,
    });
    const vault = new MemoryVault();
    const s = new CompanySession(new CompanyClient(ORIGIN, fetchImpl), () => undefined, Date.now, vault);
    expect(await s.startSignIn('owner@example.com')).toBe(true);
    expect(s.view().owner).toMatchObject({ state: 'awaiting_sign_in_code', signInEmail: 'owner@example.com' });
    expect(await s.verifySignIn('BCDF GHJK')).toBe(true);
    expect(new Headers(calls[1]!.init.headers).get('authorization')).toBe('Bearer sign-in-token-0123456789');
    expect(s.view().owner.state).toBe('signed_in');
    expect(vault.data.owner).toBeDefined();
    await tick();
    await s.signOut();
    expect(calls.at(-1)!.path).toBe('/v1/organizations/owner/sign-out');
    expect(s.view().owner.state).toBe('idle');
    expect(vault.data.owner).toBeUndefined();
  });

  it('an expired sign-in code means starting again', async () => {
    const { fetchImpl } = fakeAccount({
      '/v1/organizations/owner/sign-in': () => jsonResponse({ signInToken: 'sign-in-token-0123456789', expiresAt: later(900_000) }, { status: 201 }),
      '/v1/organizations/owner/sign-in/verify': () => err(410, 'code_expired'),
    });
    const s = new CompanySession(new CompanyClient(ORIGIN, fetchImpl), () => undefined);
    await s.startSignIn('owner@example.com');
    expect(await s.verifySignIn('BCDFGHJK')).toBe(false);
    expect(s.view().owner).toMatchObject({ state: 'idle', error: 'code_expired' });
  });

  it('restores the owner from the vault on launch; a 401 clears it', async () => {
    const vault = new MemoryVault({ owner: { token: 'owner-management-token-0123', expiresAt: Date.now() + DAY, organizationName: 'Northline Studio' } });
    const ok = new CompanySession(new CompanyClient(ORIGIN, fakeAccount({ 'GET /v1/organizations/owner': dashboard(false) }).fetchImpl), () => undefined, Date.now, vault);
    await ok.init();
    expect(ok.view().owner).toMatchObject({ state: 'awaiting_confirmation', confirmed: false });
    const gone = new CompanySession(new CompanyClient(ORIGIN, fakeAccount({ 'GET /v1/organizations/owner': () => err(401, 'unauthorized') }).fetchImpl), () => undefined, Date.now, vault);
    await gone.init();
    expect(gone.view().owner).toMatchObject({ state: 'idle', error: 'expired' });
    expect(vault.data.owner).toBeUndefined();
  });

  it('member actions: resend, remove, limits, confirmation_required is not a dead token', async () => {
    let resend = err(403, 'confirmation_required');
    const { fetchImpl, calls } = fakeAccount({
      'GET /v1/organizations/owner': dashboard(true),
      'POST /v1/organizations/owner/members/m2/resend': () => resend,
      'DELETE /v1/organizations/owner/members/m1': noContent,
      '/v1/organizations/invites': () => err(409, 'member_limit'),
      'DELETE /v1/organizations/owner': noContent,
    });
    const vault = new MemoryVault({ owner: { token: 'owner-management-token-0123', expiresAt: Date.now() + DAY } });
    const s = new CompanySession(new CompanyClient(ORIGIN, fetchImpl), () => undefined, Date.now, vault);
    await s.init();
    expect(await s.resendInvite('m2')).toBe(false);
    expect(s.view().owner).toMatchObject({ state: 'signed_in', error: 'confirmation_required' });
    resend = jsonResponse({ memberId: 'm2', email: 'sam@example.com', status: 'invited', invitedAt: later(0), inviteExpiresAt: later(7 * DAY), inviteDelivery: 'queued', joinedAt: null, summary: null });
    expect(await s.resendInvite('m2')).toBe(true);
    expect(s.view().owner.dashboard?.members[1]).toMatchObject({ inviteDelivery: 'queued' });
    expect(await s.removeMember('m1')).toBe(true);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/v1/organizations/owner/members/m1' });
    expect(s.view().owner.dashboard?.members.map((m) => m.memberId)).toEqual(['m2']);
    expect(await s.invite(['x@example.com'])).toBe(false);
    expect(s.view().owner.error).toBe('member_limit');
    expect(await s.deleteOrganization()).toBe(true);
    expect(s.view().owner.state).toBe('idle');
    expect(vault.data.owner).toBeUndefined();
  });
});

describe('member: join, membership, share, leave', () => {
  it('joins with a normalized invite code, then shares only after the explicit call', async () => {
    const { fetchImpl, calls } = fakeAccount({ '/v1/organizations/join': joined, '/v1/organizations/me/scan-summary': () => jsonResponse({ disposition: 'stored' }), 'DELETE /v1/organizations/me': noContent });
    const vault = new MemoryVault();
    const s = new CompanySession(new CompanyClient(ORIGIN, fetchImpl), () => undefined, Date.now, vault);
    expect(await s.join(' bcdfg-hjk23 ')).toBe(true);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ inviteCode: 'BCDFGHJK23' });
    expect(s.view().member).toMatchObject({ state: 'joined', organizationName: 'Northline Studio', email: 'maya@example.com' });
    expect(vault.data.member?.token).toBe('summary-only-token-abcdefgh');
    expect(calls).toHaveLength(1); // joining shares nothing
    expect(await s.share(summary)).toBe(true);
    const put = calls[1]!;
    expect(put.path).toBe('/v1/organizations/me/scan-summary');
    expect(Object.keys(JSON.parse(String(put.init.body))).sort()).toEqual(['appsChecked', 'appsNeedingAction', 'appsUnassessed', 'assessedAt', 'coverage', 'scannedAt']);
    expect(new Headers(put.init.headers).get('authorization')).toBe('Bearer summary-only-token-abcdefgh');
    expect(s.view().member.lastShare).toMatchObject({ disposition: 'stored' });
    expect(await s.leave()).toBe(true);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/v1/organizations/me' });
    expect(s.view().member.state).toBe('none');
    expect(vault.data.member).toBeUndefined();
    expect(await s.share(summary)).toBe(false);
  });

  it('splits join errors; malformed codes never reach the server', async () => {
    let next = err(404, 'invite_not_found');
    const { fetchImpl, calls } = fakeAccount({ '/v1/organizations/join': () => next });
    const s = new CompanySession(new CompanyClient(ORIGIN, fetchImpl), () => undefined);
    expect(await s.join('abc')).toBe(false);
    expect(await s.join('ABCDE-FGH!3')).toBe(false);
    expect(calls).toHaveLength(0);
    expect(s.view().member.error).toBe('invalid_code');
    const cases: [Response, string][] = [
      [err(404, 'invite_not_found'), 'invalid_code'],
      [err(410, 'invite_expired'), 'invite_expired'],
      [err(409, 'invite_used'), 'invite_used'],
      [err(429, 'rate_limited'), 'rate_limited'],
    ];
    for (const [res, expected] of cases) {
      next = res;
      expect(await s.join('ABCDE-FGH23')).toBe(false);
      expect(s.view().member).toMatchObject({ state: 'none', error: expected });
    }
  });

  it('checks a stored membership on launch; a 401 means removed', async () => {
    const vault = new MemoryVault({ member: { token: 'summary-only-token-abcdefgh', expiresAt: Date.now() + DAY } });
    const ok = new CompanySession(
      new CompanyClient(ORIGIN, fakeAccount({ 'GET /v1/organizations/me': () => jsonResponse({ organizationName: 'Northline Studio', email: 'maya@example.com', joinedAt: later(0), expiresAt: later(300 * DAY) }) }).fetchImpl),
      () => undefined,
      Date.now,
      vault,
    );
    await ok.init();
    expect(ok.view().member).toMatchObject({ state: 'joined', organizationName: 'Northline Studio', email: 'maya@example.com' });
    const removed = new CompanySession(new CompanyClient(ORIGIN, fakeAccount({ 'GET /v1/organizations/me': () => err(401, 'unauthorized') }).fetchImpl), () => undefined, Date.now, vault);
    await removed.init();
    expect(removed.view().member).toMatchObject({ state: 'none', error: 'revoked' });
    expect(vault.data.member).toBeUndefined();
  });

  it('shutdown cancels requests but keeps stored credentials', async () => {
    const vault = new MemoryVault();
    const s = new CompanySession(new CompanyClient(ORIGIN, fakeAccount({ '/v1/organizations/join': joined }).fetchImpl), () => undefined, Date.now, vault);
    await s.join('BCDFGHJK23');
    s.shutdown();
    expect(vault.data.member?.token).toBe('summary-only-token-abcdefgh');
  });

  it('revocation ends membership; personal use continues', async () => {
    let revoked = false;
    const { fetchImpl } = fakeAccount({
      '/v1/organizations/join': joined,
      '/v1/organizations/me/scan-summary': () => (revoked ? err(401, 'unauthorized') : jsonResponse({ disposition: 'older_ignored' })),
    });
    const s = new CompanySession(new CompanyClient(ORIGIN, fetchImpl), () => undefined);
    await s.join('ABCDEFGH23');
    expect(await s.share(summary)).toBe(true);
    expect(s.view().member.lastShare).toMatchObject({ disposition: 'older_ignored' });
    revoked = true;
    expect(await s.share(summary)).toBe(false);
    expect(s.view().member).toMatchObject({ state: 'none', error: 'revoked' });
  });

  it('an expired credential is dropped without contacting the server', async () => {
    let t = Date.now();
    const { fetchImpl, calls } = fakeAccount({ '/v1/organizations/join': joined });
    const s = new CompanySession(new CompanyClient(ORIGIN, fetchImpl), () => undefined, () => t);
    await s.join('ABCDEFGH23');
    t += 366 * DAY;
    expect(s.view().member).toMatchObject({ state: 'none', error: 'expired' });
    expect(await s.share(summary)).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('validates summaries exactly as the server contract requires', () => {
    expect(scanSummarySchema.safeParse(summary).success).toBe(true);
    expect(scanSummarySchema.safeParse({ ...summary, assessedAt: null }).success).toBe(false); // null assessment needs zero counts
    expect(scanSummarySchema.safeParse({ ...summary, assessedAt: null, appsChecked: 0, appsNeedingAction: 0 }).success).toBe(true);
    expect(scanSummarySchema.safeParse({ ...summary, appsNeedingAction: 19 }).success).toBe(false);
    expect(scanSummarySchema.safeParse({ ...summary, deviceLabel: 'x' }).success).toBe(false);
  });

  it('validates organization input and codes at the IPC boundary', () => {
    expect(createOrganizationInputSchema.safeParse(input).success).toBe(true);
    expect(createOrganizationInputSchema.safeParse({ ...input, name: '  ' }).success).toBe(false);
    expect(createOrganizationInputSchema.safeParse({ ...input, name: 'Bad\nName' }).success).toBe(false);
    expect(createOrganizationInputSchema.safeParse({ ...input, ownerEmail: 'not-an-email' }).success).toBe(false);
    expect(createOrganizationInputSchema.safeParse({ ...input, inviteEmails: Array.from({ length: 51 }, (_, i) => `p${i}@example.com`) }).success).toBe(false);
    expect(createOrganizationInputSchema.safeParse({ ...input, extra: 1 }).success).toBe(false);
    expect(normalizeInviteCode('abcd efgh 23')).toBe('ABCDEFGH23');
    expect(normalizeInviteCode('short')).toBeNull();
    expect(normalizeOwnerCode('bcdf-ghjk')).toBe('BCDFGHJK');
    expect(normalizeOwnerCode('BCDFGHJK2')).toBeNull();
  });

  it('works without an account service configured', async () => {
    const s = new CompanySession(null, () => undefined);
    expect(s.view().configured).toBe(false);
    expect(await s.createOrganization(input)).toBe(false);
    expect(await s.join('ABCDEFGH23')).toBe(false);
  });
});

describe('IPC sender and argument validation', () => {
  const mainFrame = { url: 'file:///app/dist/renderer/index.html' };
  const wc = { mainFrame } as never;
  const policy = { webContents: () => wc, rendererUrlPrefix: 'file:///app/dist/renderer/index.html' };
  const ev = (over: object = {}) => ({ sender: wc, senderFrame: mainFrame, ...over }) as never;

  it('accepts the main frame of our window with valid arguments', () => {
    expect(validateInvocation(IPC.startScan, ev(), [], policy)).toEqual([]);
    expect(validateInvocation(IPC.openLink, ev(), [{ kind: 'vendor', observationId: 'x' }], policy)).toEqual([{ kind: 'vendor', observationId: 'x' }]);
  });

  it('rejects other senders, subframes, foreign URLs and bad arguments', () => {
    expect(() => validateInvocation(IPC.startScan, ev({ sender: {} }), [], policy)).toThrow(IpcRejected);
    expect(() => validateInvocation(IPC.startScan, ev({ senderFrame: { url: mainFrame.url } }), [], policy)).toThrow(IpcRejected);
    const foreign = { url: 'https://evil.example/' };
    expect(() => validateInvocation(IPC.startScan, { sender: { mainFrame: foreign }, senderFrame: foreign } as never, [], { ...policy, webContents: () => ({ mainFrame: foreign }) as never })).toThrow(IpcRejected);
    expect(() => validateInvocation(IPC.startScan, ev(), ['extra'], policy)).toThrow(IpcRejected);
    expect(() => validateInvocation(IPC.openLink, ev(), [{ kind: 'url', url: 'https://evil.example' }], policy)).toThrow(IpcRejected);
    expect(() => validateInvocation(IPC.openLink, ev(), [{ kind: 'vendor', observationId: 'x', url: 'https://evil' }], policy)).toThrow(IpcRejected);
    expect(() => validateInvocation(IPC.clearData, ev(), [], policy)).toThrow(IpcRejected); // needs explicit confirmation
    expect(() => validateInvocation(IPC.shareSummary, ev(), [false], policy)).toThrow(IpcRejected);
    expect(() => validateInvocation(IPC.createOrganization, ev(), [{ name: 'X', ownerEmail: 'a@b.co', inviteEmails: [], url: 'x' }], policy)).toThrow(IpcRejected);
    expect(() => validateInvocation(IPC.joinOrganization, ev(), ['x'.repeat(65)], policy)).toThrow(IpcRejected);
    expect(() => validateInvocation(IPC.inviteToOrganization, ev(), [[]], policy)).toThrow(IpcRejected);
    expect(() => validateInvocation(IPC.removeMember, ev(), ['m1'], policy)).toThrow(IpcRejected); // needs explicit confirmation
    expect(() => validateInvocation(IPC.removeMember, ev(), ['../owner', true], policy)).toThrow(IpcRejected);
    expect(() => validateInvocation(IPC.deleteOrganization, ev(), [], policy)).toThrow(IpcRejected);
    expect(() => validateInvocation(IPC.startSignIn, ev(), ['not-an-email'], policy)).toThrow(IpcRejected);
  });

  it('exposes no generic channel (every channel has a schema; none takes a URL or path)', () => {
    expect(Object.keys(ipcArgSchemas).sort()).toEqual(Object.values(IPC).filter((c) => c !== IPC.stateChanged).sort());
  });
});

describe('configuration and confinement policy', () => {
  it('packaged builds never accept HTTP/mock origins or dev overrides', () => {
    const env = { CYBERTAIGA_CATALOGUE_ORIGIN: 'http://127.0.0.1:4517', CYBERTAIGA_ACCOUNT_ORIGIN: 'http://localhost:4518', CYBERTAIGA_DEV_INVENTORY_FIXTURE: '/x.json', CYBERTAIGA_DEV_DATA_DIR: '/tmp/x', CYBERTAIGA_DEV_ALLOW_UNCONFINED: '1' };
    const packaged = loadConfig(true, '/nonexistent', env);
    expect(packaged).toMatchObject({ catalogueOrigin: null, accountOrigin: null, mockMode: false, devInventoryFixture: null, devDataDir: null, allowUnconfined: false });
    const dev = loadConfig(false, '/nonexistent', env);
    expect(dev).toMatchObject({ catalogueOrigin: 'http://127.0.0.1:4517', mockMode: true, devInventoryFixture: '/x.json' });
    expect(loadConfig(true, '/x', { CYBERTAIGA_CATALOGUE_ORIGIN: 'https://catalogue.example' }).catalogueOrigin).toBe('https://catalogue.example');
    expect(loadConfig(true, '/x', { CYBERTAIGA_CATALOGUE_ORIGIN: 'https://u:p@catalogue.example' }).catalogueOrigin).toBeNull();
    expect(loadConfig(false, '/x', { CYBERTAIGA_CATALOGUE_ORIGIN: 'http://10.0.0.5' }).catalogueOrigin).toBeNull();
  });

  it('packaged Linux builds refuse to run unconfined; dev relaunches through the launcher', () => {
    const base = { platform: 'linux' as const, env: {}, dataDir: '/home/u/.config/CyberTaiga', execPath: '/opt/ct/cybertaiga', argv: ['/opt/ct/cybertaiga', '--x'] };
    expect(launchDecision({ ...base, packaged: true, allowUnconfined: true, launcher: null })).toEqual({ action: 'refuse', reason: 'launcher_missing' });
    expect(launchDecision({ ...base, packaged: true, allowUnconfined: false, launcher: '/bin/sh' })).toEqual({
      action: 'relaunch',
      launcher: '/bin/sh',
      args: ['--write', '/home/u/.config/CyberTaiga', '--', '/opt/ct/cybertaiga', '--x'],
    });
    expect(launchDecision({ ...base, env: { CYBERTAIGA_LANDLOCK_ABI: '3' }, packaged: true, allowUnconfined: false, launcher: null })).toEqual({ action: 'continue' });
    expect(launchDecision({ ...base, platform: 'win32', packaged: true, allowUnconfined: false, launcher: null })).toEqual({ action: 'refuse', reason: 'launcher_missing' });
    expect(launchDecision({ ...base, platform: 'darwin', packaged: true, allowUnconfined: false, launcher: null })).toEqual({ action: 'refuse', reason: 'sandbox_inactive' });
    expect(launchDecision({ ...base, platform: 'darwin', env: { APP_SANDBOX_CONTAINER_ID: 'x' }, packaged: true, allowUnconfined: false, launcher: null })).toEqual({ action: 'continue' });
    expect(confinementStatus('linux', { CYBERTAIGA_LANDLOCK_ABI: '3' })).toMatchObject({ mechanism: 'landlock', enforced: true });
    expect(confinementStatus('linux', {})).toMatchObject({ enforced: false });
  });
});
