import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AntigravityRunner } from "cyrus-antigravity-runner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSessionManager } from "../src/AgentSessionManager";
import type { IActivitySink } from "../src/sinks/IActivitySink";

// Protocol-level fake of `agy acp` (ACP v1 over stdio); no real CLI or model.
const FAKE_AGENT = fileURLToPath(
	new URL(
		"../../antigravity-runner/test/fixtures/fake-acp-agent.mjs",
		import.meta.url,
	),
);

describe("AgentSessionManager - Antigravity (agy ACP) activity mapping", () => {
	let manager: AgentSessionManager;
	let postActivitySpy: ReturnType<typeof vi.fn>;
	const sessionId = "test-session-antigravity";
	const issueId = "issue-antigravity";

	beforeEach(() => {
		const sink: IActivitySink = {
			id: "test-workspace",
			postActivity: vi.fn().mockResolvedValue({ activityId: "activity-1" }),
			createAgentSession: vi.fn().mockResolvedValue("session-1"),
		};
		postActivitySpy = vi.spyOn(sink, "postActivity");
		manager = new AgentSessionManager();
		manager.createCyrusAgentSession(
			sessionId,
			issueId,
			{
				id: issueId,
				identifier: "TEST-300",
				title: "Antigravity activity test",
				description: "",
				branchName: "test-branch",
			},
			{ path: "/tmp/cyrus-antigravity-activity", isGitWorktree: false },
		);
		manager.setActivitySink(sessionId, sink);
		process.env.FAKE_ACP_MODE = "normal";
	});

	afterEach(() => {
		delete process.env.FAKE_ACP_MODE;
	});

	it("posts model, tool action and response activities and records the agy session id", async () => {
		const dir = mkdtempSync(join(tmpdir(), "cyrus-antigravity-activity-"));
		writeFileSync(join(dir, "note.txt"), "synthetic hello\n");
		const runner = new AntigravityRunner({
			agyPath: process.execPath,
			commandPrefixArgs: [FAKE_AGENT],
			workingDirectory: dir,
			cyrusHome: dir,
			model: "gemini-3-flash",
			allowedTools: ["Read"],
		});
		manager.addAgentRunner(sessionId, runner);

		const info = await runner.start("Read note.txt");
		for (const message of runner.getMessages()) {
			await manager.handleClaudeMessage(sessionId, message);
		}

		const session = manager.getSession(sessionId);
		expect(info.sessionId).toBe("fake-session-1");
		expect(session?.antigravitySessionId).toBe("fake-session-1");
		expect(session?.claudeSessionId).toBeUndefined();

		const activities = postActivitySpy.mock.calls.map((call: any[]) => call[1]);
		expect(activities).toContainEqual(
			expect.objectContaining({
				type: "thought",
				body: "Using model: antigravity/gemini-3-flash",
			}),
		);
		expect(activities).toContainEqual(
			expect.objectContaining({
				type: "action",
				action: "Read",
				parameter: "note.txt",
				result: "synthetic hello",
			}),
		);
		expect(activities.at(-1)).toEqual(
			expect.objectContaining({
				type: "response",
				body: "reply 1 to: Read note.txt",
			}),
		);
	});
});
