#!/usr/bin/env bash
# CYPACK-1682: Hosted environment selector, isolated. Two loopback Hosted stubs
# stand in for preview environments; staging is contacted read-only with a
# synthetic (invalid) key. Production is never selected.
set -uo pipefail
export LC_ALL=C
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="${APP:-$HERE/../build/Cyrus.app}"
HOST="$APP/Contents/MacOS/CyrusDevice"
WORK="$(mktemp -d /tmp/cyrus-env.XXXXXX)"
BASE="$WORK/base"; LOGS="$WORK/logs"; mkdir -p "$BASE" "$LOGS"
PIDS=()
cleanup() { for p in "${PIDS[@]}"; do kill -TERM "$p" 2>/dev/null; done; sleep 2; rm -rf "$WORK"; }
trap cleanup EXIT
sel() { CYRUS_DEVICE_HOME="$BASE" "$HOST" --environment "$1"; }
status() { CYRUS_DEVICE_HOME="$BASE" CYRUS_DEVICE_LOG_DIR="$LOGS" "$HOST" --environment-status; }
home_of() { status | sed -E 's/.* home=([^ ]+) .*/\1/'; }
stub() { # port name : logs every request
  cat > "$WORK/stub-$2.ts" <<TS
Bun.serve({ port: $1, hostname: "127.0.0.1", fetch(req) {
  console.log(new Date().toISOString(), req.method, new URL(req.url).pathname);
  return Response.json({ success: false, error: "Invalid auth key" }, { status: 401 });
}});
TS
  bun "$WORK/stub-$2.ts" > "$WORK/stub-$2.log" 2>&1 & PIDS+=($!)
}
pair() { # pre-pair the selected environment's home (simulated; no tunnel)
  local h; h=$(home_of); mkdir -p "$h"
  printf 'CYRUS_API_KEY=synthetic-%s\nCYRUS_SERVER_PORT=%s\nCYRUS_APP_URL=%s\n' "$1" "$2" "$3" > "$h/.env"
}
listening() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1 && echo yes || echo no; }
wait_log() { local i=0; until grep -qE "$2" "$LOGS"/runtime-"$1".log 2>/dev/null; do sleep 0.5; i=$((i+1)); [ $i -gt 60 ] && { echo "TIMEOUT $2"; return 1; }; done; }
runtimes() { pgrep -f "runtime/cyrus --cyrus-home $BASE" | wc -l | tr -d ' '; }
A="http://127.0.0.1:4996"; B="http://localhost:4995"
stub 4996 a; stub 4995 b; sleep 1

echo "### 1. Default is production (no selection file)"
status | sed -E 's#'"$BASE"'#<base>#'

echo; echo "### 2. Custom URL validation"
for u in "http://example.com" "https://staging.app.atcyrus.com" "https://cyrus-hosted-7f3k2p9qa-ceedar.vercel.app" "https://cyrus-preview-my-branch.vercel.app/devices?x=1"; do
  echo "$u -> $(CYRUS_DEVICE_HOME="$WORK/validate" "$HOST" --environment "$u" | tr '\n' ' ')"
done

echo; echo "### 3. Separate homes: pre-pair preview A (port 3644) and preview B (port 3645)"
sel "$A" >/dev/null; pair a 3644 "$A"; HA=$(home_of)
sel "$B" >/dev/null; pair b 3645 "$B"; HB=$(home_of)
[ "$HA" != "$HB" ] && echo "A and B use different homes: yes"
sel "$A" >/dev/null

echo; echo "### 4. Start on A, then switch A -> B -> staging (unlinked) -> A"
env -i HOME="$HOME" USER="$USER" TMPDIR="${TMPDIR:-/tmp}" PATH=/usr/bin:/bin CYRUS_DEVICE_HOME="$BASE" CYRUS_DEVICE_LOG_DIR="$LOGS" "$HOST" --headless >/dev/null 2>&1 & HP=$!; PIDS+=($HP)
IDA=$(status | sed -E 's/environment=([^ ]+).*/\1/'); wait_log "$IDA" "state: ready"
echo "A ready: port 3644 listening=$(listening 3644), runtimes=$(runtimes)"
RP=$(pgrep -f "cyrus --cyrus-home $HA start"); echo "A runtime CYRUS_APP_URL: $(ps -E -ww -o command= -p "$RP" | tr ' ' '\n' | grep '^CYRUS_APP_URL=')"
IDB=$(sel "$B" | sed -E 's/selected ([^ ]+) .*/\1/'); kill -HUP $HP; wait_log "$IDB" "state: ready"
grep -hE "listening on|switching|now on|state: (stopped|ready)" "$LOGS"/runtime-"$IDA".log "$LOGS"/runtime-"$IDB".log | sed -E 's/^.*(\[CyrusDevice|\[SharedApp)/\1/' | cut -c1-150 | tail -6
echo "after A->B: 3644 listening=$(listening 3644) (A stopped), 3645 listening=$(listening 3645), runtimes=$(runtimes), A runtime.json left=$([ -e "$HA/runtime.json" ] && echo yes || echo no)"
RP=$(pgrep -f "cyrus --cyrus-home $HB start"); echo "B runtime CYRUS_APP_URL: $(ps -E -ww -o command= -p "$RP" | tr ' ' '\n' | grep '^CYRUS_APP_URL=')"
sel staging >/dev/null; kill -HUP $HP; sleep 3
echo "after B->staging (not linked): 3645 listening=$(listening 3645), runtimes=$(runtimes); $(status | grep -oE 'environment=[^ ]+|linked=[a-z]+' | tr '\n' ' ')"
sel "$A" >/dev/null; kill -HUP $HP; sleep 1; wait_log "$IDA" "now on $IDA" >/dev/null; sleep 4
echo "after staging->A: 3644 listening=$(listening 3644), runtimes=$(runtimes)"

echo; echo "### 5. Relaunch keeps the selection (Finder or login launch reads the same file)"
kill -TERM $HP; sleep 3; echo "after quit: runtimes=$(runtimes)"
env -i HOME="$HOME" USER="$USER" TMPDIR="${TMPDIR:-/tmp}" PATH=/usr/bin:/bin CYRUS_DEVICE_HOME="$BASE" CYRUS_DEVICE_LOG_DIR="$LOGS" "$HOST" --headless >/dev/null 2>&1 & HP=$!; PIDS+=($HP)
sleep 6; echo "relaunched: $(status | grep -oE 'environment=[^ ]+') 3644 listening=$(listening 3644), runtimes=$(runtimes)"
kill -TERM $HP; sleep 3

echo; echo "### 6. A pairing made with another Hosted is refused"
sed -i '' "s#^CYRUS_APP_URL=.*#CYRUS_APP_URL=https://app.atcyrus.com#" "$HA/.env"
env -i HOME="$HOME" PATH=/usr/bin:/bin CYRUS_DEVICE_HOME="$BASE" CYRUS_DEVICE_LOG_DIR="$LOGS" "$HOST" --headless >/dev/null 2>&1 & HP=$!; PIDS+=($HP)
sleep 3; grep -oE 'state: blocked\([^)]*\)' "$LOGS/runtime-$IDA.log" | tail -1; echo "runtimes=$(runtimes)"; kill -TERM $HP; sleep 1
sed -i '' "s#^CYRUS_APP_URL=.*#CYRUS_APP_URL=$A#" "$HA/.env"

echo; echo "### 7. Staging, real (read-only): link with a synthetic key"
sel staging >/dev/null
env -i HOME="$HOME" PATH=/usr/bin:/bin CYRUS_DEVICE_HOME="$BASE" CYRUS_DEVICE_LOG_DIR="$LOGS" CYRUS_DEVICE_TEST_LINK_KEY=cysk_synthetic_invalid_spike "$HOST" --headless >/dev/null 2>&1 & HP=$!; PIDS+=($HP)
wait_log staging "link outcome" >/dev/null; grep -E "Config API request failed|\] link outcome" "$LOGS/runtime-staging.log" | sed -E 's/.*(Config API request failed[^"]*).*/\1/' | cut -c1-160 | head -2
echo "staging home has a pairing: $([ -e "$(home_of)/.env" ] && echo yes || echo no)"
kill -TERM $HP; sleep 1

echo; echo "### 8. No production traffic"
echo "stub A requests: $(wc -l < "$WORK/stub-a.log" | tr -d ' '), stub B requests: $(wc -l < "$WORK/stub-b.log" | tr -d ' ') (pre-paired, so none expected)"
echo "homes: $(ls "$BASE/environments" | tr '\n' ' ')"
grep -l "app.atcyrus.com" "$BASE"/environments/*/.env 2>/dev/null | grep -v staging | sed 's/^/production URL in a pairing: /' || true
for e in "$BASE"/environments/*/.env; do echo "$(basename "$(dirname "$e")"): $(grep '^CYRUS_APP_URL=' "$e")"; done
echo "production home created: $([ -d "$BASE/environments/production" ] && echo yes || echo no)"

echo; echo "### 9. Linked identity comes only from the pairing response (never inferred)"
idstub() { # port name response-json
  cat > "$WORK/idstub-$2.ts" <<TS
Bun.serve({ port: $1, hostname: "127.0.0.1", fetch(req) {
  const u = new URL(req.url);
  if (u.pathname !== "/api/config" || u.searchParams.get("auth_key") !== "cysk_synthetic_good")
    return Response.json({ success: false, error: "Invalid auth key" }, { status: 401 });
  return Response.json({ success: true, config: $3 });
}});
TS
  bun "$WORK/idstub-$2.ts" >/dev/null 2>&1 & PIDS+=($!)
}
# Today's contract (device-code path): no kind, team name or owner.
idstub 4994 today '{ teamId: "team-fixture", deviceId: "device-fixture", apiKey: "synthetic-api", cloudflareToken: "synthetic-tunnel", serverPort: 3652 }'
# Proposed additive fields.
idstub 4993 proposed '{ teamId: "team-fixture", deviceId: "device-fixture", apiKey: "synthetic-api", cloudflareToken: "synthetic-tunnel", serverPort: 3653, device: { kind: "personal", name: "Fixture Mac", ownerName: "Fixture Owner" }, team: { name: "Fixture Team" } }'
sleep 1
for case in "today http://127.0.0.1:4994" "proposed http://127.0.0.1:4993"; do
  set -- $case
  sel "$2" >/dev/null; ID=$(status | sed -E 's/environment=([^ ]+).*/\1/')
  env -i HOME="$HOME" PATH=/usr/bin:/bin CYRUS_DEVICE_HOME="$BASE" CYRUS_DEVICE_LOG_DIR="$LOGS" CYRUS_DEVICE_TEST_LINK_KEY=cysk_synthetic_good "$HOST" --headless >/dev/null 2>&1 & HP=$!; PIDS+=($HP)
  wait_log "$ID" "\] link outcome" >/dev/null; kill -TERM $HP; sleep 2
  say_id="$(status | grep '^identity:' || echo 'identity: (none)')"
  echo "$1 contract -> $say_id"
done
