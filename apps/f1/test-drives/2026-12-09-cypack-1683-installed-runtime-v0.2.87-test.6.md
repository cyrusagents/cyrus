# CYPACK-1683: installed configured-sandbox runtime for 0.2.87-test.6

- **Date:** 2026-12-09
- **Reviewed behavior source:** `c3f04bd94d265b8c403c610c7c895f5d43417c00` ([cyrus#1652](https://github.com/cyrusagents/cyrus/pull/1652))
- **PR head at verification:** `9a6d6bd3b73281e0f3ae9cf931dcec13800b41dc`
- **Immutable candidate:** `873dda0e0871905896d31a017ee52ef86453be1d`
- **Packages:** `cyrus-core@0.2.87-test.6`, `cyrus-claude-runner@0.2.87-test.6`

## Publication and provenance

- [OIDC publication run 48256312668](https://github.com/cyrusagents/cyrus/actions/runs/48256312668) passed the canonical frozen install, audit, lint, build, package/CLI tests, typecheck, package inspection, registry comparison, stable-tag preservation, and clean npm 10/11/12 installs.
- npm dist-tag `test` points to `0.2.87-test.6`; `latest` remains `0.2.86` for both core and runner.
- Fresh registry packs matched the published package trees and the clean installed trees: core `4900801c…` / `47d3e4cc…`, runner `c4c93af0…` / `af9c851c…`.
- The clean consumer lock `554f22c7…` installs core/runner 0.2.87-test.6, Agent SDK 0.3.337, API SDK 1.18.0, and native Claude Code 2.1.337. The installed executable digest is `75b51a9f…`, matching the provenance pin.

## Installed runtime receipt

The sanitized positive receipt is [2026-12-09-cypack-1683-installed-sandbox-runtime.json](evidence/2026-12-09-cypack-1683-installed-sandbox-runtime.json).

- Before provider execution, the verifier bound candidate source, reviewed feature commit, reviewed PR head, exact registry tarballs and installed trees, consumer lock, native executable, intended existing Claude identity, and preserved configured sandbox.
- Provider and token overrides were explicitly absent. Authentication remained the existing `agentops` first-party Claude subscription identity; no auth, sandbox, configuration ownership, or secure-storage path changed.
- Ordered sequence passed: `Read(package.json)` result → foreground `Bash(pwd)` with timeout exactly `10000` result → final text exactly `SDK_RUNTIME_OK`.
- The terminal result was `success` with `isError: false`; there was no `session_writes_lost`, no pending work remained, and the runner stopped cleanly.
- The proof ran outside the agent launcher's outer macOS sandbox so Claude Code could start its required inner configured sandbox. The accepted Bash result was produced inside that configured Claude sandbox with unsandboxed commands disabled.
