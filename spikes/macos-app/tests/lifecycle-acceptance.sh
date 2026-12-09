#!/usr/bin/env bash
# CYPACK-1682: isolated lifecycle checks for the macOS host + compiled runtime.
# Temp homes, a loopback Hosted stub and synthetic keys/tokens only. Never
# touches ~/.cyrus or the app's default home. Usage: lifecycle-acceptance.sh
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="${APP:-$HERE/../build/Cyrus.app}"
HOST="$APP/Contents/MacOS/CyrusDevice"
CYRUS="$APP/Contents/Resources/runtime/cyrus"
WORK="$(mktemp -d /tmp/cyrus-lifecycle.XXXXXX)"
STUB_PORT=4998
PIDS=()
cleanup() { for p in "${PIDS[@]}"; do kill -TERM "$p" 2>/dev/null; done; sleep 2; rm -rf "$WORK"; }
trap cleanup EXIT

stub() { # tunnel token returned by the stub (empty = no tunnel)
  cat > "$WORK/stub.ts" <<'TS'
const TOKEN = process.env.STUB_TUNNEL_TOKEN ?? "";
Bun.serve({ port: Number(process.env.STUB_PORT), hostname: "127.0.0.1", fetch(req) {
  const u = new URL(req.url);
  if (u.pathname !== "/api/config") return new Response("no", { status: 404 });
  if (u.searchParams.get("auth_key") !== "cysk_synthetic_good")
    return Response.json({ success: false, error: "Invalid auth key" }, { status: 401 });
  return Response.json({ success: true, config: { cloudflareToken: TOKEN, apiKey: "synthetic-api", teamId: "team-fixture", serverPort: Number(process.env.FIXTURE_PORT) } });
}});
TS
  STUB_PORT=$STUB_PORT FIXTURE_PORT=$2 STUB_TUNNEL_TOKEN="$1" bun "$WORK/stub.ts" >/dev/null 2>&1 & PIDS+=($!); sleep 1
}
home() { # an app base whose selected environment is the loopback stub (never production)
  mkdir -p "$WORK/$1"
  CYRUS_DEVICE_HOME="$WORK/$1" "$HOST" --environment "http://127.0.0.1:$STUB_PORT" >/dev/null
  mkdir -p "$(eh "$WORK/$1")"; echo "$WORK/$1"
}
eh() { CYRUS_DEVICE_HOME="$1" "$HOST" --environment-status | head -1 | sed -E 's/.* home=([^ ]+) .*/\1/'; } # selected env's home
host() { # home, logdir, extra env...  (runs host headless in background)
  local h="$1" l="$2"; shift 2
  env -i HOME="$HOME" USER="$USER" TMPDIR="${TMPDIR:-/tmp}" PATH=/usr/bin:/bin \
    CYRUS_DEVICE_HOME="$h" CYRUS_DEVICE_LOG_DIR="$l" "$@" \
    "$HOST" --headless >/dev/null 2>&1 & PIDS+=($!); echo $!
}
states() { grep -oE "state: [a-z]+(\([^)]*\))?|\] link outcome: [a-z]+|exited code=[0-9]+" "$1"/runtime-*.log | sed -E 's/pid: [0-9]+/pid/' | tr '\n' ';'; echo; }
wait_for() { local i=0; until grep -qE "$2" "$1"/runtime-*.log 2>/dev/null; do sleep 0.5; i=$((i+1)); [ $i -gt ${3:-120} ] && { echo "TIMEOUT waiting for $2"; return 1; }; done; }

echo "### 1. Pre-paired home, no tunnel token (simulated pairing): starting -> ready"
stub "" 3641
H=$(home ready); L="$WORK/log-ready"
printf 'CYRUS_API_KEY=synthetic-api\nCYRUS_SERVER_PORT=3641\nCYRUS_APP_URL=http://127.0.0.1:%s\n' "$STUB_PORT" > "$(eh "$H")/.env"
P=$(host "$H" "$L")
wait_for "$L" "state: ready"
echo "states: $(states "$L")"
python3 - "$(eh "$H")/runtime.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
print("runtime.json:", json.dumps({k: d.get(k) for k in ("phase", "serverPort", "tunnel")}))
PY
echo "loopback /status after ready: $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3641/status)"

echo; echo "### 2. Duplicate, same home: second host is blocked, CLI lock refuses"
L2="$WORK/log-dup-host"
host "$H" "$L2" >/dev/null
wait_for "$L2" "state: blocked" 20; echo "second host: $(grep -oE "state: blocked\([^)]*\)" "$L2"/runtime-*.log | head -1)"
"$CYRUS" --cyrus-home "$(eh "$H")" start >/dev/null 2>&1; echo "direct 'cyrus start' on same home exit code: $? (75 = already running)"
echo "first runtime still serving: $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3641/status)"

echo; echo "### 3. Quit: SIGTERM host -> runtime stops, runtime.json removed"
kill -TERM "$P"; sleep 3
pgrep -f "$CYRUS --cyrus-home $(eh "$H") start" >/dev/null && echo "runtime still running: YES (bad)" || echo "runtime stopped: yes"
[ -e "$(eh "$H")/runtime.json" ] && echo "runtime.json left behind: YES (bad)" || echo "runtime.json removed: yes"
echo "final states: $(states "$L")"

echo; echo "### 4. Link with bad key: failed, no runtime spawned"
H=$(home link-bad); L="$WORK/log-link-bad"
P=$(host "$H" "$L" CYRUS_DEVICE_TEST_LINK_KEY=cysk_synthetic_wrong)
wait_for "$L" "link outcome" 40; sleep 1
echo "states: $(states "$L")"; kill -TERM "$P"

echo; echo "### 5. Link (good key) then tunnel fails: linked, but never reported ready"
kill -TERM "${PIDS[0]}"; sleep 1; stub "synthetic-invalid-tunnel-token" 3642
H=$(home tunnel-fail); L="$WORK/log-tunnel-fail"
P=$(host "$H" "$L" CYRUS_DEVICE_TEST_LINK_KEY=cysk_synthetic_good)
wait_for "$L" "restarting in 4s" 60
echo "states (first two attempts): $(states "$L")"
grep -q "Pairing saved; not starting" "$L"/runtime-*.log && echo "auth ran with --no-start (no tunnel before duplicate check): yes"
ps -axww -o command= | grep -v grep | grep -q "cysk_synthetic_good" && echo "auth key visible in a process argv: YES (bad)" || echo "auth key absent from every process argv: yes"
grep -c "state: ready" "$L"/runtime-*.log | sed 's/^/times reported ready: /'
grep -oE "restarting in [0-9]+s \(attempt [0-9]+\): .*" "$L"/runtime-*.log | head -1
kill -TERM "$P"

echo; echo "### 6. Same tunnel token, different home (older CLI without the lock)"
FAKE="$WORK/fake-npm/lib/node_modules/cyrus-ai/dist/src"; mkdir -p "$FAKE"; echo 'setInterval(()=>{},1e6)' > "$FAKE/app.js"
H1=$(home npm-home); printf 'CYRUS_API_KEY=a\nCLOUDFLARE_TOKEN=synthetic-shared-team-token\n' > "$H1/.env"
H2=$(home app-home); printf 'CYRUS_API_KEY=b\nCLOUDFLARE_TOKEN=synthetic-shared-team-token\n' > "$(eh "$H2")/.env"
H3=$(home other-team); printf 'CYRUS_API_KEY=c\nCLOUDFLARE_TOKEN=synthetic-other-token\n' > "$(eh "$H3")/.env"
bun "$FAKE/app.js" --cyrus-home "$H1" start & PIDS+=($!); sleep 1
echo "app home sharing the token: $(CYRUS_DEVICE_HOME="$H2" "$HOST" --duplicate-check | head -1)"
echo "app home with another token: $(CYRUS_DEVICE_HOME="$H3" "$HOST" --duplicate-check | head -1)"

echo; echo "### 7. Legacy launch-agent entry point never starts a runtime"
"$HOST" --runtime-agent; echo "--runtime-agent exit code: $?"; "$HOST" --legacy-runtime-agent; echo "--legacy-runtime-agent exit code: $?"

echo; echo "### 8. Port already in use (only 127.0.0.1 held): fail closed, actionable, no tunnel"
H=$(home port-conflict); L="$WORK/log-port"
printf 'CYRUS_API_KEY=synthetic-api\nCYRUS_SERVER_PORT=3646\nCLOUDFLARE_TOKEN=synthetic-tunnel-token\nCYRUS_APP_URL=http://127.0.0.1:%s\n' "$STUB_PORT" > "$(eh "$H")/.env"
python3 -c 'import socket,time; s=socket.socket(); s.bind(("127.0.0.1",3646)); s.listen(); time.sleep(60)' & OCC=$!; PIDS+=($OCC); sleep 0.5
P=$(host "$H" "$L")
wait_for "$L" "state: blocked" 40
echo "states: $(states "$L")"
grep -q "Starting tunnel" "$L"/runtime-*.log && echo "tunnel started: YES (bad)" || echo "tunnel started: no"
echo "restart attempts: $(grep -c 'restarting in' "$L"/runtime-*.log)"
[ -e "$(eh "$H")/runtime.json" ] && echo "runtime.json left behind: YES (bad)" || echo "runtime.json left behind: no"
kill -0 "$OCC" 2>/dev/null && echo "process holding the port untouched: yes"
kill -TERM "$P"

echo; echo "### 9. Revocation: stop promptly, never restart on a revoked pairing; temporary failures change nothing"
FIXTURE="$HERE/fixtures/paired-device-identity.json"
RPORT=4989; RMODE="$WORK/revoke-mode"; echo current > "$RMODE"
cat > "$WORK/revoke-stub.ts" <<'TS'
import { readFileSync } from "node:fs";
const [fixturePath, port, modeFile] = process.argv.slice(2);
const f = JSON.parse(readFileSync(fixturePath, "utf8"));
const TEAM = f.configPersonal.config.teamId;
Bun.serve({ port: Number(port), hostname: "127.0.0.1", fetch(req) {
  const u = new URL(req.url); const mode = readFileSync(modeFile, "utf8").trim();
  if (u.pathname === "/api/config")
    return u.searchParams.get("auth_key") === "cysk_synthetic_good"
      ? Response.json({ ...f.configPersonal, config: { ...f.configPersonal.config, cloudflareToken: "synthetic-tunnel-token", serverPort: 3647 } })
      : Response.json({ success: false, error: "Invalid auth key" }, { status: 401 });
  if (u.pathname !== "/api/devices/identity") return new Response("nf", { status: 404 });
  if (req.headers.get("authorization") !== "Bearer fixture-api-key" || req.headers.get("x-cyrus-team-id") !== TEAM)
    return Response.json(f.currentRejected, { status: 401 });
  if (mode === "401") return Response.json(f.currentRejected, { status: 401 });
  if (mode === "503") return Response.json({ success: false, error: "Identity unavailable" }, { status: 503 });
  if (mode === "html") return new Response("<!DOCTYPE html>", { headers: { "content-type": "text/html" } });
  return Response.json(f.currentPersonal);
}});
TS
bun "$WORK/revoke-stub.ts" "$FIXTURE" $RPORT "$RMODE" >/dev/null 2>&1 & PIDS+=($!); sleep 1
B9="$WORK/revoke"; mkdir -p "$B9"; CYRUS_DEVICE_HOME="$B9" "$HOST" --environment "http://127.0.0.1:$RPORT" >/dev/null
H9=$(eh "$B9"); mkdir -p "$H9"; L9="$WORK/log-revoke"
TEAM=$(python3 -c "import json;print(json.load(open('$FIXTURE'))['configPersonal']['config']['teamId'])")
printf 'CYRUS_API_KEY=fixture-api-key\nCYRUS_TEAM_ID=%s\nCYRUS_SERVER_PORT=3647\nCYRUS_APP_URL=http://127.0.0.1:%s\n' "$TEAM" "$RPORT" > "$H9/.env"
rhost() { env -i HOME="$HOME" USER="$USER" TMPDIR="${TMPDIR:-/tmp}" PATH=/usr/bin:/bin CYRUS_DEVICE_HOME="$B9" CYRUS_DEVICE_LOG_DIR="$L9" "$@" "$HOST" --headless >/dev/null 2>&1 & PIDS+=($!); echo $!; }
pstatus() { python3 -c "import json;print(json.load(open('$H9/pairing.json')).get('status'))" 2>/dev/null || echo none; }
up() { curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:3647/status; }

P=$(rhost CYRUS_DEVICE_IDENTITY_REFRESH_SECONDS=2); wait_for "$L9" "state: ready" 60; sleep 3
echo "a. running, identity current: local=$(up) pairing=$(pstatus)"
echo 503 > "$RMODE"; sleep 5; echo "b. Hosted 503 (temporary):  local=$(up) pairing=$(pstatus) blocked=$(grep -c 'state: blocked' "$L9"/runtime-*.log)"
echo html > "$RMODE"; sleep 5; echo "c. HTML 200 (temporary):    local=$(up) pairing=$(pstatus) blocked=$(grep -c 'state: blocked' "$L9"/runtime-*.log)"
kill -TERM $P; sleep 3

echo current > "$RMODE"; P=$(rhost CYRUS_DEVICE_IDENTITY_REFRESH_SECONDS=600); wait_for "$L9" "state: ready" 60; sleep 3
echo 401 > "$RMODE"; T0=$(python3 -c 'import time;print(time.time())')
OUT=$("$APP/Contents/Resources/runtime/cyrus" __refresh-identity --cyrus-home "$H9"); RC=$?
wait_for "$L9" "pairing revoked by Hosted" 20
T1=$(python3 -c 'import time;print(time.time())')
sleep 1
echo "d. external refresh -> '$OUT' (exit $RC); app stopped runtime $(python3 -c "print(round($T1-$T0,1))")s later: local=$(up) port3647=$(lsof -nP -iTCP:3647 -sTCP:LISTEN >/dev/null && echo listening || echo free) runtime.json=$([ -e "$H9/runtime.json" ] && echo present || echo removed)"
echo "   app state: $(grep -oE 'state: blocked\([^)]*\)' "$L9"/runtime-*.log | tail -1 | cut -c1-90)"
kill -TERM $P; sleep 3

: > "$L9"/runtime-*.log; P=$(rhost CYRUS_DEVICE_IDENTITY_REFRESH_SECONDS=600); sleep 5
echo "e. relaunch on revoked pairing: spawned=$(grep -c 'spawned pid=.* command=start' "$L9"/runtime-*.log) local=$(up) state=$(grep -oE 'state: [a-z]+' "$L9"/runtime-*.log | tail -1)"
kill -TERM $P; sleep 2
"$APP/Contents/Resources/runtime/cyrus" --cyrus-home "$H9" start >/dev/null 2>&1; echo "f. direct 'cyrus start' on revoked pairing: exit $? (77 = revoked)"

echo current > "$RMODE"; : > "$L9"/runtime-*.log
P=$(rhost CYRUS_DEVICE_IDENTITY_REFRESH_SECONDS=3 CYRUS_DEVICE_TEST_LINK_KEY=cysk_synthetic_good); wait_for "$L9" "spawned pid=.* command=start" 60; sleep 2
# The synthetic tunnel token cannot connect, so the runtime restarts rather
# than reaching ready; what matters here is that Link Again clears the block.
echo "g. Link Again: link=$(grep -oE '\] link outcome: [a-z]+' "$L9"/runtime-*.log | tail -1 | cut -c3-) pairing=$(pstatus) runtime spawned again=$(grep -c 'spawned pid=.* command=start' "$L9"/runtime-*.log) revoked-block=$(grep -c 'state: blocked("Cyrus revoked' "$L9"/runtime-*.log)"
N=$(grep -c "pairing revoked by Hosted" "$L9"/runtime-*.log); echo 401 > "$RMODE"; T0=$(python3 -c 'import time;print(time.time())')
i=0; until [ "$(grep -c "pairing revoked by Hosted" "$L9"/runtime-*.log)" -gt "$N" ]; do sleep 0.5; i=$((i+1)); [ $i -gt 60 ] && { echo "TIMEOUT waiting for periodic revocation"; break; }; done
T1=$(python3 -c 'import time;print(time.time())'); sleep 1
echo "h. periodic refresh (every 3s) detected revocation after $(python3 -c "print(round($T1-$T0,1))")s: pairing=$(pstatus) state=$(grep -oE 'state: [a-z]+' "$L9"/runtime-*.log | tail -1) port3647=$(lsof -nP -iTCP:3647 -sTCP:LISTEN >/dev/null && echo listening || echo free)"
kill -TERM $P; sleep 2
