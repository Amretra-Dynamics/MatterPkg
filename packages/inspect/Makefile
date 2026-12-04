# Makefile — MatterPkg Inspect binary
# Target: Linux x86-64 standalone executable, no external libraries.

CC      := gcc
CFLAGS  := -std=c11 -Wall -Wextra -pedantic -O2 -s \
           -D_POSIX_C_SOURCE=200809L
SRC     := src/inspect.c
BIN     := bin/inspect
PKG_JSON := package.json

.PHONY: all clean digest

all: $(BIN) digest

$(BIN): $(SRC)
	@mkdir -p bin
	$(CC) $(CFLAGS) -o $(BIN) $(SRC)

# Recompute the SHA-256 digest of the binary and patch package.json in-place.
digest: $(BIN)
	@DIGEST="sha256:$$(sha256sum $(BIN) | cut -d' ' -f1)"; \
	echo "Digest: $$DIGEST"; \
	node -e " \
	  const fs = require('fs'); \
	  const p = JSON.parse(fs.readFileSync('$(PKG_JSON)', 'utf8')); \
	  p.artifacts[0].digest = process.env.DIGEST || '$$DIGEST'; \
	  fs.writeFileSync('$(PKG_JSON)', JSON.stringify(p, null, 2) + '\n'); \
	  console.log('Updated $(PKG_JSON) with new digest.'); \
	"

clean:
	rm -f $(BIN)
