// Development runner.
//   node tools/dev.mjs            run the app (Linux: inside the Landlock launcher)
//   node tools/dev.mjs --mock     also start the loopback mock and point the app at it
// Extra env is passed through (e.g. CYBERTAIGA_CATALOGUE_ORIGIN for a local real backend).
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const useMock = process.argv.includes('--mock');
const passArgs = process.argv.slice(2).filter((a) => a !== '--mock');
const env = { ...process.env };
let mock = null;

if (useMock) {
  mock = spawn(process.execPath, ['--import', 'tsx', 'mock/server.ts'], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    mock.stdout.on('data', (b) => {
      process.stdout.write(b);
      if (String(b).includes('mock ready')) resolve();
    });
    mock.on('exit', () => reject(new Error('mock exited')));
  });
  env.CYBERTAIGA_CATALOGUE_ORIGIN = 'http://127.0.0.1:4517';
  env.CYBERTAIGA_ACCOUNT_ORIGIN = 'http://127.0.0.1:4518';
}

const electronBin = (await import('electron')).default;
let cmd = electronBin;
let args = ['.', ...passArgs];
const launcher = path.resolve('build/bin/cybertaiga-landlock');
if (process.platform === 'linux' && existsSync(launcher) && env.CYBERTAIGA_DEV_ALLOW_UNCONFINED !== '1') {
  // Same data dir Electron uses on Linux: $XDG_CONFIG_HOME or ~/.config, + CyberTaiga.
  const dataDir = path.resolve(env.CYBERTAIGA_DEV_DATA_DIR ?? path.join(env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'CyberTaiga'));
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  cmd = launcher;
  args = ['--write', dataDir, '--', electronBin, ...args];
}
const app = spawn(cmd, args, { stdio: 'inherit', env });
app.on('exit', (code) => {
  mock?.kill();
  process.exit(code ?? 0);
});
process.on('SIGINT', () => app.kill('SIGINT'));
