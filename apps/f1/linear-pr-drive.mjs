// Provider-free F1 drive. Exercise the real worker, routing and activity poster
// with a recording Linear tracker. No issue, repository access or model needed.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EdgeWorker } from "cyrus-edge-worker";

const home = await mkdtemp(join(tmpdir(), "linear-pr-drive-"));
const repo = {
	id: "other",
	name: "test",
	githubUrl: "https://github.com/example/project",
	linearWorkspaceId: "another-workspace",
	repositoryPath: home,
	workspaceBaseDir: home,
	baseBranch: "main",
	isActive: true,
};
const worker = new EdgeWorker({
	platform: "cli",
	repositories: [repo],
	cyrusHome: home,
	serverPort: 0,
	serverHost: "127.0.0.1",
});
const app = worker.getSharedApplicationServer().getFastifyInstance();
const activities = [];
worker.issueTrackers.set("ws", {
	async createAgentActivity(input) {
		activities.push(input.content);
		return { success: true };
	},
});
const webhook = {
	type: "AgentSessionEvent",
	action: "created",
	organizationId: "ws",
	agentSession: {
		id: "session",
		context: [{ type: "PullRequest", id: "p" }],
		pullRequestId: "p",
	},
	agentActivity: { content: { type: "prompt", body: "Resolve conflicts" } },
	promptContext:
		'<pull-request-context><pull-request id="p" number="17"><title>Test</title><url>https://github.com/example/project/pull/17</url></pull-request></pull-request-context>',
};
try {
	await app.listen({ host: "127.0.0.1", port: 0 });
	await worker.handleWebhook(webhook, [repo]);
	assert.deepEqual(
		activities.map((a) => a.type),
		["thought", "error"],
	);
	assert.match(activities[1].body, /no repository configured/);
	assert.ok(!worker.agentSessionManager.getSession("session"));
	await worker.handleWebhook(
		{ ...webhook, action: "prompted", promptContext: undefined },
		[repo],
	);
	assert.equal(activities[2].type, "error");
	assert.match(activities[2].body, /new session/);
	console.log(
		"PASS: PR acknowledged, cross-workspace routing refused, missing continuation handled",
	);
} finally {
	await app.close();
	await rm(home, { recursive: true, force: true });
}
