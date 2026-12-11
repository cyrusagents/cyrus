# CYPACK-1685: installed configured-sandbox runtime for 0.2.87-test.8

- **Date:** 2026-12-11
- **Reviewed behavior source:** `084f55677c6716ba48c86794f01a25adf980540f` ([cyrus#1655](https://github.com/cyrusagents/cyrus/pull/1655))
- **PR head at verification:** `6209a89685d0baf7fd5fd864aa4e02ec5c1d6529`
- **Immutable candidate:** `6209a89685d0baf7fd5fd864aa4e02ec5c1d6529`
- **Packages:** `cyrus-core@0.2.87-test.8`, `cyrus-claude-runner@0.2.87-test.8`

## Publication and provenance

- [OIDC publication run 48734958409](https://github.com/cyrusagents/cyrus/actions/runs/48734958409) passed the canonical frozen install, audit, lint, build, package/CLI tests, typecheck, package inspection, registry publication and comparison, stable-tag preservation, and clean npm 10/11/12 installs.
- npm dist-tag `test` points to `0.2.87-test.8`; `latest` remains `0.2.86` for both core and runner.
- Fresh registry packs matched the clean installed trees: core `c8c92e92…` / `b16a2389…`, runner `74a9749c…` / `61854423…` (tarball SHA-256 / tree SHA-256).
- The clean consumer lock `37ffe25e…` installs core/runner 0.2.87-test.8, Agent SDK 0.3.341, API SDK 1.20.0, and native Claude Code 2.1.341. The installed executable digest is `d8764aa7…`, matching the workspace provenance pin.

## Installed runtime receipt

The sanitized positive receipt is [2026-12-11-cypack-1685-installed-sandbox-runtime.json](evidence/2026-12-11-cypack-1685-installed-sandbox-runtime.json).

- Before provider execution, the verifier bound candidate source, reviewed behavior commit, reviewed PR head, exact registry tarballs and installed trees, consumer lock, native executable, intended existing Claude identity, and preserved configured sandbox.
- Provider and token overrides were explicitly absent. Authentication remained the existing `agentops` first-party Claude subscription identity; no authentication, sandbox, configuration ownership, or secure-storage path changed.
- Ordered sequence passed: `Read(package.json)` result → foreground `Bash(pwd)` with timeout exactly `10000` result → final text exactly `SDK_RUNTIME_OK`.
- The terminal result was `success` with `isError: false`; there was no `session_writes_lost`, no pending work remained, and the runner stopped cleanly.
- The proof ran outside the agent launcher's outer macOS sandbox so Claude Code could start its required inner configured sandbox. The accepted Bash result was produced inside that configured Claude sandbox with unsandboxed commands disabled.
