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

1. Install the official Antigravity CLI for the user that runs Cyrus ([quickstart](https://antigravity.google/docs/getting-started?tab=cli)). Check that `agy acp --help` works.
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
   | `antigravityDefaultModel` | agy's default | Applied through agy's ACP model option when agy offers that model. Otherwise agy's default is kept and a warning is logged. `CYRUS_ANTIGRAVITY_DEFAULT_MODEL` overrides it. |

4. Select the runner for an issue in any of these ways:
   - Linear label `antigravity`, or `antigravity/<model>`
   - issue description tag `[agent=antigravity]`, optionally with `[model=...]`
   - `"defaultRunner": "antigravity"`

## Streaming input: how follow-ups reach agy

**How input enters Cyrus.**
- Cyrus's streamed-input API takes complete user messages. `startStreaming(initialPrompt)` opens the session, and each `addStreamMessage(text)` is one complete message: a Linear comment, a Slack or Zulip message, or an issue-update notice.
- Nothing upstream sends partial fragments, so a message is never split or merged. It is the unit that becomes an ACP prompt.

**What the protocol allows.**
- ACP v1 accepts complete prompt turns only (`session/prompt` with content blocks). A turn ends when the agent answers with a `stopReason`, and the client may then send the next `session/prompt`.
- ACP v1 defines no mid-turn user input.
- Google's ACP page says agy steers a running turn when it receives a prompt mid-turn. That is agy-specific, unspecified by ACP, and Cyrus does not rely on it (see [Evidence status](#evidence-status)).

**What Cyrus does.** Each Antigravity session is one `agy acp` process with one ACP session.
1. Every message gets a sequence number and enters an ordered queue at the Cyrus boundary.
2. Exactly one `session/prompt` is in flight at a time. Each prompt carries `_meta.cyrus.inputSeq` for attribution.
3. A message that arrives while agy is streaming a response stays in the queue (**input buffering**). agy does not see it yet.
4. As soon as agy answers the running turn with its stop reason, the oldest queued message is sent as the next `session/prompt` on the same session (**queued next turn**).
5. No prompt is ever sent while a turn is running. There is **no in-turn steering**.
6. When a turn ends and nothing is queued, the session ends. A later message is rejected by the runner, and Cyrus resumes the same agy session in a new process (`session/resume`, or `session/load` with the replayed history suppressed). So nothing is dropped.
7. Each queued message is sent exactly once. Messages still queued when someone presses stop are reported as undelivered, not silently lost.

So agy sees a follow-up at the first moment ACP allows: right after the current turn's stop reason, in arrival order, with the turn attribution kept. Streamed *output* (agy's message chunks) is rendered live as before; that is separate from input and doesn't make input steering.

## Sessions

- **Continuity:** the agy ACP session ID is stored as the Cyrus session's Antigravity session ID. A comment on a finished session resumes it with `session/resume` (or `session/load`).
- **Cancel / stop:**
  - Stop and interrupt send `session/cancel`, and pending permission requests are answered `cancelled`.
  - The turn ends with stop reason `cancelled` and posts no success result.
  - Stop then closes the session (`session/close` when supported) and ends the process, sending SIGTERM and then SIGKILL after a grace period.
- **MCP:** Cyrus's stdio and HTTP MCP servers are passed in `session/new` in ACP format. HTTP servers turn on agy's `--process-per-session`, which agy requires for client-configured HTTP MCP.

## Permissions

- Cyrus answers every `session/request_permission` from its resolved `allowedTools` / `disallowedTools` and the session's directory roots. It picks only one-shot options (`allow_once` / `reject_once`), so agy never stores a broad grant on Cyrus's behalf.
- Cyrus also advertises the ACP `fs` client capability. File reads and writes that agy routes through the client are checked against the same roots.

| ACP tool kind | Cyrus rule |
| --- | --- |
| `read`, `search` | `Read`/`Glob`/`Grep`; paths must be inside the worktree or the session's allowed directories |
| `edit`, `delete`, `move` | `Edit`/`Write`; paths must be inside the worktree or multi-repo sibling worktrees |
| `execute` | `Bash` allows any command. `Bash(git:*)`, `Bash(npm test)` or `Bash(git -C * pull)` allow a command only if every shell segment matches. Command substitution is never pre-approved. |
| `fetch` | `WebFetch` (optionally `WebFetch(domain:…)`) / `WebSearch` |
| `think` | allowed |
| `switch_mode` | denied (the agent may not change its own permission mode) |
| MCP / other | `mcp__server` / `mcp__server__tool` allow entries; anything unrecognized is denied |

- Explicit denies (`disallowedTools`, home-directory denials) are checked first. Without an allowlist the session is read-only.
- Denials appear in the session timeline as `Antigravity: Cyrus denied …`.

**agy's own rules.** agy only asks the client about actions its own permission settings don't already decide ("Your permission rules still apply"). Keep agy's permission settings at their defaults, so it asks rather than auto-allowing, for the user that runs Cyrus. Cyrus does not edit those settings.

**Automatic approval.** `toolApprovalMode: "auto"` keeps Antigravity on the allowlist. agy's native auto mode isn't exposed as an ACP setting that Cyrus can confirm keeps Cyrus's workspace and deny boundaries, so Cyrus doesn't enable it.

## Evidence status

The PR keeps three tiers of evidence apart:
- **Protocol fixtures (CI):** a fake ACP agent (`test/fixtures/fake-acp-agent.mjs`) records, for every `session/prompt`, whether another turn was active when it arrived. The acceptance test proves buffering, queued next turns and no steering, plus attribution, cancel, stop, resume and the permission/fs boundaries.
- **Real CLI handshake:** `test/agy-acp.live.test.ts` tier 1 (`initialize` and `session/new`) needs no login.
- **Authenticated model run:** tier 2 needs a native agy login. It covers the ordered follow-up, a probe of what agy does with a concurrent `session/prompt` (steering), resume and cancel.

## Troubleshooting

| Error | Fix |
| --- | --- |
| `The Antigravity CLI "…" was not found` | Install agy for the Cyrus user; set `antigravity.agyPath` |
| `Authentication required` | Sign in natively once: `agy` or `agy acp --login` |
| `ACP protocol version …` | Update the Antigravity CLI |
| `agy exited (…)` | Check the stderr tail in the error and agy's log (`logFile`, or `~/.gemini/antigravity-cli/log/`) |
