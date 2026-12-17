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
| Invalid MCP server commands, arguments, URLs, and omitted stdio arguments now return clearer errors. | Beneficial upstream fixes. Cyrus forwards validated MCP configuration and does not depend on the former failure behavior. | MCP delivery tests and initialize-delivered F1 configuration passed. |
| Session fork, resume, resource metadata, interrupt, sandboxed Monitor, and long-sleep handling were corrected. | Compatible. Cyrus uses the public query and interrupt APIs and preserves result/resource metadata without implementing conflicting workarounds. | Runner package tests and successful F1 terminal result. |
| SDK 0.3.350 and 0.3.351 update parity to Claude Code 2.1.350 and 2.1.351. | Adopted without a Cyrus migration. The bundled binary reports 2.1.351 and completed the production-like lifecycle. | Native provenance hash/version gate, build, typecheck, and F1. |
| API SDK 1.21.0 and 1.22.0 add API surface and fix streaming, memory-tool, credential, and token-usage behavior. | Additive or beneficial for Cyrus's direct API-key validation path. Existing one-request, no-retry, bounded-timeout behavior remains covered by its tests. | Build, typecheck, and package tests passed. |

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
