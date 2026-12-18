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
    await page.getByRole('button', { name: 'Scan my computer' }).waitFor();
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
    assert.deepEqual(probe.bridge, ['cancelScan', 'checkItemOnce', 'clearData', 'confirmOwner', 'createOrganization', 'deleteOrganization', 'getState', 'inviteToOrganization', 'joinOrganization', 'leaveOrganization', 'markDisclosureSeen', 'onState', 'openLink', 'ownerSignOut', 'previewItemLookup', 'previewLookup', 'refreshDashboard', 'refreshPending', 'removeMember', 'resendConfirmation', 'resendInvite', 'resetStore', 'shareSummary', 'startScan', 'startSignIn', 'verifySignIn']);
  });

  it('"What gets shared?" explains the disclosure before the first lookup', async () => {
    await page.getByRole('button', { name: 'What gets shared?' }).click();
    await page.getByText('It never sends your name, user name, computer name').waitFor();
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  });

  it('scan shows progress, then actions first with a reason and update steps', async () => {
    await page.getByRole('button', { name: 'Scan my computer' }).click();
    await page.getByRole('heading', { name: '1 app needs an update' }).waitFor({ timeout: 30_000 });
    // summary tiles: text label alongside shape and colour
    const tiles = page.locator('.tiles');
    assert.equal(await tiles.locator('.tile-now').innerText(), '1\nUpdate now');
    assert.equal(await tiles.locator('.tile-unchecked').innerText(), '4\nCould not check');
    const row = page.locator('.app-row', { hasText: 'Firefox' });
    await row.getByText('Security update').waitFor();
    // coverage + freshness directly below the tiles; plural-aware; unknowns never become "up to date"
    await page.getByText('2 of 6 apps checked for updates.').waitFor();
    await page.getByText('4 others could not be assessed.').waitFor();
    await page.getByText(/Last online check:/).waitFor();
    // detail: one-sentence reason
    await row.getByRole('button', { name: 'Firefox', exact: true }).click();
    await page.getByRole('heading', { name: 'Why this matters' }).waitFor();
    await page.getByText('A newer Firefox fixes security problems.').waitFor();
    await page.getByRole('button', { name: 'How to update Firefox' }).click();
    // update steps: inert plain text, vendor link through the system browser only
    await page.getByRole('heading', { name: 'How to update Firefox' }).waitFor();
    await page.getByText('Open Firefox. From the menu choose Help').waitFor();
    await page.getByRole('button', { name: 'View publisher instructions' }).click();
    assert.deepEqual(await openedUrls(app), ['https://support.mozilla.org/kb/update-firefox-latest-release']);
    await page.getByRole('button', { name: 'Back to scan results' }).click();
    await page.getByRole('heading', { name: 'Your scan results' }).waitFor();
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
    await page.getByText('2 of 6 apps checked for updates.').waitFor();
    await page.getByText('4 others could not be assessed.').waitFor();
    const reqs = (await mock.requests()).filter((r) => r.origin === 'catalogue');
    assert.equal(reqs.length, 2);
    assert.deepEqual(JSON.parse(reqs[1].body).items.map((i) => i.identity.id), ['com.example.publictool']);
  });

  it('details view keeps versions, provenance and unverified status; one-time opt-in previews exact fields', async () => {
    await page.getByRole('button', { name: 'All apps', exact: true }).click();
    await page.getByRole('row', { name: /Acme Payroll/ }).getByRole('button', { name: /Acme Payroll/ }).click();
    await page.getByRole('heading', { name: 'App details' }).waitFor();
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
    await page.getByRole('button', { name: 'Results', exact: true }).click();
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
    await page.getByRole('heading', { name: 'Firefox is up to date' }).waitFor({ timeout: 30_000 });
    await page.getByText('Your latest check confirmed the update.').waitFor();
    // Unknown items remain → never "everything is up to date"
    await page.getByRole('heading', { name: 'No updates found among the apps we could check' }).waitFor();
  });

  it('a partial scan retains earlier apps as not re-confirmed and implies no fix', async () => {
    writeFileSync(fixture, JSON.stringify(inventory({ firefox: '129.0.2', status: 'partial', drop: ['zoom'] })));
    await page.getByRole('button', { name: 'Scan again' }).click();
    await page.getByText('Some places on this computer could not be read completely.').waitFor({ timeout: 30_000 });
    await page.getByRole('button', { name: 'All apps', exact: true }).click();
    await page.getByRole('row', { name: /Zoom/ }).getByText('Not re-confirmed in the last scan').waitFor();
    await page.getByRole('button', { name: 'Results', exact: true }).click();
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
    await page.getByText('Any summary you already shared with your organization stays').waitFor();
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    assert.ok(existsSync(path.join(dataDir, 'inventory.json')));
  });
});

describe('organization: set up, invite by email, join with a code, share (mock account)', () => {
  const dataDir = tempDir('ct-e2e-co-');
  const fixture = path.join(tempDir('ct-fx-'), 'inventory.json');
  let app;
  let page;
  before(async () => {
    await mock.reset();
    writeFileSync(fixture, JSON.stringify(inventory()));
    ({ app, page } = await launch({ dataDir, fixture }));
  });
  after(async () => app?.close());

  it('an owner sets up an organization; invites wait for the owner to confirm; no scan starts', async () => {
    await page.getByRole('button', { name: 'Set up organization' }).click();
    await page.getByLabel('Organization name').fill('Northline Studio');
    await page.getByLabel('Work email').fill('Owner@Example.test');
    await page.getByLabel('Employee email address').fill('alex@example.test');
    await page.keyboard.press('Enter');
    await page.getByLabel('Employee email address').fill('not-an-email');
    await page.getByRole('button', { name: 'Add another email' }).click();
    await page.getByText('“not-an-email” isn’t a valid email address.').waitFor();
    await page.getByLabel('Employee email address').fill('sam@example.test');
    await page.getByRole('button', { name: 'Remove alex@example.test' }).waitFor();
    // an address typed but not yet added still counts
    await page.getByRole('button', { name: 'Create organization and send 2 invites' }).click();
    await page.getByRole('heading', { name: 'Confirm Northline Studio' }).waitFor();
    await page.getByText('Enter the code we emailed to owner@example.test.').waitFor();
    const reqs = await mock.requests();
    assert.equal(reqs.filter((r) => r.origin === 'catalogue').length, 0);
    const create = reqs.filter((r) => r.origin === 'account');
    assert.equal(create.length, 1);
    assert.deepEqual(JSON.parse(create[0].body), { name: 'Northline Studio', ownerEmail: 'owner@example.test', inviteEmails: ['alex@example.test', 'sam@example.test'] });
    assert.equal(create[0].headers.authorization, undefined);
    assert.equal(create[0].headers.cookie, undefined);
    const outbox = await mock.outbox();
    assert.deepEqual(outbox.map((e) => [e.kind, e.to]), [['owner_confirmation', 'owner@example.test']]);
    assert.equal(existsSync(path.join(dataDir, 'inventory.json')), false);
  });

  it('a wrong code is refused; a new code can be sent; the right code confirms and sends the invites', async () => {
    await page.getByLabel('Invite code').fill('BCDFG-23456');
    await page.getByRole('button', { name: 'Join', exact: true }).click();
    await page.getByText('That code isn’t valid.').waitFor();
    await page.getByLabel('Confirmation code').fill('2222-2222');
    await page.getByRole('button', { name: 'Confirm', exact: true }).click();
    await page.locator('.owner-panel').getByText('That code isn’t valid.').waitFor();
    await page.getByRole('button', { name: 'Send a new code' }).click();
    await page.getByText('We sent a new code.').waitFor();
    const confirmations = (await mock.outbox()).filter((e) => e.kind === 'owner_confirmation');
    assert.equal(confirmations.length, 2);
    await page.getByLabel('Confirmation code').fill(confirmations.at(-1).code.toLowerCase());
    await page.getByRole('button', { name: 'Confirm', exact: true }).click();
    await page.getByRole('heading', { name: 'Northline Studio', exact: true }).waitFor();
    await page.locator('.member-row').getByText('sam@example.test').waitFor();
    const invites = (await mock.outbox()).filter((e) => e.kind === 'invite');
    assert.deepEqual(invites.map((e) => e.to).sort(), ['alex@example.test', 'sam@example.test']);
    assert.equal(new Set(invites.map((e) => e.code)).size, 2);
  });

  it('the owner can invite more people from the dashboard', async () => {
    await page.getByLabel('Employee email address').fill('lee@example.test');
    await page.getByRole('button', { name: 'Send 1 invite' }).click();
    await page.locator('.member-row').getByText('lee@example.test').waitFor();
    const post = (await mock.requests()).filter((r) => r.origin === 'account' && r.url === '/v1/organizations/invites').at(-1);
    assert.deepEqual(JSON.parse(post.body), { emails: ['lee@example.test'] });
    assert.match(post.headers.authorization, /^Bearer /);
  });

  it('a member joins with the emailed code; the summary is shared only after preview + explicit click', async () => {
    await page.getByRole('button', { name: 'Results', exact: true }).click();
    await page.getByRole('button', { name: 'Scan my computer' }).click();
    await page.getByRole('heading', { name: '1 app needs an update' }).waitFor({ timeout: 30_000 });
    const catalogueBefore = (await mock.requests()).filter((r) => r.origin === 'catalogue').length;
    const code = (await mock.outbox()).find((e) => e.kind === 'invite' && e.to === 'alex@example.test').code;
    await page.getByRole('button', { name: 'Share scan summary' }).click();
    await page.getByLabel('Invite code').fill(` ${code.toLowerCase()} `);
    await page.getByRole('button', { name: 'Join', exact: true }).click();
    await page.getByRole('heading', { name: 'Member of Northline Studio as alex@example.test' }).waitFor({ timeout: 10_000 });
    const join = (await mock.requests()).filter((r) => r.origin === 'account' && r.url === '/v1/organizations/join').at(-1);
    assert.deepEqual(JSON.parse(join.body), { inviteCode: code.replace('-', '') });
    assert.equal((await mock.requests()).filter((r) => r.origin === 'catalogue').length, catalogueBefore); // joining starts no scan
    assert.deepEqual(await mock.summaries(), {}); // nothing shared before the click
    await page.getByText('Apps needing an update').waitFor();
    await page.getByRole('button', { name: 'Share with my organization' }).click();
    await page.getByText('Shared. Your organization can now see this summary.').waitFor();
    const s = (await mock.summaries())['alex@example.test'];
    assert.deepEqual(Object.keys(s).sort(), ['appsChecked', 'appsNeedingAction', 'appsUnassessed', 'assessedAt', 'coverage', 'receivedAt', 'scannedAt']);
    assert.equal(s.appsNeedingAction, 1);
    // Exact retry is harmless
    await page.getByRole('button', { name: 'Share with my organization' }).click();
    await page.getByText('Your organization already has this summary.').waitFor();
    await page.getByRole('button', { name: 'Refresh' }).click();
    await page.locator('.member-row', { hasText: 'alex@example.test' }).getByText(/1 need an update/).waitFor();
    await page.locator('.member-row', { hasText: 'sam@example.test' }).getByText('Invited').waitFor();
  });

  it('no identifier joins organization and catalogue requests', async () => {
    const reqs = await mock.requests();
    const company = reqs.filter((r) => r.origin === 'account');
    const catalogue = reqs.filter((r) => r.origin === 'catalogue');
    for (const c of company) {
      assert.ok(!c.body.includes('org.mozilla.firefox'));
      assert.ok(!c.body.includes('installedVersion'));
      for (const canary of [username, hostname, home]) if (canary.length >= 4) assert.ok(!c.body.includes(canary));
    }
    for (const c of catalogue) assert.equal(c.headers.authorization, undefined);
    const tokens = company.map((c) => c.headers.authorization).filter(Boolean);
    for (const t of tokens) for (const c of catalogue) assert.ok(!JSON.stringify(c).includes(t.slice(7)));
    assert.ok(!readFileSync(path.join(dataDir, 'inventory.json'), 'utf8').includes('Northline'));
  });

  it('a removed member is told so; personal results stay', async () => {
    await page.locator('.member-row', { hasText: 'alex@example.test' }).getByRole('button', { name: 'Remove' }).click();
    await page.locator('dialog').getByRole('button', { name: 'Remove' }).click();
    await page.getByText('Member removed.').waitFor();
    await page.getByRole('button', { name: 'Share with my organization' }).click();
    await page.getByText('You were removed from the organization').waitFor();
    await page.getByLabel('Invite code').waitFor();
    await page.getByRole('button', { name: 'Results', exact: true }).click();
    await page.getByRole('heading', { name: '1 app needs an update' }).waitFor();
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
  it('shows saved results and timestamps without scanning or contacting the account service', async () => {
    await mock.reset();
    const dataDir = tempDir('ct-e2e-relaunch-');
    const fixture = path.join(tempDir('ct-fx-'), 'inventory.json');
    writeFileSync(fixture, JSON.stringify(inventory()));
    let { app, page } = await launch({ dataDir, fixture });
    await page.getByRole('button', { name: 'Scan my computer' }).click();
    await page.getByRole('heading', { name: '1 app needs an update' }).waitFor({ timeout: 30_000 });
    await app.close();
    await mock.reset();
    ({ app, page } = await launch({ dataDir, fixture }));
    await page.getByRole('heading', { name: '1 app needs an update' }).waitFor();
    await page.getByText(/Last checked today at/).waitFor();
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual(await mock.requests(), []);
    await page.getByRole('button', { name: 'Organization', exact: true }).click();
    await page.getByLabel('Invite code').waitFor(); // never joined
    await app.close();
  });

  it('a corrupt inventory is disclosed and reset only after confirmation', async () => {
    const dataDir = tempDir('ct-e2e-corrupt-');
    writeFileSync(path.join(dataDir, 'inventory.json'), '{"formatVersion":1, oops');
    const { app, page } = await launch({ dataDir });
    await page.getByText('CyberTaiga’s saved results can’t be read.').waitFor();
    assert.equal(readFileSync(path.join(dataDir, 'inventory.json'), 'utf8'), '{"formatVersion":1, oops');
    await page.getByRole('button', { name: 'Start fresh' }).click();
    await page.getByRole('button', { name: 'Scan my computer' }).waitFor();
    assert.ok(existsSync(path.join(dataDir, 'inventory.unreadable.json')));
    await app.close();
  });
});

describe('real scan of this computer (native collectors, mock backend)', { skip: process.platform !== 'linux' && 'native collectors for this OS are exercised by tests/native' }, () => {
  it('reads real inventory inside the sandbox and reports coverage and write protection', async () => {
    await mock.reset();
    const dataDir = tempDir('ct-e2e-real-');
    const { app, page, confined } = await launch({ dataDir });
    await page.getByRole('button', { name: 'Scan my computer' }).click();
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
