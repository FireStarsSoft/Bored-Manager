#!/usr/bin/env bash
# Write the release archive, then install it the way a user would: only the
# files inside it are there. 0.3.4 shipped an archive that could not build on
# the target machine, and nothing else would have caught it.
#
# Usage: scripts/verify-archive.sh <output-folder>
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:?usage: scripts/verify-archive.sh <output-folder>}"

bash scripts/package.sh "$OUT"
NAME="bored-manager-$(node -p 'require("./package.json").version')"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/bm-archive.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
unzip -q "$OUT/$NAME.zip" -d "$WORK"
cd "$WORK/$NAME"

# --repair installs the dependencies and builds in place; it touches no service.
bash install.sh --repair --no-service
test -f out/server/index.mjs
test -f data/user-settings/settings.json
echo "ARCHIVE_OK"
