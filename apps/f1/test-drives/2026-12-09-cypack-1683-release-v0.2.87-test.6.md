# CYPACK-1683: Cyrus 0.2.87-test.6 candidate verification

- **Date:** 2026-12-09
- **Goal:** Publish an immutable OIDC test candidate containing Anthropic Agent SDK 0.3.337 and API SDK 1.18.0, then provide the exact `cyrus-core` pin required by Hosted.

## Candidate payload

All 18 public packages carry exact version `0.2.87-test.6`. The candidate advances the carried-forward reviewed runtime from Agent SDK 0.3.336 / API SDK 1.17.0 to Agent SDK 0.3.337 / API SDK 1.18.0 while retaining bounded custom-executable MCP delivery, runtime provenance checks, explicit human streamed-message origin, fail-closed unchecked-action handling, and security dependency floors.

The test-channel workflow creates no git tag or GitHub release and is required to preserve every stable npm tag.

## Pre-publication acceptance

- Registry metadata confirmed Agent SDK 0.3.337 and API SDK 1.18.0 were the current `latest` versions on 2026-12-09.
- Credential-free extraction against the Agent SDK 0.3.337 native runtime confirmed 26 default tools and the same three dynamic MCP resource tools (`ListMcpResourcesTool`, `ReadMcpResourceDirTool`, and `ReadMcpResourceTool`).
- A local full workspace build passed before candidate preparation.
- The OIDC workflow must pass frozen strict install, audit, lint, full build, package and CLI tests, typecheck, package inspection, isolated bundle installation, registry verification, and clean npm 10/11/12 installs before publication is considered successful.

## Publication evidence

- [OIDC dry run 48255874082](https://github.com/cyrusagents/cyrus/actions/runs/48255874082) passed without publishing.
- [OIDC publication run 48256312668](https://github.com/cyrusagents/cyrus/actions/runs/48256312668) passed the build, package inspection, registry integrity, stable-tag preservation, and clean-install jobs.
- npm resolves `cyrus-core@test`, `cyrus-ai@test`, and `cyrus-edge-worker@test` to `0.2.87-test.6`; each package's `latest` tag remains `0.2.86`.
- Clean installs passed with npm 10.9.2 on Node 22.17.1 and npm 11.18.0 and 12.1.0 on Node 24.18.
- Hosted pins the immutable candidate in [cyrus-hosted#1595](https://github.com/cyrusagents/cyrus-hosted/pull/1595), including the refreshed Linear and GitHub tool defaults and their guarded migration.
- The [installed configured-sandbox acceptance](2026-12-09-cypack-1683-installed-runtime-v0.2.87-test.6.md) passed against fresh registry packs and a clean consumer: ordered Read → foreground Bash with a 10-second timeout → exact `SDK_RUNTIME_OK`, followed by a non-error terminal result, no lost writes or pending work, and a clean stop on the preserved identity and sandbox.
