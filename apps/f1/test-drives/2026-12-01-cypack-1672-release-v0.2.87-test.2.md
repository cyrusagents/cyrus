# CYPACK-1672: Cyrus 0.2.87-test.2 candidate verification

**Date:** 2026-12-01
**Reviewed feature source:** `4f48ad63330b2525a2bd47298c36a8beab2f6ca9` ([cyrus#1638](https://github.com/cyrusagents/cyrus/pull/1638))
**Goal:** Publish an immutable OIDC test candidate containing Anthropic Agent SDK 0.3.333 and API SDK 1.15.0, and provide the exact `cyrus-core` pin required by Hosted.

## Candidate payload

All 18 public packages carry exact version `0.2.87-test.2`. The candidate is derived from the reviewed PR source and includes the refreshed 26-tool standard registry plus three dynamic MCP resource tools, synthetic relay classification, SDK warning visibility, the bounded custom-executable MCP delivery policy, corrected native executable provenance, and the consolidated security override floors.

The coordinated `release-cli.yml` test-channel OIDC path publishes the complete canonical graph. No git tag or GitHub release is created, and every stable `latest` tag must remain unchanged.

## Acceptance state

- The mandatory credential-free extraction confirmed 26 standard tools and three dynamic MCP resource tools with Agent SDK 0.3.333.
- Local verification passed frozen dependency resolution, zero-advisory audit, lint, build, all package/CLI tests, typecheck, 185 Claude runner tests, custom executable delivery coverage, and an installed native executable digest assertion before candidate preparation.
- The release workflow must repeat frozen strict install, audit, lint, build, package/CLI tests, typecheck, package inspection, isolated bundle installation, registry verification, and clean npm 10/11/12 installs before publication succeeds.
- Hosted must pin the exact new registry-backed core version and retain its exact-default migration and validation privacy protections.
- Stable npm `latest` tags must remain at 0.2.86.
