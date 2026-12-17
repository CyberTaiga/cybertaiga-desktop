// End-to-end: drives the built app (renderer sandbox on; Linux: inside the Landlock launcher)
// against the development mock. Run with: npm run test:e2e
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { launch, openedUrls, startMock, tempDir } from './harness.mjs';

const username = os.userInfo().username;
const hostname = os.hostname();
const home = os.homedir();

/** Inventory fixture seeded with canaries: local paths, username, hostname, internal app names. */
function inventory({ firefox = '128.0', extraApps = [], status = 'complete', delayMs = 0, drop = [] } = {}) {
  const apps = [
    { id: 'ff', name: 'Firefox', version: firefox, buildVersion: '12824.6.25', kind: 'app', provenance: 'mapped', provenanceBasis: 'reviewed-identity-map', publicId: { namespace: 'mac-bundle', id: 'org.mozilla.firefox' }, nativeId: { namespace: 'mac-bundle', id: 'org.mozilla.firefox' } },
    { id: 'zoom', name: 'Zoom', version: '6.3.0', kind: 'app', provenance: 'mapped', provenanceBasis: 'reviewed-identity-map', publicId: { namespace: 'mac-bundle', id: 'us.zoom.xos' } },
    { id: 'unknownpub', name: 'Some Public Tool', version: '2.0', kind: 'app', provenance: 'verified', provenanceBasis: 'mac-app-store-receipt', publicId: { namespace: 'mac-bundle', id: 'com.example.publictool' } },
    { id: 'payroll', name: `Acme Payroll on ${hostname}`, publisher: `Acme IT ${home}/internal`, version: '4.2', kind: 'app', provenance: 'unverified', provenanceBasis: 'bundle-id-unverified', nativeId: { namespace: 'mac-bundle', id: 'com.acme.payroll' } },
    { id: `secret-${username}`, name: `${username}'s script`, version: '1.0', kind: 'app', provenance: 'unverified', provenanceBasis: 'no-bundle-id' },
    { id: 'novers', name: 'No Version App', kind: 'app', provenance: 'mapped', provenanceBasis: 'reviewed-identity-map', publicId: { namespace: 'mac-bundle', id: 'com.tinyspeck.slackmacgap' } },
    { id: 'lib', name: 'libsomething', version: '1.0', kind: 'component', provenance: 'unverified', provenanceBasis: 'component' },
    ...extraApps,
  ].filter((a) => !drop.includes(a.id));
  return { context: { platform: 'macos' }, delayMs, reports: [{ sourceId: 'fixture', scope: 'machine', status, reasons: [], observations: apps }] };
}

let mock;
before(async () => {
  mock = await startMock();
});
after(() => mock?.stop());

describe('employee journey (fixture inventory, mock backend)', () => {
  const dataDir = tempDir('ct-e2e-');
  const fixture = path.join(tempDir('ct-fx-'), 'inventory.json');
  let app;
  let page;

  before(async () => {
    await mock.reset();
    writeFileSync(fixture, JSON.stringify(inventory()));
    ({ app, page } = await launch({ dataDir, fixture }));
  });
  after(async () => app?.close());

  it('first launch: shows the scan action, performs no scan and sends nothing', async () => {
    await page.getByRole('button', { name: 'Scan this computer' }).waitFor();
    await page.getByText('CyberTaiga checks your installed apps and tells you which ones need an update.').waitFor();
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual(await mock.requests(), []);
    assert.equal(existsSync(path.join(dataDir, 'inventory.json')), false);
  });

  it('renderer has no Node, no raw IPC, only the narrow bridge', async () => {
    const probe = await page.evaluate(() => ({
      require: typeof globalThis.require,
      process: typeof globalThis.process,
      ipc: typeof globalThis.ipcRenderer,
      bridge: Object.keys(window.cybertaiga).sort(),
    }));
    assert.equal(probe.require, 'undefined');
    assert.equal(probe.process, 'undefined');
    assert.equal(probe.ipc, 'undefined');
    assert.deepEqual(probe.bridge, ['cancelScan', 'checkItemOnce', 'clearData', 'companyCancelPairing', 'companyConnect', 'companyDisconnect', 'getState', 'markDisclosureSeen', 'onState', 'openLink', 'previewItemLookup', 'previewLookup', 'refreshPending', 'resetStore', 'shareSummary', 'startScan']);
  });

  it('"What gets shared?" explains the disclosure before the first lookup', async () => {
    await page.getByRole('button', { name: 'What gets shared?' }).click();
    await page.getByText('It never sends your name, user name, computer name').waitFor();
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  });

  it('scan shows progress, then actions first with a reason and update steps', async () => {
    await page.getByRole('button', { name: 'Scan this computer' }).click();
    await page.getByRole('heading', { name: '1 app needs an update' }).waitFor({ timeout: 30_000 });
    const card = page.locator('.action-card', { hasText: 'Firefox' });
    await card.getByText('A newer Firefox fixes security problems.').waitFor();
    await card.getByText('Security update').waitFor(); // text label alongside colour
    await card.getByRole('button', { name: 'Show update steps' }).click();
    await card.getByText('Open Firefox. From the menu choose Help').waitFor();
    await card.getByRole('button', { name: 'Open the official update page' }).click();
    assert.deepEqual(await openedUrls(app), ['https://support.mozilla.org/kb/update-firefox-latest-release']);
    // coverage + freshness directly below; plural-aware copy; unknowns never become "up to date"
    await page.getByText('2 apps checked. 4 others could not be assessed.').waitFor();
    await page.getByText(/Last online check:/).waitFor();
    assert.ok(existsSync(path.join(dataDir, 'inventory.json')));
  });

  it('disclosure boundary: requests carry only allowlisted public fields, no canaries, no credentials', async () => {
    const reqs = await mock.requests();
    const catalogue = reqs.filter((r) => r.origin === 'catalogue');
    assert.equal(catalogue.length, 1); // one batch, no full-catalogue download
    for (const r of catalogue) {
      assert.equal(r.url, '/v1/catalogue/check');
      assert.equal(r.headers.authorization, undefined);
      assert.equal(r.headers.cookie, undefined);
      for (const canary of [username, hostname, home, 'Acme', 'payroll', 'secret-', 'fixture', '/Users', '/home']) {
        if (canary.length >= 4) assert.ok(!r.body.includes(canary), `request contains canary ${canary}`);
      }
      const body = JSON.parse(r.body);
      const ids = body.items.map((i) => i.identity.id).sort();
      assert.deepEqual(ids, ['com.example.publictool', 'org.mozilla.firefox', 'us.zoom.xos']);
      for (const item of body.items) {
        for (const k of Object.keys(item)) assert.ok(['key', 'platform', 'identity', 'installedVersion', 'channel', 'buildVersion'].includes(k), k);
      }
    }
  });

  it('pending results can be re-checked; only pending items are resubmitted', async () => {
    await page.getByRole('button', { name: 'Check 1 pending result' }).click();
    await page.getByText('2 apps checked. 4 others could not be assessed.').waitFor();
    const reqs = (await mock.requests()).filter((r) => r.origin === 'catalogue');
    assert.equal(reqs.length, 2);
    assert.deepEqual(JSON.parse(reqs[1].body).items.map((i) => i.identity.id), ['com.example.publictool']);
  });

  it('details view keeps versions, provenance and unverified status; one-time opt-in previews exact fields', async () => {
    await page.getByRole('button', { name: 'All apps' }).click();
    await page.getByRole('row', { name: /Acme Payroll/ }).getByRole('button', { name: /Details/ }).click();
    await page.getByText('Public software identity unverified').first().waitFor();
    await page.getByRole('button', { name: 'Check this app once…' }).click();
    const dialog = page.getByRole('dialog');
    const preview = await dialog.locator('pre').innerText();
    assert.deepEqual(JSON.parse(preview), { key: '1', platform: 'macos', identity: { namespace: 'mac-bundle', id: 'com.acme.payroll' }, installedVersion: '4.2' });
    await dialog.getByRole('button', { name: 'Send once and check' }).click();
    await page.getByText('That app was checked once.').waitFor({ state: 'attached' });
    const last = (await mock.requests()).filter((r) => r.origin === 'catalogue').at(-1);
    assert.equal(last.body, JSON.stringify({ items: [{ key: '1', platform: 'macos', identity: { namespace: 'mac-bundle', id: 'com.acme.payroll' }, installedVersion: '4.2' }] }));
    assert.ok(!last.body.includes(hostname));
    await page.getByRole('button', { name: 'Results' }).click();
  });

  it('cancel keeps the previous completed result', async () => {
    const before = readFileSync(path.join(dataDir, 'inventory.json'), 'utf8');
    writeFileSync(fixture, JSON.stringify(inventory({ firefox: '129.0.2', delayMs: 4000, drop: ['zoom'] })));
    await page.getByRole('button', { name: 'Scan again' }).click();
    await page.getByRole('heading', { name: 'Reading installed apps…' }).waitFor();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('heading', { name: '1 app needs an update' }).waitFor();
    await new Promise((r) => setTimeout(r, 4500)); // the cancelled collector finishes late
    assert.equal(readFileSync(path.join(dataDir, 'inventory.json'), 'utf8'), before);
    await page.getByRole('heading', { name: '1 app needs an update' }).waitFor();
  });

  it('after the employee updates, "Scan again" confirms the installed version', async () => {
    writeFileSync(fixture, JSON.stringify(inventory({ firefox: '129.0.2' })));
    await page.getByRole('button', { name: 'Scan again' }).click();
    await page.getByRole('heading', { name: 'Confirmed updated' }).waitFor({ timeout: 30_000 });
    await page.getByText('Firefox is now up to date.').waitFor();
    // Unknown items remain → never "everything is up to date"
    await page.getByRole('heading', { name: 'No updates found among the apps we could check' }).waitFor();
  });

  it('a partial scan retains earlier apps as not re-confirmed and implies no fix', async () => {
    writeFileSync(fixture, JSON.stringify(inventory({ firefox: '129.0.2', status: 'partial', drop: ['zoom'] })));
    await page.getByRole('button', { name: 'Scan again' }).click();
    await page.getByText('Some places on this computer could not be read completely.').waitFor({ timeout: 30_000 });
    await page.getByRole('button', { name: 'All apps' }).click();
    await page.getByRole('row', { name: /Zoom/ }).getByText('Not re-confirmed in the last scan').waitFor();
    await page.getByRole('button', { name: 'Results' }).click();
  });

  it('catalogue outage leaves the scan usable and saved', async () => {
    await mock.fault('offline');
    writeFileSync(fixture, JSON.stringify(inventory({ firefox: '128.0' })));
    await page.getByRole('button', { name: 'Scan again' }).click();
    await page.getByText('We couldn’t reach the update service.').waitFor({ timeout: 60_000 });
    // old assessment for 129.0.2 must not be attached to 128.0; old 128.0 assessment was pruned when 129 was seen
    await page.getByRole('heading', { name: 'We couldn’t check your apps for updates this time' }).waitFor();
    const saved = JSON.parse(readFileSync(path.join(dataDir, 'inventory.json'), 'utf8'));
    assert.equal(saved.lastLookup.outcome, 'failed');
    await mock.fault('none');
  });

  it('privacy view previews the exact outgoing lookup; clear requires confirmation', async () => {
    await page.getByRole('button', { name: 'Privacy' }).click();
    await page.getByRole('button', { name: 'Preview the exact lookup' }).click();
    const text = await page.locator('pre.preview').innerText();
    const items = JSON.parse(text);
    assert.ok(items.every((i) => !JSON.stringify(i).includes(username)));
    await page.getByRole('button', { name: 'Clear local data' }).click();
    await page.getByText('Any summary you already shared with your company stays').waitFor();
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    assert.ok(existsSync(path.join(dataDir, 'inventory.json')));
  });
});

describe('company sharing (mock account)', () => {
  const dataDir = tempDir('ct-e2e-co-');
  const fixture = path.join(tempDir('ct-fx-'), 'inventory.json');
  let app;
  let page;
  before(async () => {
    await mock.reset();
    writeFileSync(fixture, JSON.stringify(inventory()));
    ({ app, page } = await launch({ dataDir, fixture }));
    await page.getByRole('button', { name: 'Scan this computer' }).click();
    await page.getByRole('heading', { name: '1 app needs an update' }).waitFor({ timeout: 30_000 });
  });
  after(async () => app?.close());

  it('pairing does not start a scan; the summary is shared only after preview + explicit click', async () => {
    const catalogueBefore = (await mock.requests()).filter((r) => r.origin === 'catalogue').length;
    await page.getByRole('button', { name: 'Company sharing' }).click();
    await page.getByRole('button', { name: 'Connect to my company' }).click();
    const code = (await page.locator('.code').innerText()).trim();
    await page.getByRole('button', { name: 'Open the sign-in page' }).click();
    assert.deepEqual(await openedUrls(app), ['http://127.0.0.1:4518/pair']);
    assert.deepEqual(await mock.summaries(), {});
    await mock.decide(code, 'approved');
    await page.getByText('Connected to Example Co (mock).').waitFor({ timeout: 10_000 });
    assert.equal((await mock.requests()).filter((r) => r.origin === 'catalogue').length, catalogueBefore);
    assert.deepEqual(await mock.summaries(), {}); // nothing shared before the click
    await page.getByText('Apps needing an update').waitFor();
    await page.getByRole('button', { name: 'Share with my company' }).click();
    await page.getByText('Shared. Your company can now see this summary.').waitFor();
    const s = (await mock.summaries())['alex@example.test'];
    assert.deepEqual(Object.keys(s).sort(), ['appsChecked', 'appsNeedingAction', 'appsUnassessed', 'assessedAt', 'coverage', 'receivedAt', 'scannedAt']);
    assert.equal(s.appsNeedingAction, 1);
    // Exact retry is harmless
    await page.getByRole('button', { name: 'Share with my company' }).click();
    await page.getByText('Your company already has this summary.').waitFor();
  });

  it('no identifier joins company and catalogue requests', async () => {
    const reqs = await mock.requests();
    const company = reqs.filter((r) => r.origin === 'account');
    const catalogue = reqs.filter((r) => r.origin === 'catalogue');
    for (const c of company) {
      assert.ok(!c.body.includes('org.mozilla.firefox'));
      assert.ok(!c.body.includes('installedVersion'));
    }
    for (const c of catalogue) assert.equal(c.headers.authorization, undefined);
    const tokens = company.map((c) => c.headers.authorization).filter(Boolean);
    for (const t of tokens) for (const c of catalogue) assert.ok(!JSON.stringify(c).includes(t.slice(7)));
  });

  it('revocation requires reconnection; personal results stay', async () => {
    await mock.revoke();
    await page.getByRole('button', { name: 'Share with my company' }).click();
    await page.getByText('Your company access was removed or has ended.').waitFor();
    await page.getByRole('button', { name: 'Connect to my company' }).waitFor();
    await page.getByRole('button', { name: 'Results' }).click();
    await page.getByRole('heading', { name: '1 app needs an update' }).waitFor();
  });

  it('a declined pairing shows the reason and personal scanning still works', async () => {
    await page.getByRole('button', { name: 'Company sharing' }).click();
    await page.getByRole('button', { name: 'Connect to my company' }).click();
    const code = (await page.locator('.code').innerText()).trim();
    await mock.decide(code, 'denied', 'sam@example.test');
    await page.getByText('The connection was declined in the browser.').waitFor({ timeout: 10_000 });
    const dash = await (await fetch('http://127.0.0.1:4518/dashboard')).text();
    assert.match(dash, /sam@example\.test<\/td><td>No scan shared/);
    assert.match(dash, /alex@example\.test<\/td><td>1 need an update/);
  });
});

describe('renderer navigation lock', () => {
  it('blocks remote navigation and window creation (separate instance: Playwright cannot recover from a cancelled navigation)', async () => {
    const { app, page } = await launch({ dataDir: tempDir('ct-e2e-nav-') });
    const opened = await page.evaluate(() => window.open('https://example.com/') === null);
    assert.equal(opened, true);
    void page.evaluate(() => {
      window.location.href = 'https://example.com/';
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 1000));
    const url = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getURL());
    assert.match(url, /^file:.*index\.html$/);
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1);
    await app.close();
  });
});

describe('later launch', () => {
  it('shows saved results and timestamps without scanning; closing ends the company session', async () => {
    await mock.reset();
    const dataDir = tempDir('ct-e2e-relaunch-');
    const fixture = path.join(tempDir('ct-fx-'), 'inventory.json');
    writeFileSync(fixture, JSON.stringify(inventory()));
    let { app, page } = await launch({ dataDir, fixture });
    await page.getByRole('button', { name: 'Scan this computer' }).click();
    await page.getByRole('heading', { name: '1 app needs an update' }).waitFor({ timeout: 30_000 });
    await app.close();
    await mock.reset();
    ({ app, page } = await launch({ dataDir, fixture }));
    await page.getByRole('heading', { name: '1 app needs an update' }).waitFor();
    await page.getByText(/Last scan:/).waitFor();
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual(await mock.requests(), []);
    await page.getByRole('button', { name: 'Company sharing' }).click();
    await page.getByRole('button', { name: 'Connect to my company' }).waitFor();
    await app.close();
  });

  it('a corrupt inventory is disclosed and reset only after confirmation', async () => {
    const dataDir = tempDir('ct-e2e-corrupt-');
    writeFileSync(path.join(dataDir, 'inventory.json'), '{"formatVersion":1, oops');
    const { app, page } = await launch({ dataDir });
    await page.getByText('CyberTaiga’s saved results can’t be read.').waitFor();
    assert.equal(readFileSync(path.join(dataDir, 'inventory.json'), 'utf8'), '{"formatVersion":1, oops');
    await page.getByRole('button', { name: 'Start fresh' }).click();
    await page.getByRole('button', { name: 'Scan this computer' }).waitFor();
    assert.ok(existsSync(path.join(dataDir, 'inventory.unreadable.json')));
    await app.close();
  });
});

describe('real scan of this computer (native collectors, mock backend)', { skip: process.platform !== 'linux' && 'native collectors for this OS are exercised by tests/native' }, () => {
  it('reads real inventory inside the sandbox and reports coverage and write protection', async () => {
    await mock.reset();
    const dataDir = tempDir('ct-e2e-real-');
    const { app, page, confined } = await launch({ dataDir });
    await page.getByRole('button', { name: 'Scan this computer' }).click();
    await page.locator('#results-title').waitFor({ timeout: 120_000 });
    await page.getByRole('button', { name: 'What was checked' }).click();
    const coverage = await page.locator('main').innerText();
    assert.match(coverage, /System packages \(dpkg\)|System packages \(RPM\)/);
    if (confined) assert.match(coverage, /On: the operating system prevents CyberTaiga from changing anything outside its own folder \(Landlock ABI \d+\)/);
    const saved = JSON.parse(readFileSync(path.join(dataDir, 'inventory.json'), 'utf8'));
    const apps = Object.values(saved.sources).flatMap((s) => s.observations).filter((o) => o.kind === 'app');
    assert.ok(apps.length > 0, 'expected at least one app on this computer');
    for (const r of (await mock.requests()).filter((x) => x.origin === 'catalogue')) {
      for (const canary of [username, hostname, home]) if (canary.length >= 4) assert.ok(!r.body.includes(canary));
      for (const item of JSON.parse(r.body).items) assert.ok(item.identity.namespace === 'deb' || item.identity.namespace === 'rpm' || item.identity.namespace === 'flatpak');
    }
    await app.close();
  });
});
