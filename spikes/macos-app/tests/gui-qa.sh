#!/usr/bin/env bash
# CYPACK-1682: evidence helper for the checks that need a real GUI login on a
# DISPOSABLE macOS account (login item, sign-out/sign-in, menu bar, window).
#
# It never contacts Hosted: it selects a loopback fixture environment and
# pre-pairs it with a synthetic key and NO tunnel token, so the runtime starts
# fully offline, even when launched at sign-in.
#
#   gui-qa.sh prepare --disposable-account [--identity normal|fresh]
#   (take screenshots: menu bar icon with menu closed and open; click Done)
#   gui-qa.sh window                         # after Done/close: runtime kept?
#   (sign out, sign in)
#   gui-qa.sh verify                         # after sign-in
#   gui-qa.sh hidden                         # relaunch with the fallback forced (QA)
#   (choose Quit Cyrus from the menu)
#   gui-qa.sh after-quit
#   gui-qa.sh cleanup
set -uo pipefail
export LC_ALL=C
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC_APP="$HERE/../build/Cyrus.app"
DEST="$HOME/Applications/Cyrus.app"
HOST="$DEST/Contents/MacOS/CyrusDevice"
BASE="$HOME/Library/Application Support/Cyrus"
FIXTURE_URL="http://127.0.0.1:4996"
PORT=3651
STATE="$HOME/.cyrus-gui-qa"

say() { printf '%s\n' "$*"; }
fail() { say "ABORT: $*"; exit 1; }
need_gui() { [ "$(launchctl managername)" = "Aqua" ] || fail "run this in a GUI login session (launchctl managername=$(launchctl managername))"; }
envstatus() { "$HOST" --environment-status; }
log_file() { echo "$HOME/Library/Logs/CyrusDevice/runtime-$(envstatus | sed -E 's/environment=([^ ]+).*/\1/').log"; }
home_dir() { envstatus | sed -E 's/.* home=(.+) linked=.*/\1/'; }
runtimes() { pgrep -f "runtime/cyrus --cyrus-home $BASE" | wc -l | tr -d ' '; }
phase() { python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("phase"))' "$(home_dir)/runtime.json" 2>/dev/null || echo none; }
evidence() {
  say "login item: $("$HOST" --login-item-status)"
  say "app running: $(pgrep -f "$HOST" >/dev/null && echo yes || echo no); runtimes for this account: $(runtimes); runtime.json phase: $(phase)"
  say "port $PORT listening: $(lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1 && echo yes || echo no)"
  say "duplicate check: $("$HOST" --duplicate-check | head -1)"
  say "recent log:"; grep -E "launch:|menu bar item|window (shown|closed)|state: (ready|blocked|failed|stopped)|legacy agent" "$(log_file)" 2>/dev/null | tail -8 | sed 's/^/  /'
}

case "${1:-}" in
prepare)
  need_gui
  [ "${2:-}" = "--disposable-account" ] || fail "pass --disposable-account to confirm this is a throwaway macOS account"
  [ -e "$HOME/.cyrus" ] && fail "~/.cyrus exists: this account has a Cyrus CLI pairing; use a disposable account"
  ls "$BASE"/environments/*/.env >/dev/null 2>&1 && fail "$BASE already has pairings; use a disposable account"
  [ -d "$SRC_APP" ] || fail "build first: spikes/macos-app/build-app.sh"
  mkdir -p "$HOME/Applications" "$STATE"
  rm -rf "$DEST"; cp -R "$SRC_APP" "$DEST"
  if [ "${4:-}" = "fresh" ] || [ "${3:-}" = "fresh" ]; then
    /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier com.atcyrus.device.qa.$(date +%s)" "$DEST/Contents/Info.plist"
    codesign --force --sign - "$DEST" >/dev/null 2>&1
  fi
  say "identity: $(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$DEST/Contents/Info.plist") at $DEST"
  "$HOST" --environment "$FIXTURE_URL" >/dev/null
  H="$(home_dir)"; mkdir -p "$H"
  printf 'CYRUS_API_KEY=qa-synthetic\nCYRUS_SERVER_PORT=%s\nCYRUS_APP_URL=%s\n' "$PORT" "$FIXTURE_URL" > "$H/.env"
  "$HOST" --login-item on
  date +%s > "$STATE/prepared-at"
  open "$DEST"; sleep 8
  evidence
  say ""
  say "NEXT: screenshot the Cyrus icon in the menu bar with its menu closed, then open."
  say "      Click Done (or close the window), then run: $0 window"
  ;;
window)
  need_gui
  say "window should be gone (check visually); runtime should be unchanged:"; evidence ;;
verify)
  need_gui
  say "after sign-in (expect: atLogin=true, no 'window shown' after it, 1 runtime, phase ready):"; evidence ;;
hidden)
  need_gui
  osascript -e 'quit app id "'"$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$DEST/Contents/Info.plist")"'"' 2>/dev/null; sleep 3
  CYRUS_DEVICE_QA_FORCE_MENUBAR_HIDDEN=1 "$HOST" >/dev/null 2>&1 &
  sleep 8; say "forced-hidden fallback (QA): the window should show the menu-bar banner. Screenshot it."; evidence
  say "For the genuine case: turn Cyrus off in System Settings > Menu Bar, relaunch, and check 'menu bar item visible=false probed=false'." ;;
after-quit)
  say "after Quit (expect: app not running, 0 runtimes, phase none, port free):"; evidence ;;
cleanup)
  "$HOST" --login-item off 2>/dev/null
  osascript -e 'quit app id "'"$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$DEST/Contents/Info.plist" 2>/dev/null)"'"' 2>/dev/null; sleep 3
  rm -rf "$DEST" "$BASE" "$STATE"; say "cleaned up (runtimes left: $(runtimes))" ;;
*) sed -n '2,18p' "$0" ;;
esac
