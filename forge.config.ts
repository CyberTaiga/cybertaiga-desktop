import { FusesPlugin } from '@electron-forge/plugin-fuses';
import type { ForgeConfig } from '@electron-forge/shared-types';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { existsSync } from 'node:fs';

/**
 * Packaging. Native packages must be built on their own OS:
 *   Linux  → .deb + .rpm + .zip (Landlock launcher shipped as resources/cybertaiga-landlock)
 *   Windows→ Squirrel installer (AppContainer launcher shipped as resources/cybertaiga-appcontainer.exe)
 *   macOS  → .dmg + .zip, App Sandbox entitlements; signed/notarized only when signing env is present.
 * Signing secrets are read from the environment only, never from source control.
 */
const platform = process.platform;
const extraResource: string[] = [];
if (platform === 'linux') extraResource.push('build/bin/cybertaiga-landlock');
if (platform === 'win32' && existsSync('build/bin/cybertaiga-appcontainer.exe')) extraResource.push('build/bin/cybertaiga-appcontainer.exe');
// Release origins (HTTPS only; validated again at runtime). Never contains secrets.
if (existsSync('build/cybertaiga-config.json')) extraResource.push('build/cybertaiga-config.json');

const macSigning = process.env['CYBERTAIGA_MAC_SIGN_IDENTITY'];
const macNotarize =
  process.env['APPLE_ID'] && process.env['APPLE_APP_SPECIFIC_PASSWORD'] && process.env['APPLE_TEAM_ID']
    ? { appleId: process.env['APPLE_ID'], appleIdPassword: process.env['APPLE_APP_SPECIFIC_PASSWORD'], teamId: process.env['APPLE_TEAM_ID'] }
    : undefined;

const config: ForgeConfig = {
  packagerConfig: {
    name: 'CyberTaiga',
    executableName: 'cybertaiga',
    appBundleId: 'ca.cybertaiga.desktop',
    appCategoryType: 'public.app-category.utilities',
    asar: true,
    extraResource,
    // Ship only the built app.
    ignore: (file: string) => !(file === '' || file === '/package.json' || file === '/dist' || file.startsWith('/dist/')),
    ...(macSigning
      ? {
          osxSign: {
            identity: macSigning,
            optionsForFile: () => ({ entitlements: 'build/entitlements.mac.plist', hardenedRuntime: true }),
          },
        }
      : {}),
    ...(macNotarize ? { osxNotarize: macNotarize } : {}),
  },
  makers: [
    {
      name: '@electron-forge/maker-deb',
      platforms: ['linux'],
      config: {
        options: {
          name: 'cybertaiga',
          bin: 'cybertaiga',
          productName: 'CyberTaiga',
          genericName: 'Software update checker',
          categories: ['Utility'],
          maintainer: 'CyberTaiga',
          homepage: 'https://cybertaiga.invalid',
          description: 'Checks installed apps and tells you which ones need an update.',
        },
      },
    },
    {
      name: '@electron-forge/maker-rpm',
      platforms: ['linux'],
      config: {
        options: {
          name: 'cybertaiga',
          bin: 'cybertaiga',
          productName: 'CyberTaiga',
          license: 'Proprietary',
          categories: ['Utility'],
          description: 'Checks installed apps and tells you which ones need an update.',
        },
      },
    },
    { name: '@electron-forge/maker-zip', platforms: ['linux', 'darwin'], config: {} },
    { name: '@electron-forge/maker-dmg', platforms: ['darwin'], config: {} },
    {
      name: '@electron-forge/maker-squirrel',
      platforms: ['win32'],
      config: {
        name: 'CyberTaiga',
        ...(process.env['WINDOWS_CERTIFICATE_FILE']
          ? { certificateFile: process.env['WINDOWS_CERTIFICATE_FILE'], certificatePassword: process.env['WINDOWS_CERTIFICATE_PASSWORD'] }
          : {}),
      },
    },
  ],
  plugins: [
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};

export default config;
