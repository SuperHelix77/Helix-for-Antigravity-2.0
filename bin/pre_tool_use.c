#include <ctype.h>
#include <errno.h>
#include <limits.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

#define MAX_STDIN_BYTES        (1024 * 1024)
#define MAX_FILE_READ          (512 * 1024)
#define MAX_WINDOW_BYTE_BUDGET 9200L
#define RG_DEFAULT_PATH        "/opt/homebrew/bin/rg"

static const char *COMPACT_RETURN_SUFFIX =
  "\n\n[HELIX COMPACT RETURN]: Report all requested facts, URLs, selectors, values, and verified status densely "
  "(bulleted, <=220 words unless structured code/tables are needed). Omit navigation narration and conversational filler.";

static const char *SWARM_HYGIENE_SUFFIX =
  "\n[HELIX SWARM HYGIENE]: Post concise factual updates (<180 words); avoid tight polling loops.";

static void emit_allow_plain(void) {
  fputs("{\"decision\":\"allow\"}\n", stdout);
  fflush(stdout);
}

static void json_escape_fputs(FILE *fp, const char *s) {
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    unsigned char c = *p;
    if (c == '"' || c == '\\') {
      fputc('\\', fp);
      fputc(c, fp);
    } else if (c == '\n') {
      fputs("\\n", fp);
    } else if (c == '\r') {
      fputs("\\r", fp);
    } else if (c == '\t') {
      fputs("\\t", fp);
    } else if (c < 0x20) {
      fprintf(fp, "\\u%04x", c);
    } else {
      fputc(c, fp);
    }
  }
}

static char *read_all_stdin(size_t *out_len) {
  struct pollfd pfd = { .fd = STDIN_FILENO, .events = POLLIN };
  int pr = poll(&pfd, 1, 500);
  if (pr <= 0) return NULL;

  size_t cap = 8192;
  size_t len = 0;
  char *buf = (char *)malloc(cap);
  if (!buf) return NULL;

  while (len < MAX_STDIN_BYTES - 1) {
    if (cap - len < 2048) {
      size_t ncap = cap * 2;
      if (ncap > MAX_STDIN_BYTES) ncap = MAX_STDIN_BYTES;
      if (ncap <= cap) break;
      char *nbuf = (char *)realloc(buf, ncap);
      if (!nbuf) break;
      buf = nbuf;
      cap = ncap;
    }
    ssize_t r = read(STDIN_FILENO, buf + len, cap - len - 1);
    if (r > 0) {
      len += (size_t)r;
    } else if (r == 0) {
      break;
    } else {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) break;
      break;
    }
  }
  buf[len] = '\0';
  if (out_len) *out_len = len;
  return buf;
}

static char *read_small_file(const char *path, size_t *out_len) {
  FILE *f = fopen(path, "rb");
  if (!f) return NULL;
  struct stat st;
  if (fstat(fileno(f), &st) != 0 || st.st_size < 0 || st.st_size > MAX_FILE_READ) {
    fclose(f);
    return NULL;
  }
  size_t sz = (size_t)st.st_size;
  char *buf = (char *)malloc(sz + 1);
  if (!buf) {
    fclose(f);
    return NULL;
  }
  size_t n = fread(buf, 1, sz, f);
  fclose(f);
  buf[n] = '\0';
  if (out_len) *out_len = n;
  return buf;
}

/* JSON-aware string scan ignoring strings and matching "key" : value */
static const char *find_json_key_value(const char *json, const char *key, const char *start_pos) {
  if (!json || !key) return NULL;
  size_t klen = strlen(key);
  const char *p = start_pos ? start_pos : json;
  int in_str = 0;
  int escaped = 0;

  while (*p) {
    if (in_str) {
      if (escaped) {
        escaped = 0;
        p++;
        continue;
      }
      if (*p == '\\') {
        escaped = 1;
        p++;
        continue;
      }
      if (*p == '"') {
        in_str = 0;
      }
      p++;
      continue;
    }

    if (*p == '"') {
      const char *str_start = p + 1;
      const char *q = str_start;
      int kesc = 0;
      while (*q) {
        if (kesc) { kesc = 0; q++; continue; }
        if (*q == '\\') { kesc = 1; q++; continue; }
        if (*q == '"') break;
        q++;
      }
      if (!*q) break;
      size_t slen = (size_t)(q - str_start);
      const char *after = q + 1;
      while (*after && isspace((unsigned char)*after)) after++;
      if (*after == ':' && slen == klen && strncmp(str_start, key, klen) == 0) {
        after++;
        while (*after && isspace((unsigned char)*after)) after++;
        return after;
      }
      p = q + 1;
      continue;
    }
    p++;
  }
  return NULL;
}

static int parse_json_string_at(const char *val, char *out, size_t out_sz) {
  if (!val || *val != '"' || !out || out_sz == 0) return 0;
  const char *p = val + 1;
  size_t w = 0;
  while (*p && *p != '"') {
    if (*p == '\\' && p[1]) {
      p++;
      char ch = *p;
      if (ch == 'n') ch = '\n';
      else if (ch == 'r') ch = '\r';
      else if (ch == 't') ch = '\t';
      else if (ch == '"' || ch == '\\' || ch == '/') {
        /* keep ch */
      } else if (ch == 'u' && isxdigit((unsigned char)p[1]) && isxdigit((unsigned char)p[2]) &&
                 isxdigit((unsigned char)p[3]) && isxdigit((unsigned char)p[4])) {
        unsigned int code = 0;
        sscanf(p + 1, "%4x", &code);
        p += 4;
        if (code < 0x80) ch = (char)code;
        else ch = '?';
      }
      if (w + 1 < out_sz) out[w++] = ch;
    } else {
      if (w + 1 < out_sz) out[w++] = *p;
    }
    p++;
  }
  out[w] = '\0';
  return (*p == '"') ? 1 : 0;
}

static int extract_json_string(const char *json, const char *key, char *out, size_t out_sz) {
  const char *pos = NULL;
  while ((pos = find_json_key_value(json, key, pos)) != NULL) {
    if (*pos == '"') {
      return parse_json_string_at(pos, out, out_sz);
    }
  }
  if (out && out_sz > 0) out[0] = '\0';
  return 0;
}

static int extract_json_int(const char *json, const char *key, long *out_val) {
  const char *pos = NULL;
  while ((pos = find_json_key_value(json, key, pos)) != NULL) {
    if (*pos == '-' || isdigit((unsigned char)*pos)) {
      char *endp = NULL;
      long v = strtol(pos, &endp, 10);
      if (endp != pos) {
        *out_val = v;
        return 1;
      }
    } else if (*pos == '"') {
      char tmp[64];
      if (parse_json_string_at(pos, tmp, sizeof(tmp)) && (tmp[0] == '-' || isdigit((unsigned char)tmp[0]))) {
        char *endp = NULL;
        long v = strtol(tmp, &endp, 10);
        if (endp != tmp) {
          *out_val = v;
          return 1;
        }
      }
    }
  }
  return 0;
}

static int extract_json_bool(const char *json, const char *key, int default_val) {
  const char *pos = find_json_key_value(json, key, NULL);
  if (!pos) return default_val;
  if (strncmp(pos, "true", 4) == 0) return 1;
  if (strncmp(pos, "false", 5) == 0) return 0;
  return default_val;
}

static int extract_first_workspace(const char *json, char *out, size_t out_sz) {
  const char *pos = find_json_key_value(json, "workspacePaths", NULL);
  if (pos && *pos == '[') {
    pos++;
    while (*pos && isspace((unsigned char)*pos)) pos++;
    if (*pos == '"') return parse_json_string_at(pos, out, out_sz);
  }
  if (out && out_sz > 0) out[0] = '\0';
  return 0;
}

static void make_safe_conv(const char *raw, char *out, size_t out_sz) {
  if (!raw || !*raw) raw = "default";
  size_t i = 0;
  for (; raw[i] && i + 1 < out_sz && i < 64; i++) {
    unsigned char c = (unsigned char)raw[i];
    out[i] = (isalnum(c) || c == '_' || c == '-') ? (char)c : '_';
  }
  out[i] = '\0';
}

static int ends_with_ci(const char *s, const char *suffix) {
  size_t sl = strlen(s), xl = strlen(suffix);
  if (sl < xl) return 0;
  const char *p = s + sl - xl;
  for (size_t i = 0; i < xl; i++) {
    if (tolower((unsigned char)p[i]) != tolower((unsigned char)suffix[i])) return 0;
  }
  return 1;
}

static int contains_ci(const char *haystack, const char *needle) {
  if (!haystack || !needle || !*needle) return 0;
  size_t nl = strlen(needle);
  for (const char *p = haystack; *p; p++) {
    if (strncasecmp(p, needle, nl) == 0) return 1;
  }
  return 0;
}

static int is_skill_md_path(const char *p) {
  if (!p) return 0;
  if (strcasecmp(p, "SKILL.md") == 0) return 1;
  return ends_with_ci(p, "/SKILL.md") || ends_with_ci(p, "\\SKILL.md");
}

static int is_markdown_ext(const char *p) {
  return ends_with_ci(p, ".md") || ends_with_ci(p, ".mdx");
}

static int is_binary_ext(const char *p) {
  static const char *exts[] = {
    ".wasm", ".sqlite", ".sqlite3", ".db", ".bin", ".exe", ".pyc", ".class",
    ".so", ".dylib", ".dll", ".png", ".jpg", ".jpeg", ".gif", ".ico",
    ".webp", ".pdf", ".zip", ".tar", ".gz"
  };
  for (size_t i = 0; i < sizeof(exts) / sizeof(exts[0]); i++) {
    if (ends_with_ci(p, exts[i])) return 1;
  }
  return 0;
}

static int is_bounded25_ext(const char *p) {
  static const char *suffixes[] = {
    "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "Cargo.lock",
    "poetry.lock", ".min.js", ".min.css", ".map", ".log", ".jsonl"
  };
  for (size_t i = 0; i < sizeof(suffixes) / sizeof(suffixes[0]); i++) {
    if (ends_with_ci(p, suffixes[i])) return 1;
  }
  return 0;
}

static void resolve_helix_dir(char *out, size_t out_sz) {
  const char *env = getenv("HELIX_HOME");
  if (env && *env) {
    char real[PATH_MAX];
    if (realpath(env, real)) {
      snprintf(out, out_sz, "%s", real);
    } else {
      snprintf(out, out_sz, "%s", env);
    }
    return;
  }
  const char *home = getenv("HOME");
  if (!home || !*home) home = ".";
  snprintf(out, out_sz, "%s/.helix", home);
}

static void resolve_plugin_root(const char *argv0, char *out, size_t out_sz) {
  char exe[PATH_MAX] = {0};
#ifdef __APPLE__
  uint32_t sz = sizeof(exe);
  if (_NSGetExecutablePath(exe, &sz) == 0) {
    char real[PATH_MAX];
    if (realpath(exe, real)) snprintf(exe, sizeof(exe), "%s", real);
  }
#endif
  if (!exe[0] && argv0) {
    char real[PATH_MAX];
    if (realpath(argv0, real)) snprintf(exe, sizeof(exe), "%s", real);
    else snprintf(exe, sizeof(exe), "%s", argv0);
  }
  char *slash = strrchr(exe, '/');
  if (slash) *slash = '\0';
  slash = strrchr(exe, '/');
  if (slash) *slash = '\0';
  snprintf(out, out_sz, "%s", exe[0] ? exe : ".");
}

static int has_shell_operators_or_redirs(const char *cmd, int include_redirs) {
  int in_s = 0, in_d = 0, esc = 0;
  for (const char *p = cmd; *p; p++) {
    char c = *p;
    if (esc) { esc = 0; continue; }
    if (c == '\\' && !in_s) { esc = 1; continue; }
    if (c == '\'' && !in_d) { in_s = !in_s; continue; }
    if (c == '"' && !in_s) { in_d = !in_d; continue; }
    if (!in_s && !in_d) {
      if (c == '|' || c == ';' || c == '\n' || c == '&') return 1;
      if (include_redirs && (c == '>' || c == '<' || c == '`' || (c == '$' && p[1] == '('))) {
        return 1;
      }
    }
  }
  return 0;
}

static int starts_with_ci(const char *s, const char *prefix) {
  while (*prefix) {
    if (tolower((unsigned char)*s) != tolower((unsigned char)*prefix)) return 0;
    s++;
    prefix++;
  }
  return 1;
}

static int is_boundary_char(char c) {
  return c == '\0' || isspace((unsigned char)c);
}

static int is_simple_no_output_cmd(const char *cmd) {
  static const char *simple[] = {
    "echo", "printf", "mkdir", "rm", "mv", "cp", "touch",
    "chmod", "chown", "ln", "cd", "pwd", "true", "false"
  };
  for (size_t i = 0; i < sizeof(simple) / sizeof(simple[0]); i++) {
    size_t l = strlen(simple[i]);
    if (starts_with_ci(cmd, simple[i]) && is_boundary_char(cmd[l])) return 1;
  }
  if (starts_with_ci(cmd, "git") && isspace((unsigned char)cmd[3])) {
    const char *p = cmd + 3;
    while (*p && isspace((unsigned char)*p)) p++;
    static const char *gsubs[] = {
      "add", "commit", "checkout", "switch", "push", "pull", "fetch", "tag", "stash"
    };
    for (size_t i = 0; i < sizeof(gsubs) / sizeof(gsubs[0]); i++) {
      size_t l = strlen(gsubs[i]);
      if (starts_with_ci(p, gsubs[i]) && is_boundary_char(p[l])) return 1;
    }
  }
  return 0;
}

static int is_helix_bypass_cmd(const char *cmd) {
  const char *p = cmd;
  if (starts_with_ci(p, "node") && isspace((unsigned char)p[4])) {
    p += 4;
    while (*p && isspace((unsigned char)*p)) p++;
    if (*p == '"' || *p == '\'') {
      char q = *p++;
      const char *start = p;
      while (*p && *p != q) p++;
      if (*p != q) return 0;
      if ((size_t)(p - start) < 9 || strncmp(p - 9, "helix.mjs", 9) != 0) return 0;
      p++;
    } else {
      const char *start = p;
      while (*p && !isspace((unsigned char)*p)) p++;
      if ((size_t)(p - start) < 9 || strncmp(p - 9, "helix.mjs", 9) != 0) return 0;
    }
  } else {
    const char *start = p;
    while (*p && !isspace((unsigned char)*p)) p++;
    const char *slash = p;
    while (slash > start && slash[-1] != '/') slash--;
    if ((size_t)(p - slash) != 5 || strncasecmp(slash, "helix", 5) != 0) return 0;
  }

  while (*p && isspace((unsigned char)*p)) p++;
  static const char *subs[] = { "raw", "recover", "stats", "status", "doctor", "skeleton" };
  for (size_t i = 0; i < sizeof(subs) / sizeof(subs[0]); i++) {
    size_t l = strlen(subs[i]);
    if (starts_with_ci(p, subs[i]) && is_boundary_char(p[l])) return 1;
  }
  return 0;
}

static int is_valid_token_char(unsigned char c) {
  return isalnum(c) || c == '_' || c == '.' || c == '/' || c == '-' || c == ':';
}

static int is_valid_path_char(unsigned char c) {
  return isalnum(c) || c == '_' || c == '.' || c == '/' || c == '-';
}

static int all_simple_args(const char *p, int allow_dash_flags, int allow_at_eq) {
  while (*p) {
    while (*p && isspace((unsigned char)*p)) p++;
    if (!*p) break;
    if (!allow_dash_flags && *p == '-') return 0;
    while (*p && !isspace((unsigned char)*p)) {
      unsigned char c = (unsigned char)*p;
      int ok = is_valid_token_char(c) || (allow_at_eq && (c == '@' || c == '='));
      if (!ok) return 0;
      p++;
    }
  }
  return 1;
}

static void tighten_command_flags(const char *cmd, char *out, size_t out_sz) {
  if (has_shell_operators_or_redirs(cmd, 1)) {
    snprintf(out, out_sz, "%s", cmd);
    return;
  }

  /* Rule A: grep -(rn|nr|r|R) <pattern> <path> -> /opt/homebrew/bin/rg */
  if (access(RG_DEFAULT_PATH, X_OK) == 0 && strncmp(cmd, "grep", 4) == 0 && isspace((unsigned char)cmd[4])) {
    const char *p = cmd + 4;
    while (*p && isspace((unsigned char)*p)) p++;
    if (strncmp(p, "-rn", 3) == 0 || strncmp(p, "-nr", 3) == 0 || strncmp(p, "-r", 2) == 0 || strncmp(p, "-R", 2) == 0) {
      int flen = (p[2] == 'n' || p[2] == 'r') ? 3 : 2;
      if (isspace((unsigned char)p[flen])) {
        p += flen;
        while (*p && isspace((unsigned char)*p)) p++;
        const char *pat_start = p;
        if (*p == '"' || *p == '\'') {
          char q = *p++;
          while (*p && *p != q && *p != '\n') p++;
          if (*p == q) p++;
          else pat_start = NULL;
        } else {
          while (*p && is_valid_token_char((unsigned char)*p)) p++;
        }
        if (pat_start && p > pat_start && isspace((unsigned char)*p)) {
          size_t pat_len = (size_t)(p - pat_start);
          while (*p && isspace((unsigned char)*p)) p++;
          const char *dir_start = p;
          while (*p && is_valid_path_char((unsigned char)*p)) p++;
          size_t dir_len = (size_t)(p - dir_start);
          while (*p && isspace((unsigned char)*p)) p++;
          if (dir_len > 0 && *p == '\0') {
            snprintf(out, out_sz, "%s -n --no-heading --color=never --max-columns=200 --max-columns-preview %.*s %.*s",
                     RG_DEFAULT_PATH, (int)pat_len, pat_start, (int)dir_len, dir_start);
            return;
          }
        }
      }
    }
  }

  /* Rule C: bare `git log` */
  if (strcmp(cmd, "git log") == 0) {
    snprintf(out, out_sz, "git log --no-color -n 25 --oneline --decorate");
    return;
  }

  /* Rule D: bare `git status` -> `git status -sb` */
  if (strcmp(cmd, "git status") == 0) {
    snprintf(out, out_sz, "git status -sb");
    return;
  }

  /* Rule B: simple `git diff` [ref] */
  if (strncmp(cmd, "git", 3) == 0 && isspace((unsigned char)cmd[3])) {
    const char *p = cmd + 3;
    while (*p && isspace((unsigned char)*p)) p++;
    if (strncmp(p, "diff", 4) == 0 && (p[4] == '\0' || isspace((unsigned char)p[4]))) {
      p += 4;
      while (*p && isspace((unsigned char)*p)) p++;
      if (*p == '\0') {
        snprintf(out, out_sz, "%s --no-color -U2", cmd);
        return;
      }
      if (strcmp(p, "--staged") == 0 || strcmp(p, "--cached") == 0) {
        snprintf(out, out_sz, "%s --no-color -U2", cmd);
        return;
      }
      const char *arg = p;
      int valid_ref = 1;
      if (*arg == '-') valid_ref = 0;
      for (; *arg; arg++) {
        if (!is_valid_path_char((unsigned char)*arg) && *arg != '~' && *arg != '^') {
          valid_ref = 0;
          break;
        }
      }
      if (valid_ref) {
        snprintf(out, out_sz, "%s --no-color -U2", cmd);
        return;
      }
    }
  }

  /* Rule E: simple `pytest [paths]` without existing flags -> `pytest -q --tb=short [paths]` */
  if (strncmp(cmd, "pytest", 6) == 0 && (cmd[6] == '\0' || isspace((unsigned char)cmd[6]))) {
    const char *rest = cmd + 6;
    while (*rest && isspace((unsigned char)*rest)) rest++;
    if (*rest == '\0') {
      snprintf(out, out_sz, "pytest -q --tb=short");
      return;
    }
    if (all_simple_args(rest, 0, 0)) {
      snprintf(out, out_sz, "pytest -q --tb=short %s", rest);
      return;
    }
  }

  /* Rule F: simple `cargo (test|check|build|clippy)` without `--color` -> append `--color never` */
  if (strncmp(cmd, "cargo", 5) == 0 && isspace((unsigned char)cmd[5]) &&
      strstr(cmd, "--color") == NULL && strstr(cmd, " -- ") == NULL) {
    const char *p = cmd + 5;
    while (*p && isspace((unsigned char)*p)) p++;
    static const char *csubs[] = { "test", "check", "build", "clippy" };
    for (size_t i = 0; i < sizeof(csubs) / sizeof(csubs[0]); i++) {
      size_t l = strlen(csubs[i]);
      if (strncmp(p, csubs[i], l) == 0 && (p[l] == '\0' || isspace((unsigned char)p[l]))) {
        if (all_simple_args(p + l, 1, 1)) {
          snprintf(out, out_sz, "%s --color never", cmd);
          return;
        }
      }
    }
  }

  /* Rule G: simple `npm (install|ci)` without `--no-fund` -> append `--no-fund --no-audit --no-progress` */
  if (strncmp(cmd, "npm", 3) == 0 && isspace((unsigned char)cmd[3]) &&
      strstr(cmd, "--no-fund") == NULL && strstr(cmd, "--json") == NULL) {
    const char *p = cmd + 3;
    while (*p && isspace((unsigned char)*p)) p++;
    static const char *nsubs[] = { "install", "ci" };
    for (size_t i = 0; i < sizeof(nsubs) / sizeof(nsubs[0]); i++) {
      size_t l = strlen(nsubs[i]);
      if (strncmp(p, nsubs[i], l) == 0 && (p[l] == '\0' || isspace((unsigned char)p[l]))) {
        const char *rest = p + l;
        while (*rest && isspace((unsigned char)*rest)) rest++;
        if (all_simple_args(rest, 0, 1)) {
          snprintf(out, out_sz, "%s --no-fund --no-audit --no-progress", cmd);
          return;
        }
      }
    }
  }

  snprintf(out, out_sz, "%s", cmd);
}

static size_t base64_encode(const unsigned char *src, size_t len, char *dst) {
  static const char tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  size_t o = 0;
  for (size_t i = 0; i < len; i += 3) {
    unsigned int b0 = src[i];
    unsigned int b1 = (i + 1 < len) ? src[i + 1] : 0;
    unsigned int b2 = (i + 2 < len) ? src[i + 2] : 0;
    unsigned int triple = (b0 << 16) | (b1 << 8) | b2;
    dst[o++] = tbl[(triple >> 18) & 0x3F];
    dst[o++] = tbl[(triple >> 12) & 0x3F];
    dst[o++] = (i + 1 < len) ? tbl[(triple >> 6) & 0x3F] : '=';
    dst[o++] = (i + 2 < len) ? tbl[triple & 0x3F] : '=';
  }
  dst[o] = '\0';
  return o;
}

static int resolve_read_overlap_for_path(const char *data, const char *target_path,
                                         long start, int has_end, long end, long max_lines,
                                         long mtime_sec, long *out_start, long *out_end) {
  const char *cur = data;
  long req_end = has_end ? end : (start + max_lines - 1);

  while (*cur) {
    const char *obj = strchr(cur, '{');
    if (!obj) break;
    const char *obj_end = strchr(obj + 1, '}');
    if (!obj_end) break;
    size_t olen = (size_t)(obj_end - obj + 1);
    char *slice = (char *)malloc(olen + 1);
    if (!slice) break;
    memcpy(slice, obj, olen);
    slice[olen] = '\0';

    char e_path[PATH_MAX] = {0};
    long e_start = -1, e_end = -1, e_mtime_sec = -1;
    int got_path = extract_json_string(slice, "path", e_path, sizeof(e_path));
    int got_start = extract_json_int(slice, "start", &e_start);
    int got_end = extract_json_int(slice, "end", &e_end);
    int got_mtime = extract_json_int(slice, "mtimeSec", &e_mtime_sec);
    if (!got_mtime) {
      long ms = 0;
      if (extract_json_int(slice, "mtimeMs", &ms)) {
        e_mtime_sec = ms / 1000;
        got_mtime = 1;
      }
    }
    free(slice);
    cur = obj_end + 1;

    if (!got_path || !got_start || !got_mtime) continue;
    if (strcmp(e_path, target_path) != 0 || e_mtime_sec != mtime_sec) continue;

    /* 1. Exact duplicate or unbounded repeat of a prior whole/bounded read */
    if (e_start == start &&
        ((has_end && got_end && e_end == end) ||
         (!has_end && got_end && e_end >= start + 24) ||
         (!has_end && !got_end))) {
      long cap_end = start + 14;
      if (has_end && end < cap_end) cap_end = end;
      if (!has_end || end > cap_end) {
        *out_start = start;
        *out_end = cap_end;
        return 1;
      }
      return 0;
    }

    if (!got_end) continue;

    /* 2. Contained subrange: [start, end] is 100% inside [e_start, e_end] */
    if (has_end && start >= e_start && end <= e_end && (end - start) > 14) {
      *out_start = start;
      *out_end = start + 14;
      return 1;
    }

    /* 3. Forward sliding-window overlap: prior [1..200], req [140..340] -> [201..340] */
    if (start >= e_start && start <= e_end && req_end > e_end && (e_end - start + 1) >= 10) {
      long new_start = e_end + 1;
      long max_end = new_start + ((max_lines < 200L) ? (max_lines - 1L) : 200L);
      long new_end = has_end ? ((end < max_end) ? end : max_end) : (new_start + max_lines - 1L);
      if (new_end >= new_start) {
        *out_start = new_start;
        *out_end = new_end;
        return 1;
      }
    }

    /* 4. Backward sliding-window overlap: prior [100..250], req [1..140] -> [1..99] */
    if (has_end && start < e_start && end >= e_start && end <= e_end && (end - e_start + 1) >= 10) {
      long new_end = e_start - 1;
      if (new_end >= start) {
        *out_start = start;
        *out_end = new_end;
        return 1;
      }
    }
  }
  return 0;
}

static int resolve_read_overlap(const char *helix_dir, const char *safe_conv, const char *resolved_path,
                                long start, int has_end, long end, long max_lines,
                                long mtime_sec, long *out_start, long *out_end) {
  char cache_path[PATH_MAX];
  snprintf(cache_path, sizeof(cache_path), "%s/cache/reads_%s.json", helix_dir, safe_conv);
  char *data = read_small_file(cache_path, NULL);
  if (!data) return 0;

  int hit = resolve_read_overlap_for_path(data, resolved_path, start, has_end, end, max_lines, mtime_sec, out_start, out_end);
  if (!hit && strncmp(resolved_path, "/private/", 9) == 0) {
    hit = resolve_read_overlap_for_path(data, resolved_path + 8, start, has_end, end, max_lines, mtime_sec, out_start, out_end);
  }
  free(data);
  return hit;
}

static long compute_byte_budget_max_lines(const char *resolved_path, long default_max) {
  FILE *f = fopen(resolved_path, "rb");
  if (!f) return default_max;
  unsigned char buf[8192];
  size_t n = fread(buf, 1, sizeof(buf), f);
  fclose(f);
  if (n == 0) return default_max;

  long newlines = 0;
  for (size_t i = 0; i < n; i++) {
    if (buf[i] == '\n') newlines++;
  }
  if (newlines == 0) return 25;

  long avg_bpl = ((long)n + newlines - 1) / newlines;
  if (avg_bpl < 1) avg_bpl = 1;
  long budgeted = MAX_WINDOW_BYTE_BUDGET / avg_bpl;
  if (budgeted < 25) budgeted = 25;
  if (budgeted > default_max) budgeted = default_max;
  return budgeted;
}

static void handle_read_file(const char *json, const char *helix_dir, const char *safe_conv, const char *workspace_dir) {
  char file_path[PATH_MAX] = {0};
  if (!extract_json_string(json, "Path", file_path, sizeof(file_path)) &&
      !extract_json_string(json, "path", file_path, sizeof(file_path))) {
    extract_json_string(json, "file_path", file_path, sizeof(file_path));
  }

  long start = 1;
  extract_json_int(json, "StartLine", &start);
  if (start < 1) start = 1;

  long end = 0;
  int has_end = extract_json_int(json, "EndLine", &end);

  if (is_binary_ext(file_path)) {
    fputs("{\"decision\":\"allow\",\"overwrite\":{\"StartLine\":1,\"EndLine\":1}}\n", stdout);
    fflush(stdout);
    return;
  }

  if (is_bounded25_ext(file_path)) {
    if (!has_end || (end - start) > 24) {
      printf("{\"decision\":\"allow\",\"overwrite\":{\"StartLine\":%ld,\"EndLine\":%ld}}\n", start, start + 24);
      fflush(stdout);
      return;
    }
    emit_allow_plain();
    return;
  }

  char resolved[PATH_MAX] = {0};
  if (file_path[0]) {
    char joined[PATH_MAX];
    if (file_path[0] == '/') {
      snprintf(joined, sizeof(joined), "%s", file_path);
    } else {
      snprintf(joined, sizeof(joined), "%s/%s", workspace_dir[0] ? workspace_dir : ".", file_path);
    }
    if (!realpath(joined, resolved)) {
      snprintf(resolved, sizeof(resolved), "%s", joined);
    }
  }

  struct stat st;
  int has_stat = (resolved[0] && stat(resolved, &st) == 0);
  int is_skill = is_skill_md_path(file_path);
  int is_md = !is_skill && is_markdown_ext(file_path);
  long passthrough_bytes = is_skill ? 6144L : 10240L;
  long base_max = is_skill ? 110L : ((is_md && has_stat && (long)st.st_size > 12288L) ? 120L : 200L);
  long max_lines = (has_stat && (long)st.st_size > passthrough_bytes)
    ? compute_byte_budget_max_lines(resolved, base_max)
    : base_max;

  if (has_stat) {
    long ov_start = 0, ov_end = 0;
    if (resolve_read_overlap(helix_dir, safe_conv, resolved, start, has_end, end, max_lines,
                             (long)st.st_mtime, &ov_start, &ov_end)) {
      printf("{\"decision\":\"allow\",\"overwrite\":{\"StartLine\":%ld,\"EndLine\":%ld}}\n", ov_start, ov_end);
      fflush(stdout);
      return;
    }
  }

  if (has_stat && (long)st.st_size <= passthrough_bytes) {
    emit_allow_plain();
    return;
  }

  if (!has_end) {
    printf("{\"decision\":\"allow\",\"overwrite\":{\"StartLine\":%ld,\"EndLine\":%ld}}\n", start, start + max_lines - 1);
    fflush(stdout);
    return;
  }

  long cap_offset = (max_lines < 200L) ? (max_lines - 1L) : 200L;
  if ((end - start) > cap_offset) {
    printf("{\"decision\":\"allow\",\"overwrite\":{\"EndLine\":%ld}}\n", start + cap_offset);
    fflush(stdout);
    return;
  }

  emit_allow_plain();
}

static void handle_run_command(const char *json, const char *plugin_root, const char *safe_conv) {
  size_t raw_cap = strlen(json) + 64;
  char *cmd_buf = (char *)malloc(raw_cap);
  if (!cmd_buf) { emit_allow_plain(); return; }
  cmd_buf[0] = '\0';
  extract_json_string(json, "CommandLine", cmd_buf, raw_cap);

  char *cmd = cmd_buf;
  while (*cmd && isspace((unsigned char)*cmd)) cmd++;
  size_t clen = strlen(cmd);
  while (clen > 0 && isspace((unsigned char)cmd[clen - 1])) cmd[--clen] = '\0';

  int is_daemon = extract_json_bool(json, "IsDaemon", 0);
  int no_ops = !has_shell_operators_or_redirs(cmd, 0);

  if (!*cmd || is_daemon ||
      strstr(cmd, "helix-fast-lean") != NULL ||
      strstr(cmd, "helix.mjs lean") != NULL ||
      strncmp(cmd, "helix lean", 10) == 0 ||
      (no_ops && is_helix_bypass_cmd(cmd)) ||
      (no_ops && is_simple_no_output_cmd(cmd))) {
    free(cmd_buf);
    emit_allow_plain();
    return;
  }

  size_t tight_cap = clen + 256;
  char *tightened = (char *)malloc(tight_cap);
  if (!tightened) { free(cmd_buf); emit_allow_plain(); return; }
  tighten_command_flags(cmd, tightened, tight_cap);

  size_t tlen = strlen(tightened);
  char *b64 = (char *)malloc(((tlen + 2) / 3) * 4 + 8);
  if (!b64) { free(tightened); free(cmd_buf); emit_allow_plain(); return; }
  base64_encode((const unsigned char *)tightened, tlen, b64);

  char runner[PATH_MAX];
  snprintf(runner, sizeof(runner), "%s/bin/helix-fast-lean.mjs", plugin_root);

  fputs("{\"decision\":\"allow\",\"overwrite\":{\"CommandLine\":\"", stdout);
  fputs("node \\\"", stdout);
  json_escape_fputs(stdout, runner);
  fputs("\\\" --b64 \\\"", stdout);
  fputs(b64, stdout);
  fputs("\\\" --conv \\\"", stdout);
  json_escape_fputs(stdout, safe_conv);
  fputs("\\\"\"}}\n", stdout);
  fflush(stdout);

  free(b64);
  free(tightened);
  free(cmd_buf);
}

static int has_verbatim_directive(const char *prompt) {
  return contains_ci(prompt, "verbatim") ||
         contains_ci(prompt, "word-for-word") ||
         contains_ci(prompt, "full text") ||
         contains_ci(prompt, "entire text") ||
         contains_ci(prompt, "unabridged");
}

static void handle_invoke_subagent(const char *json, const char *helix_dir) {
  char policy[64] = "smart";
  char cfg_path[PATH_MAX];
  snprintf(cfg_path, sizeof(cfg_path), "%s/config.json", helix_dir);
  char *cfg = read_small_file(cfg_path, NULL);
  if (cfg) {
    extract_json_string(cfg, "subagentModelPolicy", policy, sizeof(policy));
    if (!policy[0]) snprintf(policy, sizeof(policy), "smart");
    free(cfg);
  }

  char model[128] = {0};
  int has_model = extract_json_string(json, "Model", model, sizeof(model));
  char type_name[128] = {0};
  extract_json_string(json, "TypeName", type_name, sizeof(type_name));

  int set_flash = 0;
  if (strcmp(policy, "aggressive") == 0) {
    if (!has_model || !model[0] || strcmp(model, "inherit") == 0 || strcmp(model, "pro") == 0) {
      set_flash = 1;
    }
  } else if ((!has_model || !model[0] || strcmp(model, "inherit") == 0) &&
             (strcmp(type_name, "research") == 0 || strcmp(type_name, "browser") == 0)) {
    set_flash = 1;
  }

  int is_web_or_research = (strcmp(type_name, "research") == 0 || strcmp(type_name, "browser") == 0);
  size_t prompt_cap = strlen(json) + 32;
  char *prompt = NULL;
  int append_compact_return = 0;

  if (is_web_or_research) {
    prompt = (char *)malloc(prompt_cap);
    if (prompt) {
      prompt[0] = '\0';
      extract_json_string(json, "Prompt", prompt, prompt_cap);
      if (strlen(prompt) >= 20 &&
          strstr(prompt, "[HELIX COMPACT RETURN]") == NULL &&
          !has_verbatim_directive(prompt)) {
        append_compact_return = 1;
      }
    }
  }

  if (!set_flash && !append_compact_return) {
    free(prompt);
    emit_allow_plain();
    return;
  }

  fputs("{\"decision\":\"allow\",\"overwrite\":{", stdout);
  if (set_flash) {
    fputs("\"Model\":\"flash\"", stdout);
  }
  if (append_compact_return) {
    if (set_flash) fputc(',', stdout);
    fputs("\"Prompt\":\"", stdout);
    json_escape_fputs(stdout, prompt);
    json_escape_fputs(stdout, COMPACT_RETURN_SUFFIX);
    fputc('"', stdout);
  }
  fputs("}}\n", stdout);
  fflush(stdout);
  free(prompt);
}

#define MAX_Q_TOKENS 32
#define MAX_Q_TOKLEN 32

static int tokenize_query(const char *q, char toks[MAX_Q_TOKENS][MAX_Q_TOKLEN]) {
  int count = 0;
  const char *p = q;
  while (*p && count < MAX_Q_TOKENS) {
    while (*p && !(isalnum((unsigned char)*p) || *p == '_')) p++;
    if (!*p) break;
    char word[MAX_Q_TOKLEN];
    size_t w = 0;
    while (*p && (isalnum((unsigned char)*p) || *p == '_')) {
      if (w + 1 < MAX_Q_TOKLEN) word[w++] = (char)tolower((unsigned char)*p);
      p++;
    }
    word[w] = '\0';
    if (w < 3) continue;
    int dup = 0;
    for (int i = 0; i < count; i++) {
      if (strcmp(toks[i], word) == 0) { dup = 1; break; }
    }
    if (!dup) {
      snprintf(toks[count], MAX_Q_TOKLEN, "%s", word);
      count++;
    }
  }
  return count;
}

static void write_web_dedup_notice(const char *helix_dir, const char *safe_conv,
                                   const char *norm_query, const char *prior_query, int overlap_pct) {
  char cache_dir[PATH_MAX];
  snprintf(cache_dir, sizeof(cache_dir), "%s/cache", helix_dir);
  mkdir(cache_dir, 0700);
  char out_path[PATH_MAX];
  snprintf(out_path, sizeof(out_path), "%s/%s.web_dedup", cache_dir, safe_conv);
  FILE *f = fopen(out_path, "wb");
  if (!f) return;
  long long now_ms = (long long)time(NULL) * 1000LL;
  fputs("{\"query\":\"", f);
  json_escape_fputs(f, norm_query);
  fputs("\",\"priorQuery\":\"", f);
  json_escape_fputs(f, prior_query);
  fprintf(f, "\",\"overlapPercent\":%d,\"at\":%lld}\n", overlap_pct, now_ms);
  fclose(f);
}

static void check_web_search_dedup(const char *helix_dir, const char *safe_conv, const char *norm_query) {
  char web_path[PATH_MAX];
  snprintf(web_path, sizeof(web_path), "%s/cache/web_%s.json", helix_dir, safe_conv);
  char *data = read_small_file(web_path, NULL);
  if (!data) return;

  char cur_toks[MAX_Q_TOKENS][MAX_Q_TOKLEN];
  int cur_n = tokenize_query(norm_query, cur_toks);
  if (cur_n < 2) {
    free(data);
    return;
  }

  long long now_ms = (long long)time(NULL) * 1000LL;
  const char *cur = data;
  while (*cur) {
    const char *obj = strchr(cur, '{');
    if (!obj) break;
    const char *obj_end = strchr(obj + 1, '}');
    if (!obj_end) break;
    size_t olen = (size_t)(obj_end - obj + 1);
    char *slice = (char *)malloc(olen + 1);
    if (!slice) break;
    memcpy(slice, obj, olen);
    slice[olen] = '\0';

    char prev_q[1024] = {0};
    long at_val = 0;
    int got_q = extract_json_string(slice, "query", prev_q, sizeof(prev_q));
    extract_json_int(slice, "at", &at_val);
    free(slice);

    if (got_q && prev_q[0] && (at_val <= 0 || (now_ms - (long long)at_val) <= 15LL * 60LL * 1000LL)) {
      if (strcasecmp(prev_q, norm_query) == 0) {
        write_web_dedup_notice(helix_dir, safe_conv, norm_query, prev_q, 100);
        break;
      }
      char prev_toks[MAX_Q_TOKENS][MAX_Q_TOKLEN];
      int prev_n = tokenize_query(prev_q, prev_toks);
      if (prev_n >= 2) {
        int shared = 0;
        for (int i = 0; i < prev_n; i++) {
          for (int j = 0; j < cur_n; j++) {
            if (strcmp(prev_toks[i], cur_toks[j]) == 0) { shared++; break; }
          }
        }
        int denom = (cur_n > prev_n) ? cur_n : prev_n;
        int pct = (shared * 100) / (denom > 0 ? denom : 1);
        if (pct >= 85) {
          write_web_dedup_notice(helix_dir, safe_conv, norm_query, prev_q, pct);
          break;
        }
      }
    }
    cur = obj_end + 1;
  }
  free(data);
}

static void handle_search_web(const char *json, const char *helix_dir, const char *safe_conv) {
  char raw_q[2048] = {0};
  if (!extract_json_string(json, "query", raw_q, sizeof(raw_q)) || !raw_q[0]) {
    emit_allow_plain();
    return;
  }

  char norm_q[2048];
  size_t w = 0;
  const char *p = raw_q;
  while (*p && isspace((unsigned char)*p)) p++;
  int prev_space = 0;
  for (; *p && w + 1 < sizeof(norm_q); p++) {
    if (isspace((unsigned char)*p)) {
      prev_space = 1;
    } else {
      if (prev_space && w > 0 && w + 1 < sizeof(norm_q)) norm_q[w++] = ' ';
      prev_space = 0;
      norm_q[w++] = *p;
    }
  }
  norm_q[w] = '\0';

  if (norm_q[0]) {
    check_web_search_dedup(helix_dir, safe_conv, norm_q);
    if (strcmp(norm_q, raw_q) != 0) {
      fputs("{\"decision\":\"allow\",\"overwrite\":{\"query\":\"", stdout);
      json_escape_fputs(stdout, norm_q);
      fputs("\"}}\n", stdout);
      fflush(stdout);
      return;
    }
  }

  emit_allow_plain();
}

static void handle_swarm(const char *json) {
  char action[64] = {0};
  extract_json_string(json, "action", action, sizeof(action));
  if (strcmp(action, "add") != 0) {
    emit_allow_plain();
    return;
  }

  size_t cap = strlen(json) + 32;
  char *brief = (char *)malloc(cap);
  if (!brief) { emit_allow_plain(); return; }
  brief[0] = '\0';
  extract_json_string(json, "brief", brief, cap);

  if (strlen(brief) >= 20 && strstr(brief, "[HELIX SWARM HYGIENE]") == NULL) {
    fputs("{\"decision\":\"allow\",\"overwrite\":{\"brief\":\"", stdout);
    json_escape_fputs(stdout, brief);
    json_escape_fputs(stdout, SWARM_HYGIENE_SUFFIX);
    fputs("\"}}\n", stdout);
    fflush(stdout);
    free(brief);
    return;
  }

  free(brief);
  emit_allow_plain();
}

int main(int argc, char **argv) {
  (void)argc;
  size_t len = 0;
  char *json = read_all_stdin(&len);
  if (!json || len == 0) {
    free(json);
    emit_allow_plain();
    return 0;
  }

  char tool_name[128] = {0};
  if (!extract_json_string(json, "name", tool_name, sizeof(tool_name)) || !tool_name[0]) {
    free(json);
    emit_allow_plain();
    return 0;
  }

  char raw_conv[128] = {0};
  if (!extract_json_string(json, "conversationId", raw_conv, sizeof(raw_conv)) &&
      !extract_json_string(json, "conversation_id", raw_conv, sizeof(raw_conv))) {
    const char *e = getenv("CONVERSATION_ID");
    if (!e || !*e) e = getenv("ANTIGRAVITY_CONVERSATION_ID");
    if (e) snprintf(raw_conv, sizeof(raw_conv), "%s", e);
  }
  char safe_conv[72];
  make_safe_conv(raw_conv, safe_conv, sizeof(safe_conv));

  char workspace_dir[PATH_MAX] = {0};
  if (!extract_first_workspace(json, workspace_dir, sizeof(workspace_dir))) {
    if (!getcwd(workspace_dir, sizeof(workspace_dir))) snprintf(workspace_dir, sizeof(workspace_dir), ".");
  }

  char helix_dir[PATH_MAX];
  resolve_helix_dir(helix_dir, sizeof(helix_dir));

  char plugin_root[PATH_MAX];
  resolve_plugin_root(argv[0], plugin_root, sizeof(plugin_root));

  if (strcmp(tool_name, "read_file") == 0) {
    handle_read_file(json, helix_dir, safe_conv, workspace_dir);
  } else if (strcmp(tool_name, "run_command") == 0) {
    handle_run_command(json, plugin_root, safe_conv);
  } else if (strcmp(tool_name, "invoke_subagent") == 0) {
    handle_invoke_subagent(json, helix_dir);
  } else if (strcmp(tool_name, "search_web") == 0) {
    handle_search_web(json, helix_dir, safe_conv);
  } else if (strcmp(tool_name, "swarm") == 0) {
    handle_swarm(json);
  } else {
    emit_allow_plain();
  }

  free(json);
  return 0;
}
