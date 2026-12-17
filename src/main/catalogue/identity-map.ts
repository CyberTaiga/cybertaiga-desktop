import type { NativeIdentity } from '../../shared/contracts/observation';

/**
 * Small, reviewed identity mapping (desktop spec §6). It identifies well-known public
 * products only. It holds no versions, changelogs, advisories or catalogue data; all
 * assessment happens server-side.
 *
 * Review rule for additions: the product must be publicly distributed by the named
 * publisher, the native identifier must be specific to that product, and the target
 * public ID must be the publisher's own namespace (e.g. its winget package ID).
 */

export interface MappedIdentity {
  publicId: NativeIdentity;
  channel?: string;
}

const MAC_BUNDLES: ReadonlySet<string> = new Set([
  'org.mozilla.firefox',
  'org.mozilla.thunderbird',
  'com.google.Chrome',
  'com.microsoft.edgemac',
  'com.microsoft.Word',
  'com.microsoft.Excel',
  'com.microsoft.Powerpoint',
  'com.microsoft.Outlook',
  'com.microsoft.teams2',
  'com.microsoft.VSCode',
  'com.microsoft.OneDrive',
  'com.apple.Safari',
  'us.zoom.xos',
  'com.tinyspeck.slackmacgap',
  'org.videolan.vlc',
  'com.spotify.client',
  'com.brave.Browser',
  'org.libreoffice.script',
  'com.docker.docker',
  'com.1password.1password',
  'com.getdropbox.dropbox',
  'com.adobe.Reader',
  'com.github.GitHubClient',
  'org.whispersystems.signal-desktop',
]);

export function mapMacBundle(bundleId: string | undefined, version: string | undefined): MappedIdentity | null {
  if (!bundleId || !MAC_BUNDLES.has(bundleId)) return null;
  const channel = bundleId === 'org.mozilla.firefox' && version && /esr$/i.test(version) ? 'esr' : undefined;
  return { publicId: { namespace: 'mac-bundle', id: bundleId }, ...(channel ? { channel } : {}) };
}

interface WindowsRule {
  name: RegExp;
  publisher: RegExp;
  winget: string;
}

const WINDOWS_RULES: readonly WindowsRule[] = [
  { name: /^Mozilla Firefox ESR\b/, publisher: /^Mozilla$/, winget: 'Mozilla.Firefox.ESR' },
  { name: /^Mozilla Firefox\b(?! ESR)/, publisher: /^Mozilla$/, winget: 'Mozilla.Firefox' },
  { name: /^Mozilla Thunderbird\b/, publisher: /^Mozilla$/, winget: 'Mozilla.Thunderbird' },
  { name: /^Google Chrome$/, publisher: /^Google LLC$/, winget: 'Google.Chrome' },
  { name: /^Microsoft Edge$/, publisher: /^Microsoft Corporation$/, winget: 'Microsoft.Edge' },
  { name: /^Microsoft Visual Studio Code( \(User\))?$/, publisher: /^Microsoft Corporation$/, winget: 'Microsoft.VisualStudioCode' },
  { name: /^Zoom( Workplace)?\b/, publisher: /^Zoom Video Communications, Inc\.$/, winget: 'Zoom.Zoom' },
  { name: /^7-Zip \d/, publisher: /^Igor Pavlov$/, winget: '7zip.7zip' },
  { name: /^VLC media player$/, publisher: /^VideoLAN$/, winget: 'VideoLAN.VLC' },
  { name: /^Notepad\+\+ /, publisher: /^Notepad\+\+ Team$/, winget: 'Notepad++.Notepad++' },
  { name: /^Adobe Acrobat Reader\b/, publisher: /^Adobe( Systems Incorporated| Inc\.)?$/, winget: 'Adobe.Acrobat.Reader.64-bit' },
  { name: /^Git$/, publisher: /^The Git Development Community$/, winget: 'Git.Git' },
  { name: /^Slack\b/, publisher: /^Slack Technologies( Inc\.)?$/, winget: 'SlackTechnologies.Slack' },
  { name: /^LibreOffice \d/, publisher: /^The Document Foundation$/, winget: 'TheDocumentFoundation.LibreOffice' },
  { name: /^Node\.js$/, publisher: /^Node\.js Foundation$/, winget: 'OpenJS.NodeJS' },
  { name: /^PuTTY release /, publisher: /^Simon Tatham$/, winget: 'PuTTY.PuTTY' },
  { name: /^WinRAR \d/, publisher: /^win\.rar GmbH$/, winget: 'RARLab.WinRAR' },
  { name: /^Brave$/, publisher: /^Brave Software Inc$/, winget: 'Brave.Brave' },
  { name: /^Docker Desktop$/, publisher: /^Docker Inc\.$/, winget: 'Docker.DockerDesktop' },
];

export function mapWindowsUninstall(displayName: string, publisher: string | undefined): MappedIdentity | null {
  if (!publisher) return null;
  const rule = WINDOWS_RULES.find((r) => r.name.test(displayName) && r.publisher.test(publisher));
  return rule ? { publicId: { namespace: 'winget', id: rule.winget } } : null;
}
