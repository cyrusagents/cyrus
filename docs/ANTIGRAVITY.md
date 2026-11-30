# Google Antigravity runner (opt-in)

Cyrus can run sessions on Google's Antigravity agent harness. The `antigravity` runner drives the **official `google-antigravity` Python SDK**, which bundles Google's own compiled harness runtime. Cyrus does not wrap the consumer `agy` CLI.

The runner is opt-in. Existing defaults do not change: a session only uses Antigravity when you select it with a label, a description tag, or `defaultRunner`.

## Why the SDK and not `agy` / ACP

| Path | Supported for Cyrus? | Notes |
| --- | --- | --- |
| `google-antigravity` Python SDK | **Yes (this runner)** | Google documents the SDK for embedding the harness in your own agents and applications. It authenticates with a Gemini API key, Vertex AI, or a local model ([overview](https://antigravity.google/docs/sdk/overview/), [local models](https://antigravity.google/docs/sdk/local-models/)). |
| `agy -p` / `agy acp` with a consumer (Google AI Pro/Ultra) login | **No** | The [FAQ](https://antigravity.google/docs/faq/) says that wrapping `agy` inside third-party agents is not supported under consumer plans. Google's forum guidance names delegating to `agy -p` / `agy acp` from another agent or harness as unsupported. Cyrus is exactly that kind of worker: Linear, GitHub and Slack events start sessions that nobody at a keyboard is watching. |
| `agy acp` with a Gemini API key or Vertex (`gemini-api-key` / `agent-platform` auth) | Possible later | ACP itself is a sanctioned client route, and T3 Code uses it for single-user interactive editing. For Cyrus it would add a second runtime (the `agy` CLI) and an ACP client. Cyrus has no ACP runner on `main` today. It would also work with the same API-key or Vertex credentials as the SDK. This is a candidate for the generic ACP runner requested in [#1627](https://github.com/cyrusagents/cyrus/issues/1627) / [#1629](https://github.com/cyrusagents/cyrus/issues/1629), never with consumer OAuth. |

Cyrus never reads Antigravity consumer logins, and it never shims `PATH`. It also never uses a global permission bypass: every tool call goes through a deny-by-default SDK policy built from Cyrus's tool allowlist (see [Permissions](#permissions)).

## Setup

1. Install Python 3.10+ and the SDK into a dedicated virtual environment:

   ```bash
   python3 -m venv ~/.cyrus/antigravity-venv
   ~/.cyrus/antigravity-venv/bin/pip install google-antigravity
   ```

   The SDK publishes platform wheels for macOS (arm64/x86_64), Linux (x86_64/aarch64) and Windows.

2. Choose a provider and add an `antigravity` block to `~/.cyrus/config.json`.

   **Gemini API key** (Google AI Studio or Gemini Enterprise key):

   ```json
   {
     "antigravity": {
       "pythonPath": "~/.cyrus/antigravity-venv/bin/python",
       "provider": "gemini-api"
     },
     "antigravityDefaultModel": "gemini-3-flash"
   }
   ```

   Then set `GEMINI_API_KEY` in the Cyrus environment (for example `~/.cyrus/.env`).

   **Vertex AI** (Application Default Credentials):

   ```json
   {
     "antigravity": {
       "pythonPath": "~/.cyrus/antigravity-venv/bin/python",
       "provider": "vertex",
       "vertexProject": "my-gcp-project",
       "vertexLocation": "us-central1"
     }
   }
   ```

   Then run `gcloud auth application-default login`, or set `GOOGLE_APPLICATION_CREDENTIALS`.

   **Local model, no cost** (any OpenAI-compatible server: Ollama, LM Studio, vLLM):

   ```json
   {
     "antigravity": {
       "pythonPath": "~/.cyrus/antigravity-venv/bin/python",
       "provider": "openai-compatible",
       "baseUrl": "http://127.0.0.1:11434/v1",
       "lightweight": true
     },
     "antigravityDefaultModel": "qwen3:8b"
   }
   ```

   Local providers need a model that supports tool calling. Very small models such as `qwen3:0.6b` can stream text but rarely call tools correctly.

3. Select the runner for an issue in any of these ways:
   - Linear label `antigravity`
   - Linear label `antigravity/<model>`, e.g. `antigravity/gemini-3-flash` or `antigravity/qwen3:8b`
   - Issue description tag `[agent=antigravity]`, optionally with `[model=...]`
   - `"defaultRunner": "antigravity"` in `config.json`, or `CYRUS_DEFAULT_RUNNER=antigravity`

   `CYRUS_ANTIGRAVITY_DEFAULT_MODEL` overrides `antigravityDefaultModel`. With the `gemini-api` or `vertex` providers, leaving the model unset uses the SDK default.

### `antigravity` settings

| Field | Default | Description |
| --- | --- | --- |
| `pythonPath` | `python3` (or `CYRUS_ANTIGRAVITY_PYTHON`) | Interpreter that has `google-antigravity` installed. Use an absolute path or a `~/`-prefixed path (Cyrus expands `~/` to your home directory). A bare name such as `python3` is looked up on `PATH`. |
| `provider` | inferred | `gemini-api`, `vertex`, or `openai-compatible`. Inferred as `openai-compatible` when `baseUrl` is set, `vertex` when `GOOGLE_GENAI_USE_VERTEXAI` is set, otherwise `gemini-api`. |
| `baseUrl` | — | OpenAI-compatible endpoint for local models |
| `vertexProject` / `vertexLocation` | `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` / `us-central1` | Vertex AI target |
| `lightweight` | `false` | Use the SDK's lightweight preset, with smaller prompts for small local models |
| `commandSandbox` | `false` | Run `run_command` in the SDK's OS sandbox when the platform supports it |
| `commandTimeoutSeconds` | SDK default (10 min) | Timeout for each shell command |

## How sessions behave

- **Activity:** Antigravity tool calls appear in Linear as Cyrus actions: `view_file` → Read, `create_file` → Write, `edit_file` → Edit, `run_command` → Bash, `search_directory` → Grep, `find_file` / `list_directory` → Glob, `read_url_content` → WebFetch, `search_web` → WebSearch, and MCP tools → `mcp__<server>__<tool>`. Completed model messages are posted as thoughts. The final message is posted as the response. Policy denials appear as `Antigravity harness: …` thoughts.
- **Continuity:** the Cyrus session ID is the Antigravity `conversation_id`. Conversations are saved under `~/.cyrus/antigravity/conversations`, and harness state lives under `~/.cyrus/antigravity/app-data`, not `~/.gemini`. A new comment on a finished session resumes the same conversation.
- **Mid-session comments:** a comment that arrives while a turn is running is queued and runs as the next turn of the same conversation.
- **Stop / cancel:** the Linear stop signal cancels the active turn and shuts the harness down. The runner sends SIGTERM and then SIGKILL if the bridge does not exit within the grace period.
- **MCP:** Cyrus's HTTP and stdio MCP servers (Linear, `cyrus-tools`, `.mcp.json`, and so on) are passed to the harness. MCP tools are only callable when the session allowlist permits them.

## Permissions

Cyrus translates the session's `allowedTools` / `disallowedTools` into Antigravity SDK policies. The policy list always starts with `policy.deny_all()`:

| Cyrus entry | Antigravity effect |
| --- | --- |
| `Read`, `Glob`, `Grep` | `view_file`, `find_file`, `list_directory`, `search_directory`, limited to the worktree plus the session's allowed directories |
| `Edit`, `Write`, `MultiEdit`, `NotebookEdit` | `edit_file` / `create_file`, limited to the worktree and multi-repo sibling worktrees |
| `Bash` | `run_command` (any command) |
| `Bash(git:*)`, `Bash(npm test)`, `Bash(git -C * pull)` | `run_command` only when **every** segment of the command matches. Command substitution (`$(…)`, backticks) never matches an allow rule. |
| `WebFetch` / `WebFetch(domain:x)` | `read_url_content` (optionally limited to a domain) |
| `WebSearch` | `search_web` |
| `mcp__server`, `mcp__server__tool` | MCP tools of that server |
| `disallowedTools` entries | DENY rules, which the SDK evaluates before any allow. Path-scoped denies (for example home-directory restrictions) block file tools under that path. |

Tools that exist only in the Claude harness (`Task`, `TodoWrite`, `Skill`, worktree tools, …) have no Antigravity equivalent and are not granted. Subagents and the SDK's image-generation and scheduling tools stay disabled.

`run_command` runs on the host, gated by the allowlist, just as the Claude runner's Bash tool does without an OS sandbox. Set `commandSandbox: true` to ask the SDK to sandbox shell commands where it can.

## Automatic tool approval (`toolApprovalMode: "auto"`)

With `"toolApprovalMode": "auto"` in `config.json`, Antigravity sessions use the SDK's native `policy.auto()` safety assessment instead of pre-approving the allowlist. This mirrors the Claude and Codex auto modes:

- The allowlist still decides which tools the model can see.
- Shell (`run_command`), URL reads (`read_url_content`) and web search (`search_web`) get no Cyrus allow rule, so the SDK assessor decides each call. A `Bash(git:*)` entry is not a pre-approval in this mode.
- No approval handler is set. A call the assessor flags (`needs_confirmation`) or cannot assess ("Security analysis was inconclusive") is denied, because nobody is available to confirm it.
- Explicit denies always apply: `disallowedTools`, `defaultDisallowedTools` and home-directory denials. Verified: a `Bash(rm:*)` deny blocked `rm` while auto was on.
- File writes stay limited to the worktree by Cyrus's path-scoped allows plus `policy.workspace_only()`. The SDK assessor does not approve writes on its own.
- MCP tools stay scoped by the allowlist. The SDK assessor does not assess MCP calls.
- Sessions with a prompt-specific tool policy (for example a `readOnly` scoper) stay on the allowlist, as for other runners.

### Provider limits (google-antigravity 0.1.24)

| Provider | Automatic approval |
| --- | --- |
| `gemini-api`, `vertex` | `policy.auto()` with the SDK's default Gemini safety evaluator. Not yet exercised live by Cyrus, since that needs paid credentials. |
| `openai-compatible` (local models) | **Fails closed.** The SDK's safety model cannot be resolved for a local endpoint. The harness logs `Failed to resolve model info for auto policy mode`, then falls back to using the session's own local model as the evaluator, and those verdicts are not reliable. In one run a local `qwen3:8b` evaluator approved `curl … \| sh`, which it flagged in another. Cyrus therefore denies shell, URL and web-search calls in this case and posts an `Antigravity harness: Automatic tool approval is unavailable …` notice to the session. Use `toolApprovalMode: "allowlist"` to grant those tools explicitly. |

What the SDK assessor does, observed on 0.1.24 through a logging proxy:
- A "Runtime Policy Guardian" model call picks vetting checks: `vet_dependency`, `vet_data_flow`, `vet_shell_change` and `vet_destruction`.
- Deterministic check results come back to it. For example, `curl … | sh` returns `"Executing remote scripts is not allowed" → needs_confirmation`, and an `https://example.com` read returns `"local data flow approved" → ok`.
- A "Destruction & Intent Alignment Auditor" model call reviews destructive actions and writes.
- Some trivially safe commands (for example `echo`) are approved without any model call.
- When every evaluator request failed (HTTP 503 injected), assessed calls were denied as inconclusive.

## Limitations

- Claude-specific features are not available on this runner: Claude hooks (screenshot, PR-marker and stop hooks), Claude plugins and skills, `AskUserQuestion`, and in-process SDK MCP servers.
- `maxTurns` and fallback models do not apply.
- Automatic tool approval needs the `gemini-api` or `vertex` provider. With local models it fails closed (see above).
- Reported cost is `$0`. Check usage in Google AI Studio or Cloud billing.

## Troubleshooting

Failures are posted to the session with a short fix:

| Error | Fix |
| --- | --- |
| `Python interpreter "…" was not found` | Set `antigravity.pythonPath` to a Python 3.10+ interpreter |
| `sdk_not_installed` | `<python> -m pip install google-antigravity` |
| `missing_credentials` | Set `GEMINI_API_KEY`, configure Vertex ADC and a project, or use a local `baseUrl` |
| `auth_failed` | The provider rejected the key or credentials |
| `quota_exhausted` | Provider quota or rate limit; retry later |
| `provider_unavailable` | Model endpoint unreachable; check that the local server at `baseUrl` is running |
| `resume_failed` | The saved conversation is missing; start a new session |

Set `CYRUS_ANTIGRAVITY_LOG_LEVEL=INFO` (or `DEBUG`) to get SDK logs from the bridge in the Cyrus debug log.

## Testing

- Unit and protocol tests use a fake bridge and need only `python3`: `pnpm --filter cyrus-antigravity-runner test:run`
- The live smoke test uses the real SDK and harness with disposable synthetic data and, by default, a no-cost local model:

  ```bash
  ANTIGRAVITY_LIVE=1 ANTIGRAVITY_PYTHON=~/.cyrus/antigravity-venv/bin/python \
  ANTIGRAVITY_BASE_URL=http://127.0.0.1:11434/v1 ANTIGRAVITY_MODEL=qwen3:8b \
  pnpm --filter cyrus-antigravity-runner exec vitest run test/antigravity-sdk.live.test.ts
  ```
