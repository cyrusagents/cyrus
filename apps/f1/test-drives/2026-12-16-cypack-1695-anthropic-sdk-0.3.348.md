# CYPACK-1695: Claude Agent SDK 0.3.348 session lifecycle

**Date**: 2026-12-16  
**Tested source**: `fc73c264ba7a8133c2806a1c02c50c087d1f5572` plus uncommitted prerelease-only package version metadata  
**Goal**: Verify that Claude Agent SDK 0.3.348 starts a Linear-style session, delivers settings and MCP configuration during initialization, emits tool activity and a final response, and stops cleanly.  
**Test repository**: `/private/tmp/f1-cypack-1695.Le0TQo/repo` (removed after the drive)

## Verification results

### Issue tracker and routing

- [x] The F1 server started and reported `ready`.
- [x] Created `DEF-1` (`issue-1`) with a read-only repository question.
- [x] Repository selection routed the issue to the configured F1 repository.

### EdgeWorker and Claude runner

- [x] Created the issue worktree from local `main`.
- [x] Started Claude session `5833a7b9-74c0-4871-b260-00387a93737e` through SDK 0.3.348 / Claude Code 2.1.348.
- [x] Delivered MCP configuration and settings through the initialize channel.
- [x] Claude read `src/rate-limiter.ts` and completed successfully without editing files.
- [x] The session emitted a final `result` and `session_completed` event.

### Activity rendering and cleanup

- [x] F1 recorded seven activities, including repository selection, routing, model selection, one `Read` action, and a final response.
- [x] The final response correctly identified token bucket as the implemented algorithm.
- [x] `stop-session` succeeded after completion.
- [x] The F1 server handled SIGINT and stopped gracefully.
- [x] The temporary repository, worktree, home, and logs were removed.

## 0.3.348 compatibility dispositions

| Upstream change | Cyrus disposition | Evidence |
| --- | --- | --- |
| Prompt-submit hooks now receive an optional `attachments` field. | Additive. Cyrus hook callbacks accept the SDK input shape and do not destructure a closed set of prompt-submit properties. | Build, typecheck, and the source F1 session passed. |
| API retry messages can include `usage_limit` metadata. | Additive. Cyrus forwards SDK messages through generic lifecycle handling and does not reject unknown retry fields. | Runner typecheck and package tests passed. |
| Interrupted partial-message ordering was fixed. | Beneficial upstream fix. Cyrus already consumes partial messages through the SDK iterator and requires no ordering workaround. | Runner package tests and successful terminal F1 result. |
| The Bedrock profile ID moves into request bodies for compatible models. | No migration. Cyrus does not author this upstream header or body field. | Repository source review. |
| Auto mode recognizes an MCP tool aliased in place of `Bash`. | Compatible with the carried fail-closed auto-mode and sandbox precedence work. Cyrus does not install a Bash alias itself. | Permission-mode and tool-approval tests passed. |
| `AskUserQuestion` answers marked `replied_in_chat` can wait for the user message. | Additive timing behavior. Cyrus preserves streamed user prompts and does not override the SDK wait. | Streaming prompt tests and source F1 session passed. |

## Tool inventory

`./scripts/extract-claude-tools.sh` reported the same 26 native tools and three dynamic MCP resource tools. No Cyrus or Hosted catalog migration is required.

## Commands

```text
./scripts/extract-claude-tools.sh
pnpm audit
pnpm build
pnpm typecheck
pnpm --filter cyrus-claude-runner test:run
pnpm --filter cyrus-core test:run
pnpm --filter cyrus-edge-worker exec vitest run test/RunnerConfigBuilder.tool-approval-mode.test.ts
./f1 init-test-repo --path /private/tmp/f1-cypack-1695.Le0TQo/repo
CYRUS_PORT=3600 CYRUS_REPO_PATH=/private/tmp/f1-cypack-1695.Le0TQo/repo bun run apps/f1/server.ts
CYRUS_PORT=3600 ./f1 ping
CYRUS_PORT=3600 ./f1 status
CYRUS_PORT=3600 ./f1 create-issue --title "Verify Claude SDK 0.3.348 session lifecycle" --description "Inspect src/rate-limiter.ts and reply with one sentence identifying which rate limiter algorithm is already implemented. Do not edit files."
CYRUS_PORT=3600 ./f1 start-session --issue-id issue-1
CYRUS_PORT=3600 ./f1 prompt-session --session-id session-1 --message "Use the configured test repository."
CYRUS_PORT=3600 ./f1 view-session --session-id session-1
CYRUS_PORT=3600 ./f1 stop-session --session-id session-1
```

## Retrospective

The updated SDK completed the relevant issue-tracker, runner, tool-activity, response, and shutdown path. The fixture repository had no remote, so the expected `git fetch origin` warning appeared before F1 correctly fell back to local `main`; it did not affect the drive. An installed-registry drive remains blocked until the npm test candidate can be published.
