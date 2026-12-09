#!/usr/bin/env bash
# Build one Cyrus for Mac installer (.dmg) for one architecture, from pinned and
# verified inputs, plus a manifest with size, sha256 and provenance.
#
#   package-release.sh --arch apple-silicon|intel --channel staging|production --version X.Y.Z[-pre]
#
# staging: ad-hoc signed, bundle id com.atcyrus.device.staging, "Cyrus Staging",
#          own data directory, Hosted defaults to staging and production is not
#          selectable. Never for public/latest distribution.
# production: refuses unless a Developer ID identity and a notarytool keychain
#          profile are configured (CYRUS_DEVELOPER_ID, CYRUS_NOTARY_PROFILE).
set -euo pipefail
export LC_ALL=C
HERE="$(cd "$(dirname "$0")" && pwd)"; SPIKE="$(cd "$HERE/.." && pwd)"; ROOT="$(cd "$SPIKE/../.." && pwd)"
LOCK="$HERE/inputs.lock.json"
arch="" channel="" version=""
while [ $# -gt 0 ]; do case "$1" in
  --arch) arch="$2"; shift 2;; --channel) channel="$2"; shift 2;; --version) version="$2"; shift 2;;
  *) echo "unknown argument: $1" >&2; exit 2;; esac; done
case "$arch" in apple-silicon) lipo_arch=arm64; bun_target=bun-darwin-arm64; swift_target=arm64-apple-macos13;;
  intel) lipo_arch=x86_64; bun_target=bun-darwin-x64; swift_target=x86_64-apple-macos13;;
  *) echo "--arch apple-silicon|intel" >&2; exit 2;; esac
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || { echo "--version X.Y.Z[-pre]" >&2; exit 2; }
case "$channel" in
  staging)
    [[ "$version" == *-staging* ]] || { echo "staging versions must contain '-staging' (e.g. 0.1.0-staging.1)" >&2; exit 2; }
    bundle_id=com.atcyrus.device.staging; app_name="Cyrus Staging";;
  production)
    [ -n "${CYRUS_DEVELOPER_ID:-}" ] && [ -n "${CYRUS_NOTARY_PROFILE:-}" ] || {
      echo "production requires Developer ID signing and notarization (CYRUS_DEVELOPER_ID, CYRUS_NOTARY_PROFILE); refusing" >&2; exit 3; }
    [[ "$version" != *-* ]] || { echo "production versions cannot be prereleases" >&2; exit 2; }
    bundle_id=com.atcyrus.device; app_name="Cyrus";;
  *) echo "--channel staging|production" >&2; exit 2;;
esac
j() { python3 -c "import json,sys;d=json.load(open('$LOCK'));print(eval(sys.argv[1]))" "$1"; }
OUT="$SPIKE/build/release/$version/$arch"; INPUTS="$SPIKE/build/inputs"; rm -rf "$OUT"; mkdir -p "$OUT" "$INPUTS"
say() { printf '[package %s %s] %s\n' "$arch" "$channel" "$*"; }

# 1. cloudflared (pinned GitHub release asset, sha256-verified)
cf_file=$(j "d['cloudflared']['assets']['$arch']['file']"); cf_sha=$(j "d['cloudflared']['assets']['$arch']['sha256']")
cf_ver=$(j "d['cloudflared']['version']")
[ -f "$INPUTS/$cf_file" ] || curl -fsSL -o "$INPUTS/$cf_file" "$(j "d['cloudflared']['source']")$cf_file"
got=$(shasum -a 256 "$INPUTS/$cf_file" | cut -d' ' -f1)
[ "$got" = "$cf_sha" ] || { echo "cloudflared digest mismatch: $got != $cf_sha" >&2; exit 4; }
mkdir -p "$INPUTS/cf-$arch" && tar -xzf "$INPUTS/$cf_file" -C "$INPUTS/cf-$arch"
say "cloudflared $cf_ver verified ($cf_sha)"

# 2. Claude Code native binary (pinned npm package, integrity-verified)
cl_name=$(j "d['claude']['packages']['$arch']['name']"); cl_int=$(j "d['claude']['packages']['$arch']['integrity']")
cl_ver=$(j "d['claude']['version']")
tgz="$INPUTS/$(echo "$cl_name" | sed 's#@##; s#/#-#')-$cl_ver.tgz"
[ -f "$tgz" ] || (cd "$INPUTS" && npm pack "$cl_name@$cl_ver" --silent >/dev/null)
got="sha512-$(openssl dgst -sha512 -binary "$tgz" | openssl base64 -A)"
[ "$got" = "$cl_int" ] || { echo "claude package integrity mismatch" >&2; exit 4; }
mkdir -p "$INPUTS/claude-$arch" && tar -xzf "$tgz" -C "$INPUTS/claude-$arch"
say "claude $cl_ver verified ($cl_int)"

# 3. Cyrus runtime (bun --compile for the target) and assets
VERSION_CLI="$(node -p "require('$ROOT/apps/cli/package.json').version")"
RT="$OUT/stage/runtime"; mkdir -p "$RT/cyrus-assets" "$RT/bin"
(cd "$OUT" && bun build --compile --target="$bun_target" \
  --define "process.env.CYRUS_BUILD_VERSION=\"$VERSION_CLI\"" \
  "$ROOT/apps/cli/dist/src/app.js" --outfile "$RT/cyrus" >/dev/null)
EW="$ROOT/packages/edge-worker"
cp -R "$EW/prompts" "$RT/cyrus-assets/prompts"; cp "$EW/label-prompt-template.md" "$RT/cyrus-assets/"
cp -RL "$EW/cyrus-skills-plugin" "$RT/cyrus-assets/cyrus-skills-plugin"
cp "$INPUTS/cf-$arch/cloudflared" "$RT/bin/cloudflared"
cp "$INPUTS/claude-$arch/package/claude" "$RT/bin/claude"; chmod +x "$RT/bin/"*

# 4. App bundle
APP="$OUT/stage/$app_name.app"; C="$APP/Contents"
mkdir -p "$C/MacOS" "$C/Resources" "$C/Library/LaunchAgents"
swiftc -O -target "$swift_target" -o "$C/MacOS/CyrusDevice" "$SPIKE"/Sources/*.swift
mv "$RT" "$C/Resources/runtime"
cp "$SPIKE/com.atcyrus.device.runtime.plist" "$C/Library/LaunchAgents/"
cp "$SPIKE/Info.plist" "$C/Info.plist"
pb() { /usr/libexec/PlistBuddy -c "$1" "$C/Info.plist"; }
pb "Set :CFBundleIdentifier $bundle_id"; pb "Set :CFBundleName $app_name"
pb "Set :CFBundleShortVersionString $version"; pb "Set :CFBundleVersion $version"
pb "Add :CyrusDistributionChannel string $channel"

# 5. Every Mach-O must be exactly the target architecture (no accidental host arch)
while IFS= read -r f; do
  a=$(lipo -archs "$f" 2>/dev/null || true)
  [ "$a" = "$lipo_arch" ] || { echo "architecture mismatch: $f is '$a', expected $lipo_arch" >&2; exit 5; }
done < <(find "$APP" -type f -perm -u+x -exec sh -c 'file -b "$1" | grep -q Mach-O && echo "$1"' _ {} \;)
say "all executables are $lipo_arch only"

# 6. Sign inside-out
if [ "$channel" = production ]; then
  ent="$HERE/runtime.entitlements"
  for f in "$C/Resources/runtime/bin/"* "$C/Resources/runtime/cyrus"; do
    codesign --force --options runtime --timestamp --entitlements "$ent" --sign "$CYRUS_DEVELOPER_ID" "$f"; done
  codesign --force --options runtime --timestamp --sign "$CYRUS_DEVELOPER_ID" "$C/MacOS/CyrusDevice"
  codesign --force --options runtime --timestamp --sign "$CYRUS_DEVELOPER_ID" "$APP"
else
  for f in "$C/Resources/runtime/bin/"* "$C/Resources/runtime/cyrus" "$C/MacOS/CyrusDevice"; do codesign --force --sign - "$f"; done
  codesign --force --sign - "$APP"
fi
codesign --verify --strict --deep "$APP"

# 7. DMG
file_name="Cyrus-$version-$arch.dmg"; [ "$channel" = staging ] && file_name="Cyrus-Staging-$version-$arch.dmg"
ln -s /Applications "$OUT/stage/Applications"
hdiutil create -quiet -volname "$app_name" -srcfolder "$OUT/stage" -fs HFS+ -format UDZO "$OUT/$file_name"
if [ "$channel" = production ]; then
  xcrun notarytool submit "$OUT/$file_name" --keychain-profile "$CYRUS_NOTARY_PROFILE" --wait
  xcrun stapler staple "$OUT/$file_name"
fi
rm -rf "$OUT/stage"

# 8. Manifest
size=$(stat -f %z "$OUT/$file_name"); sha=$(shasum -a 256 "$OUT/$file_name" | cut -d' ' -f1)
python3 - "$OUT/manifest.json" <<PY
import json, sys, subprocess, platform, datetime
run = lambda *a: subprocess.run(a, capture_output=True, text=True).stdout.strip()
json.dump({
  "schemaVersion": 1, "product": "Cyrus for Mac", "channel": "$channel",
  "version": "$version", "architecture": "$arch", "machO": "$lipo_arch",
  "file": "$file_name", "size": int("$size"), "sha256": "$sha",
  "bundleId": "$bundle_id", "minimumMacOS": "13.0",
  "runtime": {"cyrusCli": "$VERSION_CLI", "bunTarget": "$bun_target", "bun": run("bun", "--version")},
  "inputs": {"cloudflared": {"version": "$cf_ver", "sha256": "$cf_sha"},
             "claude": {"version": "$cl_ver", "integrity": "$cl_int"}},
  "signing": {"type": "developer-id" if "$channel" == "production" else "ad-hoc",
              "notarized": "$channel" == "production"},
  "provenance": {"gitCommit": run("git", "-C", "$ROOT", "rev-parse", "HEAD"),
                 "gitDirty": bool(run("git", "-C", "$ROOT", "status", "--porcelain", "--untracked-files=no")),
                 "builtAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
                 "builder": {"macOS": platform.mac_ver()[0], "hostArch": platform.machine(),
                             "swift": run("swiftc", "--version").splitlines()[0] if run("swiftc", "--version") else None}},
}, open(sys.argv[1], "w"), indent=2)
PY
say "built $file_name ($size bytes, sha256 $sha)"
