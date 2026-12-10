# CYPACK-1684: installed configured-sandbox runtime for 0.2.87-test.7

- **Date:** 2026-12-10
- **Reviewed behavior source:** `15cafb149f018945ef53be0ed56126b973889b1d` ([cyrus#1654](https://github.com/cyrusagents/cyrus/pull/1654))
- **PR head at verification:** `0d4f9335956e1d99a1d6f27b2c1ec28b5b7cb814`
- **Immutable candidate:** `48cce784fb2f17f17c6b5842a93d0bad0aab4d6c`
- **Packages:** `cyrus-core@0.2.87-test.7`, `cyrus-claude-runner@0.2.87-test.7`

## Publication and provenance

- [OIDC publication run 48495248392](https://github.com/cyrusagents/cyrus/actions/runs/48495248392) passed the canonical frozen install, audit, lint, build, package/CLI tests, typecheck, package inspection, registry recovery and comparison, stable-tag preservation, and clean npm 10/11/12 installs.
- npm dist-tag `test` points to `0.2.87-test.7`; `latest` remains `0.2.86` for both core and runner. No package was published during this acceptance run.
- Fresh registry packs matched the clean installed trees: core `704fc106…` / `f28d8eab…`, runner `866e384d…` / `47f6c92b…` (tarball SHA-256 / tree SHA-256).
- The clean consumer lock `36d62c98…` installs core/runner 0.2.87-test.7, Agent SDK 0.3.337, API SDK 1.19.0, and native Claude Code 2.1.337. The installed executable digest is `75b51a9f…`, matching the provenance pin.

## Installed runtime receipt

The sanitized positive receipt is [2026-12-10-cypack-1684-installed-sandbox-runtime.json](evidence/2026-12-10-cypack-1684-installed-sandbox-runtime.json).

- Before provider execution, the existing verifier bound candidate source, reviewed behavior commit, reviewed PR head, exact registry tarballs and installed trees, consumer lock, native executable, intended existing Claude identity, and preserved configured sandbox.
- Provider and token overrides were explicitly absent. Authentication remained the existing `agentops` first-party Claude subscription identity; no authentication, sandbox, configuration ownership, or secure-storage path changed.
- Ordered sequence passed: `Read(package.json)` result → foreground `Bash(pwd)` with timeout exactly `10000` result → final text exactly `SDK_RUNTIME_OK`.
- The terminal result was `success` with `isError: false`; there was no `session_writes_lost`, no pending work remained, and the runner stopped cleanly.
- The proof ran outside the agent launcher's outer macOS sandbox so Claude Code could start its required inner configured sandbox. The accepted Bash result was produced inside that configured Claude sandbox with unsandboxed commands disabled.
