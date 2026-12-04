/*
 * inspect.c — MatterPkg Inspect worker (simulated, Linux x86-64)
 *
 * Usage: inspect <socket-path>
 *
 * Opens a Unix domain socket at <socket-path>, accepts one client
 * connection, reads a single newline-delimited JSON observation request,
 * writes a newline-delimited JSON observation response, then exits 0.
 * Exits 1 on any error, with a diagnostic on stderr.
 *
 * Color assignment rule (deterministic, simulated):
 *   Object IDs ending in an odd decimal digit (1 3 5 7 9) or the
 *   letter 'R' (upper or lower) → "red" / "red-bin"
 *   Everything else             → "blue" / "blue-bin"
 *
 * No external libraries; pure POSIX + libc.
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/socket.h>
#include <sys/un.h>

#define PKG_ID      "inspect"
#define PKG_VERSION "1.0.0"
#define BUF_SIZE    4096

/* ------------------------------------------------------------------ helpers */

static void die(const char *msg) {
    perror(msg);
    exit(1);
}

static void die_msg(const char *msg) {
    fprintf(stderr, "inspect: %s\n", msg);
    exit(1);
}

/*
 * Minimal JSON string extractor.
 * Finds the value of `"key"` in a flat JSON object (no nesting needed).
 * Writes up to dst_sz-1 bytes into dst and NUL-terminates.
 * Returns 1 on success, 0 if key not found.
 */
static int json_get(const char *json, const char *key, char *dst, size_t dst_sz) {
    char needle[256];
    snprintf(needle, sizeof(needle), "\"%s\"", key);
    const char *p = strstr(json, needle);
    if (!p) return 0;
    p += strlen(needle);
    while (*p == ' ' || *p == '\t') p++;
    if (*p != ':') return 0;
    p++;
    while (*p == ' ' || *p == '\t') p++;
    if (*p != '"') return 0;
    p++;
    size_t i = 0;
    while (*p && *p != '"' && i < dst_sz - 1) {
        dst[i++] = *p++;
    }
    if (*p != '"') return 0;
    dst[i] = '\0';
    return 1;
}

/* ------------------------------------------------------------------ logic */

/*
 * Determine color from objectId.
 * Returns "red" if the last char is an odd digit or 'R'/'r'; else "blue".
 */
static const char *pick_color(const char *object_id) {
    size_t len = strlen(object_id);
    if (len == 0) return "blue";
    char last = object_id[len - 1];
    if (last == '1' || last == '3' || last == '5' || last == '7' || last == '9' ||
        last == 'R' || last == 'r') {
        return "red";
    }
    return "blue";
}

/* Fill buf with an ISO 8601 UTC timestamp (2006-01-02T15:04:05Z format). */
static void iso8601_now(char *buf, size_t sz) {
    time_t t = time(NULL);
    struct tm tm_utc;
    gmtime_r(&t, &tm_utc);
    strftime(buf, sz, "%Y-%m-%dT%H:%M:%SZ", &tm_utc);
}

/* ------------------------------------------------------------------ main */

int main(int argc, char *argv[]) {
    if (argc < 2) {
        fprintf(stderr, "Usage: %s <socket-path>\n", argv[0]);
        return 1;
    }
    const char *sock_path = argv[1];

    /* Create socket */
    int srv_fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (srv_fd < 0) die("socket");

    /* Unlink stale socket file, ignore error */
    unlink(sock_path);

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(sock_path) >= sizeof(addr.sun_path)) {
        die_msg("socket path too long");
    }
    strncpy(addr.sun_path, sock_path, sizeof(addr.sun_path) - 1);

    if (bind(srv_fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) die("bind");
    if (listen(srv_fd, 1) < 0) die("listen");

    /* Accept exactly one connection */
    int cli_fd = accept(srv_fd, NULL, NULL);
    if (cli_fd < 0) die("accept");

    close(srv_fd);
    unlink(sock_path);

    /* Read one newline-delimited message */
    char buf[BUF_SIZE];
    ssize_t total = 0;
    while (total < (ssize_t)(BUF_SIZE - 1)) {
        ssize_t n = read(cli_fd, buf + total, BUF_SIZE - 1 - (size_t)total);
        if (n < 0) die("read");
        if (n == 0) break;
        total += n;
        /* Stop at first newline */
        if (memchr(buf, '\n', (size_t)total)) break;
    }
    buf[total] = '\0';

    /* Strip trailing newline / whitespace for parsing */
    while (total > 0 && (buf[total-1] == '\n' || buf[total-1] == '\r' ||
                          buf[total-1] == ' ')) {
        buf[--total] = '\0';
    }

    if (total == 0) die_msg("empty message");

    /* Validate message type */
    char msg_type[64] = {0};
    if (!json_get(buf, "type", msg_type, sizeof(msg_type))) {
        die_msg("malformed JSON: missing \"type\"");
    }
    if (strcmp(msg_type, "observe") != 0) {
        fprintf(stderr, "inspect: unexpected message type \"%s\"\n", msg_type);
        close(cli_fd);
        return 1;
    }

    /* Extract fields */
    char object_id[128]  = {0};
    char mission_id[128] = {0};
    char worker_id[128]  = {0};

    if (!json_get(buf, "objectId",  object_id,  sizeof(object_id)))
        die_msg("malformed JSON: missing \"objectId\"");
    if (!json_get(buf, "missionId", mission_id, sizeof(mission_id)))
        die_msg("malformed JSON: missing \"missionId\"");
    if (!json_get(buf, "workerId",  worker_id,  sizeof(worker_id)))
        die_msg("malformed JSON: missing \"workerId\"");

    /* Determine color and bin */
    const char *color = pick_color(object_id);
    const char *bin   = (strcmp(color, "red") == 0) ? "red-bin" : "blue-bin";

    /* ISO 8601 timestamp */
    char observed_at[32];
    iso8601_now(observed_at, sizeof(observed_at));

    /* Build and write response */
    char response[BUF_SIZE];
    int resp_len = snprintf(response, sizeof(response),
        "{\"type\":\"observation\","
        "\"objectId\":\"%s\","
        "\"color\":\"%s\","
        "\"binChoice\":\"%s\","
        "\"frameRevision\":1,"
        "\"observedAt\":\"%s\","
        "\"workerId\":\"%s\","
        "\"packageId\":\"" PKG_ID "\","
        "\"packageVersion\":\"" PKG_VERSION "\"}\n",
        object_id, color, bin, observed_at, worker_id);

    if (resp_len < 0 || (size_t)resp_len >= sizeof(response)) {
        die_msg("response too long");
    }

    ssize_t written = 0;
    while (written < resp_len) {
        ssize_t w = write(cli_fd, response + written, (size_t)(resp_len - written));
        if (w <= 0) die("write");
        written += w;
    }

    close(cli_fd);
    return 0;
}
