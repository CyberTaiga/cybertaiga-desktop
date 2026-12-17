import { z } from 'zod';
import type { Observation, ReasonCode, SourceId, SourceReport } from '../../../shared/contracts/observation';
import { REASON_CODES } from '../../../shared/contracts/observation';
import { mapWindowsUninstall } from '../../catalogue/identity-map';
import { cleanText, reasonFromError, resolveTrustedTool, runTool } from '../run';
import { cancelledReport, type CollectorContext, type PlatformCollection } from '../types';

/**
 * Fixed, reviewed, read-only PowerShell script. It is a constant: no observed text is
 * ever interpolated into it, and it is passed as -EncodedCommand (UTF-16LE base64) so
 * no quoting is involved. It reads the HKCU and HKLM (64- and 32-bit views) uninstall
 * keys through .NET RegistryKey (no Win32_Product, no WinGet, no admin) and lists AppX
 * packages registered for the signed-in user.
 */
export const WINDOWS_INVENTORY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
function Read-Uninstall([Microsoft.Win32.RegistryHive]$hive, [Microsoft.Win32.RegistryView]$view) {
  $r = [ordered]@{ status = 'complete'; reasons = @(); items = @() }
  try {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
    $key = $base.OpenSubKey('SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall', $false)
    if ($null -eq $key) { return $r }
    $list = New-Object System.Collections.ArrayList
    foreach ($name in $key.GetSubKeyNames()) {
      if ($list.Count -ge 5000) { $r.status = 'partial'; $r.reasons += 'entry_limit'; break }
      try {
        $s = $key.OpenSubKey($name, $false)
        if ($null -eq $s) { $r.status = 'partial'; continue }
        [void]$list.Add([ordered]@{
          k = [string]$name
          n = [string]$s.GetValue('DisplayName')
          v = [string]$s.GetValue('DisplayVersion')
          p = [string]$s.GetValue('Publisher')
          sc = [string]$s.GetValue('SystemComponent')
          pk = [string]$s.GetValue('ParentKeyName')
          rt = [string]$s.GetValue('ReleaseType')
        })
        $s.Close()
      } catch {
        $r.status = 'partial'
        if ($r.reasons -notcontains 'some_entries_unreadable') { $r.reasons += 'some_entries_unreadable' }
      }
    }
    $key.Close()
    $r.items = $list.ToArray()
  } catch [System.Security.SecurityException] { $r.status = 'unavailable'; $r.reasons = @('permission_denied') }
  catch [System.UnauthorizedAccessException] { $r.status = 'unavailable'; $r.reasons = @('permission_denied') }
  catch { $r.status = 'unavailable'; $r.reasons = @('read_failed') }
  return $r
}
$out = [ordered]@{ is64 = [Environment]::Is64BitOperatingSystem; sources = [ordered]@{} }
$out.sources.hkcu = Read-Uninstall 'CurrentUser' 'Default'
if ($out.is64) { $out.sources.hklm64 = Read-Uninstall 'LocalMachine' 'Registry64' }
$out.sources.hklm32 = Read-Uninstall 'LocalMachine' 'Registry32'
$appx = [ordered]@{ status = 'complete'; reasons = @(); items = @() }
try {
  Import-Module Appx -ErrorAction Stop
  $list = New-Object System.Collections.ArrayList
  foreach ($p in (Get-AppxPackage)) {
    [void]$list.Add([ordered]@{
      n = [string]$p.Name; v = [string]$p.Version; a = [string]$p.Architecture
      sk = [string]$p.SignatureKind; fw = [bool]$p.IsFramework; rp = [bool]$p.IsResourcePackage
    })
  }
  $appx.items = $list.ToArray()
} catch [System.UnauthorizedAccessException] { $appx.status = 'unavailable'; $appx.reasons = @('permission_denied') }
catch { $appx.status = 'unavailable'; $appx.reasons = @('read_failed') }
$out.sources.appx = $appx
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$out | ConvertTo-Json -Depth 6 -Compress
`;

const reasonSchema = z.enum(REASON_CODES).catch('read_failed');
const oneOrMany = <T extends z.ZodTypeAny>(s: T) =>
  z.union([z.array(s), s]).transform((v) => (Array.isArray(v) ? v : [v]) as z.infer<T>[]);
const optStr = z.string().max(4096).nullish();

const regItem = z.object({ k: z.string().max(512), n: optStr, v: optStr, p: optStr, sc: optStr, pk: optStr, rt: optStr });
const regSource = z.object({
  status: z.enum(['complete', 'partial', 'unavailable']),
  reasons: oneOrMany(reasonSchema).nullish(),
  items: oneOrMany(regItem).nullish(),
});
const appxItem = z.object({ n: z.string().max(256), v: optStr, a: optStr, sk: optStr, fw: z.boolean().nullish(), rp: z.boolean().nullish() });
const appxSource = z.object({
  status: z.enum(['complete', 'partial', 'unavailable']),
  reasons: oneOrMany(reasonSchema).nullish(),
  items: oneOrMany(appxItem).nullish(),
});
export const windowsOutputSchema = z.object({
  is64: z.boolean(),
  sources: z.object({ hkcu: regSource, hklm64: regSource.nullish(), hklm32: regSource, appx: appxSource }),
});
export type WindowsOutput = z.infer<typeof windowsOutputSchema>;

const COMPONENT_RELEASE_TYPES = new Set(['Update', 'Hotfix', 'Security Update', 'Service Pack', 'Update Rollup']);

function registryReport(
  sourceId: Extract<SourceId, 'win-uninstall-hkcu' | 'win-uninstall-hklm-64' | 'win-uninstall-hklm-32'>,
  src: z.infer<typeof regSource> | null | undefined,
): SourceReport {
  const scope = sourceId === 'win-uninstall-hkcu' ? 'user' : 'machine';
  if (!src) return { sourceId, scope, status: 'unavailable', observations: [], reasons: ['not_present'] };
  const observations: Observation[] = [];
  for (const item of src.items ?? []) {
    const name = cleanText(item.n, 200);
    if (!name) continue; // entries without a display name are not shown in Apps & Features either
    const publisher = cleanText(item.p, 120);
    const component =
      item.sc === '1' || !!cleanText(item.pk) || (item.rt ? COMPONENT_RELEASE_TYPES.has(item.rt) : false);
    const mapped = component ? null : mapWindowsUninstall(name, publisher);
    observations.push({
      // The registry key name (often an installer GUID) stays local and is never sent.
      id: `${sourceId}:${cleanText(item.k, 256) ?? name}`,
      sourceId,
      name,
      publisher,
      version: cleanText(item.v, 128),
      kind: component ? 'component' : 'app',
      provenance: mapped ? 'mapped' : 'unverified',
      provenanceBasis: component ? 'component' : mapped ? 'reviewed-identity-map' : 'registry-entry-unverified',
      ...(mapped ? { publicId: mapped.publicId } : {}),
    });
  }
  return { sourceId, scope, status: src.status, observations, reasons: [...new Set(src.reasons ?? [])] as ReasonCode[] };
}

function appxReport(src: z.infer<typeof appxSource>): SourceReport {
  const observations: Observation[] = [];
  const seen = new Map<string, number>();
  for (const item of src.items ?? []) {
    const name = cleanText(item.n, 120);
    if (!name) continue;
    const arch = cleanText(item.a, 16)?.toLowerCase();
    const component = !!item.fw || !!item.rp || item.sk === 'System';
    const validId = /^[A-Za-z0-9][A-Za-z0-9.-]{2,49}$/.test(name);
    const nativeId = validId ? { namespace: 'windows-appx' as const, id: name } : undefined;
    const verified = !component && item.sk === 'Store' && !!nativeId;
    const baseId = `win-appx-user:${name}:${arch ?? 'unknown'}`;
    const n = (seen.get(baseId) ?? 0) + 1;
    seen.set(baseId, n);
    observations.push({
      id: n === 1 ? baseId : `${baseId}#${n}`,
      sourceId: 'win-appx-user',
      name,
      version: cleanText(item.v, 128),
      architecture: arch,
      kind: component ? 'component' : 'app',
      nativeId,
      provenance: verified ? 'verified' : 'unverified',
      provenanceBasis: component ? 'component' : verified ? 'microsoft-store-signature' : 'appx-not-store-signed',
      ...(verified ? { publicId: nativeId } : {}),
    });
  }
  return { sourceId: 'win-appx-user', scope: 'user', status: src.status, observations, reasons: [...new Set(src.reasons ?? [])] as ReasonCode[] };
}

/** Pure: turn the script's JSON output into per-source reports. */
export function parseWindowsOutput(stdout: string): SourceReport[] {
  const parsed = windowsOutputSchema.parse(JSON.parse(stdout.replace(/^\uFEFF/, '')));
  return [
    registryReport('win-uninstall-hkcu', parsed.sources.hkcu),
    registryReport('win-uninstall-hklm-64', parsed.is64 ? parsed.sources.hklm64 : null),
    registryReport('win-uninstall-hklm-32', parsed.sources.hklm32),
    appxReport(parsed.sources.appx),
  ];
}

const ALL_WINDOWS_SOURCES = [
  { sourceId: 'win-uninstall-hkcu', scope: 'user' },
  { sourceId: 'win-uninstall-hklm-64', scope: 'machine' },
  { sourceId: 'win-uninstall-hklm-32', scope: 'machine' },
  { sourceId: 'win-appx-user', scope: 'user' },
] as const;

export async function collectWindows(ctx: CollectorContext): Promise<PlatformCollection> {
  const exe = resolveTrustedTool('powershell.exe', 'win32');
  const fail = (reason: ReasonCode): PlatformCollection => ({
    context: { platform: 'windows' },
    reports: ALL_WINDOWS_SOURCES.map((s) =>
      reason === 'cancelled' ? cancelledReport(s) : { ...s, status: 'unavailable' as const, observations: [], reasons: [reason] },
    ),
  });
  if (!exe) return fail('tool_untrusted');
  const encoded = Buffer.from(WINDOWS_INVENTORY_SCRIPT, 'utf16le').toString('base64');
  try {
    const { stdout } = await runTool(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      signal: ctx.signal,
      timeoutMs: 60_000,
      maxOutputBytes: 32 * 1024 * 1024,
    });
    try {
      return { context: { platform: 'windows' }, reports: parseWindowsOutput(stdout) };
    } catch {
      return fail('parse_failed');
    }
  } catch (e) {
    return fail(reasonFromError(e));
  }
}
