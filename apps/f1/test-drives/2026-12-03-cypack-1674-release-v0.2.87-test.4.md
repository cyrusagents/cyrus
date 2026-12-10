# CYPACK-1674: Cyrus 0.2.87-test.4 candidate verification

- **Date:** 2026-12-03
- **Reviewed feature source:** `52b9b676575ea0437b61b85b12607d643bf98f71` ([cyrus#1642](https://github.com/cyrusagents/cyrus/pull/1642))
- **Goal:** Publish an immutable OIDC test candidate containing Anthropic Agent SDK 0.3.335 and API SDK 1.16.0, and provide the exact `cyrus-core` pin required by Hosted.

## Candidate payload

All 18 public packages carry exact version `0.2.87-test.4`. The candidate is derived from the reviewed PR source and includes the refreshed 26-tool standard registry plus three dynamic MCP resource tools, synthetic relay classification, SDK warning visibility, bounded custom-executable MCP delivery, the Claude Code 2.1.335 native artifact digest, and consolidated security override floors.

The coordinated `release-cli.yml` test-channel OIDC path published the complete canonical graph. No git tag or GitHub release was created, and every stable `latest` tag remains unchanged.

## Acceptance state

- The mandatory credential-free extraction confirmed 26 standard tools and three dynamic MCP resource tools with Agent SDK 0.3.335.
- Local verification passed dependency resolution, a zero-advisory audit, the full build and typecheck, and all 189 Claude runner tests before candidate preparation.
- [OIDC workflow run 47061205098](https://github.com/cyrusagents/cyrus/actions/runs/47061205098) repeated frozen strict install, audit, lint, build, package/CLI tests, typecheck, package inspection, isolated bundle installation, registry verification, and clean npm 10/11/12 installs before publication succeeded.
- Hosted pins the exact registry-backed `cyrus-core@0.2.87-test.4` candidate in [cyrus-hosted#1560](https://github.com/cyrusagents/cyrus-hosted/pull/1560), retaining the exact-default migration and validation privacy protections.
- The [installed configured-sandbox acceptance](2026-12-03-cypack-1674-installed-runtime-v0.2.87-test.4.md) passed against fresh registry packs and a clean consumer: ordered Read → foreground Bash with a 10-second timeout → exact `SDK_RUNTIME_OK`, followed by a non-error terminal result and clean stop on the preserved identity and sandbox.
- Stable npm `latest` tags remain at 0.2.86.
