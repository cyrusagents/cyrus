# CYPACK-1688: Claude Agent SDK 0.3.346 session lifecycle

**Date**: 2026-12-13
**Goal**: Verify that the bundled Claude Agent SDK 0.3.346 starts a Linear-style session, emits tool activity and a final response, and stops cleanly.
**Tested source**: `a084bc4d` plus the uncommitted CYPACK-1688 report update
**Test repository**: `/private/tmp/f1-cypack-1688.hfhd94/repo` (removed after the drive)

## Verification Results

### Issue tracker

- [x] F1 server started and reported `ready`.
- [x] Created `DEF-1` (`issue-1`) with a read-only repository question.
- [x] Repository selection routed the issue to the configured F1 repository.

### EdgeWorker and Claude runner

- [x] Created the issue worktree from local `main`.
- [x] Started Claude session `e75e20b9-5de8-4972-9aa2-7d31d6d24a1d` through SDK 0.3.346.
- [x] Delivered MCP configuration through the initialize channel.
- [x] Claude read `src/rate-limiter.ts` and completed successfully without editing files.
- [x] The session emitted a final `result` and `session_completed` event.

### Activity rendering and cleanup

- [x] F1 recorded seven activities, including routing thoughts, model selection, one `Read` action, and a final response.
- [x] The final response correctly identified token bucket as the implemented algorithm.
- [x] `stop-session` succeeded after completion.
- [x] The F1 server handled SIGINT and stopped gracefully.

## Compatibility dispositions

| Upstream 0.3.345/0.3.346 change | Cyrus disposition | Focused evidence |
| --- | --- | --- |
| `settingsDelivery` deprecation and Claude Code 2.1.327 minimum | Cyrus now sets the option explicitly. Bundled and verified custom executables use `initialize`; older or unverifiable custom runtimes use `argv`; incompatible launch flags are rejected or downgraded before spawn. | `settings-delivery.test.ts`; installed-package verifier asserts `initialize`. |
| `sandbox` precedence for `allowRead`/`denyRead`, `filesystem.disabled`, and `credentials.files` | Cyrus keeps containment in the top-level SDK `sandbox` option; its inline `settings` contains only `autoMemoryDirectory`, so settings merge precedence cannot loosen the policy. | `permission-mode.test.ts` preserves all four fields and verifies no nested settings sandbox. |
| Prompt-stream control rejection and `assistant`/`compact_boundary` deprecation | Cyrus's streaming API accepts text only and always wraps it as an SDK `user` message. Control-looking JSON remains inert user text. | `StreamingPrompt.test.ts`. |
| `AskUserQuestion` skips unstarted sibling tools | Adopt the upstream sequencing. Cyrus handles only the question callback and passes SDK result envelopes through unchanged; it does not reschedule sibling tools. | Auto-mode question and result-envelope fixtures in `permission-mode.test.ts`. |
| Auto mode no longer trusts sandboxed Bash or skill hooks | Cyrus explicitly sets `autoAllowBashIfSandboxed: false` in auto mode and denies every non-question call escalated to `canUseTool`. Allowlist mode retains its prior sandboxed automation. | `RunnerConfigBuilder.tool-approval-mode.test.ts` and `permission-mode.test.ts`. |
| Linux system `bwrap`/`socat` selection and read-only runtime installation | Cyrus does not override `sandbox.bwrapPath` or `sandbox.socatPath`, and writes no runtime files. Claude Code owns system-tool selection and runtime mounting. | Sandbox option pass-through fixture plus the immutable installed-runtime receipt gate below. |
| Large background MCP results saved to files | Cyrus preserves `output_file` and `resource_links` system frames rather than reading or flattening the saved result. | `pending-work-lifecycle.test.ts`. |
| Read `part` and `notText` output | Cyrus treats tool result envelopes as additive and passes both fields through unchanged. | `permission-mode.test.ts`. |
| OpenTelemetry and gateway metadata additions | Adopt upstream metadata. Cyrus neither filters nor derives authorization from these observability/request fields. | No Cyrus decision point; query/message handling remains additive. |

## Immutable package receipt gate

The authenticated installed-package receipt remains required before merge: install the newly published immutable `cyrus-core` and `cyrus-claude-runner` test versions into a clean consumer with a frozen lockfile, retain the existing identity and configured sandbox, then require ordered successful `Read(package.json)` and foreground `Bash(pwd, timeout: 10000)`, final text `SDK_RUNTIME_OK`, a non-error terminal result, and a clean stop. The historical `0.2.87-test.8` provenance fixture is intentionally unchanged. Publication and this receipt are pending restored npm authorization; source and tarball preparation do not substitute for the registry-installed proof.

## Commands

```text
./f1 init-test-repo --path /private/tmp/f1-cypack-1688.hfhd94/repo
CYRUS_PORT=3628 CYRUS_REPO_PATH=/private/tmp/f1-cypack-1688.hfhd94/repo bun run apps/f1/server.ts
CYRUS_PORT=3628 ./f1 ping
CYRUS_PORT=3628 ./f1 status
CYRUS_PORT=3628 ./f1 create-issue --title "Verify Claude SDK 0.3.346 session lifecycle" --description "Inspect src/rate-limiter.ts and reply with one sentence identifying which rate limiter algorithm is already implemented. Do not edit files."
CYRUS_PORT=3628 ./f1 start-session --issue-id issue-1
CYRUS_PORT=3628 ./f1 prompt-session --session-id session-1 --message "Use the configured test repository."
CYRUS_PORT=3628 ./f1 view-session --session-id session-1
CYRUS_PORT=3628 ./f1 stop-session --session-id session-1
```

## Retrospective

The updated SDK completed the relevant issue-tracker, runner, tool-activity, response, and shutdown path. The fixture repository has no remote, so the expected `git fetch origin` warning appeared before F1 correctly fell back to local `main`; it did not affect the drive.
