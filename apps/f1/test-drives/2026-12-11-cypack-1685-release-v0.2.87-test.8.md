# CYPACK-1685: Cyrus 0.2.87-test.8 candidate verification

- **Date:** 2026-12-11
- **Goal:** Publish an immutable OIDC test candidate containing Anthropic Agent SDK 0.3.341 and API SDK 1.20.0, then provide the exact `cyrus-core` pin required by Hosted.

## Candidate payload

All 18 public packages carry exact version `0.2.87-test.8`. The candidate supersedes the reviewed `0.2.87-test.7` graph, preserves its runtime compatibility work, advances the Agent SDK from 0.3.337 to 0.3.341, and advances the API SDK from 1.19.0 to 1.20.0.

The test-channel workflow creates no git tag or GitHub release and must preserve every stable npm tag.

## Changed-behavior assertions

The dependency payload changes the F1-covered Claude runner/session lifecycle. Final acceptance requires the registry-installed candidate to execute, in order, `Read(package.json)`, foreground `Bash(pwd)` with timeout `10000`, and the exact final response `SDK_RUNTIME_OK`; it must then report a non-error result, no lost session writes or pending work, and stop cleanly with the configured sandbox.

## Pre-publication acceptance

- Registry metadata confirmed Agent SDK 0.3.341 and API SDK 1.20.0 are the current stable `latest` versions.
- Credential-free extraction against the Agent SDK 0.3.341 native runtime confirmed 26 default tools and the same three dynamic MCP resource tools (`ListMcpResourcesTool`, `ReadMcpResourceDirTool`, and `ReadMcpResourceTool`).
- `pnpm build`, `pnpm typecheck`, `pnpm test:packages:run`, `pnpm --filter cyrus-ai test`, `pnpm lint`, and `pnpm audit --audit-level low` passed. Lint retained 15 pre-existing warnings and introduced no errors.
- The OIDC workflow must repeat frozen strict install, audit, lint, full build, package and CLI tests, typecheck, package inspection, isolated bundle installation, registry verification, and clean npm 10/11/12 installs before publication is accepted.

## Publication and installed-runtime gates

- Immutable candidate `6209a89685d0baf7fd5fd864aa4e02ec5c1d6529` was published by [OIDC workflow run 48734958409](https://github.com/cyrusagents/cyrus/actions/runs/48734958409). Publication, registry comparison, stable-tag preservation, and the complete Node/npm clean-install matrix passed.
- npm `test` points to `0.2.87-test.8` while `latest` remains `0.2.86`; no stable tag, git tag, or GitHub release changed.
- The clean registry consumer and provenance-bound configured-sandbox drive passed. The retained report is [2026-12-11-cypack-1685-installed-runtime-v0.2.87-test.8.md](2026-12-11-cypack-1685-installed-runtime-v0.2.87-test.8.md), with its sanitized receipt in [evidence](evidence/2026-12-11-cypack-1685-installed-sandbox-runtime.json).
- Hosted is pinned to this exact runtime in [cyrus-hosted#1600](https://github.com/cyrusagents/cyrus-hosted/pull/1600), with its direct API SDK advanced to 1.20.0. Since the 29-tool catalog is unchanged from 0.3.337, no additional tool-list migration is required beyond the carried-forward resource-tool refresh.

All publication and installed-runtime acceptance gates are satisfied.
