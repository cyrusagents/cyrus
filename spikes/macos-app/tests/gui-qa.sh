#!/usr/bin/env bash
# CYPACK-1682: evidence helper for checks that need a real GUI login
# (login item, sign-out/sign-in, menu bar, window dismissal, staging linking).
#
# Two modes:
#   --disposable-account  a throwaway macOS account (refuses existing pairings)
#   --existing-account    an account that already runs production Cyrus. The
#                         script never writes ~/.cyrus (verified by checksum),
#                         never selects production, uses a separate app identity,
#                         and restores the previous selection and Launch at
#                         Login state on cleanup.
#
# The login-cycle fixture is offline: a loopback environment pre-paired with a
# synthetic key, NO tunnel token, on port 3651. It never contacts Hosted.
#
#   gui-qa.sh prepare --existing-account|--disposable-account [--identity normal|fresh]
#   (screenshot the menu bar icon with its menu closed and open; click Done)
#   gui-qa.sh window          # after Done/close: window gone, runtime kept?
#   (sign out, sign in)
#   gui-qa.sh verify          # after sign-in
#   gui-qa.sh hidden          # relaunch with the fallback forced (QA only)
#   (choose Quit Cyrus from the menu)
#   gui-qa.sh after-quit
#   gui-qa.sh staging-precheck  # before linking staging: who holds port 3456?
#   gui-qa.sh cleanup
set -uo pipefail
export LC_ALL=C
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC_APP="$HERE/../build/Cyrus.app"
STATE="$HOME/.cyrus-gui-qa"
BASE="$HOME/Library/Application Support/Cyrus"
FIXTURE_URL="http://127.0.0.1:4996"
PORT=3651

say() { printf '%s\n' "$*"; }
fail() { say "ABORT: $*"; exit 1; }
need_gui() { [ "$(launchctl managername)" = "Aqua" ] || fail "run this in a GUI login session (launchctl managername=$(launchctl managername))"; }
DEST="$(cat "$STATE/dest" 2>/dev/null || echo "$HOME/Applications/Cyrus QA.app")"
HOST="$DEST/Contents/MacOS/CyrusDevice"
bundle_id() { /usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$DEST/Contents/Info.plist" 2>/dev/null; }
envstatus() { "$HOST" --environment-status; }
log_file() { echo "$HOME/Library/Logs/CyrusDevice/runtime-$(envstatus | sed -E 's/environment=([^ ]+).*/\1/').log"; }
home_dir() { envstatus | head -1 | sed -E 's/.* home=(.+) linked=.*/\1/'; }
runtimes() { pgrep -f "runtime/cyrus --cyrus-home $BASE" | wc -l | tr -d ' '; }
phase() { python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("phase"))' "$(home_dir)/runtime.json" 2>/dev/null || echo none; }
cli_fingerprint() { [ -d "$HOME/.cyrus" ] && find "$HOME/.cyrus" -maxdepth 1 -type f \( -name '.env' -o -name 'config.json' \) -exec shasum {} + 2>/dev/null | shasum | cut -c1-12 || echo "absent"; }
evidence() {
  say "login item: $("$HOST" --login-item-status)"
  say "selected: $(envstatus | grep -oE 'environment=[^ ]+ url=[^ ]+')"
  say "app running: $(pgrep -f "$HOST" >/dev/null && echo yes || echo no); app runtimes: $(runtimes); runtime.json phase: $(phase)"
  say "port $PORT listening: $(lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1 && echo yes || echo no)"
  say "duplicate check: $("$HOST" --duplicate-check | head -1)"
  [ -f "$STATE/cli-before" ] && say "~/.cyrus .env/config.json unchanged: $([ "$(cat "$STATE/cli-before")" = "$(cli_fingerprint)" ] && echo yes || echo NO)"
  say "recent log:"; grep -E "launch:|menu bar item|window (shown|closed)|state: (ready|blocked|failed|stopped)|legacy agent" "$(log_file)" 2>/dev/null | tail -8 | sed 's/^/  /'
}

case "${1:-}" in
prepare)
  need_gui
  mode="${2:-}"; identity="fresh"; [ "${3:-}" = "--identity" ] && identity="${4:-fresh}"
  [ -d "$SRC_APP" ] || fail "build first: spikes/macos-app/build-app.sh"
  [ -e "$STATE/dest" ] && fail "a QA run is already prepared; run cleanup first"
  case "$mode" in
  --disposable-account)
    [ -e "$HOME/.cyrus" ] && fail "~/.cyrus exists; this is not a disposable account (use --existing-account)"
    ls "$BASE"/environments/*/.env >/dev/null 2>&1 && fail "$BASE already has pairings" ;;
  --existing-account)
    # Switching the app away from production would disconnect an app-paired
    # production device; refuse rather than risk it.
    if [ -f "$BASE/environments/production/.env" ] && ! grep -q '"kind" *: *"\(staging\|custom\)"' "$BASE/hosted-environment.json" 2>/dev/null; then
      fail "the Cyrus app on this account is paired with production and selected; not switching it"
    fi
    [ "$identity" = "normal" ] && pgrep -x CyrusDevice >/dev/null && fail "a Cyrus app is running; --identity normal would hand off to it" ;;
  *) fail "pass --existing-account or --disposable-account" ;;
  esac
  mkdir -p "$STATE" "$HOME/Applications"
  cli_fingerprint > "$STATE/cli-before"
  cp "$BASE/hosted-environment.json" "$STATE/selection-before.json" 2>/dev/null || echo none > "$STATE/selection-before.json"
  dest="$HOME/Applications/Cyrus QA.app"; [ "$identity" = "normal" ] && dest="$HOME/Applications/Cyrus.app"
  [ -e "$dest" ] && fail "$dest already exists; not overwriting it"
  cp -R "$SRC_APP" "$dest"; echo "$dest" > "$STATE/dest"; DEST="$dest"; HOST="$DEST/Contents/MacOS/CyrusDevice"
  if [ "$identity" = "fresh" ]; then
    /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier com.atcyrus.device.qa.$(date +%s)" "$DEST/Contents/Info.plist"
    codesign --force --sign - "$DEST" >/dev/null 2>&1
  fi
  "$HOST" --login-item-status > "$STATE/login-before"
  say "identity: $(bundle_id) at $DEST (ad-hoc signed; not Developer ID, not notarized)"
  "$HOST" --environment "$FIXTURE_URL" >/dev/null
  H="$(home_dir)"; mkdir -p "$H"; echo "$H" > "$STATE/fixture-home"
  printf 'CYRUS_API_KEY=qa-synthetic\nCYRUS_SERVER_PORT=%s\nCYRUS_APP_URL=%s\n' "$PORT" "$FIXTURE_URL" > "$H/.env"
  "$HOST" --login-item on
  open "$DEST"; sleep 8
  evidence
  say ""
  say "NEXT: screenshot the Cyrus icon in the menu bar with its menu closed, then open."
  say "      Click Done (or close the window), then run: $0 window"
  ;;
window)
  need_gui; say "window should be gone (check visually); runtime should be unchanged:"; evidence ;;
verify)
  need_gui; say "after sign-in (expect: launch atLogin=true, no 'window shown' after it, 1 runtime, phase ready):"; evidence ;;
hidden)
  need_gui
  osascript -e "quit app id \"$(bundle_id)\"" 2>/dev/null; sleep 3
  CYRUS_DEVICE_QA_FORCE_MENUBAR_HIDDEN=1 "$HOST" >/dev/null 2>&1 &
  sleep 8; say "forced-hidden fallback (QA only): the window should show the menu-bar banner. Screenshot it."; evidence
  say "Genuine case: turn Cyrus off in System Settings > Menu Bar, relaunch, check 'visible=false probed=false'." ;;
after-quit)
  say "after Quit (expect: app not running, 0 app runtimes, phase none, port $PORT free):"; evidence ;;
staging-precheck)
  # Hosted routes every device tunnel to localhost:3456 and pairs with port 3456.
  owner="$(lsof -nP -iTCP:3456 -sTCP:LISTEN -Fpc 2>/dev/null | tr '\n' ' ')"
  say "port 3456 holder: ${owner:-none}"
  say "other Cyrus runtimes for this user:"; "$HOST" --duplicate-check | sed 's/^/  /'
  if [ -n "$owner" ]; then
    say "RESULT: a staging runtime on this Mac will refuse to start (fail closed: no tunnel) while 3456 is held."
    say "        Staging and production both need port 3456 today; testing staging here means stopping the local"
    say "        production runtime for the test, a different Mac/account, or Hosted assigning per-device ports."
  else
    say "RESULT: port 3456 is free; staging can be linked from Advanced > Hosted Environment > Staging."
  fi ;;
cleanup)
  [ -f "$STATE/dest" ] || fail "nothing prepared"
  osascript -e "quit app id \"$(bundle_id)\"" 2>/dev/null; sleep 3
  grep -q "mainApp=enabled" "$STATE/login-before" 2>/dev/null || "$HOST" --login-item off >/dev/null 2>&1
  if grep -q '"kind"' "$STATE/selection-before.json" 2>/dev/null; then cp "$STATE/selection-before.json" "$BASE/hosted-environment.json"
  else rm -f "$BASE/hosted-environment.json"; fi
  [ -n "$(cat "$STATE/fixture-home" 2>/dev/null)" ] && rm -rf "$(cat "$STATE/fixture-home")"
  rm -rf "$DEST"
  say "~/.cyrus .env/config.json unchanged: $([ "$(cat "$STATE/cli-before")" = "$(cli_fingerprint)" ] && echo yes || echo NO)"
  rm -rf "$STATE"; say "cleaned up: QA app, fixture home and selection restored (app runtimes left: $(runtimes))" ;;
*) sed -n '2,26p' "$0" ;;
esac
