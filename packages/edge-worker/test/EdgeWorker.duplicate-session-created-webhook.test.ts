import { LinearClient } from "@linear/sdk";
import type { LinearAgentSessionCreatedWebhook } from "cyrus-core";
import { LinearEventTransport } from "cyrus-linear-event-transport";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSessionManager } from "../src/AgentSessionManager.js";
import { EdgeWorker } from "../src/EdgeWorker.js";
import { SharedApplicationServer } from "../src/SharedApplicationServer.js";
import type { EdgeWorkerConfig, RepositoryConfig } from "../src/types.js";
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

describe("EdgeWorker - duplicate AgentSessionEvent.created webhooks", () => {
	let edgeWorker: EdgeWorker;
	let mockAgentSessionManager: any;

	const mockRepository: RepositoryConfig = {
		id: "test-repo",
		name: "Test Repo",
		repositoryPath: "/test/repo",
		workspaceBaseDir: "/test/workspaces",
		baseBranch: "main",
		linearWorkspaceId: "test-workspace",
		isActive: true,
		allowedTools: ["Read", "Edit"],
	};

	beforeEach(() => {
		vi.clearAllMocks();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});

		mockAgentSessionManager = {
			createCyrusAgentSession: vi.fn(),
			getSessionsByIssueId: vi.fn().mockReturnValue([]),
			serializeState: vi.fn().mockReturnValue({ sessions: {}, entries: {} }),
			restoreState: vi.fn(),
			on: vi.fn(),
		};
		vi.mocked(AgentSessionManager).mockImplementation(function () {
			return mockAgentSessionManager;
		});

		vi.mocked(SharedApplicationServer).mockImplementation(function () {
			return {
				start: vi.fn().mockResolvedValue(undefined),
				stop: vi.fn().mockResolvedValue(undefined),
				getFastifyInstance: vi.fn().mockReturnValue({ post: vi.fn() }),
				getWebhookUrl: vi.fn().mockReturnValue("http://localhost:3456/webhook"),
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
			return {
				users: {
					me: vi.fn().mockResolvedValue({ id: "user-123" }),
				},
			} as any;
		});

		const mockConfig: EdgeWorkerConfig = {
			proxyUrl: "http://localhost:3000",
			cyrusHome: TEST_CYRUS_HOME,
			repositories: [mockRepository],
			linearWorkspaces: {
				"test-workspace": { linearToken: "test-token" },
			},
			handlers: {
				createWorkspace: vi.fn().mockResolvedValue({
					path: "/test/workspaces/TEST-123",
					isGitWorktree: false,
				}),
			},
		};

		edgeWorker = new EdgeWorker(mockConfig);
		vi.spyOn(
			(edgeWorker as any).repositoryRouter,
			"determineRepositoryForWebhook",
		).mockResolvedValue({
			type: "selected",
			repositories: [mockRepository],
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	const makeWebhook = (sessionId = "session-123") =>
		({
			type: "AgentSessionEvent",
			action: "created",
			createdAt: "2026-11-30T10:00:00.000Z",
			organizationId: "test-workspace",
			agentSession: {
				id: sessionId,
				issue: {
					id: "issue-123",
					identifier: "TEST-123",
					title: "Some issue",
					description: "Do the thing",
				},
				comment: {
					id: "comment-123",
					body: "This thread is for an agent session",
				},
			},
		}) as LinearAgentSessionCreatedWebhook;

	const handleCreated = (webhook: LinearAgentSessionCreatedWebhook) =>
		(edgeWorker as any).handleAgentSessionCreatedWebhook(webhook, [
			mockRepository,
		]);

	it("drops a redelivered created webhook that arrives while the first is still setting up", async () => {
		// Hold the first run's setup (worktree creation etc.) open.
		let finishSetup!: () => void;
		const initializeSpy = vi
			.spyOn(edgeWorker as any, "initializeAgentRunner")
			.mockImplementation(
				() =>
					new Promise<void>((resolve) => {
						finishSetup = resolve;
					}),
			);

		const first = handleCreated(makeWebhook());
		const redelivery = handleCreated(makeWebhook());

		await redelivery;
		await vi.waitFor(() => expect(initializeSpy).toHaveBeenCalledTimes(1));
		finishSetup();
		await first;

		expect(initializeSpy).toHaveBeenCalledTimes(1);
	});

	it("drops a created webhook redelivered after the first run already started", async () => {
		const initializeSpy = vi
			.spyOn(edgeWorker as any, "initializeAgentRunner")
			.mockResolvedValue(undefined);

		await handleCreated(makeWebhook());
		await handleCreated(makeWebhook());

		expect(initializeSpy).toHaveBeenCalledTimes(1);
	});

	it("still handles created webhooks for different agent sessions", async () => {
		const initializeSpy = vi
			.spyOn(edgeWorker as any, "initializeAgentRunner")
			.mockResolvedValue(undefined);

		await handleCreated(makeWebhook("session-a"));
		await handleCreated(makeWebhook("session-b"));

		expect(initializeSpy).toHaveBeenCalledTimes(2);
	});

	it("lets a redelivery retry when handling the first delivery threw", async () => {
		const initializeSpy = vi
			.spyOn(edgeWorker as any, "initializeAgentRunner")
			.mockRejectedValueOnce(new Error("setup failed"))
			.mockResolvedValueOnce(undefined);

		await expect(handleCreated(makeWebhook())).rejects.toThrow("setup failed");
		await handleCreated(makeWebhook());

		expect(initializeSpy).toHaveBeenCalledTimes(2);
	});
});
