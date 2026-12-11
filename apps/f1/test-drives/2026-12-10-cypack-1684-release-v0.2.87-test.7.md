# CYPACK-1684: Cyrus 0.2.87-test.7 candidate verification

- **Date:** 2026-12-10
- **Goal:** Publish an immutable OIDC test candidate containing Anthropic Agent SDK 0.3.337 and API SDK 1.19.0, then provide the exact `cyrus-core` pin required by Hosted.

## Candidate payload

All 18 public packages carry exact version `0.2.87-test.7`. The candidate supersedes the reviewed `0.2.87-test.6` graph, preserves its Agent SDK 0.3.337 compatibility work, advances the API SDK from 1.18.0 to 1.19.0, and includes the current main branch's paired-device runtime support.

The test-channel workflow creates no git tag or GitHub release and is required to preserve every stable npm tag.

## Pre-publication acceptance

- Registry metadata confirmed Agent SDK 0.3.337 and API SDK 1.19.0 were the current stable `latest` versions on 2026-12-10. Agent SDK 0.3.341 remains on the non-stable `next` channel.
- Credential-free extraction against the Agent SDK 0.3.337 native runtime confirmed 26 default tools and the same three dynamic MCP resource tools (`ListMcpResourcesTool`, `ReadMcpResourceDirTool`, and `ReadMcpResourceTool`).
- The commit hook's full workspace build and typecheck passed after merging the predecessor and updating the API SDK.
- The OIDC workflow must pass frozen strict install, audit, lint, full build, package and CLI tests, typecheck, package inspection, isolated bundle installation, registry verification, and clean npm 10/11/12 installs before publication is considered successful.

## Publication evidence

- Immutable candidate commit: [`48cce784fb2f17f17c6b5842a93d0bad0aab4d6c`](https://github.com/cyrusagents/cyrus/commit/48cce784fb2f17f17c6b5842a93d0bad0aab4d6c).
- OIDC test-channel workflow: [run 48495248392](https://github.com/cyrusagents/cyrus/actions/runs/48495248392), successful after retrying the failed publisher jobs.
- The first publisher pass uploaded all 18 packages, but npm briefly returned 404 for the new `cyrus-opencode-runner` tarball through the integrity deadline. The recovery pass treated the existing versions as immutable, verified their registry metadata and tarballs, and completed every clean-install matrix job.
- Every public package's `test` dist-tag resolves to `0.2.87-test.7`; stable `latest` tags remain unchanged (`0.2.86` for `cyrus-core`, runners, and CLI).
- Clean installs passed with npm 10 on Node 22, npm 11 on Node 24, and npm 12 on Node 24.
- Hosted consumes the exact candidate through [`cyrus-core@0.2.87-test.7`](https://www.npmjs.com/package/cyrus-core/v/0.2.87-test.7) in [cyrus-hosted#1598](https://github.com/cyrusagents/cyrus-hosted/pull/1598).

## Installed runtime acceptance

The [provenance-bound configured-sandbox receipt](2026-12-10-cypack-1684-installed-runtime-v0.2.87-test.7.md) passed against fresh registry packs and a clean frozen consumer: ordered `Read(package.json)` result → foreground `Bash(pwd)` with timeout exactly `10000` result → exact `SDK_RUNTIME_OK`, followed by a non-error terminal result, no lost writes or pending work, and a clean stop on the preserved first-party identity and configured sandbox.
