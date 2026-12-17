import { describe, expect, it, vi } from 'vitest';
import { CompanyClient } from '../../src/main/company/client';
import { CompanySession } from '../../src/main/company/session';
import { loadConfig } from '../../src/main/config';
import { confinementStatus, launchDecision } from '../../src/main/security/confinement';
import { IpcRejected, validateInvocation } from '../../src/main/security/ipc';
import { scanSummarySchema } from '../../src/shared/contracts/company';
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

const created = () =>
  jsonResponse(
    { verificationUrl: `${ORIGIN}/pair`, displayCode: '1234-5678', pollingToken: 'poll-secret-token-0123456789', expiresAt: new Date(Date.now() + 600_000).toISOString(), intervalSeconds: 2 },
    { status: 201 },
  );

describe('company pairing and summary', () => {
  it('pairs via code + browser, holds the credential in memory only, never scans', async () => {
    vi.useFakeTimers();
    let polls = 0;
    const { fetchImpl, calls } = fakeAccount({
      '/v1/company/pairings': created,
      '/v1/company/pairings/status': () =>
        ++polls < 2 ? jsonResponse({ status: 'pending' }) : jsonResponse({ status: 'approved', companyName: 'Example Co', accessToken: 'summary-only-token-abcdefgh', expiresAt: new Date(Date.now() + 1_800_000).toISOString() }),
      '/v1/company/me/scan-summary': () => jsonResponse({ disposition: 'stored' }),
    });
    const s = new CompanySession(new CompanyClient(ORIGIN, fetchImpl), () => undefined);
    await s.connect();
    expect(s.view()).toMatchObject({ state: 'pairing', displayCode: '1234-5678' });
    expect(s.verificationUrl()).toBe(`${ORIGIN}/pair`);
    expect(s.verificationUrl()).not.toContain('poll-secret');
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.view()).toMatchObject({ state: 'connected', companyName: 'Example Co' });
    expect(JSON.stringify(s.view())).not.toContain('summary-only-token');
    vi.useRealTimers();

    expect(await s.share(summary)).toBe(true);
    const put = calls.find((c) => c.path === '/v1/company/me/scan-summary')!;
    expect((put.init.headers as Record<string, string>)['authorization']).toBe('Bearer summary-only-token-abcdefgh');
    expect(Object.keys(JSON.parse(String(put.init.body))).sort()).toEqual(['appsChecked', 'appsNeedingAction', 'appsUnassessed', 'assessedAt', 'coverage', 'scannedAt']);
    const status = calls.find((c) => c.path === '/v1/company/pairings/status')!;
    expect((status.init.headers as Record<string, string>)['authorization']).toBe('Bearer poll-secret-token-0123456789');
    expect(String(calls[0]!.init.body)).toBe('{}'); // no hostname or device identity
    s.disconnect();
    expect(s.view().state).toBe('disconnected');
    expect(await s.share(summary)).toBe(false);
  });

  it('handles denial, expiry and a verification URL on a foreign origin', async () => {
    vi.useFakeTimers();
    const denied = new CompanySession(new CompanyClient(ORIGIN, fakeAccount({ '/v1/company/pairings': created, '/v1/company/pairings/status': () => jsonResponse({ status: 'denied' }) }).fetchImpl), () => undefined);
    await denied.connect();
    await vi.advanceTimersByTimeAsync(2000);
    expect(denied.view()).toMatchObject({ state: 'error', error: 'denied' });

    const expired = new CompanySession(new CompanyClient(ORIGIN, fakeAccount({ '/v1/company/pairings': created, '/v1/company/pairings/status': () => jsonResponse({ status: 'expired' }) }).fetchImpl), () => undefined);
    await expired.connect();
    await vi.advanceTimersByTimeAsync(2000);
    expect(expired.view()).toMatchObject({ state: 'error', error: 'expired' });

    const phishing = new CompanySession(
      new CompanyClient(ORIGIN, fakeAccount({ '/v1/company/pairings': () => jsonResponse({ ...JSON.parse(JSON.stringify({ verificationUrl: 'https://evil.example/pair', displayCode: 'ABCD-1234', pollingToken: 'poll-secret-token-0123456789', expiresAt: new Date(Date.now() + 1e6).toISOString(), intervalSeconds: 2 })) }, { status: 201 }) }).fetchImpl),
      () => undefined,
    );
    await phishing.connect();
    expect(phishing.view()).toMatchObject({ state: 'error', error: 'invalid_response' });
    expect(phishing.verificationUrl()).toBeNull();
    vi.useRealTimers();
  });

  it('revoked credentials require reconnection; old-report retry reports older_ignored', async () => {
    vi.useFakeTimers();
    let revoked = false;
    const { fetchImpl } = fakeAccount({
      '/v1/company/pairings': created,
      '/v1/company/pairings/status': () => jsonResponse({ status: 'approved', companyName: 'Example Co', accessToken: 'summary-only-token-abcdefgh', expiresAt: new Date(Date.now() + 1_800_000).toISOString() }),
      '/v1/company/me/scan-summary': () => (revoked ? jsonResponse({ error: {} }, { status: 401 }) : jsonResponse({ disposition: 'older_ignored' })),
    });
    const s = new CompanySession(new CompanyClient(ORIGIN, fetchImpl), () => undefined);
    await s.connect();
    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();
    expect(await s.share(summary)).toBe(true);
    expect(s.view().lastShare).toMatchObject({ disposition: 'older_ignored' });
    revoked = true;
    expect(await s.share(summary)).toBe(false);
    expect(s.view()).toMatchObject({ state: 'error', error: 'revoked' });
  });

  it('validates summaries exactly as the server contract requires', () => {
    expect(scanSummarySchema.safeParse(summary).success).toBe(true);
    expect(scanSummarySchema.safeParse({ ...summary, assessedAt: null }).success).toBe(false); // null assessment needs zero counts
    expect(scanSummarySchema.safeParse({ ...summary, assessedAt: null, appsChecked: 0, appsNeedingAction: 0 }).success).toBe(true);
    expect(scanSummarySchema.safeParse({ ...summary, appsNeedingAction: 19 }).success).toBe(false);
    expect(scanSummarySchema.safeParse({ ...summary, deviceLabel: 'x' }).success).toBe(false);
  });

  it('works without a company account configured', () => {
    const s = new CompanySession(null, () => undefined);
    expect(s.view().state).toBe('not_configured');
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
