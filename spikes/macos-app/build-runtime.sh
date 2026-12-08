#!/usr/bin/env bash
# CYPACK-1682 spike: compile the Cyrus CLI into a single Bun binary and stage
# the runtime assets it still reads from disk. Output: $OUT/{cyrus,cyrus-assets/}
# Prereq: `pnpm install && pnpm build` at the repo root.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="${1:-$ROOT/spikes/macos-app/build/runtime}"
TARGET="${CYRUS_BUN_TARGET:-bun-darwin-arm64}"
VERSION="$(node -p "require('$ROOT/apps/cli/package.json').version")"

rm -rf "$OUT" && mkdir -p "$OUT/cyrus-assets"
bun build --compile --target="$TARGET" \
  --define "process.env.CYRUS_BUILD_VERSION=\"$VERSION\"" \
  "$ROOT/apps/cli/dist/src/app.js" --outfile "$OUT/cyrus"

EW="$ROOT/packages/edge-worker"
cp -R "$EW/prompts" "$OUT/cyrus-assets/prompts"
cp "$EW/label-prompt-template.md" "$OUT/cyrus-assets/"
cp -RL "$EW/cyrus-skills-plugin" "$OUT/cyrus-assets/cyrus-skills-plugin"
echo "Built cyrus $VERSION ($TARGET) -> $OUT"
