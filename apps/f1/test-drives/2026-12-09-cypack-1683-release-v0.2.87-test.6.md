# CYPACK-1683: Cyrus 0.2.87-test.6 candidate verification

**Date:** 2026-12-09  
**Goal:** Publish an immutable OIDC test candidate containing Anthropic Agent SDK 0.3.337 and API SDK 1.18.0, then provide the exact `cyrus-core` pin required by Hosted.

## Candidate payload

All 18 public packages carry exact version `0.2.87-test.6`. The candidate advances the carried-forward reviewed runtime from Agent SDK 0.3.336 / API SDK 1.17.0 to Agent SDK 0.3.337 / API SDK 1.18.0 while retaining bounded custom-executable MCP delivery, runtime provenance checks, explicit human streamed-message origin, fail-closed unchecked-action handling, and security dependency floors.

The test-channel workflow creates no git tag or GitHub release and is required to preserve every stable npm tag.

## Pre-publication acceptance

- Registry metadata confirmed Agent SDK 0.3.337 and API SDK 1.18.0 were the current `latest` versions on 2026-12-09.
- Credential-free extraction against the Agent SDK 0.3.337 native runtime confirmed 26 default tools and the same three dynamic MCP resource tools (`ListMcpResourcesTool`, `ReadMcpResourceDirTool`, and `ReadMcpResourceTool`).
- A local full workspace build passed before candidate preparation.
- The OIDC workflow must pass frozen strict install, audit, lint, full build, package and CLI tests, typecheck, package inspection, isolated bundle installation, registry verification, and clean npm 10/11/12 installs before publication is considered successful.
