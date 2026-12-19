# CYPACK-1696: Claude Agent SDK 0.3.351 session lifecycle

**Date**: 2026-12-17
**Tested source**: `f4c94f56` plus the uncommitted changelog and this report
**Goal**: Verify that Claude Agent SDK 0.3.351 starts a Linear-style session, delivers settings and MCP configuration during initialization, emits tool activity and a final response, paginates activities, and stops cleanly.
**Test repository**: `/private/tmp/f1-cypack-1696.pTmo4E/repo`

## Verification results

### Issue tracker and routing

- [x] The F1 server started and reported `ready`.
- [x] Created `DEF-1` (`issue-1`) with a read-only repository question.
- [x] Repository selection routed the issue to the configured F1 repository.

### EdgeWorker and Claude runner

- [x] Created the issue worktree from local `main`.
- [x] Started Claude session `b115ba90-78dd-474c-a27d-87a87a424563` through SDK 0.3.351 / Claude Code 2.1.351.
- [x] Delivered MCP configuration and settings through the initialize channel.
- [x] Claude read `src/rate-limiter.ts` and completed successfully without editing files.
- [x] The session emitted a final `result` and `session_completed` event.

### Activity rendering and cleanup

- [x] F1 recorded seven activities: repository elicitation, user prompt, routing thoughts, model selection, one `Read` action, and a final response.
- [x] The final response correctly identified token bucket as the implemented algorithm.
- [x] Pagination returned three of seven activities and advertised the next offset.
- [x] `stop-session` succeeded after completion.
- [x] The F1 server handled SIGINT and stopped gracefully.

## 0.3.349–0.3.351 compatibility dispositions

| Upstream change | Cyrus disposition | Evidence |
| --- | --- | --- |
| SDK 0.3.349 copies session options instead of retaining mutable caller objects. | Compatible. Cyrus constructs the options before each query and does not mutate them after launch. | Runner package tests and the source F1 session passed. |
| SDK 0.3.349 refuses cross-config-directory messages when `CLAUDE_CONFIG_DIR` is set and `settingSources` excludes `user`, unless `crossSessionInbound` explicitly accepts them. | Compatible without weakening the guard. Cyrus supplies `settingSources: ["user", "project", "local"]` consistently for cold, resumed, and prewarmed sessions, so its supported launch path does not enter the newly refused shape. It does not set `crossSessionInbound: "accept"`. | `ClaudeRunner.ts`, `EdgeWorker.ts`, and their setting-source tests. |
| Invalid MCP server commands, arguments, URLs, and omitted stdio arguments now return clearer errors. | Beneficial upstream fixes. Cyrus forwards validated MCP configuration and does not depend on the former failure behavior. | MCP delivery tests and initialize-delivered F1 configuration passed. |
| Session fork, resume, resource metadata, interrupt, sandboxed Monitor, and long-sleep handling were corrected. | Compatible. Cyrus uses the public query and interrupt APIs and preserves result/resource metadata without implementing conflicting workarounds. | Runner package tests and successful F1 terminal result. |
| Claude Code 2.1.349 makes a sandbox network denial fail immediately and offers its allow card only after the turn. | Accepted fail-closed behavior for unattended Cyrus sessions. Cyrus cannot rely on an interactive after-turn card: operators allow destinations in the configured egress `networkPolicy`; an unlisted destination remains a normal failed tool call and is not silently retried or run outside the sandbox. | `EgressProxy.ts`; `RunnerConfigBuilder.ts` fixes `allowUnsandboxedCommands: false`. |
| Claude Code 2.1.349 raises concurrent subagents from 20 to 64 (32 on hosts with at most 4 GB). | Cyrus preserves the previous default of 20 to avoid multiplying CPU and memory pressure in unattended sessions that enable agent teams. An operator can still set `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` explicitly for a differently sized host. | `session-env.ts`; `env-isolation.test.ts`. |
| Claude Code 2.1.349 runs sandbox shell startup files in an empty directory, refuses out-of-sandbox variable-setting commands in `-p` when a startup file such as `.zshenv` runs for every command, and treats trailing spaces in sandbox paths literally. | Accepted isolation hardening. Cyrus does not depend on project-relative shell startup, forces `CLAUDE_CODE_DISABLE_SHELL_HEAD_START=1`, and forbids unsandboxed commands. Its generated workspace and allowed-directory paths are resolved values; an operator-supplied trailing-space path remains an exact path rather than being broadened by trimming. | `session-env.ts`; `RunnerConfigBuilder.ts`; environment-boundary and sandbox-precedence tests. |
| SDK 0.3.350 and 0.3.351 update parity to Claude Code 2.1.350 and 2.1.351. | Adopted without a Cyrus migration. The bundled binary reports 2.1.351 and completed the production-like lifecycle. | Native provenance hash/version gate, build, typecheck, and F1. |
| API SDK 1.21.0 and 1.22.0 add API surface and fix streaming, memory-tool, credential, and token-usage behavior. | Additive or beneficial for Cyrus's direct API-key validation path. Existing one-request, no-retry, bounded-timeout behavior remains covered by its tests. | Build, typecheck, and package tests passed. |
| API SDK 1.22.0 moves deprecated beta telemetry health fields under `delivery_health.traces`, renames the telemetry delete response field to `telemetry_destination_id`, and stops reusing fallback AWS credentials for a named profile. | No migration. Cyrus neither calls telemetry-destination endpoints nor reads their response types, and its direct API-key validation client does not construct a Bedrock client or select an AWS named profile. The credential fix is beneficial for any upstream Bedrock use without changing Cyrus-owned control flow. | Repository source search; `claude-validation.ts`; build and typecheck. |

## Tool inventory

`./scripts/extract-claude-tools.sh` reported the same 26 native tools and three dynamic MCP resource tools. No Cyrus or Hosted tool-default migration is required.

## Commands

```text
./scripts/extract-claude-tools.sh
pnpm audit
pnpm build
pnpm typecheck
pnpm --filter cyrus-claude-runner test:run
pnpm --filter cyrus-core test:run
pnpm --filter cyrus-edge-worker exec vitest run test/RunnerConfigBuilder.tool-approval-mode.test.ts
./f1 init-test-repo --path /private/tmp/f1-cypack-1696.pTmo4E/repo
CYRUS_PORT=3600 CYRUS_REPO_PATH=/private/tmp/f1-cypack-1696.pTmo4E/repo bun run apps/f1/server.ts
CYRUS_PORT=3600 ./f1 ping
CYRUS_PORT=3600 ./f1 status
CYRUS_PORT=3600 ./f1 create-issue --title "Verify Claude SDK 0.3.351 session lifecycle" --description "Inspect src/rate-limiter.ts and reply with one sentence identifying which rate limiter algorithm is already implemented. Do not edit files."
CYRUS_PORT=3600 ./f1 start-session --issue-id issue-1
CYRUS_PORT=3600 ./f1 prompt-session --session-id session-1 --message "Use the configured test repository."
CYRUS_PORT=3600 ./f1 view-session --session-id session-1
CYRUS_PORT=3600 ./f1 view-session --session-id session-1 --limit 3 --offset 0
CYRUS_PORT=3600 ./f1 stop-session --session-id session-1
```

## Retrospective

The updated SDK completed the relevant issue-tracker, runner, settings/MCP delivery, tool-activity, response, pagination, stop, and shutdown paths. The fixture repository has no remote, so the expected `git fetch origin` warning appeared before F1 correctly fell back to local `main`; it did not affect the drive. Installed-registry validation remains gated on publishing the required npm test candidate.
