import { describe, expect, it } from 'vitest';
import { CompanyClient } from '../../src/main/company/client';
import { CompanySession } from '../../src/main/company/session';
import { loadConfig } from '../../src/main/config';
import { confinementStatus, launchDecision } from '../../src/main/security/confinement';
import { IpcRejected, validateInvocation } from '../../src/main/security/ipc';
import { createOrganizationInputSchema, normalizeInviteCode, scanSummarySchema } from '../../src/shared/contracts/company';
import { IPC, ipcArgSchemas } from '../../src/shared/contracts/ipc';
import { jsonResponse } from './helpers';

const ORIGIN = 'https://account.example';
const summary = { scannedAt: '2026-12-17T15:00:00Z', assessedAt: '2026-12-17T15:00:05Z', coverage: 'complete' as const, appsChecked: 18, appsNeedingAction: 3, appsUnassessed: 2 };

function fakeAccount(script: Record<string, (init: RequestInit) => Response>) {
  const calls: { path: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const p = new URL(url).pathname;
    calls.push({ path: p, init });
    return script[p]!(init);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const input = { name: 'Northline Studio', ownerEmail: 'owner@example.com', inviteEmails: ['maya@example.com', 'sam@example.com'] };
const created = () =>
  jsonResponse(
    { organizationName: 'Northline Studio', ownerConfirmation: 'email_sent', invitesQueued: 2, managementToken: 'owner-management-token-0123', managementExpiresAt: new Date(Date.now() + 3_600_000).toISOString() },
    { status: 201 },
  );
const joined = () =>
  jsonResponse({ organizationName: 'Northline Studio', accessToken: 'summary-only-token-abcdefgh', expiresAt: new Date(Date.now() + 1_800_000).toISOString() });

describe('organization setup, invites and joining', () => {
  it('owner creates an organization; only the typed fields are sent and no credential is stored', async () => {
    const { fetchImpl, calls } = fakeAccount({ '/v1/organizations': created, '/v1/organizations/invites': () => jsonResponse({ invitesQueued: 1 }) });
    const s = new CompanySession(new CompanyClient(ORIGIN, fetchImpl), () => undefined);
    expect(await s.createOrganization({ ...input, inviteEmails: ['maya@example.com', 'maya@example.com', 'sam@example.com'] })).toBe(true);
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toEqual(input); // de-duplicated, nothing else
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBeNull();
    expect(s.view().owner).toMatchObject({ state: 'created', organizationName: 'Northline Studio', ownerEmail: 'owner@example.com', canInvite: true });
    expect(JSON.stringify(s.view())).not.toContain('owner-management-token');
    expect(await s.invite(['lee@example.com'])).toBe(true);
    expect(new Headers(calls[1]!.init.headers).get('authorization')).toBe('Bearer owner-management-token-0123');
    expect(s.view().owner.invited).toEqual(['maya@example.com', 'sam@example.com', 'lee@example.com']);
    s.endSetup();
    expect(s.view().owner).toMatchObject({ state: 'idle', canInvite: false });
  });

  it('a rejected or rate-limited creation reports the reason and keeps nothing', async () => {
    const limited = new CompanySession(new CompanyClient(ORIGIN, fakeAccount({ '/v1/organizations': () => jsonResponse({ error: {} }, { status: 429 }) }).fetchImpl), () => undefined);
    expect(await limited.createOrganization(input)).toBe(false);
    expect(limited.view().owner).toMatchObject({ state: 'idle', error: 'rate_limited' });
    const bad = new CompanySession(new CompanyClient(ORIGIN, fakeAccount({ '/v1/organizations': () => jsonResponse({ organizationName: 'x' }, { status: 201 }) }).fetchImpl), () => undefined);
    expect(await bad.createOrganization(input)).toBe(false);
    expect(bad.view().owner.error).toBe('invalid_response');
  });

  it('member joins with a normalized invite code, then shares only after the explicit call', async () => {
    const { fetchImpl, calls } = fakeAccount({ '/v1/organizations/join': joined, '/v1/organizations/me/scan-summary': () => jsonResponse({ disposition: 'stored' }) });
    const s = new CompanySession(new CompanyClient(ORIGIN, fetchImpl), () => undefined);
    expect(await s.join(' abcde-fgh23 ')).toBe(true);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ inviteCode: 'ABCDEFGH23' });
    expect(s.view().member).toMatchObject({ state: 'joined', organizationName: 'Northline Studio' });
    expect(calls).toHaveLength(1); // joining shares nothing
    expect(await s.share(summary)).toBe(true);
    const put = calls[1]!;
    expect(put.path).toBe('/v1/organizations/me/scan-summary');
    expect(Object.keys(JSON.parse(String(put.init.body))).sort()).toEqual(['appsChecked', 'appsNeedingAction', 'appsUnassessed', 'assessedAt', 'coverage', 'scannedAt']);
    expect(new Headers(put.init.headers).get('authorization')).toBe('Bearer summary-only-token-abcdefgh');
    expect(s.view().member.lastShare).toMatchObject({ disposition: 'stored' });
    s.leave();
    expect(s.view().member.state).toBe('none');
    expect(await s.share(summary)).toBe(false);
  });

  it('malformed or unknown codes are refused; malformed ones never reach the server', async () => {
    const { fetchImpl, calls } = fakeAccount({ '/v1/organizations/join': () => jsonResponse({ error: {} }, { status: 404 }) });
    const s = new CompanySession(new CompanyClient(ORIGIN, fetchImpl), () => undefined);
    expect(await s.join('abc')).toBe(false);
    expect(await s.join('ABCDE-FGH!3')).toBe(false);
    expect(calls).toHaveLength(0);
    expect(s.view().member.error).toBe('invalid_code');
    expect(await s.join('ABCDE-FGH23')).toBe(false);
    expect(calls).toHaveLength(1);
    expect(s.view().member).toMatchObject({ state: 'none', error: 'invalid_code' });
  });

  it('revocation ends membership; personal use continues', async () => {
    let revoked = false;
    const { fetchImpl } = fakeAccount({
      '/v1/organizations/join': joined,
      '/v1/organizations/me/scan-summary': () => (revoked ? jsonResponse({ error: {} }, { status: 401 }) : jsonResponse({ disposition: 'older_ignored' })),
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
    t += 1_900_000;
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

  it('validates organization input at the IPC boundary', () => {
    expect(createOrganizationInputSchema.safeParse(input).success).toBe(true);
    expect(createOrganizationInputSchema.safeParse({ ...input, name: '  ' }).success).toBe(false);
    expect(createOrganizationInputSchema.safeParse({ ...input, name: 'Bad\nName' }).success).toBe(false);
    expect(createOrganizationInputSchema.safeParse({ ...input, ownerEmail: 'not-an-email' }).success).toBe(false);
    expect(createOrganizationInputSchema.safeParse({ ...input, inviteEmails: Array.from({ length: 51 }, (_, i) => `p${i}@example.com`) }).success).toBe(false);
    expect(createOrganizationInputSchema.safeParse({ ...input, extra: 1 }).success).toBe(false);
    expect(normalizeInviteCode('abcd efgh 23')).toBe('ABCDEFGH23');
    expect(normalizeInviteCode('short')).toBeNull();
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
