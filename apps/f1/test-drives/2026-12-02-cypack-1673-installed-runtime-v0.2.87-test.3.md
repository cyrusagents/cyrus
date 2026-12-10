# CYPACK-1673: installed configured-sandbox runtime for 0.2.87-test.3

- **Date:** 2026-12-02
- **Reviewed behavior source:** `71c2e07874d6b5036ce79f392b795a5c41be1a21` ([cyrus#1640](https://github.com/cyrusagents/cyrus/pull/1640))
- **PR head at verification:** `fc05d4f7be0f34d9db28a816f0c40ed0561d1c0c`
- **Immutable candidate:** `7c284510ae10435850cda348213ef387b93042c8` (`cypack-1673-test-release`)
- **Packages:** `cyrus-core@0.2.87-test.3`, `cyrus-claude-runner@0.2.87-test.3`

## Publication and provenance

- [Actions run 46834367953](https://github.com/cyrusagents/cyrus/actions/runs/46834367953) passed the canonical audit, lint, build, package/CLI tests, typecheck, package inspection, OIDC publication, registry comparison, stable-tag preservation, and clean installs on npm 10, 11, and 12.
- npm dist-tag `test` points to `0.2.87-test.3`; `latest` remains `0.2.86` for both core and runner.
- Fresh registry packs independently matched the published SHA-256 values: core `e6572b07…`, runner `8d9063a4…`. Their extracted trees exactly matched the clean installed trees.
- The retained consumer lock is `aaa2dc8a…` and installs core/runner 0.2.87-test.3, Agent SDK 0.3.334, API SDK 1.16.0, and native Claude Code 2.1.334. The installed native executable is `99400f51…`, matching the provenance pin.

## Installed runtime receipt

The sanitized positive receipt is [2026-12-02-cypack-1673-installed-sandbox-runtime.json](evidence/2026-12-02-cypack-1673-installed-sandbox-runtime.json).

- Before provider execution, the verifier bound candidate source, reviewed behavior commit, current PR head, exact registry tarballs and installed trees, consumer lock, native executable, intended existing Claude identity, and preserved configured sandbox.
- No provider or token override was set. Authentication remained the existing `agentops` first-party Claude subscription identity; no auth, sandbox, configuration ownership, or secure-storage path was changed.
- Ordered sequence passed: `Read(package.json)` result → foreground `Bash(pwd)` with timeout exactly `10000` result → final text exactly `SDK_RUNTIME_OK`.
- The terminal result was `success` with `isError: false`; there was no `session_writes_lost`, no pending work remained, and the runner stopped cleanly.
- The proof ran outside the agent launcher's outer macOS sandbox so Claude Code could start its required inner configured sandbox. The accepted Bash result was produced inside that configured Claude sandbox with unsandboxed commands disabled.

## SDK 0.3.334 disposition

- **Auto-compaction:** Cyrus intentionally adopts the SDK's per-model default, now near 400K on most current 1M models. Earlier summarization reduces repeated-context cost but can shorten verbatim long-session history. Cyrus does not set `settings.autoCompactWindow` or `settings.modelSettings`; normal user/project/local Claude settings remain loaded, so operators who need the prior 1M window can set the supported per-model `autoCompactWindow` override. A runner regression test asserts Cyrus does not shadow it.
- **Startup results:** `resume_target_not_found`, `consumer_terms_review_in_terminal`, and `consumer_terms_accept_on_web` are forwarded unchanged through `onMessage` and terminal `onComplete`. They are not emitted through `onError` and Cyrus makes no provider-failure claim. Parameterized tests cover all three reasons.
