# CYPACK-1684: Cyrus 0.2.87-test.7 candidate verification

**Date:** 2026-12-10  
**Goal:** Publish an immutable OIDC test candidate containing Anthropic Agent SDK 0.3.337 and API SDK 1.19.0, then provide the exact `cyrus-core` pin required by Hosted.

## Candidate payload

All 18 public packages carry exact version `0.2.87-test.7`. The candidate supersedes the reviewed `0.2.87-test.6` graph, preserves its Agent SDK 0.3.337 compatibility work, advances the API SDK from 1.18.0 to 1.19.0, and includes the current main branch's paired-device runtime support.

The test-channel workflow creates no git tag or GitHub release and is required to preserve every stable npm tag.

## Pre-publication acceptance

- Registry metadata confirmed Agent SDK 0.3.337 and API SDK 1.19.0 were the current stable `latest` versions on 2026-12-10. Agent SDK 0.3.341 remains on the non-stable `next` channel.
- Credential-free extraction against the Agent SDK 0.3.337 native runtime confirmed 26 default tools and the same three dynamic MCP resource tools (`ListMcpResourcesTool`, `ReadMcpResourceDirTool`, and `ReadMcpResourceTool`).
- The commit hook's full workspace build and typecheck passed after merging the predecessor and updating the API SDK.
- The OIDC workflow must pass frozen strict install, audit, lint, full build, package and CLI tests, typecheck, package inspection, isolated bundle installation, registry verification, and clean npm 10/11/12 installs before publication is considered successful.

## Publication evidence

Publication is pending the immutable candidate commit and OIDC workflow. This section will be updated with the workflow and registry evidence without changing the published candidate SHA.
