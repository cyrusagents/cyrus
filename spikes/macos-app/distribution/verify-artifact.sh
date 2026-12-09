#!/usr/bin/env bash
# Verify a Cyrus for Mac installer against its manifest before any redirect may
# point at it. Read-only. Exits non-zero on the first failure.
#   verify-artifact.sh <installer.dmg> <manifest.json>
set -uo pipefail
export LC_ALL=C
DMG="$1"; MANIFEST="$2"
m() { python3 -c "import json,sys;d=json.load(open('$MANIFEST'));v=d$1;print(v if not isinstance(v,bool) else str(v).lower())"; }
fail() { echo "FAIL: $*"; [ -n "${MNT:-}" ] && hdiutil detach -quiet "$MNT"; exit 1; }
ok() { echo "ok:   $*"; }
[ "$(stat -f %z "$DMG")" = "$(m "['size']")" ] && ok "size $(m "['size']")" || fail "size differs from manifest"
[ "$(shasum -a 256 "$DMG" | cut -d' ' -f1)" = "$(m "['sha256']")" ] && ok "sha256 $(m "['sha256']")" || fail "sha256 differs from manifest"
[ "$(basename "$DMG")" = "$(m "['file']")" ] && ok "file name" || fail "file name differs from manifest"
channel=$(m "['channel']"); version=$(m "['version']"); arch=$(m "['machO']")
MNT=$(mktemp -d /tmp/cyrus-verify.XXXXXX); hdiutil attach -quiet -readonly -nobrowse -mountpoint "$MNT" "$DMG" || fail "cannot mount"
APP=$(find "$MNT" -maxdepth 1 -name "*.app" | head -1); [ -n "$APP" ] || fail "no app in image"
pl() { /usr/libexec/PlistBuddy -c "Print :$1" "$APP/Contents/Info.plist" 2>/dev/null; }
[ "$(pl CFBundleIdentifier)" = "$(m "['bundleId']")" ] && ok "bundle id $(pl CFBundleIdentifier)" || fail "bundle id"
[ "$(pl CFBundleShortVersionString)" = "$version" ] && ok "version $version" || fail "version"
[ "$(pl CyrusDistributionChannel)" = "$channel" ] && ok "channel $channel" || fail "channel stamp"
bad=0; n=0
while IFS= read -r f; do n=$((n+1)); [ "$(lipo -archs "$f" 2>/dev/null)" = "$arch" ] || { echo "  wrong arch: $f"; bad=1; }; done \
  < <(find "$APP" -type f -perm -u+x -exec sh -c 'file -b "$1" | grep -q Mach-O && echo "$1"' _ {} \;)
[ $bad = 0 ] && ok "$n executables, all $arch only" || fail "architecture"
codesign --verify --strict --deep "$APP" 2>/dev/null && ok "code signature valid" || fail "code signature"
auth=$(codesign -dv "$APP" 2>&1 | grep -E "^Authority=" | head -1)
if [ "$channel" = production ]; then
  [[ "$auth" == *"Developer ID Application"* ]] && ok "$auth" || fail "production must be Developer ID signed"
  xcrun stapler validate -q "$DMG" && ok "notarization ticket stapled" || fail "not notarized/stapled"
  spctl -a -t open --context context:primary-signature "$DMG" 2>/dev/null && ok "Gatekeeper accepts" || fail "Gatekeeper rejects"
else
  [ -z "$auth" ] && ok "ad-hoc signed (staging)" || fail "staging should be ad-hoc"
  [[ "$version" == *-staging* ]] && ok "prerelease version" || fail "staging must be a -staging prerelease"
fi
rt="$APP/Contents/Resources/runtime/cyrus"
if [ "$arch" = x86_64 ]; then v=$(arch -x86_64 "$rt" --version 2>&1 | tail -1); else v=$("$rt" --version 2>&1 | tail -1); fi
[ "$v" = "$(m "['runtime']['cyrusCli']")" ] && ok "runtime runs: cyrus $v" || fail "runtime does not run ($v)"
hdiutil detach -quiet "$MNT"; echo "VERIFIED $(basename "$DMG")"
