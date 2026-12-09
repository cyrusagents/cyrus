# Spike: Cyrus Devices as a macOS app (CYPACK-1682)

**Question:** can a minimal Swift app manage a Bun-compiled Cyrus runtime and
make personal-device setup substantially simpler?

**Answer:** yes, technically. A Swift app can supervise a Bun-compiled Cyrus
runtime, and `cyrus auth` linking, tunnels, config pushes, and Claude Code
sessions all work from it after **four small runtime changes**. However:

- Claude-only devices are close to Node-free. Git authentication is now
  Node-free too (the binary's own `__git-credential`), scoped to Git that
  Cyrus launches.
- Codex, Cursor, Gemini, Plane and the `gh` resolver are **not** Node-free yet.
- Lifecycle is decided: the menu-bar app owns one runtime, and Launch Cyrus at
  Login uses `SMAppService.mainApp`. Its actual sign-in behavior still needs
  a real GUI login session to verify.

This folder is a disposable proof of concept. It is not a shippable app and
does not support any distribution claims.

## What was built

| Piece | File |
| --- | --- |
| Compile the CLI with `bun build --compile` and stage the runtime assets | `build-runtime.sh` |
| Assemble `Cyrus.app`: Swift host, runtime, `cloudflared`, optional bundled `claude`; ad-hoc signed | `build-app.sh` |
| Swift host (menu bar, supervisor with truthful states, duplicate guard, Launch at Login, legacy-agent migration, headless test mode) | `Sources/main.swift` |
| Device-linking window, runtime status, Cyrus mark, motion, offscreen state renderer | `Sources/Interface.swift` |
| **Inert** legacy launch-agent definition, kept only so old registrations can be removed | `com.atcyrus.device.runtime.plist` |
| Isolated acceptance scripts (lifecycle, Git credentials) | `tests/` |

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

5. `apps/cli/src/services/RuntimeState.ts`: **one runtime per Cyrus home, plus
   a readiness record** in `<home>/runtime.json`.
   - `start` takes the record atomically (`O_EXCL`), and stale records from
     crashed runtimes are replaced.
   - A second runtime on the same home exits with code **75** and never
     reaches the tunnel.
   - `phase` becomes `ready` only after startup completes: the server is
     listening and, when configured, the tunnel is connected.
   - `shutdown()` removes the record.
6. `AuthCommand` / `app.ts`:
   - `cyrus auth --no-start` saves the pairing and exits.
   - The key can come from `CYRUS_AUTH_KEY` instead of argv, which every user
     on the Mac can read with `ps`.
   - `auth` refuses (code 75) while another runtime owns the home, before
     touching `.env`.
7. `SharedApplicationServer.start()`: **port conflicts fail closed before the
   tunnel.**
   - `localhost` resolves to both `127.0.0.1` and `::1`. Fastify tolerated
     failing to bind one of them, so with another process holding
     `127.0.0.1:PORT` Cyrus bound only `::1`, logged "listening", and **started
     the tunnel**. Observed: a fake cloudflared was invoked, and the process
     kept running with `runtime.json` left behind.
   - Startup now verifies every resolved address is bound, or closes and throws
     `PortInUseError`.
   - `cyrus start` exits **73** with "Port N is already in use on <address>…".
     After the fix, IPv4-only, IPv6-only and both-held cases all exit 73, with
     0 cloudflared invocations and no leftovers.
8. `packages/config-updater/src/managedGitHubAuth.ts` plus
   `apps/cli/src/commands/GitCredentialHelper.ts`: a private
   `cyrus __git-credential` subcommand and the scoped helper mode (see
   *Git credentials* below).

The environment overrides change nothing when unset. The runtime lock (5)
applies to every `cyrus start`: two runtimes on one home were never safe.

## Dependency matrix (Cyrus `main` @ 326c67be, verified)

| Dependency | How it is obtained today | How it is resolved | Inside a compiled binary | Auth | Updates |
| --- | --- | --- | --- | --- | --- |
| **Claude Code** | Native binary (~324 MB) in the optional dependency `@anthropic-ai/claude-agent-sdk-<plat>-<arch>`, pinned at 0.3.322 | `sdk.mjs`: `createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk-darwin-arm64/claude")` unless `pathToClaudeCodeExecutable` is set. Cyrus never set it. | **Broken; observed:** `Native CLI binary for darwin-arm64 not found`. Fixed with `CYRUS_CLAUDE_CODE_EXECUTABLE`. The SDK also ships `extractFromBunfs`, which would allow embedding the binary. | Reuses the user's Claude Code login (keychain/`~/.claude`), or `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` | SDK bump; the binary version is tied to the SDK |
| **cloudflared** | The `cloudflared` npm postinstall downloads the **latest** release (unpinned). If the file is missing at runtime, Cyrus downloads it again. | `process.env.CLOUDFLARED_BIN`, else `<module>/../bin/cloudflared`, else `install()` | **Broken by default** (the path is inside `/$bunfs`). Works with `CLOUDFLARED_BIN` and no code change; observed. | `CLOUDFLARE_TOKEN` from `cyrus auth` | Unpinned "latest". It should be pinned and bundled. |
| **Codex** | Native binary (~284 MB) in `@openai/codex-darwin-arm64`, resolved through `@openai/codex` | `codex-runner/src/backend/codexBinary.ts:39-60`: `require.resolve` of the package, then **`spawn(process.execPath, [bin/codex.js, …])`** | **Broken (static analysis; not run).** In a compiled binary `process.execPath` is Cyrus itself. A `codexPath` override exists but nothing sets it. `codex login status` uses `codex` on PATH. | `~/.codex` (`codex login`) or `OPENAI_API_KEY` | `^0.170.0` |
| **Cursor** | In-process `@cursor/sdk`. Native helpers (`cursorsandbox`, `rg`, tree-sitter `.node`) come from `@cursor/sdk-darwin-arm64`. | The SDK walks up from `argv[1]` and `execPath` looking for `node_modules/@cursor/sdk-<plat>`. `CursorRunner.ts:942` finds `permission-check.mjs` through `import.meta.url`. | **Partly broken (static).** The permission hook is a `#!/usr/bin/env node` script, so it **needs Node on PATH**. `.node` addons are unverified. | `CURSOR_API_KEY` | `^1.1.0` |
| **Gemini** | Expected on PATH (global `@google/gemini-cli`, which is itself Node) | `spawn(geminiPath \|\| "gemini")` | **Needs Node.** `systemPromptManager.ts:38` also reads `prompts/system.md` relative to its module, so that read is broken. (Deprecation is a separate decision.) | `GEMINI_API_KEY` | User-managed |
| **OpenCode** | Expected on PATH | `spawn(openCodePath \|\| "opencode")` | Works if installed (not run). PATH must be augmented for GUI and launchd launches. | OpenCode's own XDG auth | User-managed |
| GitHub helpers | `config-updater/scripts/*.cjs`, copied to `~/.cyrus/scripts`; **global** `git config` rewrite | Located through `import.meta.url`. The git credential helper is `!node "<script>"`. | **Git: fixed in `scoped` mode** (`cyrus __git-credential`, no Node, observed). **`gh` resolver: still Node** and skipped in scoped mode. | Hosted pushes tokens | n/a |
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
| Standalone launch agent (superseded) | Removed by the lifecycle decision. `--runtime-agent` and `--legacy-runtime-agent` now exit 0 without starting anything (observed). |
| Menu-bar UI, linking window, login, logout | ❌ **Not shown live.** There is no Aqua session for this user, no computer-use tool, and `screencapture` fails with "could not create image from display". Launching the GUI app was blocked by the session's permission policy, because it could appear on another user's console desktop. Only offscreen renders of the real views exist (see below). |
| Link outcome (supervisor) | ✅ Simulated, against the stub. A bad key: `failed`, no runtime spawned. A good key: `auth --no-start` exits 0 (`linked`), then the duplicate check runs, then `start`. The key was absent from every process argv during linking. |
| Truthful status | ✅ Simulated pairing, no tunnel: `starting` → `ready` only once `runtime.json` says `ready`, and `/status` answered 200. Linked with a rejected tunnel token: `starting` → `restarting(reason: "Cloudflare tunnel failed to start…")`, repeated, and **never `ready`**. The earlier build said "running" on spawn. **Bug found and fixed:** the readiness poll used a run-loop `Timer`, which never fires in the headless host. |
| Duplicates | ✅ A second host on the same home is `blocked` with no spawn. A direct `cyrus start` on that home exits 75 while the first keeps serving. An app home sharing a tunnel token with a running npm-style runtime (synthetic token) is blocked; a different token passes. |
| Port in use | ✅ Through the app (only `127.0.0.1:3646` held): `starting` → exit 73 → `blocked("Port 3646 is in use by Python (pid …). Quit it, then choose Retry.")`. No tunnel start, no retry loop, nothing left behind, and the process holding the port untouched. |
| Hosted environments | ✅ Isolated (`tests/environment-acceptance.sh`). Each switch stops the previous runtime (its port freed, `runtime.json` removed) before the next starts, with exactly one runtime at any time. An unlinked environment starts nothing. The selection survives relaunch. Each runtime received its own `CYRUS_APP_URL` (read from `ps -E`). A pairing made with another Hosted is refused. **Real staging** answered a synthetic key with `401` and no pairing was saved. Production was never selected and no production home was created. |
| Quit | ✅ Headless host SIGTERM (the same `stop()` that Quit calls): the runtime stopped and `runtime.json` was removed. |
| Launch at Login readback | ✅ `SMAppService.mainApp` in this non-GUI session: `notRegistered` → `register()` → `enabled` → `unregister()` → `notRegistered`. This is the registration record only; **an actual launch at sign-in was not observed.** |
| Legacy-agent upgrade | ✅ Built the old prototype (`0b0acc78`) into a temp bundle with **no runtime inside**, and registered its runtime agent (`enabled`). Replaced it in place with this build, as an upgrade would. The migration read `enabled` → `unregistered (now notRegistered)`, and a second run was a no-op. |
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

## Lifecycle (decided by Connor)

The menu-bar app owns **one** runtime, whether it was started by hand or at
sign-in. There is no standalone launchd runtime.

| Event | Behavior | Verified? |
| --- | --- | --- |
| Open the app | Splash, then the link form (not linked) or linked status. Starts the runtime if linked. | Window states: renders, plus the reviewer's live screenshots |
| Sign-in with Launch at Login on, linked | Starts the runtime **without opening the window**. Detected via `keyAELaunchedAsLogInItem` on the open event. | ❌ No GUI login session here. The detection path is unverified for `SMAppService.mainApp` launches; if it misses, the cost is a visible window at sign-in. |
| Close window | Hides the window; app and runtime keep running. | Reviewer, live (same runtime PID kept serving) |
| Quit Cyrus | `applicationWillTerminate` → `stop()`: SIGTERM to the runtime's process group, then SIGKILL after 10 s. Removes `runtime.json`. | Reviewer, live (app-owned mode); the headless equivalent was re-checked here |
| Turn off Launch at Login | `SMAppService.mainApp.unregister()`. Prevents future automatic launches; the current app and runtime keep running. | Registration readback only |
| Registration needs approval | The menu and window show "approve in System Settings", and System Settings › Login Items opens. | ❌ Not observed |
| Launch again while running | The second instance asks the first to show its window (distributed notification) and exits before touching the runtime. | ❌ Not run in a GUI session |
| Upgrade from the prototype | The legacy `SMAppService.agent` registration is removed on every launch. If launchd still runs the inert plist, the binary exits 0 without a runtime. | ✅ (see Evidence) |
| Sign-out | The session ends the app, and the app stops its child process group. | ❌ Requires sign-out/sign-in on an isolated account (see below) |

**Not verifiable from this environment:** actual sign-out and sign-in, the
approval prompt, and second-instance hand-off. This session runs as a
non-GUI user (`launchctl managername` = `Background`). It cannot create a
macOS test account (that needs admin) and must not sign the console user out.
These need a person, or an agent with GUI control, on a spare Mac account.
The script is in *Manual checks* below.

## Duplicate runtimes and connectors

| Layer | Prevents | How |
| --- | --- | --- |
| Runtime lock (`runtime.json`) | Two runtimes on one Cyrus home (app + CLI, two apps, or app + test build) | `cyrus start` exits 75 before any tunnel connects. `cyrus auth` refuses before rewriting `.env`. |
| App home | The app silently adopting a CLI pairing | The default home is `~/Library/Application Support/Cyrus`, not `~/.cyrus`. |
| Link-then-check | A tunnel connecting before the check | `auth --no-start`, then the duplicate guard, then `start`. |
| Duplicate guard (app) | Older CLIs that don't hold the lock, and a different home with the **same tunnel token** | Scans this user's processes (`KERN_PROCARGS2`) for Cyrus runtimes. Same home or same `CLOUDFLARE_TOKEN` → `blocked`, shown in the menu and window. |
| One app instance | Double-launch | A second instance hands off to the first and exits. |
| **Hosted (not built; recommended)** | Same-team connectors on **other Macs or other users** | The shared team machine uses one tunnel token, so any number of devices can connect to it; a runtime can't see other connectors. Hosted already calls Cloudflare's tunnel connections API (`lib/cloudflare/tunnel-health-check.ts`). During `/api/config` pairing and on the Devices page, it should compare connector `client_id`/`origin_ip` and refuse or ask "Replace the connected machine?" It could also disconnect the old connector (`DELETE …/connections`, already used by `revokeDeviceTunnel`). Personal devices already get per-device tunnels. |

For routine testing: give every build its own `CYRUS_DEVICE_HOME`, never link
a test build to a real team, and run `CyrusDevice --duplicate-check` before
starting. It prints `no conflict` or names the conflicting runtime.

## Menu-bar visibility

The reviewer saw one test bundle identity's menu-bar item kept off-screen.
macOS had put it on Control Center's blocked list, and a fresh identity showed
the icon. The cause is not known. This build adds a fallback rather than a
fix:
- About 3 s after launch, the app checks whether its status item is visible
  (`isVisible`, on-screen frame, `occlusionState`). If it isn't, the app opens
  its window with a **"macOS is hiding the menu bar icon"** banner and an
  **Open Menu Bar Settings** button.
- The linked window carries the controls by itself: live status, Retry, Log,
  Launch at Login and Quit Cyrus.
- Opening the app again (Finder, Spotlight, Dock) always brings back the
  window.

**Not verified:** first run and relaunch of the normal installed identity
(`com.atcyrus.device` from `/Applications`), and whether the visibility probe
detects Control Center's blocked state. Both need a GUI session. If the probe
misses that state, relaunching still reaches the window.

## Git credentials (recommendation adopted)

Decision: **adopted for the macOS bundle**, as an opt-in mode the app sets
(`CYRUS_GIT_CREDENTIAL_HELPER=scoped`). Droplets keep today's behavior until
that is decided separately.

- **Why:** today's helper rewrites the user's **global** git config
  (`credential.https://github.com.helper` reset to `!node <script>`). On a
  personal Mac that silently replaces the user's own GitHub credentials for
  every Git command, and it needs Node.
- **Scoped mode:** the runtime adds `GIT_CONFIG_COUNT/KEY_n/VALUE_n` to its own
  environment.
  - Entries: `useHttpPath=true`, a helper reset, and
    `!'<cyrus>' '__git-credential' '--cyrus-home' '<home>'`.
  - Every Git process Cyrus starts inherits it, including agent sessions
    (`buildBaseSessionEnv` overlays `process.env`).
  - `~/.gitconfig` is never written, and existing `GIT_CONFIG_*` entries are
    preserved.
- **Dispatch:** `__git-credential` runs before env preload, Sentry and
  commander, and only reads and writes the credential protocol. Writes are
  synchronous, because async pipe writes on macOS can be cut off by `exit`.
- **Policy:** a TypeScript port of `managed-github-auth.cjs`. A 9-case test
  runs the real `.cjs` helper side by side and requires byte-identical output.
  - Per-org match.
  - A managed miss returns `quit=true`, so Git does not fall back to keyrings.
  - Never-enrolled homes print nothing.
- **Personal identity is explicit:** in scoped mode the helper is applied at
  startup even before tokens arrive, so Cyrus-launched Git never borrows the
  user's identity. `CYRUS_GIT_CREDENTIAL_HELPER=personal` is the explicit
  opt-in.
- **`gh`:** not yet. The `.cjs` resolver is skipped in scoped mode, so token
  pushes don't report a false failure. A separate `cyrus __gh` entry point
  sharing `resolveManagedToken` is a follow-up.
- **Acceptance** (`tests/git-credential-acceptance.sh`, observed): real
  `git credential fill` against the compiled binary, with no Node on `PATH`, a
  fake `HOME` with a "personal" helper, and synthetic tokens.

  | Case | Result |
  | --- | --- |
  | Matching org | `password=ghs_synthetic_acme` |
  | Missing org | `told us to quit` (exit 128) |
  | Never-enrolled home | no credentials (exit 128) |
  | Control run without scoping | the personal helper answers |
  | `~/.gitconfig` | unchanged |

  **Not exercised:** a live agent session pushing to GitHub through the
  scoped helper. Unit tests cover the env application.

## Hosted environment (developer/QA selector)

The Advanced ▸ Hosted Environment menu offers:
- **Production** (`https://app.atcyrus.com`, the default)
- **Staging** (`https://staging.app.atcyrus.com`)
- **Custom URL…** for deploy previews

How the selection behaves:
- **Persistence:** it is stored in `<base>/hosted-environment.json`, so Finder
  launches and Launch at Login launches read the same value.
- **One URL everywhere:** the app always passes the selected `CYRUS_APP_URL` to
  `cyrus auth` and to the runtime. Every Hosted call in the runtime uses
  it: pairing, heartbeat and session mirroring.
- **Visible:** a non-production selection shows in the window as an orange
  badge (e.g. "Staging · staging.app.atcyrus.com"), and in the menu status
  line.
- **Isolation:**
  - Each environment has its own home (`<base>/environments/<id>`), log and
    runtime lock.
  - The runtime's `.env` overrides process env, so a home always talks to the
    Hosted it was linked with. Separate homes mean a preview can never reuse
    production's API key, tunnel token or GitHub tokens.
  - Each environment must be linked separately.
  - The app refuses to start a home whose stored `CYRUS_APP_URL` differs from
    the selection.
- **Switching:** the app stops the current runtime and its process group
  (tunnel included), persists the new selection, then starts the target's
  pairing or shows its link form.
- **Custom URLs:**
  - Must be `https` (or `http` on loopback). The path and query are stripped.
  - Production and staging hosts must use their own options.
  - Immutable Vercel deployment URLs (`<project>-<hash>-<scope>.vercel.app`)
    get a warning pointing to the stable alias
    (`https://cyrus-preview-<branch>.vercel.app`).
  - Each origin gets its own home.
- **Not isolated:** the user's Claude Code login, which is their own account,
  not Cyrus device identity.

## Linked identity: kind, team, owner (Connor's direction)

Hosted already has separate entry points for a **Personal device** and the
team's **Shared machine** (Hosted's own labels), so the app adds no choice of
its own. After linking, the window shows one fact per line (Type, Team,
Owner, Device), and the menu shows separate disabled lines ("Personal
device", "Team: …", "Owner: …", "Environment: Staging", host). There are no
dot-separated labels; the environment badge is two lines too.

**Source of truth:** only the pairing response. `cyrus auth` validates it and
stores it in `<home>/pairing.json` (mode 600, no secrets). Nothing is inferred
from the URL, the key format or where it was copied. A field Hosted didn't
report shows as "Not reported by Cyrus".

**Gap in today's contract** (Hosted `main` @ `acccf9c57`, read in
`app/api/config/route.ts` and `lib/devices/pairing.ts`):

| Path | Returns today | Missing |
| --- | --- | --- |
| Device code (`exchangeDeviceCode` → `claim_device`; either kind) | `teamId, deviceId, apiKey, cloudflareToken, serverPort` | kind, device name, owner, team name |
| Legacy team auth key | `teamId, cloudflareToken, apiKey` | kind (always shared), team name |

The data exists, securely sourced. `devices.kind` is `'shared' | 'personal'`,
and a check constraint ties `owner_user_id` to personal devices.
`devices.name`, `users.full_name` and `teams.name` hold the rest.

**Smallest compatible change (proposed; not implemented, since Hosted is
read-only for this spike):** add optional fields to the success `config`.
Older CLIs ignore unknown keys, and nothing becomes required.

```ts
// lib/devices/pairing.ts, exchangeDeviceCode: select kind/name/owner too
db.from("devices").select("team_id, kind, name, owner_user_id").eq("id", deviceId)…
// plus: teams.name for team_id, users.full_name for owner_user_id (personal only)
return {
  teamId, deviceId, apiKey, cloudflareToken, serverPort: 3456,
  device: { kind: device.kind, name: device.name,
            ownerName: device.kind === "personal" ? owner?.full_name ?? null : null },
  team: { name: team?.name ?? null },
};
// app/api/config/route.ts, legacy team path (already selects team.name):
config: { teamId, cloudflareToken, apiKey,
          device: { kind: "shared", name: sharedDevice?.name ?? "Shared machine" },
          team: { name: team.name } }
```

The CLI and app already consume this. Verified in isolation through the real
link path against a loopback stub (`tests/environment-acceptance.sh` §9):

| Stub response | Result |
| --- | --- |
| Today's shape | `kind=not-reported` |
| Proposed fields | `kind=personal team=Fixture Team owner=Fixture Owner device=Fixture Mac` |

**Showing the kind *before* linking** would need a non-claiming lookup, for
example `GET /api/config/describe` returning `{ kind, teamName }` for a valid
key. That is a separate, optional change. The app shows the kind immediately
after linking, so I don't recommend it unless a pre-confirmation step is
wanted.

## Testing on an account that already runs production (Connor's decision)

The independent reviewer will test a production-style build against
**staging** on Connor's Mac Studio account, without a disposable account.

**What keeps production safe:**
- The app never reads or writes `~/.cyrus`. The npm CLI's production pairing
  lives there, and the app uses `~/Library/Application Support/Cyrus`, one
  home per environment.
- Staging has its own pairing, API key, tunnel token, GitHub tokens, lock and
  log, and must be linked separately.
- The duplicate guard detects a running production CLI, including one managed
  by pm2. **Fixed here:** pm2's process-title rewrite collapses argv into one
  string plus empty arguments, which the guard previously missed. It now
  reports e.g. `other: pid=… Cyrus from Terminal (npm) home=~/.cyrus`. The
  guard blocks only on the same home or the same tunnel token.
- Port conflicts fail closed before any tunnel. The app names the holder, and
  says so specifically when it is another Cyrus.

**Port constraint (from Hosted's code, not assumed):** Hosted points every
device tunnel at `http://localhost:3456` (`lib/devices/tunnel.ts`,
`lib/cloudflare/tunnel-service.ts`) and pairing returns `serverPort: 3456`
(`lib/devices/pairing.ts`). If the account's production Cyrus listens on
3456, a staging runtime **will refuse to start**: "Port 3456 is used by
another Cyrus … only one Cyrus can run on this Mac at a time". That refusal
is deliberate; staging traffic would otherwise reach production. Options:
1. Stop the local production runtime for the duration of the test. This takes
   production offline, so it is Connor's call.
2. Test on another Mac or account.
3. Have Hosted assign per-device ports. The pairing response and the
   `self-host-port-v1` capability already carry `serverPort`. Recommended
   regardless, so several environments can coexist on one Mac.

`gui-qa.sh staging-precheck` reports the 3456 holder before linking. On this
agent's account the production CLI uses port 4444, so 3456 is free here.

**Signing (actual):** this machine has **0 valid code-signing identities**
(`security find-identity -v -p codesigning`).
- Builds are **ad-hoc signed only: not Developer ID, not notarized**.
- Gatekeeper rejects them (`spctl`). A locally built copy runs without
  quarantine; a downloaded one needs right-click › Open.
- Launch at Login (`SMAppService.mainApp`) registered with this ad-hoc build
  in readback, but behavior under a Developer ID signature is untested.
- Developer ID signing, the hardened runtime with JIT entitlements, and
  notarization all remain to do.

**`gui-qa.sh --existing-account`:**
- Installs a separately identified copy (`~/Applications/Cyrus QA.app`).
- Refuses if the app on that account is paired with and selected for
  production.
- Checksums `~/.cyrus` before and after.
- Runs the login-cycle fixture offline on port 3651.
- On cleanup, restores the previous environment selection and Launch at
  Login state, and deletes only what it created.

**Still open after that test:**
- Anything about Developer ID or notarization.
- The normal identity's first run, if the reviewer uses the QA identity.
- Detection of a genuinely blocked menu-bar item; the forced QA fallback
  covers only the UI.
- Staging tunnel delivery, if port 3456 is held by production.


**Status at `beec6d98`:** independent QA passed the real app's linking states,
port-blocked/Retry, Quit cleanup, environment isolation/switch/relaunch,
mismatch rejection and Git `credential fill` without Node.

**Still open:**
- paired screenshots of the menu-bar icon with its menu closed and open
- login registration plus an actual sign-out/sign-in
- the fallback under a genuinely hidden or blocked item
- visible Close/Done dismissal

**Blocker:** neither this agent session nor the reviewer has a disposable GUI
account. This session is `Background` (no `gui/<uid>` domain), screen capture
fails, and creating an account needs admin rights it does not have.

`tests/gui-qa.sh` turns the remaining checks into a short guided run on a
disposable GUI account:
- It refuses non-GUI sessions and any account with an existing pairing.
- It pre-pairs an offline loopback fixture (no tunnel token, no Hosted
  contact).
- It records evidence from the log: launch-at-login detection, "window
  shown/closed" with the runtime state, and the menu-bar probe's raw values.
- `CYRUS_DEVICE_QA_FORCE_MENUBAR_HIDDEN=1` forces the fallback so its UI can
  be captured. That proves the fallback renders and works, **not** that
  detection catches a genuinely blocked item. For that, turn Cyrus off in
  System Settings › Menu Bar.


1. Install `Cyrus.app` in `/Applications` with the normal identity
   (`com.atcyrus.device`). Launch it, and note whether the menu-bar icon
   appears; relaunch and note again. If it is hidden, confirm the banner
   appears.
2. Link with a key from a **test** team only.
3. Turn on Launch Cyrus at Login and approve it if prompted. Sign out, then
   sign in. Expect: no window, the menu bar shows "Cyrus is running", and
   exactly one runtime (`CyrusDevice --duplicate-check` lists no other).
4. Close the window: the runtime is unchanged. Quit Cyrus: no `cyrus` or
   `cloudflared` processes remain.
5. Turn off Launch at Login: Cyrus keeps running now. Sign out and in again:
   it does not start.
6. Switch to Staging from Advanced: the badge appears, the runtime stops,
   and the link form shows. Link a staging test team, then switch back to
   Production: production's own pairing restarts, untouched.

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
2. **Remove the Node requirement from the remaining helpers.** Add a `cyrus __gh`
   entry point sharing `resolveManagedToken`, and route the Cursor permission
   hook through the binary. Decide whether droplets move to scoped Git
   credentials too.
3. **Pin and bundle cloudflared.** Bundle it (or download it with a checksum)
   instead of npm-postinstall "latest", for both npm and app installs.
4. **Hosted duplicate-connector check.** At pairing and on Devices, use the
   Cloudflare connections API to refuse a second connector on the shared team
   tunnel, or offer to replace it.
5. **macOS host v1.**
   - Build on this spike's lifecycle, readiness and duplicate guard.
   - Add a `cyrus://link?key=` deep link from Hosted `/devices`.
   - Run the manual GUI checks above on a spare account.
   - Ensure PATH covers Homebrew and `~/.local/bin`.
   - Detect Claude login status and guide the user to `claude setup-token`.
6. **Signing pipeline.** Developer ID, hardened runtime with JIT entitlements,
   notarization and stapling, arm64 and x64 builds, and Sparkle updates.
7. **Hosted (decide later):** a download link, a deep-link pairing UX, and
   device-type metadata (`CYRUS_DEVICE_HOST=macos-app` is already set by the
   host).

## Reproduce

```bash
pnpm install && pnpm build
spikes/macos-app/build-app.sh --bundle-claude        # -> spikes/macos-app/build/Cyrus.app
# Headless supervisor against an isolated home (never touches ~/.cyrus):
CYRUS_DEVICE_HOME=/tmp/cyrus-device-home CYRUS_DEVICE_LOG_DIR=/tmp/cyrus-device-logs \
  CYRUS_APP_URL=<stub-url> CYRUS_DEVICE_TEST_LINK_KEY=<synthetic-key> \
  spikes/macos-app/build/Cyrus.app/Contents/MacOS/CyrusDevice --headless
# Isolated acceptance (temp homes, loopback stubs, synthetic tokens):
spikes/macos-app/tests/lifecycle-acceptance.sh
spikes/macos-app/tests/environment-acceptance.sh   # contacts staging read-only with a synthetic key
spikes/macos-app/tests/git-credential-acceptance.sh
# Login item readback and duplicate check:
CyrusDevice --login-item-status | --login-item on|off | --migrate-legacy-agent | --duplicate-check
CyrusDevice --environment production|staging|<url> | --environment-status
# Menu-bar app (needs a GUI session):
open spikes/macos-app/build/Cyrus.app
# Offscreen renders of every window state and splash frames (no GUI needed):
spikes/macos-app/build/Cyrus.app/Contents/MacOS/CyrusDevice --render-states /tmp/cyrus-renders
```
