import { checkoutLinearPullRequest } from "../src/linear-pr-worktree.js";

vi.mock("../src/linear-pr-worktree.js");

import { LinearClient } from "@linear/sdk";
import { LinearEventTransport } from "cyrus-linear-event-transport";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSessionManager } from "../src/AgentSessionManager.js";
import { EdgeWorker } from "../src/EdgeWorker.js";
import { SharedApplicationServer } from "../src/SharedApplicationServer.js";
import type { EdgeWorkerConfig, RepositoryConfig } from "../src/types.js";
import { realPromptContext } from "./fixtures/linear-pull-request-context.js";
import { TEST_CYRUS_HOME } from "./test-dirs.js";

vi.mock("fs/promises");
vi.mock("@linear/sdk");
vi.mock("cyrus-linear-event-transport");
vi.mock("../src/AgentSessionManager.js");
vi.mock("../src/SharedApplicationServer.js");
vi.mock("cyrus-core", async (importOriginal) => {
	const actual = (await importOriginal()) as any;
	return {
		...actual,
		PersistenceManager: vi.fn().mockImplementation(function () {
			return {
				loadEdgeWorkerState: vi.fn().mockResolvedValue(null),
				saveEdgeWorkerState: vi.fn().mockResolvedValue(undefined),
			};
		}),
	};
});

const PR_ID = "11111111-2222-4333-8444-555555555555";
const SESSION_ID = "agent-session-1";

describe("EdgeWorker - issue-less Linear PullRequest sessions", () => {
	let edgeWorker: any;
	let sessions: Map<string, any>;
	let activities: Array<{ type: string; body: string }>;
	let startRunner: any;

	const repo = (over: Partial<RepositoryConfig> = {}): RepositoryConfig => ({
		id: "hosted",
		name: "cyrus-hosted",
		repositoryPath: "/test/repo",
		workspaceBaseDir: "/test/workspaces",
		baseBranch: "main",
		linearWorkspaceId: "ws",
		githubUrl: "https://github.com/cyrusagents/cyrus-hosted",
		isActive: true,
		...over,
	});

	const createdWebhook = (
		promptContext: string | undefined = realPromptContext,
	) => ({
		type: "AgentSessionEvent",
		action: "created",
		organizationId: "ws",
		createdAt: "2026-12-20T00:00:00Z",
		pullRequestId: PR_ID,
		promptContext,
		agentActivity: {
			content: {
				type: "prompt",
				body: "Resolve the pull request merge conflicts.",
			},
		},
		agentSession: {
			id: SESSION_ID,
			creatorId: "user-1",
			creator: { id: "user-1", name: "Test User" },
			pullRequestId: PR_ID,
			context: [{ type: "PullRequest", id: PR_ID }],
		},
	});

	const promptedWebhook = (body: string, signal?: string) => ({
		type: "AgentSessionEvent",
		action: "prompted",
		organizationId: "ws",
		createdAt: "2026-12-20T00:00:00Z",
		agentActivity: { signal, content: { type: "prompt", body } },
		agentSession: {
			id: SESSION_ID,
			creator: { id: "user-1", name: "Test User" },
			pullRequestId: PR_ID,
			context: [{ type: "PullRequest", id: PR_ID }],
		},
	});

	const setup = (repositories: RepositoryConfig[]) => {
		const config: EdgeWorkerConfig = {
			proxyUrl: "http://localhost:3000",
			cyrusHome: TEST_CYRUS_HOME,
			repositories,
			linearWorkspaces: { ws: { linearToken: "t" } },
		};
		edgeWorker = new EdgeWorker(config);
		vi.spyOn(edgeWorker, "postLinearPullRequestActivity").mockImplementation(
			async (...args: any[]) => {
				activities.push({ type: args[2], body: args[3] });
			},
		);
		vi.spyOn(edgeWorker, "fetchAndValidateLinearPullRequest").mockResolvedValue(
			{
				ok: true,
				headRef: "feature",
				baseRef: "main",
				title: "Shape probe",
			},
		);
		vi.mocked(checkoutLinearPullRequest).mockReset().mockResolvedValue({
			path: "/test/workspaces/PR-1642",
			isGitWorktree: true,
			finishSetup: undefined,
		});
		startRunner = vi
			.spyOn(edgeWorker, "startLinearPullRequestRunner")
			.mockResolvedValue(undefined);
	};

	beforeEach(() => {
		vi.clearAllMocks();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		sessions = new Map();
		activities = [];
		vi.mocked(AgentSessionManager).mockImplementation(function () {
			return {
				createCyrusAgentSession: vi.fn(
					(id, issueId, issue, workspace, platform, repos) => {
						const s = {
							id,
							issueId,
							issue,
							workspace,
							platform,
							repositories: repos,
						};
						sessions.set(id, s);
						return s;
					},
				),
				getSession: vi.fn((id: string) => sessions.get(id)),
				setActivitySink: vi.fn(),
				addAgentRunner: vi.fn(),
				requestSessionStop: vi.fn(),
				createResponseActivity: vi.fn(),
				getAllSessions: () => [...sessions.values()],
				getSessionsByIssueId: vi.fn().mockReturnValue([]),
				serializeState: vi.fn().mockReturnValue({ sessions: {}, entries: {} }),
				restoreState: vi.fn(),
				on: vi.fn(),
			} as any;
		});
		vi.mocked(SharedApplicationServer).mockImplementation(function () {
			return {
				start: vi.fn(),
				stop: vi.fn(),
				getFastifyInstance: vi.fn().mockReturnValue({ post: vi.fn() }),
				getWebhookUrl: vi.fn(),
				registerOAuthCallbackHandler: vi.fn(),
			} as any;
		});
		vi.mocked(LinearEventTransport).mockImplementation(function () {
			return {
				register: vi.fn(),
				on: vi.fn(),
				removeAllListeners: vi.fn(),
			} as any;
		});
		vi.mocked(LinearClient).mockImplementation(function () {
			return { users: { me: vi.fn().mockResolvedValue({ id: "u" }) } } as any;
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each([
		{
			provider: "gitlab",
			url: "https://gitlab.com/acme/group/app/-/merge_requests/1642",
			config: { gitlabUrl: "git@gitlab.com:acme/group/app.git" },
		},
		{
			provider: "origin",
			url: "https://cursor.com/codebase/acme/app/pull/1642",
			config: { originUrl: "https://origin.cursor.com/acme/app.git" },
		},
	])("binds and resumes $provider only on the configured provider", async ({
		provider,
		url,
		config,
	}) => {
		const target = repo({ id: "target", githubUrl: undefined, ...config });
		setup([repo({ githubUrl: "https://github.com/acme/app" }), target]);
		const ctx = realPromptContext.replace(
			"https://github.com/cyrusagents/cyrus-hosted/pull/1642",
			url,
		);
		await edgeWorker.handleWebhook(
			createdWebhook(ctx),
			edgeWorker.config.repositories,
		);
		expect(sessions.get(SESSION_ID).metadata.linearPullRequest).toMatchObject({
			provider,
			url,
			repositoryId: "target",
		});
		await edgeWorker.handleWebhook(promptedWebhook("Verify"), []);
		expect(startRunner).toHaveBeenCalledTimes(2);
		expect(startRunner.mock.calls[1][5]).toBe(true);
		edgeWorker.repositories.set(
			"target",
			repo({ id: "target", githubUrl: "https://github.com/acme/app" }),
		);
		await edgeWorker.handleWebhook(promptedWebhook("Again"), []);
		expect(startRunner).toHaveBeenCalledTimes(2);
		expect(activities.at(-1)?.type).toBe("error");
	});
	it("acknowledges, binds the canonical PR workspace, and starts a runner", async () => {
		setup([repo()]);
		const routeSpy = vi.spyOn(
			edgeWorker.repositoryRouter,
			"determineRepositoryForWebhook",
		);

		await edgeWorker.handleWebhook(
			createdWebhook(),
			edgeWorker.config.repositories,
		);

		expect(activities[0]?.type).toBe("thought");
		expect(routeSpy).not.toHaveBeenCalled();
		expect(checkoutLinearPullRequest).toHaveBeenCalledWith(
			expect.objectContaining({ id: "hosted" }),
			expect.objectContaining({ headRef: "feature", number: 1642 }),
		);
		const session = sessions.get(SESSION_ID);
		expect(session.platform).toBe("linear");
		expect(session.metadata.linearPullRequest).toEqual({
			provider: "github",
			host: "github.com",
			owner: "cyrusagents",
			repo: "cyrus-hosted",
			number: 1642,
			fullName: "cyrusagents/cyrus-hosted",
			url: "https://github.com/cyrusagents/cyrus-hosted/pull/1642",
			linearPullRequestId: PR_ID,
			repositoryId: "hosted",
			headRef: "feature",
			baseRef: "main",
		});
		expect(startRunner).toHaveBeenCalledTimes(1);
		const [, , , prompt, workspaceId, resume] = startRunner.mock.calls[0];
		expect(prompt).toBe(`<linear_pull_request_context>
${realPromptContext}
</linear_pull_request_context>

<user_request>
Resolve the pull request merge conflicts.
</user_request>`);
		expect(workspaceId).toBe("ws");
		expect(resume).toBe(false);
	});

	it("posts an actionable error and starts nothing when context is not canonical", async () => {
		setup([repo()]);
		await edgeWorker.handleWebhook(
			createdWebhook(
				"fix https://github.com/cyrusagents/cyrus-hosted/pull/1642",
			),
			edgeWorker.config.repositories,
		);
		expect(activities.at(-1)?.type).toBe("error");
		expect(sessions.size).toBe(0);
		expect(startRunner).not.toHaveBeenCalled();
	});

	it("does not use repositories from another Linear workspace", async () => {
		setup([repo({ linearWorkspaceId: "other-ws" })]);
		await edgeWorker.handleWebhook(
			createdWebhook(),
			edgeWorker.config.repositories,
		);
		expect(activities.at(-1)?.type).toBe("error");
		expect(activities.at(-1)?.body).toContain("cyrusagents/cyrus-hosted");
		expect(startRunner).not.toHaveBeenCalled();
	});

	it("refuses ambiguous repository matches", async () => {
		setup([repo(), repo({ id: "dup", name: "dup" })]);
		await edgeWorker.handleWebhook(
			createdWebhook(),
			edgeWorker.config.repositories,
		);
		expect(activities.at(-1)?.type).toBe("error");
		expect(startRunner).not.toHaveBeenCalled();
	});

	it("rejects PRs that fail GitHub validation", async () => {
		setup([repo()]);
		edgeWorker.fetchAndValidateLinearPullRequest.mockResolvedValue({
			ok: false,
			reason: "comes from a fork",
		});
		await edgeWorker.handleWebhook(
			createdWebhook(),
			edgeWorker.config.repositories,
		);
		expect(activities.at(-1)).toEqual({
			type: "error",
			body: "I can't start work on this pull request: comes from a fork.",
		});
		expect(checkoutLinearPullRequest).not.toHaveBeenCalled();
	});

	it("enforces user access policy", async () => {
		setup([repo()]);
		vi.spyOn(edgeWorker, "checkUserAccess").mockReturnValue({
			allowed: false,
			reason: "blocked",
			userName: "Test User",
		});
		const blocked = vi
			.spyOn(edgeWorker, "handleBlockedUser")
			.mockResolvedValue(undefined);
		await edgeWorker.handleWebhook(
			createdWebhook(),
			edgeWorker.config.repositories,
		);
		expect(blocked).toHaveBeenCalled();
		expect(startRunner).not.toHaveBeenCalled();
	});

	it("continues a bound session on prompt without promptContext", async () => {
		setup([repo()]);
		await edgeWorker.handleWebhook(
			createdWebhook(),
			edgeWorker.config.repositories,
		);
		startRunner.mockClear();

		await edgeWorker.handleWebhook(promptedWebhook("Also run the tests"), []);

		expect(startRunner).toHaveBeenCalledTimes(1);
		const [, , , prompt, , resume] = startRunner.mock.calls[0];
		expect(prompt).toBe("<user_request>\nAlso run the tests\n</user_request>");
		expect(resume).toBe(true);
	});

	it("initializes fresh worktrees once, with global and repository setup", async () => {
		setup([repo()]);
		edgeWorker.config.global_setup_script = "/setup";
		const init = vi
			.spyOn(edgeWorker.gitService, "initializeWorktree")
			.mockResolvedValue(undefined);
		vi.mocked(checkoutLinearPullRequest).mockResolvedValueOnce({
			path: "/new",
			isGitWorktree: true,
			finishSetup: vi.fn(),
		});
		await edgeWorker.handleWebhook(createdWebhook(), [repo()]);
		await edgeWorker.handleWebhook(promptedWebhook("continue"), []);
		expect(init).toHaveBeenCalledTimes(1);
		expect(init).toHaveBeenCalledWith(
			repo(),
			"/new",
			expect.objectContaining({ id: `linear-pr-${PR_ID}` }),
			expect.objectContaining({
				globalSetupScript: "/setup",
				onRepoSetupHookEvent: expect.any(Function),
			}),
		);
		expect(init.mock.invocationCallOrder[0]).toBeLessThan(
			startRunner.mock.invocationCallOrder[0],
		);
	});

	it.each([
		true,
		false,
	])("honors stop during checkout and drops queued work (new=%s)", async (fresh) => {
		setup([repo()]);
		if (!fresh) await edgeWorker.handleWebhook(createdWebhook(), [repo()]);
		startRunner.mockClear();
		const checkout = vi.mocked(checkoutLinearPullRequest);
		checkout.mockClear();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		checkout.mockImplementationOnce(async () => {
			await gate;
			return {
				path: "/pending",
				isGitWorktree: true,
				finishSetup: fresh ? vi.fn() : undefined,
			};
		});
		const pending = edgeWorker.handleWebhook(
			fresh ? createdWebhook() : promptedWebhook("resume"),
			[repo()],
		);
		await vi.waitFor(() => expect(checkout).toHaveBeenCalled());
		const queued = edgeWorker.handleWebhook(promptedWebhook("another"), []);
		await edgeWorker.handleWebhook(promptedWebhook("", "stop"), []);
		release();
		await Promise.all([pending, queued]);
		expect(startRunner).not.toHaveBeenCalled();
		expect(checkout).toHaveBeenCalledTimes(1);
		expect(edgeWorker.pendingPRStarts.size).toBe(0);
		expect(activities.at(-1)?.body).toContain("Stopped");
	});

	it("does not lose a creation queued behind a premature prompt", async () => {
		setup([repo()]);
		await Promise.all([
			edgeWorker.handleWebhook(promptedWebhook("too early"), []),
			edgeWorker.handleWebhook(createdWebhook(), [repo()]),
		]);
		expect(startRunner).toHaveBeenCalledTimes(1);
	});
	it("accepts a new prompt while the stopped resume drains", async () => {
		setup([repo()]);
		await edgeWorker.handleWebhook(createdWebhook(), [repo()]);
		startRunner.mockClear();
		const checkout = vi.mocked(checkoutLinearPullRequest);
		checkout.mockClear();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		checkout.mockImplementationOnce(async () => {
			await gate;
			return { path: "/existing", isGitWorktree: true, finishSetup: undefined };
		});
		const pending = edgeWorker.handleWebhook(promptedWebhook("cancel me"), []);
		await vi.waitFor(() => expect(checkout).toHaveBeenCalled());
		await edgeWorker.handleWebhook(promptedWebhook("", "stop"), []);
		const next = edgeWorker.handleWebhook(promptedWebhook("retry now"), []);
		release();
		await Promise.all([pending, next]);
		expect(startRunner).toHaveBeenCalledTimes(1);
		expect(startRunner.mock.calls[0][3]).toContain("retry now");
	});
	it("serializes simultaneous resumes and starts a streaming runner only once", async () => {
		setup([repo()]);
		await edgeWorker.handleWebhook(createdWebhook(), [repo()]);
		startRunner.mockRestore();
		const runner = {
			startStreaming: vi.fn().mockResolvedValue(undefined),
			start: vi.fn(),
			stop: vi.fn(),
			isRunning: () => true,
			supportsStreamingInput: true,
			addStreamMessage: vi.fn(),
		};
		vi.spyOn(edgeWorker, "buildAgentRunnerConfig").mockResolvedValue({
			config: {},
			runnerType: "claude",
		});
		vi.spyOn(edgeWorker, "createRunnerForType").mockReturnValue(runner);
		vi.spyOn(edgeWorker, "savePersistedState").mockResolvedValue(undefined);
		edgeWorker.agentSessionManager.addAgentRunner.mockImplementation(
			(id: string, r: unknown) => {
				sessions.get(id).agentRunner = r;
			},
		);
		await Promise.all(
			["first", "second"].map((body) =>
				edgeWorker.handleWebhook(promptedWebhook(body), []),
			),
		);
		expect(runner.startStreaming).toHaveBeenCalledTimes(1);
		expect(runner.startStreaming).toHaveBeenCalledWith(
			expect.stringContaining("first"),
		);
		expect(runner.start).not.toHaveBeenCalled();
		expect(runner.addStreamMessage).toHaveBeenCalledWith("second");
		runner.addStreamMessage.mockImplementation(() => {
			throw new Error("closed");
		});
		await edgeWorker.handleWebhook(promptedWebhook("third"), []);
		expect(activities.at(-1)?.body).toContain("resend");
		expect(runner.stop).not.toHaveBeenCalled();
		expect(runner.startStreaming).toHaveBeenCalledTimes(1);
	});

	it("streams prompts into a running runner", async () => {
		setup([repo()]);
		await edgeWorker.handleWebhook(
			createdWebhook(),
			edgeWorker.config.repositories,
		);
		const addStreamMessage = vi.fn();
		sessions.get(SESSION_ID).agentRunner = {
			isRunning: () => true,
			supportsStreamingInput: true,
			addStreamMessage,
		};
		startRunner.mockClear();
		await edgeWorker.handleWebhook(promptedWebhook("Keep going"), []);
		expect(addStreamMessage).toHaveBeenCalledWith("Keep going");
		expect(startRunner).not.toHaveBeenCalled();
	});

	it("refuses to continue when the PR head branch changed", async () => {
		setup([repo()]);
		await edgeWorker.handleWebhook(
			createdWebhook(),
			edgeWorker.config.repositories,
		);
		startRunner.mockClear();
		edgeWorker.fetchAndValidateLinearPullRequest.mockResolvedValue({
			ok: true,
			headRef: "renamed",
			baseRef: "main",
			title: "",
		});
		await edgeWorker.handleWebhook(promptedWebhook("continue"), []);
		expect(activities.at(-1)?.type).toBe("error");
		expect(startRunner).not.toHaveBeenCalled();
	});

	it("posts an explicit error when the PR session binding is gone", async () => {
		setup([repo()]);
		await edgeWorker.handleWebhook(promptedWebhook("continue"), []);
		expect(activities.at(-1)?.type).toBe("error");
		expect(activities.at(-1)?.body).toContain("start a new session");
	});

	it("stops a running PR session", async () => {
		setup([repo()]);
		await edgeWorker.handleWebhook(
			createdWebhook(),
			edgeWorker.config.repositories,
		);
		const stop = vi.fn();
		sessions.get(SESSION_ID).agentRunner = { stop, isRunning: () => true };
		startRunner.mockClear();
		await edgeWorker.handleWebhook(promptedWebhook("", "stop"), []);
		expect(stop).toHaveBeenCalled();
		expect(
			edgeWorker.agentSessionManager.requestSessionStop,
		).toHaveBeenCalledWith(SESSION_ID);
		expect(startRunner).not.toHaveBeenCalled();
	});
	it("refuses conflicting PR ids with an explicit error", async () => {
		setup([repo()]);
		const event = createdWebhook();
		event.agentSession.pullRequestId = "different";
		await edgeWorker.handleWebhook(event, edgeWorker.config.repositories);
		expect(activities).toEqual([
			{ type: "error", body: expect.stringContaining("single review") },
		]);
		expect(startRunner).not.toHaveBeenCalled();
	});
	it("reports a GitLab 403 without exposing response contents", async () => {
		setup([
			repo({ githubUrl: undefined, gitlabUrl: "https://gitlab.com/acme/app" }),
		]);
		edgeWorker.fetchAndValidateLinearPullRequest.mockRestore();
		const log = vi.spyOn(edgeWorker.logger, "error");
		vi.stubEnv("GITLAB_ACCESS_TOKEN", "private-test-key");
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValue(
					new Response("private-test-response", { status: 403 }),
				),
		);
		try {
			await edgeWorker.handleWebhook(
				createdWebhook(
					realPromptContext.replace(
						"https://github.com/cyrusagents/cyrus-hosted/pull/1642",
						"https://gitlab.com/acme/app/-/merge_requests/1642",
					),
				),
				edgeWorker.config.repositories,
			);
			expect(activities.at(-1)?.body).toContain("HTTP 403");
			expect(log).toHaveBeenCalledWith(
				expect.any(String),
				expect.objectContaining({
					stage: "lookup",
					sessionId: SESSION_ID,
					provider: "gitlab",
					reason: "HTTP 403",
				}),
			);
			expect(JSON.stringify([activities, log.mock.calls])).not.toContain(
				"private-test",
			);
			expect(startRunner).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
		}
	});
	it("explains a checkout failure on creation and on resume", async () => {
		setup([repo()]);
		const log = vi.spyOn(edgeWorker.logger, "error");
		const error = Object.assign(new Error("private-test"), {
			code: "ENOSPC",
			stderr: "private-test",
		});
		vi.mocked(checkoutLinearPullRequest).mockRejectedValueOnce(error);
		await edgeWorker.handleWebhook(
			createdWebhook(),
			edgeWorker.config.repositories,
		);
		expect(activities.at(-1)?.body).toContain("disk space");
		expect(startRunner).not.toHaveBeenCalled();
		await edgeWorker.handleWebhook(
			createdWebhook(),
			edgeWorker.config.repositories,
		);
		vi.mocked(checkoutLinearPullRequest).mockRejectedValueOnce(error);
		await edgeWorker.handleWebhook(promptedWebhook("continue"), []);
		expect(activities.at(-1)?.body).toContain("disk space");
		expect(startRunner).toHaveBeenCalledTimes(1);
		expect(log).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				stage: "checkout",
				sessionId: SESSION_ID,
				provider: "github",
				reason: "ENOSPC",
			}),
		);
		expect(JSON.stringify([log.mock.calls, activities])).not.toContain(
			"private-test",
		);
	});
	it("contains an unexpected bug and releases the in-flight lock", async () => {
		setup([repo()]);
		const log = vi.spyOn(edgeWorker.logger, "error");
		edgeWorker.fetchAndValidateLinearPullRequest.mockRejectedValueOnce(
			new TypeError("private-test"),
		);
		await edgeWorker.handleWebhook(
			createdWebhook(),
			edgeWorker.config.repositories,
		);
		expect(activities.at(-1)?.body).toContain("unexpected error");
		expect(log).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				stage: "create",
				provider: "github",
				reason: "TypeError",
			}),
		);
		expect(JSON.stringify([log.mock.calls, activities])).not.toContain(
			"private-test",
		);
		await edgeWorker.handleWebhook(
			createdWebhook(),
			edgeWorker.config.repositories,
		);
		expect(startRunner).toHaveBeenCalledTimes(1);
	});
	it("records a failed Linear reply once without logging raw SDK errors", async () => {
		setup([repo()]);
		edgeWorker.postLinearPullRequestActivity.mockRestore();
		const log = vi.spyOn(edgeWorker.logger, "error");
		const createAgentActivity = vi
			.fn()
			.mockRejectedValueOnce(new Error("private-test"))
			.mockResolvedValueOnce({ success: false });
		edgeWorker.issueTrackers.set("ws", { createAgentActivity });
		await edgeWorker.handleWebhook(createdWebhook(), []);
		expect(createAgentActivity).toHaveBeenCalledTimes(2);
		expect(log).toHaveBeenCalledTimes(2);
		expect(log).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				stage: "activity",
				provider: "github",
				sessionId: SESSION_ID,
				reason: "activity rejected",
			}),
		);
		expect(JSON.stringify(log.mock.calls)).not.toContain("private-test");
	});
});
