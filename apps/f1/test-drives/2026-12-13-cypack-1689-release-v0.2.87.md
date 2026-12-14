# Test Drive: Release v0.2.87 (CYPACK-1689)

**Date**: 2026-12-13
**Tested commit**: 884c627a4ba1067f1fa4e83d637cd7e6ead70089 (plus uncommitted 0.2.87 version bump)
**Test Repo**: /tmp/f1-test-drive-1797208382 (fresh, `./f1 init-test-repo`), F1 port 3600
**Payload since v0.2.86**: #1648 cross-spawn bump, #1650 ws bump, #1653 Mac runtime support, #1655 Anthropic SDK bumps (Agent SDK 0.3.341 / API SDK 1.20.0), #1659 repository clone staging/status protocol.

## Verification Results

### F1 end-to-end (covers #1655 runner/session lifecycle; #1648/#1650 as runtime deps; #1659 route registration at startup)
- [x] pnpm build succeeded; F1 server started on 3600; ping healthy; status ready.
- [x] Issue created (issue-1 / DEF-1, issue-2 / DEF-2, issue-3 / DEF-3).
- [x] Session started (session-3, issue-3); worktree/routing: "Repositories selected: [F1 Test Repository] (description-tag routing)".
- [x] Activities: 3 thought (incl. routing and "Using model: claude/claude-sonnet-5-5"), action Read (README.md), action Bash (list files), response (summary of the repo). Timestamps present, content readable.
- [x] Pagination: `--limit 3 --offset 0` and `--offset 3` each returned 3 of 6 activities with the expected slices.
- [x] Clean stop: stop-session succeeded; session status "complete"; server killed, port 3600 free; 0 unhandled/uncaught errors in server log.
- [x] Server log shows config-updater routes registered, including `/api/update/repository(/status)` (#1659 wiring loads at runtime).

### Targeted tests (areas F1 cannot reach)
- `pnpm --filter cyrus-config-updater test:run`: 12 files, 159 tests passed (clone staging/status protocol, #1659).
- `pnpm --filter cyrus-ai test:run`: 15 files, 192 tests passed (CLI startup exit codes, port check, single-runtime lock, pairing revocation, auth --no-start / CYRUS_AUTH_KEY, #1653).
- `pnpm --filter cyrus-claude-runner test:run`: 17 files, 193 tests passed (#1655).

## Session Log
1. Issue 1 (no routing hint) and issue 2 (label `primary`): session posted a repository-selection elicitation and did not proceed. Both sessions were stopped. Label did not match routing; this is a fixture-routing note, not treated as a release regression (routing code is not in the payload).
2. Issue 3 with `[repo=f1-test-repo]` in the description routed correctly and ran to a response in about 7 seconds.

## Limitations
- F1 does not exercise the HTTP clone endpoints (/api/update/repository and /status), CLI startup exit codes, the port check, the single-runtime lock, pairing revocation, or `auth --no-start`/CYRUS_AUTH_KEY. These are covered only by the unit tests above, not by a live drive.
- The cross-spawn and ws bumps are validated only indirectly (build, server start, session run).
- Tested tree had an uncommitted version bump; no installed-package/npm-artifact smoke test was done here.
- I did not diagnose why the `primary` label did not route (possible label-mapping gap in the F1 fixture).

## Result: PASS (with the limitations above)
