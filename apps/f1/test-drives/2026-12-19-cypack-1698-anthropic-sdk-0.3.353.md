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
| Claude Code 2.1.353 no longer derives an `x-api-key` header from `ANTHROPIC_AUTH_TOKEN` when `ANTHROPIC_BASE_URL` is custom; only `ANTHROPIC_API_KEY`, `apiKeyHelper`, or an explicit custom header supplies one. | Preserve the upstream identity boundary. Cyrus forwards `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, and operator custom headers without copying a bearer token into an API-key identity. A custom gateway that requires both headers must be configured explicitly; Cyrus does not substitute credentials to preserve old proxy behavior. Hosted's two validation paths continue to send one explicit Bearer identity to the first-party endpoint and never add `x-api-key`. | `session-env.ts`; Hosted `claude-validation.ts` and its request-header regression tests. |
| User settings now win over project settings for `disableAllHooks`, `disableSkillShellExecution`, and an explicit `skipWebFetchPreflight: false`; local settings still have higher precedence. | Accept the safer upstream precedence without a compatibility override. Cyrus deliberately loads `user`, `project`, and `local` setting sources in that order and does not rewrite these controls, so a repository cannot weaken those user-level hook, skill-shell, or preflight choices. The documented local-settings override remains available to the operator. | `ClaudeRunner.ts` and `EdgeWorker.ts` setting-source configuration; permission-mode and warm-session tests. |
| An `mcp_tool` hook whose MCP connection or session is lost now blocks its guarded action unless the hook explicitly sets `onFailure: "continue"`. | Preserve fail-closed behavior. Cyrus neither synthesizes `onFailure: "continue"` nor retries the guarded action outside the hook path. An operator may make that narrower availability tradeoff explicitly in the hook configuration; the SDK bump does not weaken Cyrus permissions or containment. | Repository usage review found no Cyrus-authored `mcp_tool` hook or failure override; hook pass-through regression tests. |
| MCP authentication initiated by a tool call now requires an explicit confirmation after browser sign-in; noninteractive sessions are directed to `/mcp`. | Cyrus's unattended SDK sessions do not auto-confirm browser authentication and do not add a fallback credential flow. MCP servers used by those sessions must already be authenticated through operator-controlled configuration; a server that still needs interactive sign-in remains unavailable rather than receiving broader access. | Strict initialize-time MCP delivery, `claude -p`/SDK host behavior, and MCP delivery tests. |
| Auto permission mode now shows block rules from settings and `disallowedTools` on every provider. | Compatible with Cyrus's fail-closed auto-mode implementation. Cyrus still derives its provider permission mode and retains the existing block rules; no allowlist broadening is introduced. | Existing permission-mode and RunnerConfigBuilder regression suites passed. |
| The SDK result exposes subagent `tool_use_result` and TaskUpdate `openBlockers`. | Additive result metadata. Cyrus treats these payloads structurally and does not require either field. | Typecheck and runner/EdgeWorker package tests. |
| `@anthropic-ai/sdk` 1.23.0 removes deprecated beta-header enum values and changes MCP tool-result content from text-only to text-or-image. | Cyrus imports only message parameter/result types from the API SDK, and Hosted's SDK-backed API-key validation sends no beta header or MCP result. Hosted's separate direct OAuth validation retains only `oauth-2025-04-20` and `fine-grained-tool-streaming-2025-05-14`, neither of which was removed, with its exact headers covered by a regression test. No migration or header substitution is required. | Repository import review; Hosted request-header regression tests; build and typecheck. |
| API SDK credential/config loading now enforces stricter file ownership and mode checks, removes `checkCredentialsFileSafety`, and removes the `onSafetyWarning` option. | No consumer migration. Neither repository imports the removed helper or sets `onSafetyWarning`; Hosted constructs its client with an explicit key, while Cyrus's direct API SDK dependency is type-only. Cyrus does not bypass the SDK's stricter credential-file refusal or introduce a fallback credential. | Repository import and option search; Hosted validation tests; typecheck. |
| API SDK 1.23 hardens agent-toolset file, glob, Bash, skill-archive, and memory boundaries and removes internal file-policy exports. | No direct consumer. Cyrus executes Claude Code's Agent SDK tools inside its existing tool-permission and OS-sandbox boundaries; neither repository imports `@anthropic-ai/sdk/tools/agent-toolset/node`, its memory helpers, or the removed internal exports. The upgrade therefore adds no alternate filesystem or command path, and Cyrus does not relax containment to emulate earlier helper behavior. | Repository import search; sandbox/permission regression suites; build and typecheck. |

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
