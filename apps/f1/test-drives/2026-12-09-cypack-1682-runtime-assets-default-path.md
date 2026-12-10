# Test Drive: CYPACK-1682 runtime assets / default path (PR #1653)

**Date**: 2026-12-09
**Commit tested**: 2e1e26f1c6210c1c55ccdf4e6fefa52b87663559 (branch cypack-1682-runtime)
**Goal**: Confirm the default path (no override env vars) is unchanged: server listens, prompts load from the package assets root, label prompts apply, sessions complete.
**Test Repo**: /tmp/f1-1682/repo (isolated TMPDIR/CYRUS_HOME under /tmp/f1-1682/tmp), port 3600
**Env**: CYRUS_RUNTIME_ASSETS_DIR, CYRUS_CLAUDE_CODE_EXECUTABLE, CYRUS_SERVER_PORT, CYRUS_BASE_URL, CYRUS_API_KEY unset for the server process.

## Assertions and results
1. Server starts and listens: PASS. `Shared application server listening on http://localhost:3600`; lsof showed both IPv4 and IPv6 listeners on 3600; `f1 ping` and `f1 status` healthy.
2. Standard issue-assigned template from package assets root: PASS (DEF-7, session-7). Log: `Loading prompt template from: <worktree>/packages/edge-worker/prompts/standard-issue-assigned-user-prompt.md`, `Template loaded, length: 1254 characters` (file is 1254 chars), final prompt 1099 chars, type fallback (the expected type when no system prompt applies).
3. Label prompt loading: PASS. DEF-8 (label bug): `Using debugger system prompt ... debugger-v1.3.0`, label template loaded from `packages/edge-worker/label-prompt-template.md` (760 chars = file size), activity "Entering 'debugger' mode because of the 'bug' label". DEF-9 (label orchestrator): `orchestrator-v2.6.0`, "Entering 'orchestrator' mode".
4. Sessions run to completion with activities: PASS. session-7: 6 activities ending in a response, log "Session Complete". session-9: 5 activities ending in a plan response. session-8: 12 activities incl. responses (spawned a read-only subagent, waited on wake). F1 still lists status "active" (F1 harness does not flip it).
5. Default skills deploy: `Deployed default skills to <cyrusHome>/cyrus-skills-plugin (5 skills)` PASS.
6. Default Claude executable / git credential mode: no override used; sessions ran with the SDK default executable and model claude-sonnet-5-5. No credential-related errors.

## Notes / limitations
- First attempt with label-only routing (no `[repo=...]` tag) produced repo-selection elicitations; re-ran with `[repo=f1-test-repo]` in descriptions (fixture routing behaviour, not a defect). Those 6 stale sessions were stopped.
- Observed `[ERROR] PersistenceManager ... ENOENT rename edge-worker-state.json.tmp` once, when three sessions started in the same millisecond (shared .tmp file race). PersistenceManager is not in the PR diff; appears pre-existing, did not affect sessions. Not investigated further.
- Prompt body is not logged in full; template content is evidenced by exact character counts matching the files, not by dumping the prompt.
- Not exercised here: override paths (CYRUS_RUNTIME_ASSETS_DIR, CYRUS_CLAUDE_CODE_EXECUTABLE, non-global git credential mode, partial-bind failure). They're covered by unit tests in this PR (SharedApplicationServer.port-conflict, managedGitHubAuth, StartCommand, AuthCommand, PairingIdentity) and by the Mac app's acceptance suites, which run the compiled runtime built from this commit with those overrides set.
