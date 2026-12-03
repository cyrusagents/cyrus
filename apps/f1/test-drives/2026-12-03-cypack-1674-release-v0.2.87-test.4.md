# CYPACK-1674: Cyrus 0.2.87-test.4 candidate verification

**Date:** 2026-12-03
**Reviewed feature source:** `52b9b676575ea0437b61b85b12607d643bf98f71` ([cyrus#1642](https://github.com/cyrusagents/cyrus/pull/1642))
**Goal:** Publish an immutable OIDC test candidate containing Anthropic Agent SDK 0.3.335 and API SDK 1.16.0, and provide the exact `cyrus-core` pin required by Hosted.

## Candidate payload

All 18 public packages carry exact version `0.2.87-test.4`. The candidate is derived from the reviewed PR source and includes the refreshed 26-tool standard registry plus three dynamic MCP resource tools, synthetic relay classification, SDK warning visibility, bounded custom-executable MCP delivery, the Claude Code 2.1.335 native artifact digest, and consolidated security override floors.

The coordinated `release-cli.yml` test-channel OIDC path publishes the complete canonical graph. No git tag or GitHub release is created, and every stable `latest` tag must remain unchanged.

## Acceptance state

- The mandatory credential-free extraction confirmed 26 standard tools and three dynamic MCP resource tools with Agent SDK 0.3.335.
- Local verification passed dependency resolution, a zero-advisory audit, the full build and typecheck, and all 189 Claude runner tests before candidate preparation.
- The release workflow must repeat frozen strict install, audit, lint, build, all package/CLI tests, typecheck, package inspection, isolated bundle installation, registry verification, and clean npm 10/11/12 installs before publication succeeds.
- Hosted must pin the exact new registry-backed core version and retain its exact-default migration and validation privacy protections.
- Stable npm `latest` tags must remain at 0.2.86.
