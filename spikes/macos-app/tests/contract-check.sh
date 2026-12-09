#!/usr/bin/env bash
# Direct cross-repo contract check (CYHOST-1574 <-> CYPACK-1682).
# 1. The fixture in this repo must be byte-identical to cyrus-hosted's at a
#    pinned commit. 2. The CLI parser tests run over every fixture body.
#   contract-check.sh [hosted-commit]   (default: the agreed head)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../../.." && pwd)"
HOSTED_SHA="${1:-7e9ad56a2eb206516305f6aab0362cc1eab78b02}"
LOCAL="$HERE/fixtures/paired-device-identity.json"
remote=$(gh api -H "Accept: application/vnd.github.raw" \
  "repos/cyrusagents/cyrus-hosted/contents/docs/fixtures/paired-device-identity.json?ref=$HOSTED_SHA" | shasum -a 256 | cut -c1-64)
mine=$(shasum -a 256 "$LOCAL" | cut -c1-64)
echo "cyrus-hosted@${HOSTED_SHA:0:8} fixture sha256: $remote"
echo "cyrus        fixture sha256: $mine"
[ "$remote" = "$mine" ] || { echo "MISMATCH: fixtures differ"; exit 1; }
echo "byte-identical: yes"
cd "$ROOT/apps/cli" && pnpm exec vitest run src/services/PairingIdentity.test.ts src/commands/AuthCommand.test.ts 2>&1 | grep -E "Test Files|Tests "
