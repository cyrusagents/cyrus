# Git & Azure DevOps Setup

Cyrus can use Azure Repos (Azure DevOps Services) as a git host: it pushes branches, opens and updates pull requests through its own `azure-devops` MCP tools, and answers pull request comments that mention its account. This guide explains how to configure the service account, environment variables, repository config and the service hook.

---

## Requirements

- **Azure DevOps Services** (`https://dev.azure.com/{org}`). Legacy `https://{org}.visualstudio.com/...` URLs are accepted and normalized.
- **Azure DevOps Server (on-premises) is not supported.**
- No `az` CLI is needed. The pull request tooling is built in (ported from [`microsoft/azure-devops-mcp`](https://github.com/microsoft/azure-devops-mcp), MIT; see `packages/azure-devops-event-transport/THIRD_PARTY_NOTICES.md`).

---

## Understanding Permissions

**Important:** Cyrus operates with the permissions of the Personal Access Token (PAT) you give it.

- Pull requests and comments are created under the PAT owner's account.
- Git commits use your local Git identity (`git config user.name` / `user.email`).
- Anything that lets the agent run `git push` also lets it read the token (for example `git credential fill`). The PAT is never written to `.git/config`, remote URLs, files or logs, but use a dedicated, least-privilege account.

---

## Service Account and PAT

1. Create (or pick) a dedicated Azure DevOps user for Cyrus with a **Basic** license and access to the projects and repositories it should work on.
2. As that user, create a PAT at **User settings > Personal access tokens** with these scopes:
   - **Code: Read & Write**
   - **Pull Request Threads: Read & Write**
3. Set an expiration you can track. PATs expire; rotate before the date and restart Cyrus (see below).

Cyrus resolves its identity (id and display name) from the PAT through `connectionData`. Reviewers mention the service account by its **display name**.

---

## Environment Variables

Add these to `~/.cyrus/.env` (or the environment of the Cyrus process):

| Variable | Required | Purpose |
|---|---|---|
| `AZURE_DEVOPS_PAT` | Yes, if any repository has `azureDevOpsUrl` | REST API, MCP tools and the git credential helper |
| `AZURE_DEVOPS_WEBHOOK_SECRET` | Yes, to receive comment events | Checked against the `X-Cyrus-Webhook-Secret` header of the service hook |

The organization comes from each repository's `azureDevOpsUrl`.

Without `AZURE_DEVOPS_PAT`: the webhook is not registered, the MCP server is not injected, the credential helper is not installed and Cyrus logs a warning at boot. GitHub and GitLab are unaffected. Without `AZURE_DEVOPS_WEBHOOK_SECRET`: pull request creation still works, but the webhook is not registered (warning at boot).

The PAT is not written into the MCP server config (some runners, such as Gemini, persist MCP `env` into files inside the worktree). Cyrus passes only `AZURE_DEVOPS_ORG` there; the MCP server process inherits `AZURE_DEVOPS_PAT` from the Cyrus session environment.

**Restart Cyrus after setting or rotating either variable.** The PAT is read once per organization and the webhook route is registered at startup.

---

## Repository Config

Add `azureDevOpsUrl` to the repository entry in `~/.cyrus/config.json`:

```json
{
  "azureDevOpsUrl": "https://dev.azure.com/org/proj/_git/repo"
}
```

Repository tags such as `[repo=...]` in issue descriptions are matched case-insensitively against `repo`, `Project/repo` and `org/Project/repo`. A plain `[repo=name]` matches **every** configured Azure DevOps repository with that name across projects (a project's default repository shares the project name, so this is common); prefer `[repo=Project/repo]`.

`cyrus self-add-repo <url>` fills this in automatically when the URL points to `dev.azure.com` or `visualstudio.com`, and it clones using the credential helper below. See [CONFIG_FILE.md](CONFIG_FILE.md).

---

## Git Authentication

When `AZURE_DEVOPS_PAT` is set, Cyrus installs a credential helper in the **local `.git/config`** of each Azure DevOps repository (worktrees inherit it), for `https://dev.azure.com` and `https://*.visualstudio.com`.

- The helper contains no secret. It reads `AZURE_DEVOPS_PAT` from the environment of the git process and **only answers when that variable is set**.
- It resets helpers inherited from global/system config (for example Git Credential Manager) for those hosts only, in those repositories. Your `~/.gitconfig` is not changed.
- If pushes fail inside a session, check that `AZURE_DEVOPS_PAT` reaches the runner's environment.

---

## Service Hook

In Azure DevOps: **Project Settings > Service hooks > Create subscription > Web Hooks**.

1. Trigger on event **Pull request commented on**. Optionally filter by repository.
2. URL: `https://<your-public-host>/azure-devops-webhook` (see [CLOUDFLARE_TUNNEL.md](CLOUDFLARE_TUNNEL.md) for exposing a self-hosted instance).
3. HTTP headers: `X-Cyrus-Webhook-Secret: <value of AZURE_DEVOPS_WEBHOOK_SECRET>`.
4. Use the **Test** button, then confirm a `200` response.

---

## Usage

- **Pull requests from Linear issues:** the `verify-and-ship` skill pushes the branch, finds or creates a draft PR with the `azure-devops` MCP tools, and updates the description at the end. Cyrus adds the `<!-- generated-by-cyrus -->` marker automatically.
- **Comments:** mention the service account in a PR comment (by display name). Cyrus likes the comment as an acknowledgement, runs a session on the PR's source branch and replies in the same thread.
- Comments are deduplicated for 10 minutes per comment id, so edits and service hook redeliveries do not start new sessions.

### MCP tools

| Tool | Actions |
|---|---|
| `repo_pull_request` | `get`, `list` |
| `repo_pull_request_write` | `create`, `update` (the Cyrus marker is added automatically; `sourceBranch` cannot change on update) |
| `repo_pull_request_thread` | `list`, `list_comments` |
| `repo_pull_request_thread_write` | `create`, `reply`, `update_status` |

---

## Allowed Tools

`mcp__azure-devops` is part of the default allowed tools. Teams with a custom allowed-tools list must add `mcp__azure-devops` themselves.

---

## Limitations

- One Azure DevOps organization per session.
- No reaction to pipeline/build failures.
- No Azure Boards (work items) yet.
- Azure DevOps Server (on-premises) is not supported.

---

## Troubleshooting

| Symptom | What to check |
|---|---|
| `401` / `403` from the API | PAT expired, wrong account, or missing **Code (Read & Write)** / **Pull Request Threads (Read & Write)** scopes |
| Comment gets no response | Secret mismatch (webhook returns 401); service account not mentioned by display name; repository not matched. See the log messages below |
| Changed the PAT or secret and nothing happened | Restart Cyrus |
| `git push` or `git fetch` fails | `AZURE_DEVOPS_PAT` is not in the environment of the runner/Cyrus process; the helper does not answer without it |

### Ignored comments

Every ignored comment is logged as `Ignoring Azure DevOps comment: <reason>`. These reasons log at **warn** and indicate misconfiguration:

| Reason | Meaning |
|---|---|
| `unrecognized remote URL: <url>` | The payload's repository URL is not a `dev.azure.com` / `visualstudio.com` URL (typical for on-premises Server or unusual remotes) |
| `no repository configured for <url>` | No configured repository has a matching `azureDevOpsUrl` |
| `bot identity unknown for org <org>` | Cyrus could not resolve the service account from the PAT (invalid or expired PAT) |
| `thread id not found in comment links` | The payload did not include a usable thread link |
| `pull request source branch missing` | The payload had no source branch |

These reasons log at **debug** only (enable debug logging to see them): the comment was written by the bot itself, is not a text comment, does not mention the bot, was already handled, or the event is not a pull request comment.

---

## Security Considerations

- Use a dedicated service account with the minimum scopes listed above.
- The PAT is not stored in git config, remote URLs or logs.
- The API client refuses to send credentials to any host other than `dev.azure.com`.
- **Audit PRs:** Cyrus-authored pull requests carry a `<!-- generated-by-cyrus -->` marker.
