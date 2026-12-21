# Linear pull request sessions without an issue

Runtime change in 5234c69d764e0155c29bf0ca6847bcc31ed3c304.

## Repeatable F1 check

Run `pnpm build` then `node apps/f1/linear-pr-drive.mjs`. The drive starts a real worker with a recording Linear tracker and calls the webhook handler directly. It supplies a matching repository URL in another workspace only.

Observed a thought followed by a configuration error, no session created, and an explicit error on a follow-up lacking a saved target. This check uses no provider credentials or model. Run `pnpm --filter cyrus-edge-worker test:run linear-pr-worktree linear-pull-request-session` for the routing, continuation and temporary Git repository tests (26 passed).

## Live internal check

1. Create a disposable same-repository PR with separate base and head branches adding different lines to the same file. Verify GitHub reports a conflict.
2. Run the patched worker. In Linear Reviews, choose **Fix conflicts with agent** and select Cyrus without linking an issue.
3. Observe the initial acknowledgment, tool activities and final response in Linear. Verify the remote head has both parents, preserves both lines and is mergeable.
4. Restart the worker and ask for the commit and file contents in the same conversation. Compare with GitHub.

All four steps passed with Codex. The worker was restored, the PR closed without merging and the temporary branches removed. The live build preceded a formatting-only rewrite of the in-flight key from concatenation to a template literal. This tested the PR workflow in our workspace. It did not reproduce a customer issue assignment or exercise a production release.

## Provider extension

After building, run `node apps/f1/linear-forge-drive.mjs` on macOS or Linux. All three cases passed. Each creates a local upstream repository and feeds a structured Linear session and a follow-up without prompt context to EdgeWorker. The provider CLIs return fixtures based on the GitHub, GitLab and Origin APIs. An isolated SSH stand-in runs git-upload-pack locally. Real Git fetch, head checks, worktree creation, provider binding and continuation run up to a recording runner. The original checkout remains on main.

The earlier live test used GitHub. The GitLab and Origin fixtures adapt its Linear envelope and do not establish what those integrations deliver in a live workspace. No real GitLab or Origin accounts, model, or push were used in this drive.

## Failure handling

Run `pnpm --filter cyrus-edge-worker test:run linear-pr- linear-pull-request-session`. The 44 focused tests include an injected GitLab 403, conflicting IDs, a full disk during checkout and resume, thrown exceptions, and failed Linear activity delivery. A recording error reporter verifies that diagnostics reach the runtime reporter without the raw error, stderr or command. No live Sentry or customer events were generated for these checks.
