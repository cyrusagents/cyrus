# CYPACK-1697: Claude Agent SDK 0.3.352 final-result handling

**Date**: 2026-12-18
**Tested source**: the CYPACK-1696 compatibility work plus the uncommitted 0.3.352 dependency, provenance, changelog, and lockfile updates
**Goal**: Verify that Claude Agent SDK 0.3.352 starts a Linear-style session, delivers settings and MCP configuration during initialization, preserves a final reply containing multiple text blocks, paginates activities, and stops cleanly.
**Test repository**: `/private/tmp/f1-cypack-1697.c1qJVt/repo`

## Verification results

### Issue tracker and routing

- [x] The F1 server started and reported `ready`.
- [x] Created `DEF-1` (`issue-1`) with a read-only repository question that required two final-response paragraphs.
- [x] Repository selection routed the issue to the configured F1 repository.

### EdgeWorker and Claude runner

- [x] Created the issue worktree from local `main`.
- [x] Started Claude session `46e37e60-bc2c-46b7-9939-ff8fbbae1fd8` through SDK 0.3.352 / Claude Code 2.1.352.
- [x] Delivered MCP configuration and settings through the initialize channel.
- [x] Claude read `src/rate-limiter.ts` without editing files.
- [x] The final result retained both requested paragraphs: it identified the token-bucket implementation and separately confirmed that no file changes were needed.
- [x] The session emitted a successful `result` and `session_completed` event.

### Activity rendering and cleanup

- [x] F1 recorded seven activities before the explicit stop: repository elicitation, user prompt, routing thoughts, model selection, one `Read` action, and the final response.
- [x] The final response was coherent and complete in the readable session log.
- [x] Pagination returned three of seven activities and advertised the remaining page.
- [x] `stop-session` succeeded after completion.
- [x] The F1 server handled SIGINT and stopped gracefully.

## 0.3.352 compatibility disposition

| Upstream change | Cyrus disposition | Evidence |
| --- | --- | --- |
| Final `result` now retains the full final reply instead of only its last text block or nothing after trailing thinking. | Beneficial fix. Cyrus continues to render the SDK's result without a compatibility workaround, and the two-paragraph acceptance prompt arrived intact. | Source F1 session and readable response log. |
| Resumed sessions retain earlier conversation after empty messages and background reports. | Beneficial upstream fix with no Cyrus migration. Cyrus persists and resumes the SDK transcript through the existing session-store path. | Existing session-store tests, build, typecheck, and prior lifecycle F1 coverage. |
| Background subagents resume after their command or Monitor finishes before the main turn ends. | Beneficial upstream fix. Cyrus already enables background tasks and has no conflicting scheduler workaround. | Tool extraction, build, typecheck, and package tests. |
| `setMcpServers()` rejects empty or null server types clearly. | Compatible with Cyrus's strict MCP validation and initialization-time MCP delivery. | Strict MCP configuration in the F1 query and MCP delivery tests. |
| Session mutation errors gain `code: 'SESSION_NOT_FOUND'`; structured context usage gains category IDs; Google Cloud gains fast mode. | Additive. Cyrus does not depend on the former error shape, display-name matching, or Google-managed fast-mode behavior. | Repository source review and typecheck. |

## Tool inventory

`./scripts/extract-claude-tools.sh` reported the same 26 native tools and three dynamic MCP resource tools. No Cyrus or Hosted tool-default migration is required.

## Commands

```text
pnpm install
pnpm build
./scripts/extract-claude-tools.sh
./f1 init-test-repo --path /private/tmp/f1-cypack-1697.c1qJVt/repo
ANTHROPIC_API_KEY=<preview credential> CYRUS_PORT=3600 CYRUS_REPO_PATH=/private/tmp/f1-cypack-1697.c1qJVt/repo bun run apps/f1/server.ts
CYRUS_PORT=3600 ./f1 ping
CYRUS_PORT=3600 ./f1 status
CYRUS_PORT=3600 ./f1 create-issue --title "Verify Claude SDK 0.3.352 final-result handling" --description "Inspect src/rate-limiter.ts and reply with exactly two text paragraphs. In the first, identify the implemented rate-limiter algorithm. In the second, state whether any file changes are needed. Do not edit files."
CYRUS_PORT=3600 ./f1 start-session --issue-id issue-1
CYRUS_PORT=3600 ./f1 prompt-session --session-id session-1 --message "Use the configured test repository."
CYRUS_PORT=3600 ./f1 view-session --session-id session-1
CYRUS_PORT=3600 ./f1 view-session --session-id session-1 --limit 3 --offset 0
CYRUS_PORT=3600 ./f1 stop-session --session-id session-1
```

## Retrospective

The updated SDK completed the relevant issue-tracker, runner, initialize-time settings/MCP delivery, tool-activity, multi-paragraph final-result, pagination, stop, and shutdown paths. The fixture repository has no remote, so the expected `git fetch origin` warning appeared before F1 correctly fell back to local `main`; it did not affect the drive. Installed-registry validation still depends on publishing the required npm test candidate.
