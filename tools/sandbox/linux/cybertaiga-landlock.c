/*
 * cybertaiga-landlock: confine CyberTaiga's whole process tree with Linux Landlock.
 *
 *   cybertaiga-landlock --write <dir> [--write <dir> ...] -- </abs/path/to/exe> [args...]
 *
 * Restricts every filesystem *write-type* access (write/truncate files, create or remove
 * entries, links, renames across directories) to the given private directories plus the
 * minimal device paths Electron needs. Reads and execution are deliberately NOT restricted
 * so collectors can enumerate host inventory (dpkg, rpm, flatpak, os-release, desktop
 * entries). The ruleset is applied with no_new_privs before exec, so the restriction is
 * inherited by the Electron main process, its renderer/GPU/utility children and every
 * collector child process, and cannot be lifted by them.
 *
 * Exit codes: 64 usage, 77 unsafe directory, 78 Landlock unavailable, 70 internal error.
 * Environment set for the child: CYBERTAIGA_LANDLOCK_ABI=<n>, TMPDIR=<first dir>/tmp.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/landlock.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef LANDLOCK_ACCESS_FS_REFER
#define LANDLOCK_ACCESS_FS_REFER (1ULL << 13)
#endif
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif

#define MAX_WRITE_DIRS 4

static int ll_create_ruleset(const struct landlock_ruleset_attr *attr, size_t size, uint32_t flags) {
  return (int)syscall(__NR_landlock_create_ruleset, attr, size, flags);
}
static int ll_add_rule(int fd, enum landlock_rule_type type, const void *attr, uint32_t flags) {
  return (int)syscall(__NR_landlock_add_rule, fd, type, attr, flags);
}
static int ll_restrict_self(int fd, uint32_t flags) {
  return (int)syscall(__NR_landlock_restrict_self, fd, flags);
}

static void die(int code, const char *msg) {
  fprintf(stderr, "cybertaiga-landlock: %s\n", msg);
  exit(code);
}

/* Allow `access` beneath `path`. Missing optional paths are skipped. */
static int allow(int ruleset, const char *path, uint64_t access, int required) {
  struct landlock_path_beneath_attr attr = {0};
  attr.allowed_access = access;
  attr.parent_fd = open(path, O_PATH | O_CLOEXEC);
  if (attr.parent_fd < 0) {
    if (required) die(70, "cannot open allowed path");
    return 0;
  }
  struct stat st;
  if (fstat(attr.parent_fd, &st) == 0 && !S_ISDIR(st.st_mode)) {
    /* Rules on files may only carry file rights. */
    attr.allowed_access &= LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE | LANDLOCK_ACCESS_FS_READ_FILE;
  }
  int rc = ll_add_rule(ruleset, LANDLOCK_RULE_PATH_BENEATH, &attr, 0);
  close(attr.parent_fd);
  if (rc != 0 && required) die(70, "landlock_add_rule failed");
  return rc;
}

static void check_private_dir(const char *dir) {
  if (dir[0] != '/') die(77, "write directory must be absolute");
  struct stat st;
  if (lstat(dir, &st) != 0) die(77, "write directory does not exist");
  if (S_ISLNK(st.st_mode) || !S_ISDIR(st.st_mode)) die(77, "write directory is not a real directory");
  if (st.st_uid != getuid()) die(77, "write directory is not owned by the current user");
  if (st.st_mode & (S_IWGRP | S_IWOTH)) die(77, "write directory is group/world writable");
}

int main(int argc, char **argv) {
  const char *dirs[MAX_WRITE_DIRS];
  /* Debugger flags some test drivers (Playwright) prepend; forwarded to the child unchanged. */
  const char *fwd[2];
  int nfwd = 0, ndirs = 0, i = 1;
  for (; i < argc && nfwd < 2; i++) {
    if (strcmp(argv[i], "--inspect=0") == 0 || strcmp(argv[i], "--remote-debugging-port=0") == 0) fwd[nfwd++] = argv[i];
    else break;
  }
  for (; i < argc; i++) {
    if (strcmp(argv[i], "--") == 0) { i++; break; }
    if (strcmp(argv[i], "--write") == 0 && i + 1 < argc && ndirs < MAX_WRITE_DIRS) { dirs[ndirs++] = argv[++i]; continue; }
    die(64, "usage: cybertaiga-landlock --write <dir> [...] -- </abs/exe> [args...]");
  }
  if (ndirs == 0 || i >= argc || argv[i][0] != '/') die(64, "usage: cybertaiga-landlock --write <dir> [...] -- </abs/exe> [args...]");
  for (int d = 0; d < ndirs; d++) check_private_dir(dirs[d]);

  int abi = ll_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (abi < 1) die(78, errno == ENOSYS ? "landlock_unavailable (kernel without Landlock)" : "landlock_unavailable (disabled)");

  uint64_t handled = LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE |
                     LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |
                     LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_BLOCK |
                     LANDLOCK_ACCESS_FS_MAKE_SYM;
  if (abi >= 2) handled |= LANDLOCK_ACCESS_FS_REFER;
  if (abi >= 3) handled |= LANDLOCK_ACCESS_FS_TRUNCATE;

  /* Private temp dir inside the first write dir, created before restriction. Chromium puts its
   * singleton socket under TMPDIR (".../scoped_dirXXXXXX/SingletonSocket", ~45 bytes) and Unix
   * socket paths are limited to 108 bytes. If <dir>/tmp is too long for that, use a private
   * per-user runtime dir instead ($XDG_RUNTIME_DIR/cybertaiga, else /tmp/cybertaiga-<uid>):
   * non-persistent, 0700, owned by the user, never a link; it becomes a second write rule. */
  char tmpdir[4096];
  int separate_tmp = 0;
  if (snprintf(tmpdir, sizeof tmpdir, "%s/tmp", dirs[0]) >= (int)sizeof tmpdir) die(77, "path too long");
  if (strlen(tmpdir) > 60) {
    const char *rt = getenv("XDG_RUNTIME_DIR");
    struct stat rst;
    if (rt && rt[0] == '/' && strlen(rt) < 40 && lstat(rt, &rst) == 0 && S_ISDIR(rst.st_mode) && rst.st_uid == getuid() &&
        !(rst.st_mode & (S_IRWXG | S_IRWXO)))
      snprintf(tmpdir, sizeof tmpdir, "%s/cybertaiga", rt);
    else
      snprintf(tmpdir, sizeof tmpdir, "/tmp/cybertaiga-%u", (unsigned)getuid());
    separate_tmp = 1;
  }
  if (mkdir(tmpdir, 0700) != 0 && errno != EEXIST) die(70, "cannot create private tmp");
  check_private_dir(tmpdir);
  {
    struct stat tst;
    if (lstat(tmpdir, &tst) != 0 || (tst.st_mode & (S_IRWXG | S_IRWXO))) die(77, "private tmp is accessible to others");
  }

  struct landlock_ruleset_attr attr = {.handled_access_fs = handled};
  int ruleset = ll_create_ruleset(&attr, sizeof attr, 0);
  if (ruleset < 0) die(70, "landlock_create_ruleset failed");

  for (int d = 0; d < ndirs; d++) allow(ruleset, dirs[d], handled, 1);
  if (separate_tmp) allow(ruleset, tmpdir, handled, 1);
  /* Minimal non-persistent device/runtime paths needed by Electron/Chromium: */
  uint64_t file_write = LANDLOCK_ACCESS_FS_WRITE_FILE | (abi >= 3 ? LANDLOCK_ACCESS_FS_TRUNCATE : 0);
  allow(ruleset, "/dev/null", file_write, 0);
  allow(ruleset, "/dev/tty", file_write, 0);
  allow(ruleset, "/dev/pts", file_write, 0);
  /* POSIX shared memory (tmpfs, not persistent): Chromium IPC. */
  allow(ruleset, "/dev/shm", handled, 0);
  /* procfs writes for Chromium's namespace sandbox (uid_map, setgroups, oom_score_adj). */
  allow(ruleset, "/proc", LANDLOCK_ACCESS_FS_WRITE_FILE, 0);

  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) die(70, "no_new_privs failed");
  if (ll_restrict_self(ruleset, 0) != 0) die(70, "landlock_restrict_self failed");
  close(ruleset);

  char abistr[16];
  snprintf(abistr, sizeof abistr, "%d", abi);
  setenv("CYBERTAIGA_LANDLOCK_ABI", abistr, 1);
  setenv("TMPDIR", tmpdir, 1);
  /* child argv = exe, forwarded debugger flags, remaining args */
  char **cargv = calloc((size_t)(argc - i) + (size_t)nfwd + 1, sizeof(char *));
  if (!cargv) die(70, "out of memory");
  int c = 0;
  cargv[c++] = argv[i];
  for (int f = 0; f < nfwd; f++) cargv[c++] = (char *)fwd[f];
  for (int a = i + 1; a < argc; a++) cargv[c++] = argv[a];
  cargv[c] = NULL;
  execv(argv[i], cargv);
  die(70, "exec failed");
  return 70;
}
