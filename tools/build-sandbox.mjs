// Builds the per-OS confinement launcher.
//   linux:  tools/sandbox/linux/cybertaiga-landlock.c  -> build/bin/cybertaiga-landlock (gcc)
//   win32:  tools/sandbox/windows/appcontainer-launcher.c -> build/bin/cybertaiga-appcontainer.exe (cl.exe or mingw gcc)
//   --windows-cross (on Linux): compile-check the Windows launcher with x86_64-w64-mingw32-gcc
//   darwin: nothing to build; App Sandbox is applied by entitlements at signing time.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync } from 'node:fs';

mkdirSync('build/bin', { recursive: true });
const cross = process.argv.includes('--windows-cross');
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });

if (process.platform === 'linux' && !cross) {
  run('gcc', ['-O2', '-Wall', '-Wextra', '-Werror', '-D_FORTIFY_SOURCE=2', '-fstack-protector-strong', '-fPIE', '-pie',
    '-o', 'build/bin/cybertaiga-landlock', 'tools/sandbox/linux/cybertaiga-landlock.c']);
  chmodSync('build/bin/cybertaiga-landlock', 0o755);
  console.log('built build/bin/cybertaiga-landlock');
} else if (process.platform === 'win32' || cross) {
  const gcc = process.platform === 'win32' ? 'gcc' : 'x86_64-w64-mingw32-gcc';
  run(gcc, ['-O2', '-Wall', '-Wextra', '-Werror', '-municode', '-o', 'build/bin/cybertaiga-appcontainer.exe',
    'tools/sandbox/windows/appcontainer-launcher.c', '-luserenv', '-ladvapi32']);
  console.log('built build/bin/cybertaiga-appcontainer.exe');
} else {
  console.log('macOS: confinement is the App Sandbox entitlement applied when signing (build/entitlements.mac.plist).');
}
