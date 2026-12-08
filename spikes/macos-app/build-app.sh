#!/usr/bin/env bash
# CYPACK-1682 spike: assemble build/Cyrus.app around the compiled runtime.
# Usage: build-app.sh [--bundle-claude]   (ad-hoc signed; not notarized)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
APP="$HERE/build/Cyrus.app"; C="$APP/Contents"
"$HERE/build-runtime.sh" "$HERE/build/runtime"
rm -rf "$APP"; mkdir -p "$C/MacOS" "$C/Resources" "$C/Library/LaunchAgents"
cp "$HERE/Info.plist" "$C/Info.plist"
cp "$HERE/com.atcyrus.device.runtime.plist" "$C/Library/LaunchAgents/"
swiftc -O -target arm64-apple-macos13 -o "$C/MacOS/CyrusDevice" "$HERE/Sources/main.swift"
cp -R "$HERE/build/runtime" "$C/Resources/runtime"
mkdir -p "$C/Resources/runtime/bin"
# cloudflared: pinned copy of whatever cloudflared is installed (spike only).
cp "$(command -v cloudflared)" "$C/Resources/runtime/bin/cloudflared"
if [[ "${1:-}" == "--bundle-claude" ]]; then
  cp "$(ls -d "$ROOT"/node_modules/.pnpm/@anthropic-ai+claude-agent-sdk-darwin-arm64@*/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude | head -1)" "$C/Resources/runtime/bin/claude"
fi
# Ad-hoc sign inside-out (real distribution needs Developer ID + hardened runtime + notarization).
for f in "$C/Resources/runtime/bin/"* "$C/Resources/runtime/cyrus" "$C/MacOS/CyrusDevice"; do
  codesign --force --sign - "$f"
done
codesign --force --sign - "$APP"
du -sh "$APP"; echo "Built $APP"
