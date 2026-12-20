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
| SDK 0.3.347 drops the last custom-spawn output record when it has no trailing newline | Cyrus has no in-repository custom spawner: it forwards an operator-owned `spawnClaudeCodeProcess` callback without rewriting stdout. The public config contract now states that every stream-json frame must be newline-terminated. | `types.ts`; `spawn-claude-code-process.test.ts` proves the callback is forwarded unchanged. |
| SDK 0.3.347 expands MCP/background tasks to subagents and additional providers when `CLAUDE_AUTO_BACKGROUND_TASKS=1` with streaming input | Cyrus does not enable `CLAUDE_AUTO_BACKGROUND_TASKS`; operators may opt in through the inherited environment. When present, Cyrus treats `background_tasks` summaries and `task_notification` frames generically, holds the stream open while work is pending, and preserves MCP `resource_links`. | `session-env.ts`; `pending-work-lifecycle.test.ts` covers an `mcp_task` notification and opaque task snapshots; `AgentSessionManager.child-completion-pending-work.test.ts` covers parent/child ordering. |
| SDK 0.3.347 removes the `SendFeedback` tool and its input/output types | Cyrus imports neither removed type and the refreshed 26-tool native inventory does not advertise `SendFeedback`; no migration is needed. | `config.test.ts`; `./scripts/extract-claude-tools.sh`; repository source search. |
| Anthropic SDK 1.21.0 fixes nullable-object output-schema conversion | Cyrus does not call Anthropic's output-format helpers; Claude structured output is passed as the Agent SDK's `OutputFormatConfig`. The change is additive for this consumer. | The only direct API SDK imports are type-only aliases in `types.ts`; build and typecheck pass. |
| Anthropic SDK 1.21.0 surfaces stream errors arriving between iterator reads and rejects `done()` after a failed tool-runner stream | Cyrus instantiates neither `MessageStream`/`BetaMessageStream` nor the Anthropic tool runner, so no control-flow migration is needed. Claude turns are consumed from the separate Agent SDK `query()` iterator. | Repository source search; `ClaudeRunner.ts`; package tests. |
| Anthropic SDK 1.21.0 promotes plugin APIs and renames beta plugin methods/types | Cyrus does not call Anthropic API plugin endpoints. Its `SdkPluginConfig` values are local Claude Agent SDK plugin paths, not API plugin resources, so the similarly named feature is unaffected. | `types.ts`; `ClaudeRunner.ts`; `SkillsPluginResolver.ts`; repository source search. |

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
