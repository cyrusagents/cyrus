# Starting Cyrus from Linear Reviews

Start **Fix conflicts with agent** from a pull request in Linear and choose Cyrus. A linked issue is optional. The runner needs a repository in the same Linear workspace, read access to the review, and Git access to the branch. Pushing a resolution requires write access.

| Provider | Repository field in config.json | How the runner reads the review |
| --- | --- | --- |
| GitHub | `githubUrl` e.g. `https://github.com/acme/app` | Existing GitHub token, signed-in `gh`, or public API |
| GitLab | `gitlabUrl` e.g. `https://gitlab.com/acme/team/app` | `glab auth login --hostname gitlab.com` or existing `GITLAB_ACCESS_TOKEN` for GitLab.com. For self-managed instances sign in with glab for the configured host. |
| Cursor Origin | `originUrl` e.g. `https://origin.cursor.com/acme/app.git` | Install the [Origin CLI](https://cursor.com/docs/origin/cli) and run `origin auth login` as the runner user. |

Use the repository's own clone URL for the Git remote named `origin`. Both fetch and push must target that repository. A GitHub mirror does not substitute for an Origin repository. Only open reviews with a branch in the same repository are supported. Cyrus checks the fetched commit against the provider before starting work.

Follow up in the same Linear thread. If the saved target is missing, the PR was retargeted, or the repository configuration changed, start a new session from the PR. Preserve any local changes before retrying a dirty worktree.
