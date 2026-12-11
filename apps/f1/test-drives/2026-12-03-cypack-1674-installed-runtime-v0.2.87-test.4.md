# CYPACK-1674: installed configured-sandbox runtime for 0.2.87-test.4

- **Date:** 2026-12-03
- **Reviewed behavior source:** `52b9b676575ea0437b61b85b12607d643bf98f71` ([cyrus#1642](https://github.com/cyrusagents/cyrus/pull/1642))
- **PR head at verification:** `41f1e229796b144ad59d76989239ab6361488a4c`
- **Immutable candidate:** `fcf4b1ddc571d17b5bfb0a49290270a14eeb8147` (`cypack-1674-test-release`)
- **Packages:** `cyrus-core@0.2.87-test.4`, `cyrus-claude-runner@0.2.87-test.4`

## Publication and provenance

- [Actions run 47061205098](https://github.com/cyrusagents/cyrus/actions/runs/47061205098) passed the canonical audit, lint, build, package/CLI tests, typecheck, package inspection, OIDC publication, registry comparison, stable-tag preservation, and clean installs on npm 10, 11, and 12.
- npm dist-tag `test` points to `0.2.87-test.4`; `latest` remains `0.2.86` for both core and runner.
- Fresh registry packs independently matched the published SHA-256 values: core `0ad38348…`, runner `4ea0bf11…`. Their extracted trees exactly matched the clean installed trees.
- The retained consumer lock is `81c969ca…` and installs core/runner 0.2.87-test.4, Agent SDK 0.3.335, API SDK 1.16.0, and native Claude Code 2.1.335. The installed native executable is `b76fab04…`, matching the provenance pin.

## Installed runtime receipt

The sanitized positive receipt is [2026-12-03-cypack-1674-installed-sandbox-runtime.json](evidence/2026-12-03-cypack-1674-installed-sandbox-runtime.json).

- Before provider execution, the verifier bound candidate source, reviewed behavior commit, current PR head, exact registry tarballs and installed trees, consumer lock, native executable, intended existing Claude identity, and preserved configured sandbox.
- Provider and token overrides were explicitly removed from the verifier process. Authentication remained the existing `agentops` first-party Claude subscription identity; no auth, sandbox, configuration ownership, or secure-storage path was changed.
- Ordered sequence passed: `Read(package.json)` result → foreground `Bash(pwd)` with timeout exactly `10000` result → final text exactly `SDK_RUNTIME_OK`.
- The terminal result was `success` with `isError: false`; there was no `session_writes_lost`, no pending work remained, and the runner stopped cleanly.
- The proof ran outside the agent launcher's outer macOS sandbox so Claude Code could start its required inner configured sandbox. The accepted Bash result was produced inside that configured Claude sandbox with unsandboxed commands disabled.

## Claude Code 2.1.335 compatibility disposition

- **Plugin timing:** [Claude Code 2.1.335](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21335) may defer a plugin fetched during the first headless start until a later start or SDK reload. Cyrus-managed skills do not use that path: EdgeWorker scaffolds their local plugin directories before sessions start, resolves them from disk, and passes those paths directly to the Agent SDK. Optional third-party user plugins remain Claude Code-owned and best-effort; if first fetched by a headless session, their supported availability begins on a later session or SDK reload. Cyrus does not set the undocumented `CLAUDE_CODE_SYNC_PLUGIN_INSTALL` override. A runner regression test binds the local-path and no-sync-override contract.
- **Agent output:** Agent SDK 0.3.335 no longer prefixes Agent tool `tool_use_result.content` with the subagent's called-tool list. Cyrus does not read that envelope for activity rendering: it correlates the ordinary assistant `tool_use` with the user `tool_result`, while preserving the SDK envelope unchanged for consumers. Existing envelope-preservation coverage includes object-shaped results.
- **Read PDF lifetime:** PDF page images are now call-scoped and must be consumed from the Read `tool_result` (or a waiting `PostToolUse` hook), not later through `file.outputDir`. Cyrus renders the in-call `tool_result` content and has no source consumer of the SDK PDF `file.outputDir`, so there is no retained-path lifetime assumption to fix.
