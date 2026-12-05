# CYPACK-1675: Cyrus 0.2.87-test.5 candidate verification

**Date:** 2026-12-04
**Reviewed feature source:** `7eb7b05b35d96a4c2f8242dcfb5e70fd18509ca4` ([cyrus#1644](https://github.com/cyrusagents/cyrus/pull/1644))
**Goal:** Publish an immutable OIDC test candidate containing Anthropic Agent SDK 0.3.336 and API SDK 1.17.0, then provide the exact `cyrus-core` pin required by Hosted.

## Candidate payload

All 18 public packages carry exact version `0.2.87-test.5`. The candidate advances the carried-forward reviewed runtime from Agent SDK 0.3.335 / API SDK 1.16.0 to Agent SDK 0.3.336 / API SDK 1.17.0 while retaining bounded custom-executable MCP delivery, runtime provenance checks, synthetic relay classification, SDK warning visibility, and security dependency floors.

The test-channel workflow creates no git tag or GitHub release and is required to preserve every stable npm tag.

## Pre-publication acceptance

- Registry metadata confirmed Agent SDK 0.3.336 and API SDK 1.17.0 were the current `latest` versions on 2026-12-04.
- Credential-free extraction against the Agent SDK 0.3.336 native runtime confirmed 26 default tools and the same three dynamic MCP resource tools (`ListMcpResourcesTool`, `ReadMcpResourceDirTool`, and `ReadMcpResourceTool`).
- The native Claude Code 2.1.336 darwin-arm64 executable SHA-256 is `5ff7d132ea6b4c7bed79e6d51d617585a7e3dd24b69bec55904fbed685e47772`.
- Core passed 209 tests and typecheck. Claude runner passed its full 188-test suite with two environment-gated skips, plus build and typecheck.
- [OIDC workflow run 47295809067](https://github.com/cyrusagents/cyrus/actions/runs/47295809067) passed frozen strict install, audit, lint, full build, package and CLI tests, typecheck, package inspection, isolated bundle installation, publication verification, and clean npm 10/11/12 installs.

## Publication result

- All 18 packages were published at exact version `0.2.87-test.5`; `cyrus-core` carries source SHA `73f4c32ae8753e408602489fd60f8c4e513d793a`.
- The npm `test` tag points to `0.2.87-test.5`; the stable `latest` tag remains unchanged at `0.2.86`.
- Hosted can consume the verified candidate with the exact pin `cyrus-core@0.2.87-test.5`.
