import type { ScanSummary } from '../../shared/contracts/company';
import type { CompanyView } from '../../shared/contracts/ipc';
import type { CompanyClient } from './client';

/**
 * Optional company connection. The summary-only credential lives in memory for the
 * life of the process; closing the app ends the session (desktop spec §8). Nothing
 * here can start a scan; pairing approval only changes connection state.
 */
export class CompanySession {
  private state: CompanyView['state'];
  private error: CompanyView['error'];
  private companyName: string | undefined;
  private credential: { token: string; expiresAt: number } | null = null;
  private pairing: { pollingToken: string; verificationUrl: string; displayCode: string; expiresAt: string; intervalMs: number } | null = null;
  private abort: AbortController | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private lastShare: CompanyView['lastShare'];
  private sharing = false;

  constructor(
    private readonly client: CompanyClient | null,
    private readonly onChange: () => void,
    private readonly now: () => number = Date.now,
  ) {
    this.state = client ? 'disconnected' : 'not_configured';
  }

  view(): CompanyView {
    if (this.state === 'connected' && this.credential && this.credential.expiresAt <= this.now()) {
      this.clearCredential('expired');
    }
    return {
      state: this.state,
      ...(this.companyName ? { companyName: this.companyName } : {}),
      ...(this.pairing ? { displayCode: this.pairing.displayCode, pairingExpiresAt: this.pairing.expiresAt } : {}),
      ...(this.error ? { error: this.error } : {}),
      ...(this.lastShare ? { lastShare: this.lastShare } : {}),
    };
  }

  /** Verification URL, only while pairing, only on the configured account origin. */
  verificationUrl(): string | null {
    if (!this.pairing || !this.client) return null;
    return this.pairing.verificationUrl;
  }

  async connect(): Promise<void> {
    if (!this.client || this.state === 'starting' || this.state === 'pairing') return;
    this.stop();
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.state = 'starting';
    this.error = undefined;
    this.onChange();
    const created = await this.client.createPairing(signal);
    if (signal.aborted) return;
    if (!created.ok) return this.fail(created.reason === 'invalid_response' ? 'invalid_response' : 'network');
    // The verification page must be on our configured first-party origin, over HTTPS (or loopback in dev).
    let url: URL;
    try {
      url = new URL(created.value.verificationUrl);
    } catch {
      return this.fail('invalid_response');
    }
    if (url.origin !== this.client.origin || url.username || url.password) return this.fail('invalid_response');
    if (url.searchParams.toString().includes(created.value.pollingToken)) return this.fail('invalid_response');
    this.pairing = {
      pollingToken: created.value.pollingToken,
      verificationUrl: url.toString(),
      displayCode: created.value.displayCode,
      expiresAt: created.value.expiresAt,
      intervalMs: Math.max(2, created.value.intervalSeconds) * 1000,
    };
    this.state = 'pairing';
    this.onChange();
    this.schedulePoll(signal);
  }

  private schedulePoll(signal: AbortSignal): void {
    if (!this.pairing || signal.aborted) return;
    this.pollTimer = setTimeout(() => void this.poll(signal), this.pairing.intervalMs);
  }

  private async poll(signal: AbortSignal): Promise<void> {
    if (!this.client || !this.pairing || signal.aborted) return;
    if (Date.parse(this.pairing.expiresAt) <= this.now()) return this.fail('expired');
    const r = await this.client.pairingStatus(this.pairing.pollingToken, signal);
    if (signal.aborted) return;
    if (!r.ok) {
      if (r.reason === 'network' || r.reason === 'timeout') return this.schedulePoll(signal); // keep trying until expiry
      return this.fail(r.reason === 'unauthorized' ? 'expired' : 'invalid_response');
    }
    switch (r.value.status) {
      case 'pending':
        return this.schedulePoll(signal);
      case 'denied':
        return this.fail('denied');
      case 'expired':
        return this.fail('expired');
      case 'approved':
        this.pairing = null; // single use
        this.credential = { token: r.value.accessToken, expiresAt: Date.parse(r.value.expiresAt) };
        this.companyName = r.value.companyName;
        this.state = 'connected';
        this.error = undefined;
        this.onChange();
    }
  }

  cancelPairing(): void {
    if (this.state !== 'pairing' && this.state !== 'starting') return;
    this.stop();
    this.state = 'disconnected';
    this.onChange();
  }

  /** Disconnect: clear the credential and cancel outstanding company requests. */
  disconnect(): void {
    this.stop();
    this.credential = null;
    this.companyName = undefined;
    this.lastShare = undefined;
    this.state = this.client ? 'disconnected' : 'not_configured';
    this.error = undefined;
    this.onChange();
  }

  /** Called only after the employee previewed the summary and chose "Share with my company". */
  async share(summary: ScanSummary): Promise<boolean> {
    if (!this.client || this.state !== 'connected' || !this.credential || this.sharing) return false;
    if (this.credential.expiresAt <= this.now()) {
      this.clearCredential('expired');
      return false;
    }
    this.sharing = true;
    this.abort ??= new AbortController();
    const signal = this.abort.signal;
    try {
      let r = await this.client.putSummary(this.credential.token, summary, signal);
      // PUT is idempotent: one retry for a transient failure is safe.
      if (!r.ok && (r.reason === 'network' || r.reason === 'timeout') && !signal.aborted) {
        r = await this.client.putSummary(this.credential.token, summary, signal);
      }
      if (signal.aborted) return false;
      if (r.ok) {
        this.lastShare = { disposition: r.value, at: new Date(this.now()).toISOString() };
        this.onChange();
        return true;
      }
      if (r.reason === 'unauthorized') this.clearCredential('revoked');
      else {
        this.lastShare = { failed: true, at: new Date(this.now()).toISOString() };
        this.onChange();
      }
      return false;
    } finally {
      this.sharing = false;
    }
  }

  private clearCredential(error: CompanyView['error']): void {
    this.credential = null;
    this.state = 'error';
    this.error = error;
    this.onChange();
  }

  private fail(error: NonNullable<CompanyView['error']>): void {
    this.stop();
    this.state = 'error';
    this.error = error;
    this.onChange();
  }

  private stop(): void {
    this.abort?.abort();
    this.abort = null;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.pairing = null;
  }
}
