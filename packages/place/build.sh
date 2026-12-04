#!/usr/bin/env bash
# build.sh — compile place binary and stamp its digest into package.json
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "==> Building place binary..."
make

echo "==> Computing SHA-256 digest..."
DIGEST="sha256:$(sha256sum bin/place | awk '{print $1}')"
echo "    $DIGEST"

echo "==> Updating package.json..."
# Replace the placeholder (or any existing sha256 value) in the digest field
sed -i "s|\"sha256:[0-9a-f]*\"|\"$DIGEST\"|g" package.json

echo "==> Done. Binary: bin/place  Digest: $DIGEST"
