# CYPACK-1698: Claude Agent SDK 0.3.353 lifecycle compatibility

**Date**: 2026-12-19
**Tested source**: the CYPACK-1697 compatibility work plus the uncommitted 0.3.353 dependency, provenance, changelog, and lockfile updates
**Goal**: Verify that Claude Agent SDK 0.3.353 starts Linear-style sessions, delivers settings and MCP configuration during initialization, records tool activity and a complete multi-paragraph result, aborts foreground work on request, paginates activities, and shuts down cleanly.
**Test repositories**: `/private/tmp/f1-cypack-1698.LvpbD8/repo` and `/private/tmp/f1-cypack-1698.LvpbD8/repo-complete`

## Verification results

### Issue tracker and routing

- [x] Both F1 servers started and reported `ready`.
- [x] Created `DEF-1` in each isolated server: one foreground-command interruption scenario and one read-only completion scenario.
- [x] Repository selection routed both issues to the configured F1 repository.

### EdgeWorker and Claude runner

- [x] Both issue worktrees were created from local `main`.
- [x] The bundled runtime identified itself as Claude Agent SDK 0.3.353 / Claude Code 2.1.353.
- [x] Both sessions delivered MCP configuration and settings through the initialize channel.
- [x] The interruption scenario started foreground `Bash` command `sleep 30`; `stop-session` completed before the command's timeout and the session emitted `session_stopped` with `reason: user_abort`.
- [x] The completion scenario read `src/rate-limiter.ts`, identified the token-bucket implementation, and retained both requested final-response paragraphs.
- [x] The completion scenario emitted a successful `result`, `session_completed`, and no unhandled error.

### Activity rendering and cleanup

- [x] The completed session recorded seven coherent activities: repository elicitation, user prompt, routing thoughts, model selection, the `Read` action, and the final response.
- [x] Pagination returned three of seven activities and advertised the remaining page.
- [x] Explicit stop succeeded both while work was running and after successful completion.
- [x] Both F1 servers handled SIGINT and stopped gracefully.

## 0.3.353 compatibility disposition

| Upstream change | Cyrus disposition | Evidence |
| --- | --- | --- |
| Fallback-model replies now retain `result` text. | Beneficial fix with no Cyrus workaround. The source drive verified that the unchanged result/activity path preserves a complete two-paragraph response; it did not force a provider fallback. | Completion F1 session and readable response log. |
| MCP HTTP calls recover when only the notification stream drops; removed SDK and `alwaysLoad` servers no longer retain stale tools. | Compatible with Cyrus's strict MCP setup and initialize-time delivery. Dynamic server reconnection/removal was not forced in this drive. | Both F1 sessions connected `cyrus-docs`; MCP delivery and package tests passed. |
| `interrupt()` ends a foreground Bash command or a restarting MCP call after a message interruption. | Beneficial upstream lifecycle fix. Cyrus's current issue-session stop path uses the query abort controller rather than exposing the SDK `interrupt()` method, so the foreground-command drive validates Cyrus abort/stop behavior but does not claim direct `interrupt()` coverage. | Foreground `sleep 30` began, then `stop-session` produced `session_stopped` before its timeout. |
| Deferred `PreToolUse` calls now receive explicit skipped results, and `SubagentStop` hooks can block handback reports. | Additive lifecycle corrections. Cyrus does not rewrite these SDK results or bypass native hooks. | Build, typecheck, Claude runner tests, and EdgeWorker tests. |
| Auto permission mode now shows block rules from settings and `disallowedTools` on every provider. | Compatible with Cyrus's fail-closed auto-mode implementation. Cyrus still derives its provider permission mode and retains the existing block rules; no allowlist broadening is introduced. | Existing permission-mode and RunnerConfigBuilder regression suites passed. |
| The SDK result exposes subagent `tool_use_result` and TaskUpdate `openBlockers`. | Additive result metadata. Cyrus treats these payloads structurally and does not require either field. | Typecheck and runner/EdgeWorker package tests. |
| `@anthropic-ai/sdk` 1.23.0 adds MCP image result types, analytics fields, and hardened agent-toolset file boundaries. | Hosted and Cyrus do not assume MCP result content is text-only in the direct API-key validation path, and they do not import the changed internal file-policy helpers. No migration is required. | Repository usage review, typecheck, and tests. |

## Tool inventory

`./scripts/extract-claude-tools.sh` reported the same 26 native tools and three dynamic MCP resource tools. No Cyrus or Hosted tool-default migration is required.

## Commands

```text
pnpm install
pnpm build
./scripts/extract-claude-tools.sh
./f1 init-test-repo --path /private/tmp/f1-cypack-1698.LvpbD8/repo
ANTHROPIC_API_KEY=<preview credential> CYRUS_PORT=3600 CYRUS_REPO_PATH=/private/tmp/f1-cypack-1698.LvpbD8/repo bun run apps/f1/server.ts
CYRUS_PORT=3600 ./f1 create-issue --title "Verify Claude SDK 0.3.353 interrupt handling" --description "Use Bash to run exactly: sleep 30. After it finishes, reply that the command completed. Do not edit files."
CYRUS_PORT=3600 ./f1 start-session --issue-id issue-1
CYRUS_PORT=3600 ./f1 prompt-session --session-id session-1 --message "Use the configured test repository."
CYRUS_PORT=3600 ./f1 stop-session --session-id session-1
CYRUS_PORT=3600 ./f1 view-session --session-id session-1 --limit 3 --offset 0
./f1 init-test-repo --path /private/tmp/f1-cypack-1698.LvpbD8/repo-complete
ANTHROPIC_API_KEY=<preview credential> CYRUS_LOG_LEVEL=INFO CYRUS_PORT=3600 CYRUS_REPO_PATH=/private/tmp/f1-cypack-1698.LvpbD8/repo-complete bun run apps/f1/server.ts
CYRUS_PORT=3600 ./f1 create-issue --title "Verify Claude SDK 0.3.353 completion" --description "Inspect src/rate-limiter.ts and reply with exactly two text paragraphs. In the first, identify the implemented rate-limiter algorithm. In the second, state whether any file changes are needed. Do not edit files."
CYRUS_PORT=3600 ./f1 start-session --issue-id issue-1
CYRUS_PORT=3600 ./f1 prompt-session --session-id session-1 --message "Use the configured test repository."
CYRUS_PORT=3600 ./f1 view-session --session-id session-1
CYRUS_PORT=3600 ./f1 view-session --session-id session-1 --limit 3 --offset 0
CYRUS_PORT=3600 ./f1 stop-session --session-id session-1
```

## Retrospective

SDK 0.3.353 completed the relevant issue-tracker, runner, initialize-time settings/MCP delivery, tool-activity, multi-paragraph result, pagination, abort, explicit-stop, and shutdown paths. The fixture repositories have no remote, so each drive logged the expected failed `git fetch origin` before correctly falling back to local `main`. Installed-registry validation still depends on publishing the required immutable npm test candidate.
