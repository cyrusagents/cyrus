# Test Drive: CYPACK-1676 session-restore failure surfacing and explicit stop reasons

**Date**: 2026-12-04
**Goal**: Validate typed session-store restore errors, timeline error reporting, and explicit stop intent (`user_stop` vs `user_abort`).
**Tested commit**: 6c93902 (branch cypack-1676) plus uncommitted working-tree changes
**Test Repo**: /tmp/f1-cy1676/repo (`./f1 init-test-repo`); issues routed with `[repo=f1-test-repo]`

Isolation: own F1 servers on ports 3611/3612/3613 and fake store on 3621/3622. No other Cyrus process was touched.
The shell had real `CYRUS_API_KEY`/`CYRUS_TEAM_ID`/`CYRUS_APP_URL` set. Scenario 1 stripped them with `env -u`, so no transcripts went to the real control plane. Scenarios 2 and 3 used fake values pointing at the local fake store.

The fake store is `/tmp/f1-cy1676/fake-store.mjs`, kept outside the repo. `MODE=stall` sends HTTP 200 headers with `content-length: 100000` and a partial body for `/api/sessions/restore/*`, then never finishes. `MODE=legacy` returns 404 for restore routes and `{"entries":null}` for `/api/sessions/load`. Both modes return 200 `{}` for append and `{"subpaths":[]}` for list-subkeys.

## Scenario 1: Stop regression (remote store disabled) - PASS
```
env -u CYRUS_API_KEY -u CYRUS_TEAM_ID -u CYRUS_APP_URL -u CYRUS_BASE_URL CYRUS_PORT=3611 CYRUS_REPO_PATH=/tmp/f1-cy1676/repo bun run apps/f1/server.ts
CYRUS_PORT=3611 ./f1 create-issue --title "Write an extensive docs overhaul" --description "[repo=f1-test-repo] Read every file ... docs/DESIGN.md of at least 400 lines ..."
./f1 start-session -i issue-2      # wait ~12s (agent mid-run, running Bash actions)
./f1 stop-session -s session-2
```
- Session status was `complete` after the stop. The timeline ended with a `response` activity, "I've stopped working on Write an extensive docs overhaul."
- No `error` activity was posted.
- Logs:
  - `[event:session_stop_requested] {"reason":"user_stop",...}`
  - `[event:session_stopped] {"reason":"user_stop",...}`
- Zero occurrences of `user_abort`, `session_restore_failed` or "Could not restore" in the server log. No `[ERROR]` lines.
- Setup note: a first attempt without `[repo=...]` only produced the repository-selection elicitation. That is routing behavior unrelated to this change.

## Scenario 2: Restore failure surfaces in timeline (stalled manifest body) - PASS
```
MODE=stall PORT=3621 LOG=/tmp/f1-cy1676/fake2.log node /tmp/f1-cy1676/fake-store.mjs &
CYRUS_APP_URL=http://127.0.0.1:3621 CYRUS_API_KEY=f1-fake-key CYRUS_TEAM_ID=f1-fake-team CYRUS_PORT=3612 CYRUS_REPO_PATH=/tmp/f1-cy1676/repo bun run apps/f1/server.ts &
./f1 create-issue ... "reply with the single word hello"; ./f1 start-session -i issue-1
./f1 prompt-session -s session-1 -m "Thanks. Now reply with the word goodbye."
```
The F1 harness inherits these env vars, so there was no blocker. The log shows `[SessionStore] Mirroring Claude sessions to http://127.0.0.1:3621`.

- First turn completed with `response: hello`. The fake store received 2 appends.
- The follow-up at 23:12:12Z posted the `prompt` activity and the thought "Getting started on that...".
- The store received `POST /api/sessions/restore/manifest` at 23:12:12, 23:12:27 and 23:12:43. That is 3 attempts at 15s each, and no `/api/sessions/load` fallback was attempted.
- At 23:12:58Z (46s after the prompt) the timeline got an `error` activity. Full text:
  > Could not restore the previous Claude session: the session store sent a response but did not finish sending the transcript before the deadline. No partial history was used, and Claude was not started. Send a new message to retry. If this keeps happening, check the Cyrus logs for the restore id below.
  >
  > (operation: restore-manifest, stage: body, after 15001 ms, restore id: f0ea799d-..., request id: 7cfbde7f-...)
- Logs:
  - `[event:session_store_restore_failed] {"protocol":"paged","pages":0,"retries":2,"totalMs":46042,"code":"timeout","operation":"restore-manifest","stage":"body","status":200,"elapsedMs":15001,"deadlineMs":15000}`
  - `[event:session_restore_failed] {"code":"timeout","operation":"restore-manifest","stage":"body",...,"claudeSessionId":null}`
  - `Claude session restore failed; reporting to the session`
  - `AgentSessionManager Created error activity activity-7`
- Zero occurrences of `session_stopped` or `user_abort`.
- No second "Using model" activity after the follow-up, so Claude was not spawned for that turn.
- Observation: the F1 `view-session` table truncates content to 60 characters. The full text above was read through the `viewSession` RPC.

## Scenario 3: Legacy fallback (restore routes 404) - PASS
```
MODE=legacy PORT=3622 ... node fake-store.mjs;  F1 on 3613 with CYRUS_APP_URL=http://127.0.0.1:3622 (same flow as scenario 2)
```
- The store received `restore/manifest` once, then `/api/sessions/load`, then more appends.
- Logs:
  - `HttpSessionStore restore-manifest ... 404` (logged at ERROR level by the store)
  - `Server does not support paged session restore; using the legacy full-history load`
  - `[event:session_restore_completed] {"protocol":"legacy","entryCount":0,...}`
- The resumed turn proceeded and Claude ran: a second `Using model` activity, then `response: goodbye`. No error activity.

## Limitations
- The stall fake returns a never-completing body only for the manifest stage. Page and chunk stage failures and the 120s overall budget were not exercised here; they are covered by the new unit tests in `HttpSessionStore.restore.test.ts`.
- Scenario 2 and 3 resumes used an empty fake store (no real history), so legacy restore returned 0 entries.
- Other stop reasons (unassigned, issue_terminal, repository_removed, replacement, shutdown) were not driven.
- The F1 server uses `CYRUS_API_KEY` for other paths too (heartbeat, etc.); the fake server received a heartbeat POST, which is harmless.
