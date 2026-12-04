import { SessionStoreError } from "cyrus-claude-runner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSessionManager } from "../src/AgentSessionManager";
import { EdgeWorker } from "../src/EdgeWorker";
import type { IActivitySink } from "../src/sinks/IActivitySink";

/**
 * CYPACK-1676: a failed Claude session restore used to surface as a bare
 * AbortError that was swallowed as a "user stop", leaving the Linear session
 * at "Getting started". The failure must now reach the session timeline as
 * an error activity and leave the session errored.
 */
describe("session restore failure reporting", () => {
	const sessionId = "agent-session-1";
	let manager: AgentSessionManager;
	let postActivity: ReturnType<typeof vi.fn<IActivitySink["postActivity"]>>;

	beforeEach(() => {
		postActivity = vi
			.fn<IActivitySink["postActivity"]>()
			.mockResolvedValue({ activityId: "a-1" });
		const sink: IActivitySink = {
			id: "ws",
			postActivity,
			createAgentSession: vi.fn().mockResolvedValue("ext-1"),
		};
		manager = new AgentSessionManager();
		manager.createCyrusAgentSession(
			sessionId,
			"issue-1",
			{
				id: "issue-1",
				identifier: "CYGROW-684",
				title: "Long session",
				description: "",
				branchName: "b",
			},
			{ path: "/tmp/ws", isGitWorktree: false },
		);
		manager.setActivitySink(sessionId, sink);
	});

	function workerWith(m: AgentSessionManager) {
		// handleClaudeError only needs the session manager and a logger.
		// Exercising a private method on a bare instance.
		const worker = Object.create(EdgeWorker.prototype);
		worker.agentSessionManager = m;
		worker.logger = {
			warn: vi.fn(),
			error: vi.fn(),
			info: vi.fn(),
			debug: vi.fn(),
		};
		return worker as {
			handleClaudeError(
				error: Error,
				session?: { sessionId: string; platform: "linear" },
			): Promise<void>;
			logger: { error: ReturnType<typeof vi.fn> };
		};
	}

	it("posts one actionable error activity and marks the session errored", async () => {
		const error = new SessionStoreError(
			"HttpSessionStore restore-page deadline exceeded",
			{
				code: "timeout",
				operation: "restore-page",
				stage: "body",
				status: 200,
				restoreId: "r-123",
				requestId: "q-456",
				elapsedMs: 15_013,
			},
		);
		await workerWith(manager).handleClaudeError(error, {
			sessionId,
			platform: "linear",
		});

		expect(postActivity).toHaveBeenCalledTimes(1);
		const content = postActivity.mock.calls[0]![1] as {
			type: string;
			body: string;
		};
		expect(content).toMatchObject({ type: "error" });
		expect(content.body).toBe(
			"Could not restore the previous Claude session: the session store sent a response but did not finish sending the transcript before the deadline. No partial history was used, and Claude was not started. Send a new message to retry. If this keeps happening, check the Cyrus logs for the restore id below.\n\n(operation: restore-page, stage: body, after 15013 ms, restore id: r-123, request id: q-456)",
		);
		expect(manager.getSession(sessionId)?.status).toBe("error");
	});

	it("asks the user to upgrade when the server refuses an oversized legacy load", async () => {
		const error = new SessionStoreError("too large", {
			code: "too_large",
			operation: "load",
			stage: "body",
			status: 413,
			serverError: "session_restore_too_large",
		});
		await workerWith(manager).handleClaudeError(error, {
			sessionId,
			platform: "linear",
		});
		expect((postActivity.mock.calls[0]![1] as { body: string }).body).toContain(
			"Upgrade Cyrus to a version that supports paged session restore",
		);
	});

	it("reports an abort without stop intent instead of swallowing it", async () => {
		const error = new Error(
			"The Claude session was aborted without a stop request",
		);
		error.name = "UnexpectedAbortError";
		await workerWith(manager).handleClaudeError(error, {
			sessionId,
			platform: "linear",
		});
		expect(postActivity).toHaveBeenCalledTimes(1);
		expect((postActivity.mock.calls[0]![1] as { type: string }).type).toBe(
			"error",
		);
	});

	it("still reports after an earlier, unrelated stop request on the same session", async () => {
		manager.requestSessionStop(sessionId);
		const error = new SessionStoreError("x", {
			code: "network",
			operation: "restore-manifest",
			stage: "headers",
		});
		await workerWith(manager).handleClaudeError(error, {
			sessionId,
			platform: "linear",
		});
		expect(postActivity).toHaveBeenCalledTimes(1);
	});

	it("does not post for other runner errors or when no session context exists", async () => {
		const worker = workerWith(manager);
		await worker.handleClaudeError(new Error("boom"), {
			sessionId,
			platform: "linear",
		});
		await worker.handleClaudeError(
			new SessionStoreError("x", {
				code: "timeout",
				operation: "load",
				stage: "body",
			}),
		);
		expect(postActivity).not.toHaveBeenCalled();
	});
});
