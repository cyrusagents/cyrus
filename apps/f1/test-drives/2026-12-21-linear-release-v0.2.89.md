# Cyrus 0.2.89 release verification

The release candidate built from 5fdbd088dbc05c508a4397a9e0be291639f93bab
includes the Linear session and checkout changes in #1672 and #1673, the
Claude SDK updates in #1674, and the Vite test dependency patch in #1667.

## Linear routing and activities

After pnpm install and pnpm build, node apps/f1/linear-pr-drive.mjs passed.
The real EdgeWorker acknowledged the pull request, refused a repository in
another workspace, and handled a continuation with no session.

## Checkout, Stop and retry

node apps/f1/linear-forge-drive.mjs passed for GitHub, Cursor Origin and
GitLab. A stop during setup prevented a runner call. On retry the worker
checked out the expected commit, copied the ignored configuration and ran
the setup script. The follow-up resumed the session. The original repository
remained on main.

Both drives used simulated provider responses and local Git repositories.
They exercised the worker without contacting a live model or provider.
The SDK changes are also covered by the runner suites. The Vite dependency
change passed pnpm audit --audit-level low.
