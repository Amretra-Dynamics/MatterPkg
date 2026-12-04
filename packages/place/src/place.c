/*
 * place.c — MatterPkg Place worker (Linux x86-64)
 *
 * Usage: place <socket-path>
 *
 * Opens a Unix domain socket, accepts one connection, reads newline-delimited
 * JSON place requests, writes a receipt or a refusal, then exits.
 *
 * JSON messages recognised (all other types → error):
 *   {"type":"place","objectId":"…","destination":"…","missionId":"…",
 *    "workerId":"…","claimGeneration":<int>,"operationKey":"…",
 *    "massG":<number>,"maxMassG":<number>}
 *
 * Response on success:
 *   {"type":"receipt","objectId":"…","destination":"…","missionId":"…",
 *    "workerId":"…","claimGeneration":<int>,"operationKey":"…",
 *    "committedAt":"<ISO8601>","packageId":"place","packageVersion":"1.0.0"}
 *
 * Response on mass exceedance:
 *   {"type":"refused","objectId":"…","reason":"mass_exceeds_limit",
 *    "massG":<n>,"maxMassG":<n>,"workerId":"…"}
 *
 * Exit 0 on clean completion, 1 on any error.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/* _POSIX_C_SOURCE=200809L is passed via CFLAGS; gmtime_r is POSIX.1-2008. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <time.h>
#include <sys/socket.h>
#include <sys/un.h>

/* ── helpers ─────────────────────────────────────────────────────────────── */

/* Extract the value of a JSON string field (returns heap copy or NULL). */
static char *json_str(const char *buf, const char *key)
{
    char search[128];
    snprintf(search, sizeof(search), "\"%s\"", key);
    const char *p = strstr(buf, search);
    if (!p) return NULL;
    p += strlen(search);
    while (*p == ' ' || *p == ':') p++;
    if (*p != '"') return NULL;
    p++;
    const char *end = strchr(p, '"');
    if (!end) return NULL;
    size_t len = (size_t)(end - p);
    char *out = malloc(len + 1);
    if (!out) return NULL;
    memcpy(out, p, len);
    out[len] = '\0';
    return out;
}

/* Extract the value of a JSON number field (integer or decimal). */
static int json_num(const char *buf, const char *key, double *out)
{
    char search[128];
    snprintf(search, sizeof(search), "\"%s\"", key);
    const char *p = strstr(buf, search);
    if (!p) return 0;
    p += strlen(search);
    while (*p == ' ' || *p == ':') p++;
    char *end;
    *out = strtod(p, &end);
    return end != p;
}

/* Fill buf with current UTC time as ISO8601 (seconds resolution). */
static void iso8601_now(char *buf, size_t bufsz)
{
    time_t t = time(NULL);
    struct tm tm_val;
    gmtime_r(&t, &tm_val);
    strftime(buf, bufsz, "%Y-%m-%dT%H:%M:%SZ", &tm_val);
}

/* ── socket helpers ──────────────────────────────────────────────────────── */

static int make_server(const char *path)
{
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) { perror("socket"); return -1; }

    unlink(path); /* remove stale socket if present */

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    strncpy(addr.sun_path, path, sizeof(addr.sun_path) - 1);

    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        perror("bind"); close(fd); return -1;
    }
    if (listen(fd, 1) < 0) {
        perror("listen"); close(fd); return -1;
    }
    return fd;
}

/* ── message processing ──────────────────────────────────────────────────── */

static int handle_conn(int cfd)
{
    /* Read until newline or EOF (max 4096 bytes). */
    char buf[4096];
    ssize_t total = 0;
    while (total < (ssize_t)(sizeof(buf) - 1)) {
        ssize_t n = read(cfd, buf + total, sizeof(buf) - 1 - (size_t)total);
        if (n < 0) { perror("read"); return 1; }
        if (n == 0) break;
        total += n;
        if (memchr(buf + total - n, '\n', (size_t)n)) break;
    }
    buf[total] = '\0';

    /* Strip trailing newline / whitespace. */
    while (total > 0 && (buf[total-1] == '\n' || buf[total-1] == '\r'
                         || buf[total-1] == ' '))
        buf[--total] = '\0';

    if (total == 0) {
        fprintf(stderr, "place: empty message\n");
        return 1;
    }

    /* Require type == "place". */
    char *type = json_str(buf, "type");
    if (!type) {
        fprintf(stderr, "place: missing \"type\" field\n");
        return 1;
    }
    if (strcmp(type, "place") != 0) {
        fprintf(stderr, "place: unexpected type \"%s\"\n", type);
        free(type);
        return 1;
    }
    free(type);

    /* Extract required string fields. */
    char *objectId    = json_str(buf, "objectId");
    char *destination = json_str(buf, "destination");
    char *missionId   = json_str(buf, "missionId");
    char *workerId    = json_str(buf, "workerId");
    char *operationKey = json_str(buf, "operationKey");

    if (!objectId || !destination || !missionId || !workerId || !operationKey) {
        fprintf(stderr, "place: missing required string field\n");
        free(objectId); free(destination); free(missionId);
        free(workerId); free(operationKey);
        return 1;
    }

    /* Extract numeric fields. */
    double claimGenD = 0, massG = 0, maxMassG = 0;
    if (!json_num(buf, "claimGeneration", &claimGenD) ||
        !json_num(buf, "massG", &massG) ||
        !json_num(buf, "maxMassG", &maxMassG)) {
        fprintf(stderr, "place: missing required numeric field\n");
        free(objectId); free(destination); free(missionId);
        free(workerId); free(operationKey);
        return 1;
    }
    long claimGen = (long)claimGenD;

    /* Eligibility check. */
    char resp[2048];
    if (massG > maxMassG) {
        snprintf(resp, sizeof(resp),
            "{\"type\":\"refused\","
            "\"objectId\":\"%s\","
            "\"reason\":\"mass_exceeds_limit\","
            "\"massG\":%.6g,"
            "\"maxMassG\":%.6g,"
            "\"workerId\":\"%s\"}\n",
            objectId, massG, maxMassG, workerId);
    } else {
        char ts[32];
        iso8601_now(ts, sizeof(ts));
        snprintf(resp, sizeof(resp),
            "{\"type\":\"receipt\","
            "\"objectId\":\"%s\","
            "\"destination\":\"%s\","
            "\"missionId\":\"%s\","
            "\"workerId\":\"%s\","
            "\"claimGeneration\":%ld,"
            "\"operationKey\":\"%s\","
            "\"committedAt\":\"%s\","
            "\"packageId\":\"place\","
            "\"packageVersion\":\"1.0.0\"}\n",
            objectId, destination, missionId, workerId,
            claimGen, operationKey, ts);
    }

    free(objectId); free(destination); free(missionId);
    free(workerId); free(operationKey);

    ssize_t rlen = (ssize_t)strlen(resp);
    if (write(cfd, resp, (size_t)rlen) != rlen) {
        perror("write");
        return 1;
    }
    return 0;
}

/* ── main ────────────────────────────────────────────────────────────────── */

int main(int argc, char *argv[])
{
    if (argc < 2) {
        fprintf(stderr, "usage: place <socket-path>\n");
        return 1;
    }

    int sfd = make_server(argv[1]);
    if (sfd < 0) return 1;

    int cfd = accept(sfd, NULL, NULL);
    close(sfd);
    unlink(argv[1]);
    if (cfd < 0) { perror("accept"); return 1; }

    int rc = handle_conn(cfd);
    close(cfd);
    return rc;
}
