/* snowy-hook: the hook client. `snowy-hook <claude|codex> <NativeEvent>` reads the hook JSON on
 * stdin and POSTs it over the daemon's unix socket; for sync events it prints the daemon's reply.
 * Fail-open: any problem means exit 0 with no output. If the socket is missing it starts the daemon
 * (Claude SessionStart/UserPromptSubmit, every Codex event) and retries once. A pid file with no
 * live process is a crash: a one-line notice for the agent plus a notification.
 * Build: cc -O2 -o snowy-hook snowy-hook.c [-DSNOWY_BIN_DEFAULT='"…"' -DSNOWY_NODE_DEFAULT='"…"'] */
#define _GNU_SOURCE /* strcasestr on glibc */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define VERSION "1"
#ifndef SNOWY_BIN_DEFAULT
#define SNOWY_BIN_DEFAULT ""
#endif
#ifndef SNOWY_NODE_DEFAULT
#define SNOWY_NODE_DEFAULT ""
#endif
#define MAX_IN (8 << 20)
#define MAX_OUT (1 << 20)

static char rt[900], sock[1000], pidf[1000], notice[300];

static int sane(const char *s, size_t max) { /* header-safe value */
  if (!s || !*s || strlen(s) > max) return 0;
  for (; *s; s++) if ((unsigned char)*s < 0x20 || *s == 0x7f) return 0;
  return 1;
}

static int connect_sock(void) {
  struct sockaddr_un a;
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  memset(&a, 0, sizeof a);
  a.sun_family = AF_UNIX;
  if (strlen(sock) >= sizeof a.sun_path) { close(fd); return -1; }
  strcpy(a.sun_path, sock);
  if (connect(fd, (struct sockaddr *)&a, sizeof a) < 0) { close(fd); return -1; }
  struct timeval tv = {5, 0}; /* sync replies take at most ~2 s */
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
#ifdef SO_NOSIGPIPE
  int one = 1;
  setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
  return fd;
}

static int write_all(int fd, const char *p, size_t n) {
  while (n) { ssize_t w = write(fd, p, n); if (w <= 0) { if (w < 0 && errno == EINTR) continue; return -1; } p += w; n -= (size_t)w; }
  return 0;
}

static void hdr(char *h, size_t cap, const char *name, const char *env) {
  const char *v = getenv(env);
  if (sane(v, 200)) snprintf(h + strlen(h), cap - strlen(h), "%s: %s\r\n", name, v);
}

/* POST the event; on success prints the reply and returns the exit code; -1 = not delivered. */
static int deliver(const char *agent, const char *event, const char *in, size_t n, long long t0) {
  int fd = connect_sock();
  if (fd < 0) return -1;
  char h[4096], cwd[1024];
  snprintf(h, sizeof h, "POST /v1/hook/%s/%s HTTP/1.1\r\nHost: snowy\r\nX-Snowy: 1\r\nX-Snowy-Client: c" VERSION "\r\nX-Snowy-T0: %lld\r\n", agent, event, t0);
  if (getcwd(cwd, sizeof cwd) && sane(cwd, 1000)) snprintf(h + strlen(h), sizeof h - strlen(h), "X-Snowy-Cwd: %s\r\n", cwd);
  hdr(h, sizeof h, "X-Snowy-Herdr-Pane", "HERDR_PANE_ID");
  hdr(h, sizeof h, "X-Snowy-Tmux-Pane", "TMUX_PANE");
  hdr(h, sizeof h, "X-Snowy-Iterm", "ITERM_SESSION_ID");
  for (int i = 0; i < 3; i++) { char *t = ttyname(i); if (t && sane(t, 200)) { snprintf(h + strlen(h), sizeof h - strlen(h), "X-Snowy-Tty: %s\r\n", t); break; } }
  if (*notice) snprintf(h + strlen(h), sizeof h - strlen(h), "X-Snowy-Notice: %s\r\n", notice);
  snprintf(h + strlen(h), sizeof h - strlen(h), "Content-Type: application/json\r\nContent-Length: %zu\r\nConnection: close\r\n\r\n", n);
  if (write_all(fd, h, strlen(h)) || write_all(fd, in, n)) { close(fd); return -1; }
  static char out[MAX_OUT + 1];
  size_t got = 0;
  for (;;) { ssize_t r = read(fd, out + got, MAX_OUT - got); if (r < 0 && errno == EINTR) continue; if (r <= 0) break; got += (size_t)r; if (got == MAX_OUT) break; }
  close(fd);
  out[got] = 0;
  int status = 0;
  if (sscanf(out, "HTTP/1.%*d %d", &status) != 1) return 0; /* delivered, unreadable reply: fail open */
  char *body = strstr(out, "\r\n\r\n");
  if (status != 200 || !body) return 0;
  *body = 0; body += 4;
  int code = 0;
  char *x = strcasestr(out, "\r\nX-Snowy-Exit:");
  if (x) code = atoi(x + 15);
  char *cl = strcasestr(out, "\r\nContent-Length:");
  size_t len = strlen(body);
  if (cl) { size_t c = (size_t)strtoul(cl + 17, NULL, 10); if (c < len) len = c; }
  FILE *f = code == 2 ? stderr : stdout;
  fwrite(body, 1, len, f);
  fflush(f);
  return code == 2 ? 2 : 0;
}

static void spawn_detached(char *const argv[], const char *node) { /* new session: survives the hook's process group */
  pid_t p = fork();
  if (p != 0) return;
  setsid();
  int dn = open("/dev/null", O_RDWR);
  if (dn >= 0) { dup2(dn, 0); dup2(dn, 1); dup2(dn, 2); if (dn > 2) close(dn); }
  if (node && *node && !getenv("SNOWY_NODE") && access(node, X_OK) == 0) setenv("SNOWY_NODE", node, 1);
  execv(argv[0], argv);
  _exit(127);
}

static void notify(const char *msg) {
  const char *cmd = getenv("SNOWY_NOTIFY_CMD"), *sh = getenv("SNOWY_HOME"), *home = getenv("HOME");
  if (cmd && *cmd) { char *a[] = {(char *)cmd, "snowy", (char *)msg, NULL}; spawn_detached(a, NULL); return; }
  if (sh && *sh && (!home || strcmp(sh, home) != 0)) return; /* trial home: never the real notifier */
  const char *osa = getenv("SNOWY_OSASCRIPT");
  char script[600];
  snprintf(script, sizeof script, "display notification \"%s\" with title \"snowy\"", msg);
  char *a[] = {(char *)(osa && *osa ? osa : "/usr/bin/osascript"), "-e", script, NULL};
  spawn_detached(a, NULL);
}

static int start_daemon(void) {
  char bin[1100];
  const char *b = getenv("SNOWY_BIN"), *home = getenv("SNOWY_HOME");
  if (!home || !*home) home = getenv("HOME");
  if (b && *b) snprintf(bin, sizeof bin, "%s", b);
  else if (*SNOWY_BIN_DEFAULT) snprintf(bin, sizeof bin, "%s", SNOWY_BIN_DEFAULT);
  else if (home) snprintf(bin, sizeof bin, "%s/.local/bin/snowy", home);
  else return -1;
  if (access(bin, X_OK) != 0) return -1;
  char *a[] = {bin, "daemon", "run", NULL};
  spawn_detached(a, SNOWY_NODE_DEFAULT);
  return 0;
}

static int wait_sock(int ms) {
  for (int t = 0; t < ms; t += 10) { int fd = connect_sock(); if (fd >= 0) { close(fd); return 0; } usleep(10000); }
  return -1;
}

int main(int argc, char **argv) {
  struct timeval tv;
  gettimeofday(&tv, NULL);
  long long t0 = (long long)tv.tv_sec * 1000000LL + tv.tv_usec;
  signal(SIGPIPE, SIG_IGN);
  if (argc == 2 && !strcmp(argv[1], "--version")) { puts("snowy-hook " VERSION); return 0; }
  if (argc != 3 || (strcmp(argv[1], "claude") && strcmp(argv[1], "codex"))) return 0;
  for (const char *p = argv[2]; *p; p++) if (!((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9'))) return 0;
  const char *agent = argv[1], *event = argv[2];

  char *in = malloc(MAX_IN);
  size_t n = 0;
  if (!in) return 0;
  for (;;) { ssize_t r = read(0, in + n, MAX_IN - n); if (r < 0 && errno == EINTR) continue; if (r <= 0) break; n += (size_t)r; if (n == MAX_IN) return 0; }

  const char *e = getenv("SNOWY_RUNTIME_DIR"), *x = getenv("XDG_RUNTIME_DIR"), *tmp = getenv("TMPDIR");
  if (e && *e == '/') snprintf(rt, sizeof rt, "%s", e);
  else if (x && *x == '/') snprintf(rt, sizeof rt, "%s/snowy", x);
  else snprintf(rt, sizeof rt, "%s/snowy-%u", tmp && *tmp == '/' ? tmp : "/tmp", (unsigned)getuid());
  for (size_t l = strlen(rt); l > 1 && rt[l - 1] == '/'; l--) rt[l - 1] = 0;
  snprintf(sock, sizeof sock, "%s/snowy.sock", rt);
  snprintf(pidf, sizeof pidf, "%s/daemon.pid", rt);
  /* tmp may end in '/': collapse "//" so the path matches the daemon's */
  for (char *d; (d = strstr(sock, "//"));) memmove(d, d + 1, strlen(d));
  for (char *d; (d = strstr(pidf, "//"));) memmove(d, d + 1, strlen(d));

  int code = deliver(agent, event, in, n, t0);
  if (code >= 0) return code;

  int ensure = !strcmp(agent, "codex") || !strcmp(event, "SessionStart") || !strcmp(event, "UserPromptSubmit");
  int crashed = 0;
  struct stat st;
  FILE *pf = fopen(pidf, "r");
  if (pf) {
    long pid = 0;
    if (fscanf(pf, "%ld", &pid) == 1 && pid > 0 && kill((pid_t)pid, 0) == 0) { /* alive but not answering yet: give it a moment */
      fclose(pf);
      if (wait_sock(ensure ? 1500 : 200) == 0 && (code = deliver(agent, event, in, n, t0)) >= 0) return code;
      return 0;
    }
    fclose(pf);
    crashed = 1;
    char last[16] = "?";
    if (stat(pidf, &st) == 0) { struct tm tm; localtime_r(&st.st_mtime, &tm); strftime(last, sizeof last, "%H:%M", &tm); }
    char moved[1100];
    snprintf(moved, sizeof moved, "%s/daemon.crashed", rt);
    rename(pidf, moved); /* report each crash once */
    snprintf(notice, sizeof notice, "snowy: the event daemon stopped unexpectedly (last alive %s)", last);
  }
  if (!ensure) {
    if (crashed) { notify(notice); printf("{\"systemMessage\":\"%s; it restarts with your next prompt or `snowy daemon start`\"}\n", notice); }
    return 0;
  }
  int started = start_daemon() == 0 && wait_sock(2500) == 0;
  if (crashed) {
    size_t l = strlen(notice);
    snprintf(notice + l, sizeof notice - l, started ? "; restarted it" : "; restart failed, run `snowy daemon start`");
    notify(notice);
  }
  if (started && (code = deliver(agent, event, in, n, t0)) >= 0) return code;
  if (crashed && strcmp(event, "SessionEnd")) printf("{\"systemMessage\":\"%s\"}\n", notice);
  return 0;
}
