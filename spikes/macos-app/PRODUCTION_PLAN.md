# Cyrus for Mac: from spike to releasable app (CYPACK-1682)

Status at the time of writing (cyrus PR #1651, draft):
- **Proved:** the spike shows the approach works.
- **Not production acceptance:** nothing here should be read as that.
- **Not yet available:**
  - Developer ID signing and notarization, which wait on Connor's Apple
    enrollment.
  - The Hosted identity contract (CYHOST-1574), which isn't final or deployed.

## 1. What the spike proved, and what it didn't

| Area | Evidence level |
| --- | --- |
| Bun-compiled runtime with app-supplied assets, Claude path and cloudflared | Observed (isolated) |
| A Claude session from the compiled runtime | Observed (F1, compiled) |
| Linking against a Hosted stub; staging returns 401 for an invalid key | Observed |
| Real staging pairing, local HTTP 200, Hosted shows the device Online | Observed by the independent reviewer |
| Truthful status, duplicate guard, port fail-closed, Quit cleanup | Observed (isolated suites) |
| Environment isolation, switching, relaunch | Observed (isolated suites); partly observed by the reviewer |
| Identity v1 + `owner.email` display and refresh | Observed against the shared fixture only; Hosted not aligned or deployed |
| Architecture-specific installers, verification, redirect | Observed: ad-hoc **staging** DMGs and a local Worker; nothing published |
| Launch at Login at real sign-in, menu-bar blocked detection | **Not verified** |
| Developer ID, notarization, Gatekeeper acceptance, updates | **Not started** (blocked on enrollment) |

## 2. Assessment of the prototype code

Keep the design; restructure the code.
- **Swift host:** three files compiled with a bare `swiftc` call. There is no
  Xcode or SwiftPM project, no XCTest, and global static state
  (`HostedEnvironment.current`, file-backed) is read from everywhere. UI,
  supervisor, duplicate guard, login item and the offscreen renderer all live
  together.
  - **Reuse:** the supervisor logic, signal and process-group handling, the
    duplicate guard (`KERN_PROCARGS2`, pm2-aware), environment isolation, the
    identity model, the motion timing and the SwiftUI views.
  - **Rewrite:** the project structure, dependency injection, tests and a
    proper update path.
- **Runtime (TypeScript) changes:** small, tested, and already
  production-shaped: version define, assets override, Claude path, exit codes,
  the runtime lock and readiness record, port fail-closed, `auth --no-start`,
  scoped Git credentials, and pairing identity.
- **Distribution:** the shapes of the package, verify and promote scripts
  and the Worker are right. Builds should move to CI so provenance comes from
  CI rather than a laptop.

**Recommendation:** do not merge #1651. Keep it as the spike record, land the
work as the separate PRs in §8, then close #1651 with links.

## 3. Production architecture

- **App:** a SwiftUI menu-bar app (`apps/macos`, SwiftPM package + Xcode
  project) that owns exactly one runtime child process. Launch Cyrus at Login
  uses `SMAppService.mainApp`. There is no standalone launchd runtime.
- **Bundle per architecture:** a Bun-compiled `cyrus`, pinned cloudflared
  (verified against GitHub release digests), and a pinned Claude Code binary
  (npm integrity, version-matched to the SDK). This comes to about 210–230 MB
  as a DMG.
- **Data:** `~/Library/Application Support/Cyrus/environments/<env>/`, one home
  per Hosted environment, each with its own lock, log and pairing.
  - Staging builds use the separate bundle ID `com.atcyrus.device.staging`
    and their own folder ("Cyrus Staging").
  - Staging builds cannot select production.

## 4. User workflow (production target)

1. **Download:** the Hosted setup modal detects the architecture. The primary
   button goes to `downloads.atcyrus.com/mac/apple-silicon` or `/mac/intel`,
   with a discreet link to the other one. The CLI path stays, and the personal
   and team entry points stay separate.
2. **Install:** a notarized DMG; drag to Applications; first launch without
   Gatekeeper warnings.
3. **Link:** paste the key from the modal (no keys in URLs). `auth --no-start`,
   then the duplicate and port checks, then `start`. The window shows the
   identity: **Personal device / Account (email)** or **Team runner / Team**.
4. **Run:** the status shows starting → running only after real readiness,
   and the tunnel connects. Hosted shows Online.
5. **Agent work:** this needs a Claude login.
   - **Gap:** the app must detect missing Claude authentication and guide
     the user to `claude setup-token`, because interactive OAuth expires
     after about 5 days.
   - Codex, Cursor and Gemini are out of scope for v1 (they still need Node or
     wiring).
6. **Day to day:**
   - Close keeps Cyrus running; Quit stops everything.
   - Launch at Login is quiet when linked.
   - Revocation shows "no longer linked" with Link Again.

## 5. Distribution and updates

- **Release channels and tags:** the CLI owns the `v*` tags and the
  repository's "latest" release. Production Mac releases are `mac-v<semver>`
  and are never marked latest. Staging releases are `mac-v<semver>-staging.N`,
  marked as prereleases.
- **CI:** build both architectures on GitHub macOS runners (free for this
  public repository) with `package-release.sh`. Attach `manifest-<arch>.json`
  and add `actions/attest-build-provenance`.
  - Production signing and notarization use Developer ID secrets.
  - The production channel already refuses to run without them.
- **Promotion:** `promote.ts` verifies the release before it writes
  `channels.json`. It checks:
  - tag namespace and prerelease state
  - that the release is not "latest"
  - provenance commit == tag commit, and a clean tree for production
  - size and SHA-256
  - bundle, channel and version
  - that every Mach-O is the single expected architecture
  - for production: Developer ID, a stapled ticket and Gatekeeper acceptance

  Then the Worker is deployed.
- **Worker (`downloads.atcyrus.com`):**
  - `/mac/apple-silicon` and `/mac/intel` give a 302 with `no-store` and the
    SHA-256 in a header.
  - Staging has explicit versions only, under `/staging/mac/<version>/<arch>`.
  - `/mac/releases.json` serves the metadata.
  - Everything else is 404 "not available yet".
- **Updates (to build):** Sparkle 2 with EdDSA-signed appcasts per
  architecture, served from the same domain. The runtime, cloudflared and
  Claude update with the app. The Claude version must match the SDK.

## 6. Security and privacy

- **Pairing secrets** (`CYRUS_API_KEY`, tunnel token) live in a 600-mode
  `.env`. For production, move them to the Keychain, scoped per environment.
- **Auth key:** it travels in env, not argv, and is never stored. The
  identity in `pairing.json` holds no secrets; personal devices store their
  own email only.
- **Git credentials:** a scoped `__git-credential` helper; `~/.gitconfig` is
  never written. The `gh` resolver still needs its own entry point.
- **Hardened runtime:** only the three JIT entitlements Bun needs, on the
  runtime binary alone, not on the app.
- **Network:** listeners are loopback only. A port conflict fails closed
  before the tunnel.
- **Separate work (not in this plan):** workspace-enforced transcript and
  Sentry privacy, a Thoras requirement.

## 7. Dependencies outside this repository

| Owner | Item |
| --- | --- |
| Connor | Apple Developer Program enrollment; then a Developer ID Application certificate and a notarytool API key in CI secrets |
| Hosted (CYHOST-1574) | Add `owner.email` (personal) to identity v1. Copy the shared fixture byte-identical. Deploy to staging and prove `/api/devices/identity` returns a JSON 401, not HTML (today it is 200 HTML, so not deployed) |
| Hosted | Per-device ports. Every tunnel targets `localhost:3456` today, so only one Cyrus per Mac |
| Hosted | Same-team duplicate-connector check at pairing (Cloudflare connections API) |
| Hosted | Setup modal: architecture detection, download links, labels "Personal device" / "Team runner" |
| Cloudflare | **Required changes:** a Worker custom domain `downloads.atcyrus.com` (the zone is on Cloudflare; the record is created by the custom-domain binding). An API token with Workers Scripts:Edit, Workers Routes:Edit and DNS:Edit for `atcyrus.com`. The free plan is enough (100k requests a day) |
| GitHub | Permission to publish `mac-v*` releases on `cyrusagents/cyrus`, Actions secrets for signing and notarization, and macOS runner use (free for public repositories) |

## 8. Recommended PR sequence (separately reviewable)

1. **Runtime compile-safety** (cyrus): the version define, assets dir, Claude
   executable (runner + warm-up), and the failed-start exit code.
2. **Runtime lifecycle safety:**
   - the runtime lock and readiness record
   - port fail-closed (partial bind)
   - `auth --no-start` and `CYRUS_AUTH_KEY`
   - refusing `auth` under a live runtime
3. **Scoped Git credentials:** `__git-credential`, the TypeScript policy port
   with `.cjs` parity tests, and the macOS-only mode.
4. **Pairing identity:** `config.identity` v1 + `owner.email`,
   `__refresh-identity`, and the shared fixture. This waits until CYHOST-1574
   is final.
5. **`apps/macos`:** the restructured app with XCTest (supervisor,
   environment, identity, duplicate guard) and the current UI and motion.
6. **Distribution:** packaging, verify, promote, the Worker, and a CI release
   workflow (staging first).
7. **Updates:** Sparkle, after Developer ID is available.

Each PR carries its own tests and CHANGELOG entry. #1651 stays draft as the
reference until 1–6 land.

## 9. Known limitations today

- Only one Cyrus per Mac, because of Hosted's fixed port 3456.
- No Developer ID or notarization: Gatekeeper rejects the staging builds.
- Launch at Login at real sign-in, and menu-bar blocked detection, are
  unverified.
- Claude login isn't detected or guided.
- Codex, Cursor, Gemini, Plane and the `gh` resolver still need Node or
  wiring.
- Identity needs CYHOST-1574 aligned and deployed. Until then, "Not reported
  by Cyrus" appears.
- Same-team connectors on other Macs aren't detected (Hosted work).
