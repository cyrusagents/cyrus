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
| Background subagents resume after their command or Monitor finishes before the main turn ends. | Beneficial upstream fix. Cyrus forces the task system and agent-team feature flags on, but it does **not** set the separate optional `CLAUDE_AUTO_BACKGROUND_TASKS` opt-in. Operators may still supply that variable through the inherited environment. Cyrus has no conflicting scheduler workaround and records pending work for whichever background tasks the runtime starts. | `session-env.ts`; pending-work lifecycle tests; tool extraction, build, typecheck, and package tests. |
| `setMcpServers()` rejects empty or null server types clearly. | Compatible with Cyrus's strict MCP validation and initialization-time MCP delivery. | Strict MCP configuration in the F1 query and MCP delivery tests. |
| Session mutation errors gain `code: 'SESSION_NOT_FOUND'`; structured context usage gains category IDs; Google Cloud gains fast mode. | Additive. Cyrus does not depend on the former error shape, display-name matching, or Google-managed fast-mode behavior. | Repository source review and typecheck. |
| Paid-subscription model requests behind a custom certificate or TLS proxy can move under `/v1/messages/`, with the broader rollout scheduled for January 5, 2027 or later. | No Cyrus routing change. Cyrus's egress proxy handles Bash-spawned subprocess traffic by domain and explicitly does not proxy Claude's inference API. An operator-owned corporate proxy or custom-CA gateway must match the `/v1/messages` prefix; Cyrus neither narrows that external rule to the old path nor broadens its own domain policy. | `config-schemas.ts` and `EgressProxy.ts` document the subprocess-only, domain-based boundary; `EdgeWorker.ts` passes only the SDK sandbox proxy ports. |
| The Anthropic self-hosted runner changes `EnterWorktree` trust behavior and its broken-connection diagnostic text. | Cyrus is an Agent SDK host, not the Anthropic self-hosted runner, and it does not parse those runner log strings. Cyrus creates the issue worktree before Claude starts; explicitly configured extra repositories are already passed through the SDK's `additionalDirectories` (`--add-dir`) option. The upstream refusal of an untrusted submodule or unrelated repository is therefore preserved fail-closed. | `RunnerConfigBuilder.ts`; `ClaudeRunner.ts`; repository search found no consumer of the removed diagnostic phrases. |
| The experimental XAA MCP sign-in path is removed in favor of normal OAuth. | No migration. Cyrus neither sets `CLAUDE_CODE_ENABLE_XAA` nor emits `xaa`, `xaaIdp`, or XAA sign-in configuration. It continues to deliver its configured MCP servers and does not add a replacement credential path or widen provider access. | Repository source search; MCP delivery configuration and tests. |
| Sandboxed Node `fetch`/`https` failures on an allowed host now suggest retrying with `NODE_USE_ENV_PROXY=1`, and sandbox auto-allow accepts that retry. | Compatible with Cyrus's containment boundary. Cyrus does not force this variable, but an agent may follow the upstream retry advice. The retry still uses the configured SDK HTTP/SOCKS proxy and Cyrus domain policy; it does not permit an unlisted destination or an unsandboxed command. | `RunnerConfigBuilder.ts` keeps `allowUnsandboxedCommands: false`; `EdgeWorker.ts` supplies the local proxy ports; `EgressProxy.ts` enforces the domain policy. |
| `sandbox.network.allowLocalPorts` can opt macOS sandboxed commands into selected localhost ports. | Intentionally not enabled. Cyrus exposes only its required SDK proxy ports and does not pass `allowLocalPorts`, so the dependency bump does not open access to local development services or other host ports. A future product option would require a separately reviewed config boundary. | `SandboxConfigSchema`; `EdgeWorker.ts`; `RunnerConfigBuilder.ts`. |
| Managed settings gain parameter-level MCP ask/deny rules and `pluginRedirects`. | Additive upstream policy controls. Cyrus passes tool/MCP configuration into Claude Code but does not synthesize, weaken, or translate organization-managed settings. Native managed rules can further restrict an MCP call by argument, while plugin redirects remain an organization-owned marketplace policy; neither grants a new Cyrus provider or bypasses Cyrus's allowlists. | `ClaudeRunner.ts` loads supported setting sources, applies Cyrus allowed/disallowed tools, and keeps strict MCP configuration enabled by default. |
| Stopped subagents no longer retain queued tool calls, and hosts that end Claude Code after an early control response no longer sign the user out during an account refresh. | Beneficial lifecycle fixes with no Cyrus workaround. Cyrus uses the SDK query/abort lifecycle and may stop unattended sessions, but it does not manage subscription refresh tokens or add an account-switch bypass. The fixes reduce post-stop work and auth-refresh races without changing provider authorization. | `ClaudeRunner.ts` abort/interrupt lifecycle; existing stop and clean-shutdown coverage. |
| Claude cloud sessions no longer start a turn immediately after Stop because a notification was pending. | No direct consumer. Cyrus dispatches its own SDK prompts and pending-work notifications rather than using Claude's cloud-session UI, so the upstream cloud behavior does not alter Cyrus prompt scheduling. | `AgentSessionManager.ts` pending-work handling and source F1 clean-stop result. |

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
