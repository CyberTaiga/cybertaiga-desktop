/*
 * cybertaiga-appcontainer.exe: start CyberTaiga inside a Windows AppContainer.
 *
 *   cybertaiga-appcontainer.exe --write <dataDir> -- <C:\full\path\cybertaiga.exe> [args...]
 *
 * STATUS: implemented, cross-compiled; NOT natively qualified. Windows remains
 * "unqualified" until tests/native/windows/README.md passes on Windows 11 x64.
 *
 * Design (desktop spec §5):
 *  - Creates (or reuses) the AppContainer profile "CyberTaiga.Desktop".
 *  - Broker writes (recorded separately from runtime writes): grants the AppContainer SID
 *      * full control, inheritable, on <dataDir> (the only runtime-writable location);
 *      * read & execute, inheritable, on the application directory.
 *  - Capabilities: internetClient only (catalogue + company HTTPS). No file, library or
 *    registry capabilities. AppContainer processes cannot write to the user's profile,
 *    other directories or HKCU/HKLM except their own container storage.
 *  - Sets CYBERTAIGA_APPCONTAINER=1 in the child environment and exits.
 * Exit codes: 64 usage, 77 unsafe directory, 70 internal error.
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <userenv.h>
#include <wchar.h>
#include <stdio.h>
#include <stdlib.h>

#define CONTAINER_NAME L"CyberTaiga.Desktop"

static void die(int code, const wchar_t *msg) {
  fwprintf(stderr, L"cybertaiga-appcontainer: %ls\n", msg);
  exit(code);
}

static int is_real_directory(const wchar_t *path) {
  DWORD attrs = GetFileAttributesW(path);
  if (attrs == INVALID_FILE_ATTRIBUTES) return 0;
  if (!(attrs & FILE_ATTRIBUTE_DIRECTORY)) return 0;
  if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) return 0; /* reject junctions/symlinks */
  return 1;
}

static void grant(const wchar_t *path, PSID sid, DWORD rights) {
  PACL oldDacl = NULL, newDacl = NULL;
  PSECURITY_DESCRIPTOR sd = NULL;
  if (GetNamedSecurityInfoW(path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, NULL, NULL, &oldDacl, NULL, &sd) != ERROR_SUCCESS)
    die(70, L"cannot read ACL");
  EXPLICIT_ACCESSW ea;
  ZeroMemory(&ea, sizeof ea);
  ea.grfAccessPermissions = rights;
  ea.grfAccessMode = GRANT_ACCESS;
  ea.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
  ea.Trustee.TrusteeForm = TRUSTEE_IS_SID;
  ea.Trustee.TrusteeType = TRUSTEE_IS_WELL_KNOWN_GROUP;
  ea.Trustee.ptstrName = (LPWSTR)sid;
  if (SetEntriesInAclW(1, &ea, oldDacl, &newDacl) != ERROR_SUCCESS) die(70, L"cannot build ACL");
  if (SetNamedSecurityInfoW((LPWSTR)path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, NULL, NULL, newDacl, NULL) != ERROR_SUCCESS)
    die(70, L"cannot set ACL");
  LocalFree(newDacl);
  LocalFree(sd);
}

/* Quote one argument following CommandLineToArgvW rules. */
static void append_quoted(wchar_t *dst, size_t cap, const wchar_t *arg) {
  size_t len = wcslen(dst);
  int needs = arg[0] == 0 || wcspbrk(arg, L" \t\n\v\"") != NULL;
  if (!needs) {
    if (len + wcslen(arg) + 2 >= cap) die(64, L"command line too long");
    wcscat(dst, arg);
    return;
  }
  if (len + 2 >= cap) die(64, L"command line too long");
  dst[len++] = L'"';
  for (const wchar_t *p = arg;; p++) {
    size_t slashes = 0;
    while (*p == L'\\') { p++; slashes++; }
    if (len + slashes * 2 + 3 >= cap) die(64, L"command line too long");
    if (*p == 0) { while (slashes--) { dst[len++] = L'\\'; dst[len++] = L'\\'; } break; }
    if (*p == L'"') { while (slashes--) { dst[len++] = L'\\'; dst[len++] = L'\\'; } dst[len++] = L'\\'; dst[len++] = L'"'; }
    else { while (slashes--) dst[len++] = L'\\'; dst[len++] = *p; }
  }
  dst[len++] = L'"';
  dst[len] = 0;
}

int wmain(int argc, wchar_t **argv) {
  const wchar_t *dataDir = NULL;
  int i = 1;
  for (; i < argc; i++) {
    if (wcscmp(argv[i], L"--") == 0) { i++; break; }
    if (wcscmp(argv[i], L"--write") == 0 && i + 1 < argc && !dataDir) { dataDir = argv[++i]; continue; }
    die(64, L"usage: cybertaiga-appcontainer --write <dir> -- <exe> [args...]");
  }
  if (!dataDir || i >= argc) die(64, L"usage: cybertaiga-appcontainer --write <dir> -- <exe> [args...]");
  const wchar_t *exe = argv[i];
  if (!is_real_directory(dataDir)) die(77, L"write directory is missing or a reparse point");
  if (wcslen(exe) < 4 || exe[1] != L':' || exe[2] != L'\\') die(64, L"executable must be an absolute path");

  PSID containerSid = NULL;
  HRESULT hr = CreateAppContainerProfile(CONTAINER_NAME, L"CyberTaiga", L"CyberTaiga installed-software checker", NULL, 0, &containerSid);
  if (hr == HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)) hr = DeriveAppContainerSidFromAppContainerName(CONTAINER_NAME, &containerSid);
  if (FAILED(hr)) die(70, L"cannot create AppContainer profile");

  /* Broker writes: ACLs only. */
  grant(dataDir, containerSid, GENERIC_ALL);
  wchar_t appDir[MAX_PATH];
  wcsncpy(appDir, exe, MAX_PATH - 1);
  appDir[MAX_PATH - 1] = 0;
  wchar_t *slash = wcsrchr(appDir, L'\\');
  if (!slash) die(64, L"bad executable path");
  *slash = 0;
  grant(appDir, containerSid, GENERIC_READ | GENERIC_EXECUTE);

  /* internetClient capability: S-1-15-3-1 */
  PSID internetClient = NULL;
  if (!ConvertStringSidToSidW(L"S-1-15-3-1", &internetClient)) die(70, L"cannot build capability SID");
  SID_AND_ATTRIBUTES caps[1] = {{internetClient, SE_GROUP_ENABLED}};
  SECURITY_CAPABILITIES sc;
  ZeroMemory(&sc, sizeof sc);
  sc.AppContainerSid = containerSid;
  sc.Capabilities = caps;
  sc.CapabilityCount = 1;

  SIZE_T attrSize = 0;
  InitializeProcThreadAttributeList(NULL, 1, 0, &attrSize);
  LPPROC_THREAD_ATTRIBUTE_LIST attrs = (LPPROC_THREAD_ATTRIBUTE_LIST)HeapAlloc(GetProcessHeap(), 0, attrSize);
  if (!attrs || !InitializeProcThreadAttributeList(attrs, 1, 0, &attrSize)) die(70, L"attribute list failed");
  if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &sc, sizeof sc, NULL, NULL))
    die(70, L"cannot set security capabilities");

  static wchar_t cmd[32768];
  cmd[0] = 0;
  for (int a = i; a < argc; a++) {
    if (a > i) wcscat(cmd, L" ");
    append_quoted(cmd, 32768, argv[a]);
  }
  SetEnvironmentVariableW(L"CYBERTAIGA_APPCONTAINER", L"1");

  STARTUPINFOEXW si;
  ZeroMemory(&si, sizeof si);
  si.StartupInfo.cb = sizeof si;
  si.lpAttributeList = attrs;
  PROCESS_INFORMATION pi;
  if (!CreateProcessW(exe, cmd, NULL, NULL, FALSE, EXTENDED_STARTUPINFO_PRESENT, NULL, NULL, &si.StartupInfo, &pi))
    die(70, L"CreateProcess in AppContainer failed");
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  DeleteProcThreadAttributeList(attrs);
  HeapFree(GetProcessHeap(), 0, attrs);
  LocalFree(internetClient);
  FreeSid(containerSid);
  return 0;
}
