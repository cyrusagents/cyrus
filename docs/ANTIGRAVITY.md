# Google Antigravity runner (`agy acp`, opt-in)

Cyrus can run sessions on Google's Antigravity agent through the official, unmodified Antigravity CLI. The `antigravity` runner launches `agy acp` and talks to it over the [Agent Client Protocol](https://agentclientprotocol.com/protocol/v1/overview) (ACP v1, JSON-RPC over stdio), the supported interface for third-party clients ([Google ACP guide](https://antigravity.google/docs/cli/acp/)).

The runner is opt-in. Existing defaults are unchanged: a session uses Antigravity only when you select it.

## Support boundaries

- Cyrus runs the unmodified `agy` binary through ACP. Google's [FAQ](https://antigravity.google/docs/faq) permits running the unmodified Antigravity harness through its supported interfaces, including wrapping it via ACP.
- Authentication is **agy's own native login** for the OS user that runs Cyrus.
  - Cyrus never calls ACP `authenticate` and never reads, copies or forwards agy tokens.
  - It does not pool accounts, share credentials, shim `PATH` or change agy settings.
- No global approval bypass: Cyrus never passes `--dangerously-skip-permissions`. Every permission request agy sends is decided by Cyrus's tool policy (see [Permissions](#permissions)).

## Setup

1. Install the official Antigravity CLI for the user that runs Cyrus. **Cyrus does not bundle or install `agy`.**
   - Google's installer: `curl -fsSL https://antigravity.google/cli/install.sh | bash` puts it in `~/.local/bin/agy` ([quickstart](https://antigravity.google/docs/getting-started?tab=cli)).
   - Use version 1.5 or later for steering.
   - Check that `agy --version` and `agy acp --help` work.
2. Sign in once, natively, as that user: run `agy` interactively, or `agy acp --login` (works over SSH). Credentials stay in the OS keyring, managed by agy.
3. Optionally configure `~/.cyrus/config.json`:

   ```json
   {
     "antigravity": {
       "agyPath": "~/.local/bin/agy",
       "sandbox": false,
       "logFile": "~/.cyrus/logs/agy-acp.log"
     },
     "antigravityDefaultModel": "gemini-3-flash"
   }
   ```

   | Field | Default | Description |
   | --- | --- | --- |
   | `agyPath` | `agy` on `PATH` (or `CYRUS_AGY_PATH`) | Path to the official binary. A leading `~/` is expanded. |
   | `sandbox` | `false` | Passes `--sandbox`, so agy runs commands in its OS sandbox. |
   | `logFile` | — | Passes `--log-file` for agy's own ACP log. |
   | `promptSteering` | `true` | Use agy's native prompt steering when agy reports ≥ 1.5.0. Set `false` to always queue follow-ups as next turns. |
   | `antigravityDefaultModel` | agy's default | Applied through agy's ACP model option when agy offers that model. Otherwise agy's default is kept and a warning is logged. `CYRUS_ANTIGRAVITY_DEFAULT_MODEL` overrides it. |

4. Select the runner for an issue in any of these ways:
   - Linear label `antigravity`, or `antigravity/<model>`
   - issue description tag `[agent=antigravity]`, optionally with `[model=...]`
   - `"defaultRunner": "antigravity"`

## Streaming input: how follow-ups reach agy

**How input enters Cyrus.**
- Cyrus's streamed-input API takes complete user messages. `startStreaming(initialPrompt)` opens the session, and each `addStreamMessage(text)` is one complete message: a Linear comment, a Slack or Zulip message, or an issue-update notice.
- Nothing upstream sends partial fragments, so a message is never split or merged. Each message gets a sequence number and is sent as one ACP prompt (`[{ type: "text" }]`) tagged `_meta.cyrus.inputSeq`.

**What the protocol allows.**
- ACP v1 defines complete prompt turns only. A turn ends when the agent answers its `session/prompt` with a `stopReason`. ACP defines no mid-turn user input and no token-level input.
- **agy ≥ 1.5.0 adds provider-specific steering.** A second complete `session/prompt` sent to the same session while the first is still open steers the running turn, without a `session/cancel`. The 1.4 harness queues it instead. Google's ACP guide and T3 Code's Antigravity adapter both describe this.

**What Cyrus does.** Each Antigravity session is one `agy acp` process with one ACP session. After `initialize`, Cyrus reads `agentInfo.version`:

| agy reports | Delivery of a message arriving while agy is responding |
| --- | --- |
| `>= 1.5.0` (`x.y.z`, `vX.Y.Z` or `agy_acp_server_x.y.z`) | **Steer.** Sent at once as a second `session/prompt` on the same session while the first is open. agy folds it into the running turn. |
| older, unknown or unparseable, or `promptSteering: false` | **Queued next turn.** Held at the Cyrus boundary and sent as the next `session/prompt` on the same session right after the running turn's stop reason, in arrival order. |

**When agy 1.5.21 sees a steer (measured live).** agy accepts the steer prompt within milliseconds and answers the superseded `session/prompt` at once with `end_turn`; the turn continues under the steer. The model takes the new instruction at its next step boundary. A generation already in progress (for example a long paragraph) finishes first, then the steer is followed, in the same turn and reply. It is not token-level input.

In both modes:

- **Ownership.** Every `session/prompt` has a token, and the latest one sent owns the turn. Only the owner's answer finalizes the turn and posts its result.
  - A superseded prompt may answer before its steer or after the turn has finalized. Its answer is recorded but never finalizes anything, so an early answer can't end the steered turn and a late one can't end a later turn.
- **Pending agent requests.** While agy waits on Cyrus to answer one of its requests (permission, question, `fs/*`), new input is held and that request is left alone. agy refuses prompts in this state ([T3 Code #44729](https://github.com/pingdotgg/t3code/issues/44729)). Held input is released only after the answer has been written to agy.
- **Send vs. acceptance.** Each input's record moves through `queued` → `sent` (written to agy) → `accepted` (agy answered with a stop reason).
  - **`refused`:** agy explicitly did not take the prompt ("Agent is already processing…" or "…waiting for a permission or question answer…"). The input is put back at the front and re-sent after a short backoff, and later input waits behind it.
  - **`failed`:** any other error is ambiguous, because agy may have taken the prompt. It is never re-sent; the failure is noted in the timeline.
- **Cancel and stop.** These send `session/cancel`. Input still queued when someone presses stop is reported as undelivered.
- **After the session ends.** A later message is rejected by the runner, and Cyrus resumes the same agy session in a new process.

Streamed *output* (agy's message chunks) is rendered live either way. That says nothing about input: streamed output does not mean streamed input.

**System prompt.** When agy advertises `_meta.antigravity.systemPrompt.append` (1.5.21 does), Cyrus's session instructions are sent with `session/new` as `_meta.antigravity.systemPrompt.append`. Otherwise they lead the first prompt of a new session.

## Sessions

- **Continuity:** the agy ACP session ID is stored as the Cyrus session's Antigravity session ID. A comment on a finished session resumes it with `session/resume` (or `session/load`).
- **Cancel / stop:**
  - Stop and interrupt send `session/cancel`, and pending permission requests are answered `cancelled`.
  - The turn ends with stop reason `cancelled` and posts no success result.
  - Stop then closes the session (`session/close` when supported) and ends the process, sending SIGTERM and then SIGKILL after a grace period.
- **MCP:** Cyrus's stdio and HTTP MCP servers are passed in `session/new` in ACP format. HTTP servers turn on agy's `--process-per-session`, which agy requires for client-configured HTTP MCP.

## Permissions

Cyrus answers every `session/request_permission` from its resolved `allowedTools` / `disallowedTools` and the session's directory roots. It picks only one-shot options (agy 1.5.21 offers just `allow_once` / `reject_once`). Explicit denies (`disallowedTools`, home-directory denials) are checked first, anything unrecognized is denied, and without an allowlist the session is read-only. Denials appear in the timeline as `Antigravity: Cyrus denied …`. After a denial agy ends the turn without a reply, and the session's result says which call was denied.

**What agy 1.5.21 actually sends.** These payloads were captured from the signed-in CLI and are checked into `packages/antigravity-runner/test/fixtures/agy-1.5.21-tool-calls.json`; replay tests run them through the policy and the activity mapper. agy adds a `name` field to ACP tool calls, and Cyrus prefers it to the generic `kind`.

| agy tool (`name` / ACP `kind`) | Raw input | Asks Cyrus? | Cyrus rule |
| --- | --- | --- | --- |
| `read_file` / `read` | `{ Path }` + `locations` | Only outside the workspace | `Read`; path inside the worktree or allowed directories |
| `write_file` / `edit` | `{ Path, Content, Overwrite }` + `locations` | Yes, also inside the workspace | `Edit`/`Write`; path inside the worktree or sibling worktrees |
| `edit_file` / `edit` | `{ Path, Target, Replacement }` + `locations` | Yes | same as `write_file` |
| `run_command` / `execute` | `{ CommandLine, WaitMsBeforeAsync, toolSummary }` | Yes | `Bash` allows any command. `Bash(git:*)` etc. allow it only if every shell segment matches. Command substitution is never pre-approved. |
| `search_web` / `search` | `{ query }` | **No** | — (see below) |
| `mcp_<server>_<tool>` / `other` | the tool's arguments + `toolSummary` | Yes | `mcp__<server>` / `mcp__<server>__<tool>`. The server is matched against the session's configured MCP server names, longest first; unknown servers are denied. |

Notes from the capture:

- **No dedicated agy tools for file operations or fetching.** agy moves, deletes, searches and lists files, and fetches URLs, with `run_command` (`mv`, `rm`, `grep`, `ls`, `curl`). Those calls are governed by your `Bash(…)` rules; `WebFetch` entries don't apply to agy.
- **Web search is not gated.** agy runs `search_web` without asking the client, so Cyrus cannot block it over ACP. If web search must be off, turn it off in agy's own settings for the user that runs Cyrus.
- **No client file system.** agy does not route file reads or writes through the client `fs/*` methods, even though Cyrus advertises them; it uses its own tools above. Cyrus still enforces the same roots if an agy build does use `fs/*`.
- **agy's own rules come first.** agy only asks about actions its permission settings don't already decide (in-workspace reads are auto-allowed by default). Keep agy at its default `default` mode ("Ask before edits and commands") for the Cyrus user. Cyrus never switches agy's mode and denies `switch_mode` requests.

**agy modes and Automatic approval.** agy 1.5.21 offers `default` ("Ask before edits and commands, per your permission settings"), `accept-edits`, `auto` ("Approve edits and safe commands; ask before irreversible actions") and `plan`.

Tested live in `auto` (disposable workspace), agy sent Cyrus **no** permission requests at all. It edited inside the workspace, wrote a file outside it, ran `echo`, ran `curl` and `rm` despite Cyrus `Bash(curl:*)` / `Bash(rm:*)` denies, and read a file outside the workspace. So `auto` bypasses Cyrus's allowlist, explicit denies and workspace boundary entirely.

Therefore:
- `toolApprovalMode: "auto"` keeps Antigravity on the Cyrus allowlist.
- Cyrus never switches agy's mode, and it denies the agent's own `switch_mode` requests.
- If a session starts in any mode other than `default` (for example because the operator's agy settings default to `auto`), Cyrus switches it back to `default` before sending the first prompt. If agy refuses, the session fails closed with an explanation.

## Evidence status

The PR keeps three tiers of evidence apart:
- **Protocol fixtures (CI):** a fake ACP agent (`test/fixtures/fake-acp-agent.mjs`) can act like agy < 1.5 (queues) or ≥ 1.5 (steers), and records whether another turn was active when each `session/prompt` arrived. The tests cover:
  - buffering and queued next turns, with no overlap, on older or unknown versions;
  - true steering on ≥ 1.5;
  - both settlement orders of a superseded prompt;
  - refusal-and-retry and the never-replay rule for ambiguous errors;
  - version and config fallback;
  - attribution, cancel, stop, resume and the permission/fs boundaries.
- **Real CLI handshake (verified on agy 1.5.21):** `test/agy-acp.live.test.ts` tier 1 needs no login.
  - `initialize` returned protocol version 1 and `agentInfo` `{ name: "Antigravity ACP Server", version: "1.5.21" }`, so Cyrus selects steering.
  - Capabilities: `loadSession`; `sessionCapabilities` `resume`, `close`, `load`, `list` and `additionalDirectories`; `promptCapabilities` `image` and `embeddedContext`; `_meta.antigravity.systemPrompt.append: true`.
  - Auth methods: `oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`.
  - Without a native login, `session/new` answers `-32000 Authentication required`. agy's log says "You are not logged into Antigravity … Silent sign-in failed".
  - The Cyrus runner then posts the sign-in hint and ends cleanly, without calling `authenticate`.
- **Authenticated model run (verified on agy 1.5.21, native login):**
  - **Follow-up through the runner:** steered 8 ms after prompt 1. agy answered the superseded prompt 1 with `end_turn` 2 ms after the steer arrived, and answered the steer 2.75 s later. One result.
  - **Raw concurrent-prompt probe:** agy accepted the second prompt mid-stream and folded it into the running turn.
  - **Resume:** a new process resumed the session and kept its context.
  - **Cancel:** returned `cancelled` in under 0.25 s.
  - **Permissions:**
    - agy asked before `execute` and before reading outside the workspace;
    - Cyrus allowed `echo` and denied `rm` and the outside read;
    - after a denial agy ends the turn without a reply, and Cyrus's result says so.
  - **F1** (`apps/f1/test-drives/2026-12-01-cypack-1667-agy-acp-runner.md`): a comment sent while agy was writing a long reply went through EdgeWorker's streamed-input API as a steer on the same session. agy finished the generation it was in, then followed the steer, all in one response.

## Troubleshooting

| Error | Fix |
| --- | --- |
| `The Antigravity CLI "…" was not found` | Install agy for the Cyrus user; set `antigravity.agyPath` |
| `Authentication required` | Sign in natively once: `agy` or `agy acp --login` |
| `ACP protocol version …` | Update the Antigravity CLI |
| `agy exited (…)` | Check the stderr tail in the error and agy's log (`logFile`, or `~/.gemini/antigravity-cli/log/`) |
