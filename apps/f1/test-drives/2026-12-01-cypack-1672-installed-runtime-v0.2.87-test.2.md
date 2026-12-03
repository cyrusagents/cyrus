# CYPACK-1672: installed configured-sandbox runtime for 0.2.87-test.2

**Date:** 2026-12-01
**Reviewed behavior source:** `723abf126c289bc7f257ff7344c2600fc9146ccf` ([cyrus#1638](https://github.com/cyrusagents/cyrus/pull/1638))
**Immutable candidate:** `14998f0e3a84cc24817cf64391ba8e8da1fd29b8` (`cypack-1672-test-release-2`)
**Packages:** `cyrus-core@0.2.87-test.2`, `cyrus-claude-runner@0.2.87-test.2`

## Publication and provenance

- [Actions run 46689446493](https://github.com/cyrusagents/cyrus/actions/runs/46689446493) passed the canonical build, audit, lint, package/CLI tests, typecheck, package inspection, OIDC publication, registry comparison, stable-tag preservation, and clean installs on npm 10, 11, and 12.
- npm dist-tag `test` points to `0.2.87-test.2`; `latest` remains `0.2.86`.
- The workflow-inspected tarballs and registry artifacts match. Core is `da603d53…`; runner is `0143a6cb…`. Both manifests carry `cyrusTestRelease.sourceSha = 14998f0e…`.
- The retained consumer lock `3113784a…` installs runner and core 0.2.87-test.2, Agent SDK 0.3.333, API SDK 1.15.0, and native Claude Code 2.1.333. The installed native executable is `f6e6e837…`, matching the corrected provenance pin.

## Installed runtime receipt

The sanitized positive receipt is [2026-12-01-cypack-1672-installed-sandbox-runtime.json](evidence/2026-12-01-cypack-1672-installed-sandbox-runtime.json).

- The verifier bound the candidate source, reviewed behavior commit, PR head, exact workflow tarballs, installed package trees, consumer lock, native executable, intended existing Claude identity, and preserved configured sandbox before provider execution.
- No provider or token override was set and no auth or runtime configuration was changed.
- Sequence: `Read(package.json)` succeeded → foreground `Bash(pwd)` with timeout `10000` succeeded → final text exactly `SDK_RUNTIME_OK`.
- Result was `success`, `isError: false`, with no `session_writes_lost`; the runner reported no pending work and stopped cleanly.
- The proof ran outside the agent launcher's outer macOS sandbox so Claude Code could start its own required inner configured sandbox. The accepted Bash result itself was produced inside that configured Claude sandbox.
