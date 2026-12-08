# Spike: Cyrus Devices as a macOS app (CYPACK-1682)

**Question:** can a minimal Swift app manage a Bun-compiled Cyrus runtime and
make personal-device setup substantially simpler?

**Answer:** yes, technically. A Swift app can supervise a Bun-compiled Cyrus
runtime, and `cyrus auth` linking, tunnels, config pushes, and Claude Code
sessions all work from it after **four small runtime changes**. However:

- Claude-only devices are close to Node-free.
- Codex, Cursor, Gemini, Plane and GitHub credential helpers are **not**
  Node-free yet.
- The background-ownership model (`SMAppService` launch agent versus a
  Swift-owned child) still has to be validated in a real GUI login session.

This folder is a disposable proof of concept. It is not a shippable app and
does not support any distribution claims.

## What was built

| Piece | File |
| --- | --- |
| Compile the CLI with `bun build --compile` and stage the runtime assets | `build-runtime.sh` |
| Assemble `Cyrus.app`: Swift host, runtime, `cloudflared`, optional bundled `claude`; ad-hoc signed | `build-app.sh` |
| Swift host (menu bar, child supervisor, link outcome, `SMAppService` agent mode, headless test mode) | `Sources/main.swift` |
| Device-linking window, Cyrus mark, motion, offscreen state renderer | `Sources/Interface.swift` |
| Launch-agent definition registered with `SMAppService.agent` | `com.atcyrus.device.runtime.plist` |

Runtime changes on this branch:

1. `apps/cli/src/app.ts`: the version can be injected at build time with
   `--define process.env.CYRUS_BUILD_VERSION`.
   - The compiled binary previously crashed at startup with
     `ENOENT /package.json`.
   - The version matters beyond `--version`: it is sent as device metadata and
     used for Hosted's minimum-version gating.
2. `packages/edge-worker/src/runtimeAssets.ts`: a new `CYRUS_RUNTIME_ASSETS_DIR`
   override for `prompts/`, `label-prompt-template.md` and
   `cyrus-skills-plugin/`. It is used by `PromptBuilder` (six sites) and
   `DefaultSkillsDeployer`.
3. `packages/claude-runner/src/ClaudeRunner.ts`: a new
   `CYRUS_CLAUDE_CODE_EXECUTABLE` fallback for `pathToClaudeCodeExecutable`.
   The same override is applied to the session warm-up `startup()` call in
   `EdgeWorker`, which calls the SDK directly.
4. `apps/cli/src/Application.ts` and `StartCommand.ts`: a failed
   `cyrus start` now exits with code 1.
   - Before this fix, `shutdown()` always called `process.exit(0)`, so the
     `exit(1)` after it never ran.
   - This was a pre-existing bug, not specific to Bun. Supervisors (launchd
     `KeepAlive.SuccessfulExit=false`, systemd, pm2) treated a failed start as
     a clean exit.

All three overrides change nothing when their variable is unset.

## Dependency matrix (Cyrus `main` @ 326c67be, verified)

| Dependency | How it is obtained today | How it is resolved | Inside a compiled binary | Auth | Updates |
| --- | --- | --- | --- | --- | --- |
| **Claude Code** | Native binary (~324 MB) in the optional dependency `@anthropic-ai/claude-agent-sdk-<plat>-<arch>`, pinned at 0.3.322 | `sdk.mjs`: `createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk-darwin-arm64/claude")` unless `pathToClaudeCodeExecutable` is set. Cyrus never set it. | **Broken; observed:** `Native CLI binary for darwin-arm64 not found`. Fixed with `CYRUS_CLAUDE_CODE_EXECUTABLE`. The SDK also ships `extractFromBunfs`, which would allow embedding the binary. | Reuses the user's Claude Code login (keychain/`~/.claude`), or `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` | SDK bump; the binary version is tied to the SDK |
| **cloudflared** | The `cloudflared` npm postinstall downloads the **latest** release (unpinned). If the file is missing at runtime, Cyrus downloads it again. | `process.env.CLOUDFLARED_BIN`, else `<module>/../bin/cloudflared`, else `install()` | **Broken by default** (the path is inside `/$bunfs`). Works with `CLOUDFLARED_BIN` and no code change; observed. | `CLOUDFLARE_TOKEN` from `cyrus auth` | Unpinned "latest". It should be pinned and bundled. |
| **Codex** | Native binary (~284 MB) in `@openai/codex-darwin-arm64`, resolved through `@openai/codex` | `codex-runner/src/backend/codexBinary.ts:39-60`: `require.resolve` of the package, then **`spawn(process.execPath, [bin/codex.js, …])`** | **Broken (static analysis; not run).** In a compiled binary `process.execPath` is Cyrus itself. A `codexPath` override exists but nothing sets it. `codex login status` uses `codex` on PATH. | `~/.codex` (`codex login`) or `OPENAI_API_KEY` | `^0.170.0` |
| **Cursor** | In-process `@cursor/sdk`. Native helpers (`cursorsandbox`, `rg`, tree-sitter `.node`) come from `@cursor/sdk-darwin-arm64`. | The SDK walks up from `argv[1]` and `execPath` looking for `node_modules/@cursor/sdk-<plat>`. `CursorRunner.ts:942` finds `permission-check.mjs` through `import.meta.url`. | **Partly broken (static).** The permission hook is a `#!/usr/bin/env node` script, so it **needs Node on PATH**. `.node` addons are unverified. | `CURSOR_API_KEY` | `^1.1.0` |
| **Gemini** | Expected on PATH (global `@google/gemini-cli`, which is itself Node) | `spawn(geminiPath \|\| "gemini")` | **Needs Node.** `systemPromptManager.ts:38` also reads `prompts/system.md` relative to its module, so that read is broken. (Deprecation is a separate decision.) | `GEMINI_API_KEY` | User-managed |
| **OpenCode** | Expected on PATH | `spawn(openCodePath \|\| "opencode")` | Works if installed (not run). PATH must be augmented for GUI and launchd launches. | OpenCode's own XDG auth | User-managed |
| GitHub helpers | `config-updater/scripts/*.cjs`, copied to `~/.cyrus/scripts` | Located through `import.meta.url`. The git credential helper is `!node "<script>"`. | **Broken and needs Node** (static) | Hosted pushes tokens | n/a |
| Plane MCP | `stdio.js` | `command: process.execPath` | **Broken (static)**: it would re-run Cyrus | n/a | n/a |
| git / gh | Expected on PATH | `execSync("git …")` | Works once PATH is augmented. A Finder/launchd PATH of `/usr/bin:/bin` only has Apple's git shim. | gh login | User-managed |

**Pattern:** any code that does `process.execPath + some.js`,
`require.resolve(pkg)` at runtime, or reads module-relative files breaks under
`bun --compile`. Today Node is still required for Cursor, Gemini, GitHub
helpers and Plane.

## Evidence

All runs used arm64 macOS 26.7, Bun 1.4.2 and Swift 6.4, as user `agentops`
**without a GUI session**. Hosted-team environment variables were stripped so
that nothing mirrored to production.

| Flow | Result |
| --- | --- |
| Compile CLI | ✅ 98 MB binary, ~0.3 s. Unpatched, it crashed at startup reading `/package.json`. |
| Assemble app | ✅ 443 MB with Claude bundled (Claude 324 MB + Cyrus 98 MB + cloudflared ~40 MB) |
| Claude session, no overrides | ❌ Observed: `ENOENT /$bunfs/prompts/…`, skills missing, `Native CLI binary for darwin-arm64 not found` |
| Claude session, with overrides | ✅ The compiled F1 server (same `EdgeWorker`/`ClaudeRunner` code) ran a session. Claude committed `multiply()` to the DEF-1 worktree (`e241a55`) and Cyrus posted a `response` activity. No `ENOENT`; 5 default skills deployed. |
| Bundled `claude` auth | ✅ The ad-hoc re-signed copy answered `bundled-claude-ok` from `env -i PATH=/usr/bin:/bin`, using the existing user login. It warned that the OAuth sign-in expires in about 5 days and recommended `claude setup-token` for unattended use. |
| Device linking | ⚠️ App → compiled `cyrus auth` → **local stub** of Hosted `GET /api/config` (same response contract). The stub received correct device metadata (`version: 0.2.86`, host and CPU details). `.env` was written with mode 600 and the runtime started. **Not run against real Hosted:** the tunnel token is per team, so a second connector would split a live team's webhook traffic. |
| cloudflared, from Cyrus | ⚠️ The compiled runtime spawned the bundled cloudflared through `CLOUDFLARED_BIN`. cloudflared rejected the stub token (exit 255) as expected. A **named-tunnel connection was not demonstrated**. |
| Real request over a tunnel | ✅ A Cloudflare Quick Tunnel (bundled cloudflared, run by hand) pointed at the app-supervised runtime. Through the public URL: `/robots.txt` returned 200; an unauthenticated `POST /api/update/cyrus-config` returned 401; the Hosted-style bearer push returned 200 and wrote `config.json`. |
| Crash → restart | ✅ After SIGKILL of the runtime, the supervisor restarted it after a 2 s backoff, and it served through the tunnel again. A startup failure looped at 2/4/8/16/30 s, then stopped in a visible `failed` state. |
| Quit / clean stop | ✅ SIGTERM to the host stopped the runtime in under 1 s, with no runtime or cloudflared left over. **Bug found and fixed:** a respawned child inherited the host's `SIG_IGN` for SIGTERM and needed SIGKILL. The fix was `POSIX_SPAWN_SETSIGDEF`. |
| launchd entry point (`--runtime-agent`) | ✅ `execve` keeps the same PID, which becomes the runtime with the injected environment. It exits about 2 s after SIGTERM. |
| `SMAppService.agent` | ❌ **Not demonstrated.** `register()` returned error 125 ("Domain does not support specified action") because there is no `gui/502` domain. The status still read `enabled` (recorded in Background Task Management) but nothing loaded. `launchctl bootstrap user/502` returned EIO. The registration was removed afterwards. |
| Menu-bar UI, linking window, login, logout | ❌ **Not shown live.** There is no Aqua session for this user, no computer-use tool, and `screencapture` fails with "could not create image from display". Launching the GUI app was blocked by the session's permission policy, because it could appear on another user's console desktop. Only offscreen renders of the real views exist (see below). |
| Link outcome (supervisor) | ✅ Against the stub: a bad key gives `failed("…401 Unauthorized… Invalid auth key")`, mapped to the UI error, with no restart loop. A good key gives `linked`, and the runtime continues as `start`. **Race found and fixed:** the runtime can write credentials and exit before the 250 ms poll runs, and this was reported as a failure. |
| Hardened runtime | ✅/⚠️ Signed with `--options runtime` and no entitlements, the runtime **crashes at startup** (Bun panic). With `allow-jit` + `allow-unsigned-executable-memory` (+ `disable-library-validation`) it runs. Notarization was not attempted (no Developer ID). |
| Gatekeeper | `spctl`: the ad-hoc app is rejected, as expected |
| Intel | ✅ `--target=bun-darwin-x64` cross-compiles from arm64 and runs under Rosetta. The lockfile has `claude-agent-sdk-darwin-x64`, which is not installed here. |

## Device-linking window (design direction from Connor)

Flow:
1. Opening the app shows a brief Cyrus-mark reveal.
2. Then the linking form appears: "Link this Mac", with one line of context
   saying where the key comes from (Cyrus → Devices) and what it does.
3. During linking, the field is disabled and the button reads "Linking…" with
   a spinner.
4. On success: "This Mac is linked", plus a note that the window can be closed
   and status lives in the menu bar.
5. Closing the window leaves Cyrus running. "Quit Cyrus" in the menu stops it.
   Reopening the app shows "Cyrus is running".

The menu-bar icon is the Cyrus mark (from `cyrus-hosted`
`packages/design-system/src/assets/cyrus-mark.svg`) drawn as a template image,
so macOS tints it for light, dark and highlighted menu bars.

Motion, following Emil Kowalski's skills (`animate`, `apple-design`;
emilkowalski/skills @ f2a50de):

| Decision | Choice and reason |
| --- | --- |
| Gate | Occasional (first open or re-link), so a brief brand moment is allowed. It never blocks input: a click or any key skips it. |
| Splash | Opacity + scale 0.96→1 in, back toward 0.96 out, on `cubic-bezier(0.23, 1, 0.32, 1)`. The form crossfades in (opacity + 6 pt rise) overlapping the logo's exit, so the window is never empty. Total 1.3 s. |
| Timing, judged visually | Frames were rendered from the same timing function the live view uses. The first cut held the static mark for about 0.7 s, which read as waiting, so the hold end was trimmed from 0.95 s to 0.80 s. **This was judged from sampled frames, not live playback.** |
| State changes | 200 ms strong ease-out crossfades. Success badge: critically damped spring (response 0.35, no bounce), scale 0.9→1. Button press: scale 0.97 at 100 ms ease-out. |
| Layout | The error row's height is reserved, so showing an error never shifts the form (this was found in render review). |
| Reduced motion | `accessibilityDisplayShouldReduceMotion` switches to opacity-only crossfades (no scale or offset) and a shorter 0.75 s timeline. |

**Evidence limits.** Images in the PR come from
`CyrusDevice --render-states <dir>`. It hosts the real SwiftUI views in an
offscreen `NSWindow` that is never shown, and draws them with `cacheDisplay`.
They are **renders of the actual view code, not screenshots of a running
app**:
- The window is never key, so system controls draw in their inactive style.
- The indeterminate spinner is a single frame.
- The menu-bar image is the template icon tinted by hand onto light and dark
  strips; the system's tinting was not observed.
- The menu itself, window chrome, focus ring, live animation playback,
  keyboard skip, and close-and-keep-running were **not visually verified**.

## Swift-owned child versus per-user launch agent

| | Swift-owned child (demonstrated) | `SMAppService.agent` launch agent (built, not runnable here) |
| --- | --- | --- |
| Quit | Quitting the app stops Cyrus. This is simple, but the device goes offline with the app. | The runtime keeps running without the app. The app becomes a status/controls UI, and "Quit" needs to mean "stop" explicitly. |
| Restart / failure | Our own backoff and give-up state, observed. We must reset signal dispositions and own the process group. | launchd `KeepAlive` plus `ThrottleInterval`. Requires correct exit codes (fixed here). There is no give-up state, so it will retry forever. |
| Login | Needs `SMAppService.mainApp` (login item) to relaunch the UI | `RunAtLoad`. Starts without the UI. |
| Logout | The app and its child are torn down by the session | launchd tears down `gui/<uid>` agents (expected; unverified) |
| Permissions | One approval for the login item | macOS shows a "background item added" notice. The user can disable it in System Settings → Login Items, and `requiresApproval` must be handled. |
| Status visibility | Direct (we own the PID) | The app has to query something: `SMAppService.status` plus Cyrus `GET /status` or log tailing. Two processes can drift apart. |
| Double-run risk | Low | The app must not also start a child while the agent is enabled (handled in `main.swift`). |

**Recommendation:** ship v1 as a **Swift-owned child plus a `mainApp` login
item**. Its lifecycle is the one we proved, it is easiest to reason about, and
the menu bar honestly shows "Cyrus is running only while this app runs".
Offer the launch agent as a later "run in background even when the app is
quit" option, once it has been validated in a real GUI session.

## Distribution implications

- **Signing and notarization:** Developer ID, hardened runtime, and JIT
  entitlements on the Bun binary are required. Every nested executable must be
  signed inside-out: Cyrus, cloudflared, claude, and later codex, rg and
  `cursorsandbox`. Notarizing a third-party `claude` binary we re-sign is fine
  technically, but needs a licence/redistribution check.
- **Size:** about 440 MB arm64-only with Claude; with Codex it would be about
  730 MB. Not bundling agents and instead downloading pinned, checksummed
  binaries on first run (into `~/Library/Application Support`) keeps the app
  around 140 MB. It also lets the Claude binary update without an app release.
- **Architectures:** separate arm64 and x64 builds, or `lipo` the Cyrus and
  Swift binaries into a universal binary. Agent binaries are per-arch either
  way.
- **Updates:** today `npm i -g cyrus-ai` is the update path. The app would need
  Sparkle (or similar) for the app and runtime, and a separate pinned-agent
  updater if agents are downloaded. The Claude binary must stay version-matched
  to the SDK (0.3.322 ↔ 2.1.322).
- **`.pkg` versus `.app`:** a drag-install `.app` plus `SMAppService` needs no
  admin rights. A `.pkg` only adds value for MDM-managed fleets.

## Proposed next tickets (in order)

1. **Make the runtime compile-safe.**
   - Replace module-relative asset reads with one asset-root resolver.
     Alternatively, embed assets with Bun `with { type: "file" }` imports and
     drop the env var.
   - Remove `process.execPath + .js` spawns (Codex, Plane).
   - Wire `codexPath` / `geminiPath` / `openCodePath` from config or env.
   - Move the Claude executable override into config rather than env.
   - Add a CI job that runs `bun build --compile` and a smoke test.
2. **Remove the Node requirement from helpers.** Port the GitHub credential and
   `gh` helpers and the Cursor permission hook so they run through the Cyrus
   binary (for example `cyrus __git-credential`) instead of `node script.cjs`.
3. **Pin and bundle cloudflared.** Bundle it (or download it with a checksum)
   instead of npm-postinstall "latest", for both npm and app installs.
4. **macOS host v1.**
   - Swift-owned child plus login item, a link-device field (or a
     `cyrus://link?key=` deep link from Hosted `/devices`), status from
     `GET /status`, and log access.
   - Ensure PATH covers Homebrew and `~/.local/bin`.
   - Detect Claude login status and guide the user to `claude setup-token`.
5. **Signing pipeline.** Developer ID, hardened runtime with JIT entitlements,
   notarization and stapling, arm64 and x64 builds, and Sparkle updates.
6. **Launch-agent mode**, validated in a real GUI session: approval flow,
   logout and reboot, and status reconciliation.
7. **Hosted (decide later):** a download link, a deep-link pairing UX, and
   device-type metadata (`CYRUS_DEVICE_HOST=macos-app` is already set by the
   host).

## Reproduce

```bash
pnpm install && pnpm build
spikes/macos-app/build-app.sh --bundle-claude        # -> spikes/macos-app/build/Cyrus.app
# Headless supervisor against an isolated home (never touches ~/.cyrus):
CYRUS_DEVICE_HOME=/tmp/cyrus-device-home CYRUS_DEVICE_LOG_DIR=/tmp/cyrus-device-logs \
  CYRUS_APP_URL=<hosted-or-stub-url> \
  spikes/macos-app/build/Cyrus.app/Contents/MacOS/CyrusDevice --headless --link <auth-key>
# Menu-bar app (needs a GUI session):
open spikes/macos-app/build/Cyrus.app
# Offscreen renders of every window state and splash frames (no GUI needed):
spikes/macos-app/build/Cyrus.app/Contents/MacOS/CyrusDevice --render-states /tmp/cyrus-renders
```
