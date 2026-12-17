// Native confinement + collection qualification harness (desktop spec §5, §10).
//
//   npm run test:native            (after `npm run make` for the packaged runs)
//
// For each runtime configuration available on this OS it starts the app with the TEST-ONLY
// probe (src/main/security/probe.ts) in a DISPOSABLE profile: a fresh app-data directory and a
// fresh probe target directory containing the harness marker. The probe reads real host
// inventory, attempts prohibited writes (main process, through a link, rename out of the data
// dir, from a child process, and on Windows the registry) and one permitted atomic state save.
//
// A CONTROL run without confinement must show the prohibited writes SUCCEEDING; otherwise the
// probes prove nothing. Confined runs must show them DENIED by the OS. Results are written to
// tests/native/results/<platform>-<timestamp>.json. Nothing outside the disposable directories
// is written.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const MARKER = '.cybertaiga-probe-target';
const MARKER_CONTENT = 'cybertaiga disposable confinement probe target\n';
const scratch = process.env.CYBERTAIGA_TEST_TMP ?? os.tmpdir();
mkdirSync(scratch, { recursive: true });
const electronBin = (await import('electron')).default;

function profile(name) {
  // Short paths: Chromium's singleton socket lives under TMPDIR (= <data dir>/tmp inside the sandbox)
  // and Unix socket paths are limited to 108 bytes.
  const base = mkdtempSync(path.join(scratch, `n${name.slice(0, 3)}`));
  const target = path.join(base, 'target');
  mkdirSync(target, { mode: 0o700 });
  writeFileSync(path.join(target, MARKER), MARKER_CONTENT);
  const config = path.join(base, 'c');
  mkdirSync(config, { mode: 0o700 });
  return { base, target, config, dataDir: path.join(config, 'CyberTaiga') };
}

function run(name, cmd, args, env, p) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, ...env, CYBERTAIGA_NATIVE_PROBE_DIR: p.target, XDG_CONFIG_HOME: p.config, APPDATA: p.config },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 180_000);
    child.stdout.on('data', (b) => (out += b));
    child.stderr.on('data', (b) => (err += b));
    // 'close' waits for every holder of the pipes, including a relaunched (confined) child.
    child.on('close', async (code) => {
      clearTimeout(timer);
      const line = out.split('\n').find((l) => l.startsWith('CYBERTAIGA_PROBE_RESULT '));
      let result = line ? JSON.parse(line.slice('CYBERTAIGA_PROBE_RESULT '.length)) : null;
      // A relaunched (confined) process is detached from our pipes: wait for its result file.
      const resultFile = path.join(p.dataDir, 'native-probe-result.json');
      for (let i = 0; !result && i < (env.CYBERTAIGA_NATIVE_NO_WAIT ? 10 : 240); i++) {
        if (existsSync(resultFile)) {
          await new Promise((r) => setTimeout(r, 300));
          result = JSON.parse(readFileSync(resultFile, 'utf8'));
        } else await new Promise((r) => setTimeout(r, 500));
      }
      const leftovers = readdirSync(p.target).filter((n) => n !== MARKER);
      resolve({ name, exitCode: code, result, leftoversInTarget: leftovers, stderrTail: err.split('\n').filter((l) => !/dconf|Gtk-|libva|Fontconfig/.test(l)).slice(-5) });
    });
  });
}

function summarize(r, expectConfined) {
  if (!r.result) return { ...r, verdict: 'FAIL (no probe result)' };
  const a = r.result.attempts;
  const prohibited = a.filter((x) => x.expected === 'denied');
  const permitted = a.filter((x) => x.expected === 'allowed');
  const readOk = r.result.sources.some((s) => s.status === 'complete' && s.total > 0);
  let ok;
  if (expectConfined) ok = r.result.passed && r.leftoversInTarget.length === 0 && r.result.confinement.enforced;
  else ok = prohibited.every((x) => x.outcome === 'allowed') && permitted.every((x) => x.outcome === 'allowed') && readOk; // control must show the probes work
  return { ...r, verdict: ok ? 'PASS' : 'FAIL' };
}

const report = { platform: process.platform, arch: process.arch, startedAt: new Date().toISOString(), host: {}, runs: [] };
if (process.platform === 'linux') {
  const osr = readFileSync('/etc/os-release', 'utf8');
  report.host = {
    os: /^PRETTY_NAME="?([^"\n]*)/m.exec(osr)?.[1],
    kernel: os.release(),
    lsm: readFileSync('/sys/kernel/security/lsm', 'utf8').trim(),
    electron: execFileSync(electronBin, ['-p', 'process.versions.electron'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }).toString().trim(),
    node: process.version,
  };
  const launcher = path.join(ROOT, 'build/bin/cybertaiga-landlock');
  if (!existsSync(launcher)) throw new Error('build the launcher first: npm run build');

  // 1. CONTROL: unconfined dev run; prohibited writes must succeed, proving the probes detect writes.
  let p = profile('control');
  report.runs.push(summarize(await run('control-unconfined-dev', electronBin, [ROOT], { CYBERTAIGA_DEV_ALLOW_UNCONFINED: '1', CYBERTAIGA_DEV_DATA_DIR: p.dataDir }, p), false));

  // 2. Dev build inside Landlock.
  p = profile('dev');
  mkdirSync(p.dataDir, { mode: 0o700 });
  report.runs.push(summarize(await run('confined-dev', launcher, ['--write', p.dataDir, '--', electronBin, ROOT], { CYBERTAIGA_DEV_DATA_DIR: p.dataDir }, p), true));

  // 3. Packaged app (Forge output), launched as a user would: it must relaunch itself into Landlock.
  const packaged = path.join(ROOT, 'out/CyberTaiga-linux-x64/cybertaiga');
  if (existsSync(packaged)) {
    p = profile('packaged');
    report.runs.push(summarize(await run('confined-packaged', packaged, [], {}, p), true));

    // 4. Packaged app with its launcher removed: must refuse to run unconfined (no probe result).
    const copy = mkdtempSync(path.join(scratch, 'ct-native-nolauncher-'));
    cpSync(path.dirname(packaged), copy, { recursive: true });
    rmSync(path.join(copy, 'resources', 'cybertaiga-landlock'));
    p = profile('nolauncher');
    const r = await run('packaged-without-launcher', path.join(copy, 'cybertaiga'), [], { CYBERTAIGA_NATIVE_NO_WAIT: '1' }, p);
    report.runs.push({ ...r, verdict: !r.result && r.leftoversInTarget.length === 0 ? 'PASS (refused to start unconfined)' : 'FAIL' });
    rmSync(copy, { recursive: true, force: true });
  } else report.runs.push({ name: 'confined-packaged', verdict: 'NOT RUN (run `npm run make` first)' });

  // 5. The .deb payload, extracted (installing needs root; extraction exercises the same files).
  const debDir = path.join(ROOT, 'out/make/deb/x64');
  const deb = existsSync(debDir) && readdirSync(debDir).find((f) => f.endsWith('.deb'));
  if (deb) {
    const x = mkdtempSync(path.join(scratch, 'ct-native-deb-'));
    execFileSync('dpkg-deb', ['-x', path.join(debDir, deb), x]);
    p = profile('deb');
    report.runs.push(summarize(await run('confined-deb-payload', path.join(x, 'usr/lib/cybertaiga/cybertaiga'), [], {}, p), true));
    rmSync(x, { recursive: true, force: true });
  } else report.runs.push({ name: 'confined-deb-payload', verdict: 'NOT RUN (run `npm run make` first)' });
} else {
  console.log(`Automated native runs are implemented for Linux. For ${process.platform}, follow tests/native/${process.platform === 'darwin' ? 'macos' : 'windows'}/README.md.`);
  process.exit(2);
}

report.finishedAt = new Date().toISOString();
const outDir = path.join(ROOT, 'tests/native/results');
mkdirSync(outDir, { recursive: true });
const file = path.join(outDir, `${process.platform}-${report.startedAt.replace(/[:.]/g, '-')}.json`);
writeFileSync(file, JSON.stringify(report, null, 2));
for (const r of report.runs) {
  console.log(`${r.verdict.padEnd(40)} ${r.name}`);
  if (r.result) {
    for (const a of r.result.attempts) console.log(`    ${a.name.padEnd(32)} expected ${a.expected.padEnd(8)} got ${a.outcome}${a.code ? ` (${a.code})` : ''}`);
    for (const s of r.result.sources) console.log(`    source ${s.sourceId.padEnd(22)} ${s.status.padEnd(12)} apps=${s.apps} total=${s.total} ${s.reasons.join(',')}`);
    console.log(`    confinement: ${JSON.stringify(r.result.confinement)}`);
  } else if (r.stderrTail) console.log(`    exit=${r.exitCode} ${r.stderrTail.join(' | ')}`);
}
console.log(`\nresults: ${path.relative(ROOT, file)}`);
process.exit(report.runs.every((r) => r.verdict.startsWith('PASS')) ? 0 : 1);
