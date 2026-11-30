# Cyrus Configuration File

Cyrus stores configuration in `~/.cyrus/config.json`. This file is created automatically during initial setup and can be edited manually to customize behavior.

Editing this manually only applies to those running the fully end-to-end self-hosted. Those who are paying for Cyrus, management of config.json is automated.

---

## Repository Configuration

Each repository in the `repositories` array can have these properties:

### `allowedTools` (array of strings)

Controls which tools Claude can use when processing issues. Default: all standard tools plus `Bash(git:*)` and `Bash(gh:*)`.

Examples:

- `["Read", "Edit", "Bash(git:*)", "Task"]` - Allow reading, editing, git commands, and task management
- `["Read", "Edit", "Bash(npm:*)", "WebSearch"]` - Allow reading, editing, npm commands, and web search
- `["Read", "Edit", "mcp__github"]` - Allow all tools from the GitHub MCP server
- `["Read", "Edit", "mcp__github__search_repositories"]` - Allow only the search_repositories tool from GitHub MCP

For security configuration details, see: https://code.claude.com/docs/en/settings#permission-settings

### `mcpConfigPath` (string or array of strings)

Path(s) to MCP (Model Context Protocol) configuration files. MCP allows Claude to access external tools and data sources like databases or APIs.

Can be specified as:

- A single string: `"mcpConfigPath": "/home/user/myapp/mcp-config.json"`
- An array of strings: `"mcpConfigPath": ["/home/user/myapp/mcp-base.json", "/home/user/myapp/mcp-local.json"]`

When multiple files are provided, configurations are composed together. Later files override earlier ones for the same server names.

Expected file format:

```json
{
  "mcpServers": {
    "server-name": {
      "type": "stdio",
      "command": "command-to-run",
      "args": ["arg1", "arg2"]
    }
  }
}
```

Learn more about MCP: https://code.claude.com/docs/en/mcp

### `opencode` (object)

OpenCode sessions run with Cyrus-managed inline runtime config for generated MCP servers and permission rules. By default, Cyrus otherwise inherits the parent process environment for CLI config, state, and cache paths, matching the behavior of other agent providers and allowing tools such as `gh` and `glab` to use your normal terminal authentication. You can opt into dedicated Cyrus-managed OpenCode state globally or per repository with `opencode.stateScope`.

Use `opencode.config` when an OpenCode session needs OpenCode-native runtime configuration such as plugins, instructions, formatters, providers, themes, or other OpenCode config keys. It can be configured globally or per repository.

Cyrus does not automatically import your existing global OpenCode config or plugin list into agent sessions. Copy only the OpenCode-native settings you want Cyrus sessions to use into `opencode.config`; Cyrus then merges those explicit settings with its generated MCP and permission rules.

Use `opencode.stateScope` to control how OpenCode-launched CLI tools store config/state/cache:

- `inherit` (default): do not override `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, or `OPENCODE_CONFIG_DIR`; CLI tools inherit the same storage your Cyrus process has.
- `shared`: use one dedicated Cyrus OpenCode state root for all OpenCode sessions: `~/.cyrus/opencode-state/shared/`.
- `repository`: use one dedicated Cyrus OpenCode state root per configured repository: `~/.cyrus/opencode-state/repositories/<repository-id>/`.

`repository` settings override global settings. Cyrus always keeps `OPENCODE_CONFIG_CONTENT` for generated MCP and permission rules regardless of state scope.

**Global OpenCode config example:**

```json
{
  "opencode": {
    "stateScope": "inherit",
    "config": {
      "plugin": ["opencode-wakatime"],
      "instructions": ["~/.config/opencode/CYRUS.md"],
      "share": "disabled"
    }
  },
  "repositories": [
    {
      "id": "main-app",
      "name": "Main Application",
      "repositoryPath": "/path/to/repo"
    }
  ]
}
```

**Repository OpenCode config example:**

```json
{
  "repositories": [
    {
      "id": "main-app",
      "name": "Main Application",
      "repositoryPath": "/path/to/repo",
      "opencode": {
        "stateScope": "repository",
        "config": {
          "plugin": ["@company/opencode-repo-plugin"],
          "instructions": ["OPENCODE.md"],
          "formatter": true
        }
      }
    }
  ]
}
```

Within the Cyrus-generated inline OpenCode config, values are merged in this order:

1. Global `opencode.config`
2. Repository `opencode.config`
3. Cyrus-generated MCP configuration
4. Cyrus-generated permission configuration

Merge behavior:

- Objects deep-merge.
- Arrays replace earlier arrays instead of concatenating.
- Repository values override global values for the same non-object key.
- Cyrus-generated MCP servers win over user-provided MCP servers with the same name.
- Cyrus-generated permissions replace user-provided OpenCode permissions because they are Cyrus safety controls.

This describes Cyrus's inline config merge order, not OpenCode's complete config-loading precedence. OpenCode applies Cyrus's inline config after project config, so the managed inline config can still override OpenCode settings that were loaded earlier.

This explicit merge path is intentional: it keeps Cyrus-launched OpenCode sessions predictable and reviewable while still allowing opt-in OpenCode plugins, instructions, and provider/runtime settings.

For MCP servers that should work across runners, prefer `mcpConfigPath`. Cyrus reads those MCP server definitions and translates them for Claude, OpenCode, and other supported runners. Use `opencode.config` for OpenCode-native runtime config that only applies to OpenCode.

**OpenCode MCP OAuth authentication:**

Some OpenCode MCP servers require an interactive OAuth setup step, such as:

```bash
opencode mcp auth sentry
```

Cyrus leaves OpenCode's data home unchanged, so OAuth credentials created by the OpenCode CLI remain available to Cyrus-launched OpenCode sessions. The MCP server name must match between the authentication command and the Cyrus config.

If the MCP server is only defined in Cyrus `opencode.config` and not in your normal global OpenCode config, create a temporary OpenCode config file with the same server definition and authenticate through it:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "sentry": {
      "type": "remote",
      "url": "https://mcp.sentry.dev/mcp",
      "oauth": {}
    }
  }
}
```

Then run:

```bash
OPENCODE_CONFIG=/path/to/opencode-auth-config.json opencode mcp auth sentry
```

After authentication, keep the same MCP server name (`sentry` in this example) in Cyrus `opencode.config.mcp` or `mcpConfigPath`. OpenCode stores the OAuth credentials in its data home, while Cyrus supplies the runtime MCP config for agent sessions.

**Authenticating other CLI tools for OpenCode sessions:**

With the default `opencode.stateScope: "inherit"`, OpenCode-launched tools use the same CLI auth storage as the Cyrus process, so authenticate them normally before starting Cyrus, for example:

```bash
glab auth login
```

If you set `opencode.stateScope` to `shared` or `repository`, CLIs that store auth under XDG paths, such as `glab`, will use the dedicated Cyrus root instead. To pre-authenticate one of these tools exactly where the agent will look, run the CLI with the matching environment shape.

For `shared`:

```bash
CYRUS_HOME="${CYRUS_HOME:-$HOME/.cyrus}"
STATE_ROOT="$CYRUS_HOME/opencode-state/shared"

mkdir -p "$STATE_ROOT/opencode-config" "$STATE_ROOT/state" "$STATE_ROOT/cache" "$STATE_ROOT/config"

OPENCODE_CONFIG_DIR="$STATE_ROOT/opencode-config" \
XDG_STATE_HOME="$STATE_ROOT/state" \
XDG_CACHE_HOME="$STATE_ROOT/cache" \
XDG_CONFIG_HOME="$STATE_ROOT/config" \
glab auth login
```

For `repository`, replace `shared` with `repositories/<repository-id>`, for example `~/.cyrus/opencode-state/repositories/main-app/`. Credentials written this way persist in the configured Cyrus OpenCode state root and are available to later OpenCode sessions using the same scope.

### `teamKeys` (array of strings)

Routes Linear issues from specific teams to this repository. When specified, only issues from matching teams trigger Cyrus.

Example: `["CEE", "FRONT", "BACK"]` - Only process issues from teams CEE, FRONT, and BACK

### `projectKeys` (array of strings)

Routes Linear issues from specific projects to this repository. When specified, only issues belonging to the listed Linear projects will be processed by this repository.

Example: `["Mobile App", "Web Platform", "API Service"]` - Only process issues that belong to these Linear projects

Note: This is useful when you want to separate work by project rather than by team, especially in organizations where multiple projects span across teams.

### `routingLabels` (array of strings)

Routes Linear issues with specific labels to this repository. This is useful when you have multiple repositories handling issues from the same Linear team but want to route based on labels (e.g., "backend" vs "frontend" labels).

Example: `["backend", "api"]` - Only process issues that have the "backend" or "api" label

When the repository also sets `teamKeys`, its routing labels only match issues from those teams, so two teams can each route a label with the same name to their own repository. A repository without `teamKeys` matches its routing labels across the whole workspace.

---

## Routing Priority Order

When multiple routing configurations are present, Cyrus evaluates them in the following priority order:

1. **`routingLabels`** (highest priority) - Label-based routing
2. **`projectKeys`** (medium priority) - Project-based routing
3. **`teamKeys`** (lowest priority) - Team-based routing

If an issue matches multiple routing configurations, the highest priority match will be used. For example, if an issue has a label that matches `routingLabels` and also belongs to a project in `projectKeys`, the label-based routing will take precedence.

---

## Label-Based AI Modes

### `labelPrompts` (object)

Routes issues to different AI modes based on Linear labels and optionally configures allowed tools per mode.

**Simple format (labels only):**

```json
{
  "debugger": ["Bug"],
  "builder": ["Feature", "Improvement"],
  "scoper": ["PRD"]
}
```

**Advanced format (with dynamic tool configuration):**

```json
{
  "debugger": {
    "labels": ["Bug"],
    "allowedTools": "readOnly"
  },
  "builder": {
    "labels": ["Feature", "Improvement"],
    "allowedTools": "safe"
  },
  "scoper": {
    "labels": ["PRD"],
    "allowedTools": ["Read", "Glob", "Grep", "WebFetch", "mcp__linear"]
  }
}
```

**Modes:**

- **debugger**: Systematic problem investigation mode
- **builder**: Feature implementation mode
- **scoper**: Requirements analysis mode

**Tool Presets:**

- **`"readOnly"`**: Only tools that read/view content (14 tools)
   - `Read`, `WebFetch`, `WebSearch`, `TaskCreate`, `TaskUpdate`, `TaskGet`, `TaskList`, `Task`, `ListAgents`, `Skill`, `Monitor`, `LSP`, `TaskOutput`, `ToolSearch`

- **`"safe"`**: All tools except Bash (30 tools)
   - All readOnly tools plus: `Edit`, `Write`, `NotebookEdit`, `SendMessage`, `PushNotification`, `EnterWorktree`, `ExitWorktree`, `CronCreate`, `CronDelete`, `CronList`, `ScheduleWakeup`, `RemoteTrigger`, `TaskStop`, `DesignSync`, `Workflow`, `ReportFindings`

- **`"all"`**: All available tools including Bash (31 tools)
   - All safe tools plus: `Bash`

- **Custom array**: Specify exact tools needed, e.g., `["Read", "Edit", "Task"]`

Note: Linear MCP tools (`mcp__linear`) are always included automatically. Slack MCP tools (`mcp__slack`) are included when the `SLACK_BOT_TOKEN` environment variable is set (Linear and Slack sessions only; excluded from GitHub sessions).

---

## User Access Control

Control which users can delegate issues to Cyrus from Linear, and which can prompt it from Slack. Supports both global configuration and per-repository overrides.

### `userAccessControl` (object)

Can be configured at the global level or per-repository.

**Properties:**

- **`allowedUsers`** (array) - Users allowed to delegate issues. If specified, only these users can trigger Linear sessions; Slack is restricted only when the list has `slackId` entries (see below). Omit to allow everyone.
- **`blockedUsers`** (array) - Users blocked from delegating issues. Takes precedence over allowedUsers.
- **`blockBehavior`** (string) - What happens when a blocked user tries to delegate:
  - `"silent"` (default) - Ignore the webhook quietly
  - `"comment"` - Post a message explaining the user is not authorized
- **`blockMessage`** (string) - Custom message when blockBehavior is "comment". Supports template variables:
  - `{{userName}}` - The user's display name (on Slack, an @mention of the user)
  - `{{userId}}` - The user's Linear or Slack ID

  Default: `"{{userName}}, you are not authorized to delegate issues to this agent."`

**User Identifiers:**

User identifiers can be specified as follows:
- String (treated as Linear user ID): `"usr_abc123"`
- Object with ID: `{ "id": "usr_abc123" }`
- Object with email: `{ "email": "user@example.com" }` (case-insensitive)
- Object with Slack ID: `{ "slackId": "U012AB3CD" }` (Slack sessions only)
- Linear wildcard: `{ "id": "*" }` (`allowedUsers` only) admits every Linear user with a Linear ID. A delegation without one does not match it. It never matches a Slack user, and it is not a pattern anywhere else: a bare `"*"` string, or `{ "id": "*" }` in `blockedUsers`, only matches the literal ID `*`. Blocks still apply first, and a repository `allowedUsers` still replaces the global list for that repository.

**Example - Global configuration:**

```json
{
  "userAccessControl": {
    "blockedUsers": ["usr_known_bad_actor"],
    "blockBehavior": "comment",
    "blockMessage": "{{userName}}, please contact your team lead to use this agent."
  },
  "repositories": [...]
}
```

**Example - Per-repository configuration:**

```json
{
  "repositories": [{
    "id": "main-app",
    "name": "Main Application",
    "userAccessControl": {
      "allowedUsers": [
        "usr_senior_dev_1",
        { "email": "lead@company.com" },
        { "id": "usr_senior_dev_2" }
      ],
      "blockBehavior": "comment"
    }
  }]
}
```

**Inheritance Rules:**

- **allowedUsers**: Repository config OVERRIDES global (not merged)
- **blockedUsers**: Repository config EXTENDS global (merged/additive)
- **blockBehavior**: Repository config OVERRIDES global
- **blockMessage**: Repository config OVERRIDES global

### Slack sessions

The same lists gate who can start or continue a Slack session, keyed by the Slack user ID on the message (`U012AB3CD`, shown under "Copy member ID" in a Slack profile):

- Only `{ "slackId": ... }` entries match a Slack user. An `allowedUsers` list restricts Linear whenever it is present; it restricts Slack only when it contains Slack entries or is empty, so a Linear-only list leaves Slack open.
- Slack sessions are not bound to a repository, so only the global `userAccessControl` applies; repository-level lists are ignored for Slack.
- A user who fails the check cannot prompt the agent. With `"silent"` (default) nothing happens, not even the receipt reaction. With `"comment"` their @mention is answered with the block message; their thread replies are still dropped silently. Their messages remain visible to the agent as thread context, like any other message in the thread.
- Threads Cyrus was never mentioned in are ignored either way.
- `"comment"` suits a single worker. When several workers share one Slack app, keep the default `"silent"`, or every worker that does not list the author posts a notice.
- Cyrus hot-reloads updates to the configured Slack user and channel lists.

Several workers can share one Slack app, for example one per engineer running on their own machine. Each worker lists its owner, so only that worker answers the owner's mentions:

```json
{
  "userAccessControl": {
    "allowedUsers": [
      { "id": "usr_alice" },
      { "slackId": "U012ALICE" }
    ]
  },
  "repositories": [...]
}
```

### Slack allowlist

To restrict Slack without restricting Linear, combine the Linear wildcard with Slack user IDs, and optionally list the Slack channels Cyrus may respond in with the top-level `slackAllowedChannelIds`:

```json
{
  "userAccessControl": {
    "allowedUsers": [
      { "id": "*" },
      { "slackId": "U012AB3CD" }
    ]
  },
  "slackAllowedChannelIds": ["C012AB3CD"],
  "repositories": [...]
}
```

- **Users only**: list `{ "id": "*" }` plus the `{ "slackId": ... }` entries, and omit `slackAllowedChannelIds`. A Slack message without a user ID is denied.
- **Channels only**: omit `allowedUsers` (or use `[{ "id": "*" }]` alone, which does not restrict Slack users) and set `slackAllowedChannelIds`.
- **Both**: a Slack message must come from a listed user in a listed channel.
- **Nobody**: `"slackAllowedChannelIds": []` denies every Slack channel, while `[{ "id": "*" }]` keeps Linear open.
- `slackAllowedChannelIds` omitted allows every channel. `slackBlockedChannelIds` and `blockedUsers` still apply first.
- Both checks run on every @mention and thread reply, including replies in threads Cyrus is already following. Messages from channels outside the list are always ignored silently; a user outside the list follows `blockBehavior`.
- `slackAllowedChannelIds` takes effect on config reload, without a restart.

---

## Sandbox (Network Egress Control)

### `sandbox` (object)

Controls network egress for agent sessions. When enabled, all Bash-spawned subprocess traffic (git, gh, npm, curl, etc.) routes through a local egress proxy for domain filtering, request logging, and per-domain header injection. Claude's inference API, MCP servers, and built-in file tools (Read/Edit/Write) are unaffected.

**Properties:**

- **`enabled`** (boolean) - Enable or disable the egress proxy. Default: `false`
- **`httpProxyPort`** (number) - HTTP proxy port. Default: `9080`
- **`socksProxyPort`** (number) - SOCKS proxy port. Default: `9081`
- **`systemWideCert`** (boolean) - Set to `true` after trusting the CA cert system-wide (e.g., via `sudo security add-trusted-cert`). When true, per-session CA cert env vars (`NODE_EXTRA_CA_CERTS`, `GIT_SSL_CAINFO`, etc.) are skipped — the OS cert store handles trust for all tools. Default: `false`
- **`logRequests`** (boolean) - Log all proxied requests. Default: `true`
- **`networkPolicy`** (object) - Domain allow/deny rules and header transforms. If omitted, all traffic is allowed (passthrough mode with logging).
  - **`preset`** (`"trusted"`) - Pre-populate the allow list with ~200 domains matching [Claude Code on the web's default allowlist](https://docs.anthropic.com/en/docs/claude-code/claude-code-on-the-web#default-allowed-domains). Covers package registries (npm, PyPI, RubyGems, crates.io, Maven, etc.), version control (GitHub, GitLab, Bitbucket), container registries (Docker Hub, GCR, ECR, GHCR), cloud platforms (GCP, Azure, AWS, Oracle), dev tools (Kubernetes, HashiCorp, Anaconda), monitoring (Sentry, Datadog, Honeycomb), and more. Custom `allow` rules are merged on top.
  - **`allow`** (object) - Domain allow rules with optional header transforms. Keys are domain patterns (e.g., `"api.example.com"`, `"*.example.com"`). When present, all unlisted domains are denied.
  - **`subnets`** (object) - IP-range-based allow/deny rules.

**Example — use the trusted preset (recommended starting point):**

```json
{
  "sandbox": {
    "enabled": true,
    "networkPolicy": {
      "preset": "trusted"
    }
  }
}
```

**Example — trusted preset with additional custom domains:**

```json
{
  "sandbox": {
    "enabled": true,
    "networkPolicy": {
      "preset": "trusted",
      "allow": {
        "internal.company.com": [{}],
        "*.internal.corp": [{}]
      }
    }
  }
}
```

**Example — custom allow list with header injection:**

```json
{
  "sandbox": {
    "enabled": true,
    "networkPolicy": {
      "allow": {
        "api.github.com": [{}],
        "registry.npmjs.org": [{}],
        "api.example.com": [
          {
            "transform": [
              {
                "headers": {
                  "Authorization": "Bearer ${API_TOKEN}"
                }
              }
            ]
          }
        ]
      }
    }
  }
}
```

When `networkPolicy.allow` is specified (or expanded from a preset), all domains not in the list are blocked (deny-all). Domains with `transform` rules get TLS termination for header injection; all others pass through as CONNECT tunnels.

### CA Certificate Trust

The egress proxy generates a CA certificate at `~/.cyrus/certs/cyrus-egress-ca.pem` for TLS interception of domains with transform rules. This cert is stable across restarts — once trusted, it stays trusted.

**Automatic (per-session, when `systemWideCert: false`):** Cyrus sets the following env vars automatically for every agent session:

| Env Var | Covers |
|---------|--------|
| `NODE_EXTRA_CA_CERTS` | Node.js, npm, SDK |
| `GIT_SSL_CAINFO` | Git HTTPS |
| `SSL_CERT_FILE` | OpenSSL-based tools, Ruby |
| `REQUESTS_CA_BUNDLE` | Python requests |
| `PIP_CERT` | pip |
| `CURL_CA_BUNDLE` | curl (when compiled against OpenSSL) |
| `CARGO_HTTP_CAINFO` | Rust/Cargo |
| `AWS_CA_BUNDLE` | AWS CLI, boto3 |
| `DENO_CERT` | Deno |

If `NODE_EXTRA_CA_CERTS` is already set in the host environment (e.g., corporate proxy), Cyrus merges both certs into a combined bundle.

**Not covered by env vars (require system-wide trust):**

- **Bun** — uses the system cert store; no env var override
- **.NET (dotnet/nuget)** — uses the system cert store on macOS
- **curl on macOS** — when compiled against SecureTransport (the default), uses the system keychain rather than `CURL_CA_BUNDLE`

For these tools, system-wide trust is required.

**System-wide trust (recommended):** Trust the cert in the OS certificate store, then set `systemWideCert: true` to skip per-session env vars:

```bash
# macOS
sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ~/.cyrus/certs/cyrus-egress-ca.pem

# Linux
sudo cp ~/.cyrus/certs/cyrus-egress-ca.pem /usr/local/share/ca-certificates/cyrus-egress-ca.crt
sudo update-ca-certificates
```

Then update config.json:

```json
{
  "sandbox": {
    "enabled": true,
    "systemWideCert": true
  }
}
```

On startup, Cyrus checks whether the cert is trusted system-wide (macOS keychain or Linux CA certificates) and logs the result:

```
🛡️  CA certificate is trusted system-wide ✓
🛡️  systemWideCert: true — per-session CA cert env vars are skipped (OS cert store handles trust)
```

or, if not yet trusted:

```
[WARN] 🛡️  CA certificate is NOT trusted in the macOS System keychain. To trust (requires sudo):
[WARN] 🛡️  sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ~/.cyrus/certs/cyrus-egress-ca.pem
```

---

## Global Configuration

In addition to repository-specific settings, you can configure global defaults:

### `promptDefaults` (object)

Sets default allowed tools for each prompt type across all repositories. Repository-specific configurations override these defaults.

```json
{
  "promptDefaults": {
    "debugger": {
      "allowedTools": "readOnly"
    },
    "builder": {
      "allowedTools": "safe"
    },
    "scoper": {
      "allowedTools": ["Read", "Glob", "Grep", "WebFetch", "mcp__linear"]
    }
  }
}
```

### `global_setup_script` (string)

Path to a script that runs for all repositories when creating new worktrees. See the main README for details on setup scripts.

---

### `codexSandboxMode`

Controls Codex command execution for issue and chat sessions. Accepted values:

- `workspace-write` (default): retain the existing sandbox and Cyrus filesystem profile when configured.
- `read-only`: use Codex's native read-only sandbox.
- `danger-full-access`: use Codex's native unrestricted mode. Every command in the session can access host files and network; Cyrus filesystem grants and egress sandbox restrictions do not constrain this mode.

```json
{
  "codexSandboxMode": "workspace-write"
}
```

This is an operator setting, independent of `sandbox.enabled`, which controls the
egress proxy. It applies only to Codex; other runners and approval policy are
unchanged. Config reloads affect newly constructed runners, not commands already
in progress. Removing the field restores `workspace-write` for new runners.
Selecting `read-only` or full access takes precedence over a generated filesystem
profile and uses the corresponding native Codex mode.

---

### `antigravity` and `antigravityDefaultModel`

Configure the opt-in Google Antigravity runner, which drives the official
`google-antigravity` Python SDK. It authenticates with a Gemini API key,
Vertex AI, or an OpenAI-compatible local model, and never with consumer
Antigravity logins.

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

Select it per issue with the `antigravity` label, an `antigravity/<model>`
label, or `[agent=antigravity]`. See [ANTIGRAVITY.md](./ANTIGRAVITY.md) for
providers, permissions, and troubleshooting. Changes apply to newly started
runners; removing the `antigravity` block restores its defaults.

---

### `toolApprovalMode`

Controls how tool calls are approved in Claude, Codex, and Antigravity issue sessions (Linear,
GitHub, GitLab) and chat sessions (Slack, Zulip). Accepted values:

- `allowlist` (default when omitted): existing behavior. The resolved allowed-tool
  lists pre-approve tools.
- `auto`: provider-native automatic review.
  - **Claude** runs with `permissionMode: "auto"`: Claude's classifier approves or
    denies calls. The ordinary allowed-tool list is not pre-approved, so those
    calls are reviewed too. Any call the classifier cannot decide is denied
    because no one is available to approve it interactively. `AskUserQuestion`
    still goes to the Linear question flow.
  - **Codex** threads start and resume with `approvalPolicy: "on-request"` and
    `approvalsReviewer: "auto_review"`, the equivalent of `codex --approve-for-me`.
    Codex's reviewer decides on sandbox escalations. The existing sandbox and
    filesystem/network profile stay in place, and `danger-full-access` is lowered
    to `workspace-write` in this mode. Cyrus denies any approval, permission-grant,
    elicitation, or user-input request that still reaches it for an auto thread.
    It never accepts one automatically. If the Codex version does not confirm
    `auto_review`, a warning is logged and those requests are still denied.
  - **Antigravity** uses the SDK's native `policy.auto()` safety assessment for shell,
    URL, and web-search calls. The ordinary allowlist does not pre-approve them, and
    flagged or unassessable calls are denied. File writes stay limited to the worktree
    and MCP tools stay scoped by the allowlist. This needs the `gemini-api` or `vertex`
    provider. With a local `openai-compatible` model the SDK has no safety evaluator,
    so those calls are denied and a notice is posted. See [ANTIGRAVITY.md](./ANTIGRAVITY.md#automatic-tool-approval-toolapprovalmode-auto).

```json
{
  "toolApprovalMode": "auto"
}
```

In `auto` mode the following still apply: `disallowedTools` / `defaultDisallowedTools`,
home-directory read denials, MCP server scope (Codex still uses `allowedTools` to choose
which MCP tools are enabled), and sandbox settings. These stay on the allowlist:

- sessions whose tools come from a prompt-specific policy (`labelPrompts.<type>` or
  `promptDefaults.<type>` `allowedTools`/`disallowedTools`, e.g. a `readOnly` scoper)
- Gemini, Cursor, and OpenCode runners

Config reloads affect newly constructed runners, including resumed chat sessions.
An active chat runner keeps its mode until it is recreated. Pre-warmed Claude sessions
(`CYRUS_ENABLE_WARM_SESSIONS`) are not used in `auto` mode: prewarming is skipped,
existing warm instances are closed when the mode switches to `auto`, and auto
sessions always start a fresh, fully protected query. Codex runs auto and
allowlist threads on separate app-server processes.


## Tool Configuration Priority

When determining allowed tools, Cyrus follows this priority order:

1. Repository-specific prompt configuration (`labelPrompts.debugger.allowedTools`)
2. Global prompt defaults (`promptDefaults.debugger.allowedTools`)
3. Repository-level allowed tools (`allowedTools`)
4. Global default allowed tools
5. Safe tools fallback (all tools except Bash)

---

## Example Configuration

```json
{
  "promptDefaults": {
    "debugger": {
      "allowedTools": "readOnly"
    },
    "builder": {
      "allowedTools": "safe"
    }
  },
  "repositories": [{
    "id": "workspace-123456",
    "name": "my-app",
    "repositoryPath": "/path/to/repo",
    "allowedTools": ["Read", "Edit", "Bash(git:*)", "Bash(gh:*)", "Task"],
    "mcpConfigPath": "./mcp-config.json",
    "teamKeys": ["BACKEND"],
    "projectKeys": ["API Service", "Backend Infrastructure"],
    "routingLabels": ["backend", "api", "infrastructure"],
    "labelPrompts": {
      "debugger": {
        "labels": ["Bug", "Hotfix"],
        "allowedTools": "all"
      },
      "builder": {
        "labels": ["Feature"]
      },
      "scoper": {
        "labels": ["RFC", "Design"]
      }
    }
  }]
}
```

---

## Core Repository Fields

Each repository configuration includes these required fields:

- `id` - Unique identifier for the repository
- `name` - Repository name
- `repositoryPath` - Absolute path to the repository on disk
- `baseBranch` - Default branch for the repository (e.g., "main")
- `githubUrl` - GitHub repository URL (e.g., `"https://github.com/org/repo"`) — used for webhook matching and routing
- `gitlabUrl` - GitLab repository URL (e.g., `"https://gitlab.com/group/project"`) — used for webhook matching and routing
- `workspaceBaseDir` - Directory for git worktrees
- `isActive` - Whether the repository is active
- `linearWorkspaceId` - Linear workspace UUID (references a key in `linearWorkspaces`)

These fields are managed automatically during setup. For self-hosted instances, use the `cyrus self-auth-linear` and `cyrus self-add-repo` commands.

### GitHub App review requests

Starting with the planned `cyrus-ai` 0.2.77 release, `githubReviewAppPolicies` grants selected GitHub Apps permission to trigger change-request reviews. No apps are allowed by default. Hosted manages these policies per organization; self-managed configurations can set them explicitly:

```json
{
  "prReviewTrigger": true,
  "githubReviewAppPolicies": [
    {
      "installationId": "123456",
      "organization": "your-org",
      "appIds": [20150]
    }
  ]
}
```

Set `includeSuggestions: true` on an organization policy to also process submitted `COMMENTED` reviews with inline findings from its allowed apps. It defaults to false. Cyrus verifies the reviewer and fetches that review’s findings as one batch; status comments, reactions, empty reviews and human commented reviews do not trigger it. The master `prReviewTrigger` still applies.


`installationId` is the receiving Cyrus installation. `appIds` contains GitHub **App IDs**, not installation IDs or bot user IDs. The runtime matches both installation and organization, verifies the review author's Bot node and GitHub App identity, and only acts on `changes_requested` reviews when `prReviewTrigger` permits them. Unverifiable apps, self reviews, and API errors are denied. Comment @mention behavior is unchanged. An empty or removed policy list revokes access on config reload.

For discovery in Hosted, the Cyrus GitHub App owner must set **Permissions & events → Organization permissions → Administration → Read-only** (`organization_administration: read`) and save. This is not repository Administration. An owner of **each organization** must then accept the new permission request under that organization's installed GitHub Apps settings; one organization's approval does not cover others. Keep the existing **Pull request review** webhook subscription enabled. Newly generated manifests include the permission; existing app registrations require a manual settings update. Manual App ID entry remains available if discovery is unavailable or approval is pending.
