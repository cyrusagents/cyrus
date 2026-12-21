// Exercise the shared Linear worker path with recorded-shape provider responses.
// Git fetch and worktree operations are real, using a local SSH stand-in.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { EdgeWorker } from "cyrus-edge-worker";

const home = await mkdtemp(join(tmpdir(), "forge-drive-"));
const upstream = join(home, "upstream");
const git = (cwd, ...args) =>
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
async function script(name, body) {
	await writeFile(join(home, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
}
try {
	git(home, "init", "-b", "main", upstream);
	git(upstream, "config", "user.email", "test@example.com");
	git(upstream, "config", "user.name", "Test");
	git(upstream, "config", "commit.gpgsign", "false");
	await writeFile(join(upstream, ".gitignore"), "local.cfg\n");
	await writeFile(join(upstream, ".worktreeinclude"), "local.cfg\n");
	await writeFile(
		join(upstream, "cyrus-setup.sh"),
		"#!/bin/sh\ncat local.cfg >> marker\n",
		{ mode: 0o755 },
	);
	git(upstream, "add", ".");
	git(upstream, "commit", "-m", "base");
	git(upstream, "switch", "-c", "topic");
	git(upstream, "commit", "--allow-empty", "-m", "feature");
	const sha = git(upstream, "rev-parse", "HEAD");
	git(upstream, "switch", "main");
	await script(
		"offline-ssh",
		`if [ -n "$TEST_GATE" ]; then
 touch "$TEST_GATE.started"
 while [ ! -f "$TEST_GATE.release" ]; do sleep 0.05; done
 fi
 exec git-upload-pack "$TEST_UPSTREAM"`,
	);
	process.env.TEST_UPSTREAM = upstream;
	process.env.GIT_SSH_COMMAND = `"${join(home, "offline-ssh")}"`;
	process.env.GIT_SSH_VARIANT = "ssh";
	process.env.GIT_ALLOW_PROTOCOL = "file:ssh";
	process.env.PATH = `${home}:${process.env.PATH}`;
	delete process.env.GITLAB_ACCESS_TOKEN;
	globalThis.fetch = () => {
		throw new Error("No HTTP calls in the fixture drive");
	};
	const head = { ref: "topic", sha },
		base = { ref: "main" };
	for (const [provider, host, url, cli] of [
		["github", "github.com", "https://github.com/acme/app/pull/17", "gh"],
		[
			"origin",
			"origin.cursor.com",
			"https://cursor.com/codebase/acme/app/pull/17",
			"origin",
		],
		[
			"gitlab",
			"gitlab.com",
			"https://gitlab.com/acme/app/-/merge_requests/17",
			"glab",
		],
	]) {
		const repoIdentity = { full_name: "acme/app" };
		const result =
			provider === "github"
				? {
						state: "open",
						head: { ...head, repo: repoIdentity },
						base: { ...base, repo: repoIdentity },
					}
				: provider === "origin"
					? { state: "open", head, base, number: "17", webUrl: url }
					: {
							state: "opened",
							iid: 17,
							source_project_id: 5,
							target_project_id: 5,
							web_url: url,
							source_branch: "topic",
							target_branch: "main",
							sha,
						};
		await script(cli, `echo '${JSON.stringify(result)}'`);
		const repositoryPath = join(home, `clone-${provider}`);
		git(home, "clone", upstream, repositoryPath);
		await writeFile(join(repositoryPath, "local.cfg"), "setup-once");
		const remote = `ssh://git@${host}:2222/acme/app.git`;
		git(repositoryPath, "remote", "set-url", "origin", remote);
		const repo = {
			id: provider,
			name: "app",
			[`${provider}Url`]: remote,
			repositoryPath,
			workspaceBaseDir: home,
			linearWorkspaceId: "ws",
			baseBranch: "main",
			isActive: true,
		};
		const worker = new EdgeWorker({
			platform: "cli",
			repositories: [repo],
			cyrusHome: home,
			serverHost: "127.0.0.1",
			serverPort: 0,
		});
		worker.resolveGitHubToken = async () => undefined;
		const calls = [];
		worker.startLinearPullRequestRunner = async (
			session,
			_repo,
			binding,
			_prompt,
			_workspace,
			resume,
		) => {
			assert.equal(binding.provider, provider);
			assert.equal(git(session.workspace.path, "rev-parse", "HEAD"), sha);
			assert.equal(
				git(session.workspace.path, "branch", "--show-current"),
				"topic",
			);
			assert.equal(
				await readFile(join(session.workspace.path, "marker"), "utf8"),
				"setup-once",
			);
			calls.push(resume);
		};
		worker.issueTrackers.set("ws", {
			async createAgentActivity({ content }) {
				if (content.type === "error") console.error(content.body);
				return { success: true };
			},
		});
		const webhook = {
			type: "AgentSessionEvent",
			organizationId: "ws",
			action: "created",
			agentSession: {
				id: provider,
				pullRequestId: "p",
				context: [{ type: "PullRequest", id: "p" }],
				creator: { id: "u", name: "Test" },
			},
			agentActivity: { content: { type: "prompt", body: "Check the PR" } },
			promptContext: `<pull-request-context><pull-request id="p" number="17"><url>${url}</url></pull-request></pull-request-context>`,
		};
		// Stop inside the real checkout, then start a new session on the same PR.
		const gate = join(home, `${provider}-gate`);
		process.env.TEST_GATE = gate;
		const interrupted = worker.handleWebhook(
			{
				...webhook,
				agentSession: {
					...webhook.agentSession,
					id: `${provider}-interrupted`,
				},
			},
			[repo],
		);
		try {
			for (let i = 0; i < 200 && !existsSync(`${gate}.started`); i++)
				await delay(25);
			assert.ok(existsSync(`${gate}.started`));
			await worker.handleWebhook(
				{
					...webhook,
					action: "prompted",
					agentSession: {
						...webhook.agentSession,
						id: `${provider}-interrupted`,
					},
					agentActivity: {
						signal: "stop",
						content: { type: "prompt", body: "" },
					},
				},
				[repo],
			);
		} finally {
			await writeFile(`${gate}.release`, "");
			delete process.env.TEST_GATE;
			await interrupted;
		}
		assert.deepEqual(calls, []);
		assert.ok(git(repositoryPath, "worktree", "list").includes("[topic]"));
		await worker.handleWebhook(webhook, [repo]);
		await worker.handleWebhook(
			{ ...webhook, action: "prompted", promptContext: undefined },
			[repo],
		);
		assert.deepEqual(calls, [false, true]);
		assert.equal(git(repositoryPath, "branch", "--show-current"), "main");
		await worker.getSharedApplicationServer().getFastifyInstance().close();
		console.log("PASS", provider, "checkout and follow-up");
	}
} finally {
	await rm(home, { recursive: true, force: true });
}
