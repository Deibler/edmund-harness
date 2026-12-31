/*
 * Writes down which files of the repository a process opens, looks for or
 * lists, and which programs it starts. Loaded into `bun test` and into what
 * the tests start, with DYLD_INSERT_LIBRARIES (scripts/test-cache/run.ts).
 *
 * One log for each process, a line for each thing, written at once, so that a
 * process that is killed has still said what it read:
 *
 *   T <test file>   from here on, what follows is this test file's
 *   N               it is done, and what follows is for the one after it
 *   P <test file>   a process that a test started, and that can be seen into
 *   r|a|w|d <path>  opened, looked for and not there, opened to write, a folder
 *   L <path>        listed by the program itself (tests/_reads.ts says so)
 *   X <pid> <cwd> <program> <arguments> [<text>]   started. Seen into only if it
 *                   has a P; for one that is not, the text of its script too,
 *                   and of each script it is handed, with 0x1c and its name
 *                   before. 0x1f between the parts, 0x1e before the text, 0x1d at
 *                   the end of a line that does not say all there is to say.
 */
#include <copyfile.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <os/lock.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/clonefile.h>
#include <sys/stat.h>
#include <unistd.h>

#pragma clang diagnostic ignored "-Wdeprecated-declarations"

extern int open_nc(const char *, int, ...) __asm("_open$NOCANCEL");
extern int openat_nc(int, const char *, int, ...) __asm("_openat$NOCANCEL");
/* How the system's SQLite opens a database. */
extern int guarded_open_np(const char *, const uint64_t *, unsigned, int, ...);
extern int guarded_open_dprotected_np(const char *, const uint64_t *, unsigned, int, int, int, ...);
extern char *realpath_x(const char *, char *) __asm("_realpath$DARWIN_EXTSN");

#define SAID "/EDMUND-READS/"
#define SEEN (1 << 16)
#define TEXT 32768

static char root[PATH_MAX], logs[PATH_MAX], test[PATH_MAX];
/* DYLD_INSERT_LIBRARIES=<this library>, as it is handed on. */
static char self[PATH_MAX + 32];
static size_t root_len;
static int out = -1;
static uint64_t seen[SEEN];
static os_unfair_lock lock = OS_UNFAIR_LOCK_INIT;
static __thread char chdir_to[PATH_MAX];
/* What this library asks the system itself is not the program's doing. */
static __thread int busy;

static void put(const char *line, size_t n) {
  if (out < 0) {
    char at[PATH_MAX];
    snprintf(at, sizeof at, "%s/%d", logs, getpid());
    int fd = open_nc(at, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
    /* Out of the way of a test that counts or names its descriptors. */
    out = fcntl(fd, F_DUPFD_CLOEXEC, 900);
    if (out < 0) out = fd;
    else close(fd);
  }
  while (n > 0) {
    ssize_t w = write(out, line, n);
    if (w <= 0) return;
    line += w;
    n -= (size_t)w;
  }
}

/* Once for each test file: a path is asked for thousands of times. */
static int is_new(char kind, const char *path) {
  uint64_t h = 1469598103934665603ull ^ (uint64_t)kind;
  for (const char *c = path; *c; c++) h = (h ^ (uint64_t)*c) * 1099511628211ull;
  if (h == 0) h = 1;
  for (uint64_t i = h % SEEN, n = 0; n < 64; i = (i + 1) % SEEN, n++) {
    if (seen[i] == h) return 0;
    if (seen[i] == 0) {
      seen[i] = h;
      return 1;
    }
  }
  return 1;
}

static void say(char kind, const char *path) {
  char line[PATH_MAX + 4];
  int n = snprintf(line, sizeof line, "%c %s\n", kind, path);
  if (n <= 0 || (size_t)n >= sizeof line) return;
  os_unfair_lock_lock(&lock);
  if (is_new(kind, path)) put(line, (size_t)n);
  os_unfair_lock_unlock(&lock);
}

static int inside(const char *path) {
  return strncmp(path, root, root_len) == 0 && (path[root_len] == '/' || path[root_len] == 0);
}

static void note(char kind, int dir, const char *path) {
  if (!root_len || !path || busy) return;
  int was = errno;
  busy = 1;
  char full[PATH_MAX * 2], real[PATH_MAX];
  if (path[0] == '/') {
    snprintf(full, sizeof full, "%s", path);
  } else {
    char base[PATH_MAX];
    if (dir == AT_FDCWD ? getcwd(base, sizeof base) == NULL : fcntl(dir, F_GETPATH, base) < 0) {
      busy = 0;
      errno = was;
      return;
    }
    snprintf(full, sizeof full, "%s/%s", base, path);
  }
  if (inside(full)) say(kind, full);
  /* Through a link, or by another name of the same folder. */
  else if (kind != 'a' && realpath_x(full, real) && inside(real)) say(kind, real);
  busy = 0;
  errno = was;
}

static void told(const char *what) {
  if (strncmp(what, "test/", 5) == 0) {
    os_unfair_lock_lock(&lock);
    memset(seen, 0, sizeof seen);
    snprintf(test, sizeof test, "%s", what + 5);
    char line[PATH_MAX + 4];
    put(line, (size_t)snprintf(line, sizeof line, "T %s\n", test));
    os_unfair_lock_unlock(&lock);
  } else if (strncmp(what, "next/", 5) == 0) {
    os_unfair_lock_lock(&lock);
    memset(seen, 0, sizeof seen);
    put("N\n", 2);
    os_unfair_lock_unlock(&lock);
  } else if (strncmp(what, "list/", 5) == 0) {
    note('L', AT_FDCWD, what + 5);
  }
}

static void opened(int fd, int dir, const char *path, int flags) {
  if (!root_len || busy) return;
  if (fd < 0) {
    if (errno == ENOENT || errno == ENOTDIR) note('a', dir, path);
    return;
  }
  char at[PATH_MAX];
  int was = errno;
  char kind = (flags & O_ACCMODE) != O_RDONLY ? 'w' : 'r';
  struct stat s;
  if (kind == 'r' && fstat(fd, &s) == 0 && S_ISDIR(s.st_mode)) kind = 'd';
  /* The name the system has for it: links followed, and its own spelling. */
  if (fcntl(fd, F_GETPATH, at) == 0 && inside(at)) say(kind, at);
  errno = was;
}

static void looked(int answer, int dir, const char *path) {
  if (answer != 0 && errno != ENOENT && errno != ENOTDIR) return;
  note(answer == 0 ? 'r' : 'a', dir, path);
}

/* ---- what is stood in front of ---- */

#define MODE(flags) \
  int mode = 0; \
  if ((flags) & O_CREAT) { \
    va_list rest; \
    va_start(rest, flags); \
    mode = va_arg(rest, int); \
    va_end(rest); \
  }

static int my_open(const char *p, int f, ...) {
  MODE(f) int fd = open(p, f, mode);
  opened(fd, AT_FDCWD, p, f);
  return fd;
}
static int my_open_nc(const char *p, int f, ...) {
  MODE(f) int fd = open_nc(p, f, mode);
  opened(fd, AT_FDCWD, p, f);
  return fd;
}
static int my_openat(int d, const char *p, int f, ...) {
  MODE(f) int fd = openat(d, p, f, mode);
  opened(fd, d, p, f);
  return fd;
}
static int my_openat_nc(int d, const char *p, int f, ...) {
  MODE(f) int fd = openat_nc(d, p, f, mode);
  opened(fd, d, p, f);
  return fd;
}
static int my_guarded(const char *p, const uint64_t *g, unsigned how, int f, ...) {
  MODE(f) int fd = guarded_open_np(p, g, how, f, mode);
  opened(fd, AT_FDCWD, p, f);
  return fd;
}
static int my_guarded_dp(const char *p, const uint64_t *g, unsigned how, int f, int c, int d, ...) {
  int mode = 0;
  if (f & O_CREAT) {
    va_list rest;
    va_start(rest, d);
    mode = va_arg(rest, int);
    va_end(rest);
  }
  int fd = guarded_open_dprotected_np(p, g, how, f, c, d, mode);
  opened(fd, AT_FDCWD, p, f);
  return fd;
}
static int my_stat(const char *p, struct stat *s) {
  int r = stat(p, s);
  looked(r, AT_FDCWD, p);
  return r;
}
static int my_lstat(const char *p, struct stat *s) {
  int r = lstat(p, s);
  looked(r, AT_FDCWD, p);
  return r;
}
static int my_fstatat(int d, const char *p, struct stat *s, int f) {
  int r = fstatat(d, p, s, f);
  looked(r, d, p);
  return r;
}
static int my_access(const char *p, int m) {
  if (p && strncmp(p, SAID, sizeof SAID - 1) == 0) {
    told(p + sizeof SAID - 1);
    errno = ENOENT;
    return -1;
  }
  int r = access(p, m);
  looked(r, AT_FDCWD, p);
  return r;
}
static int my_faccessat(int d, const char *p, int m, int f) {
  int r = faccessat(d, p, m, f);
  looked(r, d, p);
  return r;
}
static ssize_t my_readlink(const char *p, char *b, size_t n) {
  ssize_t r = readlink(p, b, n);
  looked(r < 0 ? -1 : 0, AT_FDCWD, p);
  return r;
}
static char *my_realpath(const char *p, char *b) {
  char *r = realpath_x(p, b);
  looked(r ? 0 : -1, AT_FDCWD, p);
  return r;
}
static int my_clonefile(const char *a, const char *b, uint32_t f) {
  note('r', AT_FDCWD, a);
  return clonefile(a, b, f);
}
static int my_clonefileat(int d, const char *a, int e, const char *b, uint32_t f) {
  note('r', d, a);
  return clonefileat(d, a, e, b, f);
}
static int my_copyfile(const char *a, const char *b, copyfile_state_t s, copyfile_flags_t f) {
  note('r', AT_FDCWD, a);
  return copyfile(a, b, s, f);
}

/* ---- what is started ---- */

static int my_addchdir(posix_spawn_file_actions_t *a, const char *p) {
  snprintf(chdir_to, sizeof chdir_to, "%s", p);
  return posix_spawn_file_actions_addchdir_np(a, p);
}

/* Apple's own programs do not take the library, and what they start does not
 * either: they are started as they would be, and cannot be seen into. */
static int apples(const char *path) {
  static const char *theirs[] = {"/bin/", "/sbin/", "/usr/bin/", "/usr/sbin/", "/usr/libexec/", "/System/"};
  for (size_t i = 0; i < sizeof theirs / sizeof *theirs; i++)
    if (strncmp(path, theirs[i], strlen(theirs[i])) == 0) return 1;
  return 0;
}

/* Where a program is that was named without a path. */
static int found(const char *name, char *const env[], char *at, size_t size) {
  if (strchr(name, '/')) return snprintf(at, size, "%s", name) > 0;
  const char *path = NULL;
  for (size_t i = 0; env && env[i]; i++)
    if (strncmp(env[i], "PATH=", 5) == 0) path = env[i] + 5;
  if (!path) path = getenv("PATH");
  while (path && *path) {
    size_t n = strcspn(path, ":");
    snprintf(at, size, "%.*s/%s", (int)n, path, name);
    if (access(at, X_OK) == 0) return 1;
    path += n + (path[n] == ':');
  }
  return 0;
}

/* A script is run by what its first line names. One that says
 * "#!/usr/bin/env bun" is started as env would start it, and can be seen into. */
typedef struct {
  char program[PATH_MAX];
  char name[256];
  char **argv; /* its own, or NULL for the one given */
  int blind;
  char text[TEXT]; /* of a script that cannot be seen into */
} Start;

/* A shell does what the files it is given say. */
static void scripts_in(Start *s, char *const argv[]) {
  const char *name = strrchr(s->program, '/');
  name = name ? name + 1 : s->program;
  size_t n = strlen(s->text), len = strlen(name);
  int shell = strncmp(s->text, "#!", 2) == 0 || (len > 1 && strcmp(name + len - 2, "sh") == 0);
  char path[PATH_MAX * 2], start[512];
  for (int i = 1; argv && argv[i]; i++) {
    if (argv[i][0] == '-') continue;
    if (argv[i][0] != '/' && chdir_to[0]) snprintf(path, sizeof path, "%s/%s", chdir_to, argv[i]);
    else snprintf(path, sizeof path, "%s", argv[i]);
    struct stat st;
    if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) continue;
    int fd = open_nc(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) continue;
    ssize_t got = pread(fd, start, sizeof start, 0);
    int script = got > 1 && (strncmp(start, "#!", 2) == 0 || (shell && !memchr(start, 0, (size_t)got)));
    if (script) {
      n += (size_t)snprintf(s->text + n, sizeof s->text - n, "\x1c%s\n", argv[i]);
      if (n + (size_t)st.st_size + 1 < sizeof s->text) {
        got = pread(fd, s->text + n, (size_t)st.st_size, 0);
        n += got > 0 ? (size_t)got : 0;
        s->text[n] = 0;
      } else {
        n = strlen(s->text);
        s->text[n < sizeof s->text - 1 ? n : n - 1] = 0x1d;
        s->text[n < sizeof s->text - 1 ? n + 1 : n] = 0;
        close(fd);
        return;
      }
    }
    close(fd);
  }
}

static Start how(const char *p, char *const argv[], char *const env[]) {
  Start s = {.argv = NULL, .blind = 0, .text = {0}};
  char line[512] = {0};
  if (!found(p, env, s.program, sizeof s.program)) {
    snprintf(s.program, sizeof s.program, "%s", p);
    return s;
  }
  char full[PATH_MAX * 2];
  if (s.program[0] != '/' && chdir_to[0]) snprintf(full, sizeof full, "%s/%s", chdir_to, s.program);
  else snprintf(full, sizeof full, "%s", s.program);
  int fd = open_nc(full, O_RDONLY | O_CLOEXEC);
  if (fd >= 0) {
    ssize_t n = read(fd, s.text, sizeof s.text - 1);
    close(fd);
    s.text[n < 0 ? 0 : n] = 0;
    if (n == sizeof s.text - 1) s.text[n - 1] = 0x1d;
  }
  if (strncmp(s.text, "#!", 2) != 0) {
    s.text[0] = 0;
    s.blind = apples(s.program);
    if (s.blind) scripts_in(&s, argv);
    return s;
  }
  memcpy(line, s.text, sizeof line - 1);
  line[strcspn(line, "\n")] = 0;
  char *by = line + 2 + strspn(line + 2, " "), *rest = by + strcspn(by, " ");
  if (*rest) *rest++ = 0;
  if (strcmp(by, "/usr/bin/env") == 0 && *rest && !strpbrk(rest, " =") &&
      found(rest, env, full, sizeof full) && !apples(full)) {
    size_t n = 0;
    while (argv[n]) n++;
    s.argv = calloc(n + 2, sizeof(char *));
    snprintf(s.name, sizeof s.name, "%s", rest);
    s.argv[1] = strdup(s.program);
    for (size_t i = 1; i < n; i++) s.argv[i + 1] = argv[i];
    snprintf(s.program, sizeof s.program, "%s", full);
    return s;
  }
  s.blind = apples(by);
  if (s.blind) scripts_in(&s, argv);
  return s;
}

/* The environment it was given, with what makes it say what it reads. A test
 * that starts a program with an environment of its own would lose it. */
static char **with_reads(char *const env[], int blind) {
  static const char *mine[] = {"DYLD_INSERT_LIBRARIES=", "EDMUND_READS=", "EDMUND_READS_ROOT=",
                               "EDMUND_READS_TEST="};
  size_t n = 0;
  while (env && env[n]) n++;
  char **next = calloc(n + 5, sizeof(char *));
  size_t k = 0;
  for (size_t i = 0; i < n; i++) {
    int skip = 0;
    for (int m = 0; m < 4; m++) {
      if (strncmp(env[i], mine[m], strlen(mine[m])) != 0) continue;
      skip = 1;
    }
    if (!skip) next[k++] = env[i];
  }
  if (!blind) next[k++] = self;
  asprintf(&next[k++], "%s%s", mine[1], logs);
  asprintf(&next[k++], "%s%s", mine[2], root);
  asprintf(&next[k++], "%s%s", mine[3], test);
  return next;
}
/* It loads a library of its own: left as it is, and so not seen into. */
static int loads_own(char *const env[]) {
  static const char name[] = "DYLD_INSERT_LIBRARIES=";
  for (size_t i = 0; env && env[i]; i++)
    if (strncmp(env[i], name, sizeof name - 1) == 0) return strcmp(env[i], self) != 0;
  return 0;
}
static void let_go(char **env) {
  size_t n = 0;
  while (env[n]) n++;
  for (size_t i = 0; i < n; i++)
    if (strncmp(env[i], "EDMUND_READS", 12) == 0) free(env[i]);
  free(env);
}

static void started(int pid, const char *program, char *const argv[], const char *text) {
  static char line[4 * TEXT];
  const size_t most = sizeof line - 3;
  char cwd[PATH_MAX];
  if (chdir_to[0]) snprintf(cwd, sizeof cwd, "%s", chdir_to);
  else if (!getcwd(cwd, sizeof cwd)) cwd[0] = 0;
  chdir_to[0] = 0;
  os_unfair_lock_lock(&lock);
  size_t n = (size_t)snprintf(line, most, "X %d\x1f%s\x1f%s", pid, cwd, program);
  for (int i = 1; argv && argv[i] && n < most; i++)
    n += (size_t)snprintf(line + n, most - n, "\x1f%s", argv[i]);
  if (*text && n < most) n += (size_t)snprintf(line + n, most - n, "\x1e%s", text);
  if (n >= most) {
    n = most - 1;
    line[n++] = 0x1d;
  }
  for (size_t i = 0; i < n; i++)
    if (line[i] == '\n') line[i] = ' ';
  line[n++] = '\n';
  put(line, n);
  os_unfair_lock_unlock(&lock);
}

typedef int (*Spawn)(pid_t *, const char *, const posix_spawn_file_actions_t *,
                     const posix_spawnattr_t *, char *const[], char *const[]);
static int spawned(Spawn spawn, pid_t *pid, const char *p, const posix_spawn_file_actions_t *a,
                   const posix_spawnattr_t *t, char *const argv[], char *const env[]) {
  if (!root_len || busy) return spawn(pid, p, a, t, argv, env);
  busy = 1;
  Start s = how(p, argv, env);
  if (s.argv) s.argv[0] = s.name;
  int own = loads_own(env);
  char **next = own ? NULL : with_reads(env, s.blind);
  pid_t got = 0;
  int r = spawn(&got, s.argv ? s.program : p, a, t, s.argv ? s.argv : argv, own ? env : next);
  busy = 0;
  if (r == 0) started(got, p, argv, own ? "\x1d" : s.blind ? s.text : "");
  chdir_to[0] = 0;
  if (next) let_go(next);
  if (s.argv) free(s.argv[1]);
  free(s.argv);
  if (pid) *pid = got;
  return r;
}
static int my_spawn(pid_t *pid, const char *p, const posix_spawn_file_actions_t *a,
                    const posix_spawnattr_t *t, char *const argv[], char *const env[]) {
  return spawned(posix_spawn, pid, p, a, t, argv, env);
}
static int my_spawnp(pid_t *pid, const char *p, const posix_spawn_file_actions_t *a,
                     const posix_spawnattr_t *t, char *const argv[], char *const env[]) {
  return spawned(posix_spawnp, pid, p, a, t, argv, env);
}
static int my_execve(const char *p, char *const argv[], char *const env[]) {
  if (!root_len) return execve(p, argv, env);
  Start s = how(p, argv, env);
  if (s.argv) s.argv[0] = s.name;
  int own = loads_own(env);
  started(getpid(), p, argv, own ? "\x1d" : s.blind ? s.text : "");
  return execve(s.argv ? s.program : p, s.argv ? s.argv : argv,
                own ? env : with_reads(env, s.blind));
}

__attribute__((constructor)) static void begin(void) {
  const char *l = getenv("EDMUND_READS"), *r = getenv("EDMUND_READS_ROOT"),
             *t = getenv("EDMUND_READS_TEST"), *d = getenv("DYLD_INSERT_LIBRARIES");
  if (!l || !r || !d) return;
  snprintf(logs, sizeof logs, "%s", l);
  snprintf(self, sizeof self, "DYLD_INSERT_LIBRARIES=%s", d);
  if (!realpath_x(r, root)) return;
  if (t && *t) {
    snprintf(test, sizeof test, "%s", t);
    char line[PATH_MAX + 4];
    put(line, (size_t)snprintf(line, sizeof line, "P %s\n", test));
  }
  root_len = strlen(root);
}

#define INSTEAD(mine, theirs) \
  __attribute__((used, section("__DATA,__interpose"))) static struct { \
    const void *a, *b; \
  } instead_##mine = {(const void *)mine, (const void *)theirs};
INSTEAD(my_open, open)
INSTEAD(my_open_nc, open_nc)
INSTEAD(my_openat, openat)
INSTEAD(my_openat_nc, openat_nc)
INSTEAD(my_guarded, guarded_open_np)
INSTEAD(my_guarded_dp, guarded_open_dprotected_np)
INSTEAD(my_stat, stat)
INSTEAD(my_lstat, lstat)
INSTEAD(my_fstatat, fstatat)
INSTEAD(my_access, access)
INSTEAD(my_faccessat, faccessat)
INSTEAD(my_readlink, readlink)
INSTEAD(my_realpath, realpath_x)
INSTEAD(my_clonefile, clonefile)
INSTEAD(my_clonefileat, clonefileat)
INSTEAD(my_copyfile, copyfile)
INSTEAD(my_addchdir, posix_spawn_file_actions_addchdir_np)
INSTEAD(my_spawn, posix_spawn)
INSTEAD(my_spawnp, posix_spawnp)
INSTEAD(my_execve, execve)
