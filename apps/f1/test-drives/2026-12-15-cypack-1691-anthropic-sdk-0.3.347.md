# CYPACK-1691: Claude Agent SDK 0.3.347 session lifecycle

**Date**: 2026-12-15
**Goal**: Verify that the bundled Claude Agent SDK 0.3.347 starts a Linear-style session, emits tool activity and a final response, and stops cleanly.
**Test repository**: `/private/tmp/f1-cypack-1691.XMJGLY/repo`

## Verification Results

### Issue tracker

- [x] F1 server started and reported `ready`.
- [x] Created `DEF-1` (`issue-1`) with a read-only repository question.
- [x] Repository selection routed the issue to the configured F1 repository.

### EdgeWorker and Claude runner

- [x] Created the issue worktree from local `main`.
- [x] Started Claude session `8313e046-510c-412b-8c02-09a27fcd2533` through SDK 0.3.347 / Claude Code 2.1.347.
- [x] Delivered MCP configuration and settings through the initialize channel.
- [x] Claude read `src/rate-limiter.ts` and completed successfully without editing files.
- [x] The session emitted a final `result` and `session_completed` event.

### Activity rendering and cleanup

- [x] F1 recorded seven activities, including repository selection, routing, model selection, one `Read` action, and a final response.
- [x] The final response correctly identified token bucket as the implemented algorithm.
- [x] `stop-session` succeeded after completion.
- [x] The F1 server handled SIGINT and stopped gracefully.

## Compatibility dispositions

| Upstream change | Cyrus disposition | Evidence |
| --- | --- | --- |
| SDK 0.3.345 makes initialize-delivered settings explicit | Cyrus selects `initialize` for the bundled and compatible custom runtimes, and falls back to `argv` for older or unverifiable custom runtimes. | `settings-delivery.test.ts`; F1 startup logged both MCP and settings delivery as `initialize`. |
| SDK 0.3.345 changes sandbox precedence | Cyrus keeps containment in the top-level SDK `sandbox` option; inline settings carry only Cyrus-owned settings. | `permission-mode.test.ts`. |
| Claude Code 2.1.345 reviews sandboxed Bash in auto mode | Cyrus keeps auto mode fail-closed and retains allowlist behavior for non-auto sessions. | `RunnerConfigBuilder.tool-approval-mode.test.ts`; `permission-mode.test.ts`. |
| SDK 0.3.347 routes more shell-syntax Bash commands through permission review in read-only/`acceptEdits` modes | Cyrus explicitly uses SDK `default` or `auto` permission mode, so loaded settings cannot silently select those modes; auto review remains fail-closed. | `permission-mode.test.ts`. |
| SDK 0.3.347 removes obsolete `SendFeedback` types | Cyrus has no imports or runtime dependency on those types. | Repository source search. |
| Anthropic SDK 1.21.0 expands API types and fixes streaming/tool helpers | Cyrus uses the client through additive stable APIs and requires no source adaptation. | Build, typecheck, and package tests. |

## Tool inventory

`./scripts/extract-claude-tools.sh` reported the same 26 native tools and three dynamic MCP resource tools. No Cyrus or Hosted tool-list migration is required.

## Commands

```text
./scripts/extract-claude-tools.sh
./f1 init-test-repo --path /private/tmp/f1-cypack-1691.XMJGLY/repo
CYRUS_PORT=3600 CYRUS_REPO_PATH=/private/tmp/f1-cypack-1691.XMJGLY/repo bun run apps/f1/server.ts
CYRUS_PORT=3600 ./f1 ping
CYRUS_PORT=3600 ./f1 status
CYRUS_PORT=3600 ./f1 create-issue --title "Verify Claude SDK 0.3.347 session lifecycle" --description "Inspect src/rate-limiter.ts and reply with one sentence identifying which rate limiter algorithm is already implemented. Do not edit files."
CYRUS_PORT=3600 ./f1 start-session --issue-id issue-1
CYRUS_PORT=3600 ./f1 prompt-session --session-id session-1 --message "Use the configured test repository."
CYRUS_PORT=3600 ./f1 view-session --session-id session-1
CYRUS_PORT=3600 ./f1 stop-session --session-id session-1
```

## Retrospective

The updated SDK completed the relevant issue-tracker, runner, tool-activity, response, and shutdown path. The fixture repository has no remote, so the expected `git fetch origin` warning appeared before F1 correctly fell back to local `main`; it did not affect the drive.
