import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AntigravityRunner } from "cyrus-antigravity-runner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSessionManager } from "../src/AgentSessionManager";
import type { IActivitySink } from "../src/sinks/IActivitySink";

// Protocol-level fake of the Antigravity Python bridge (no SDK or model).
const FAKE_BRIDGE = fileURLToPath(
	new URL(
		"../../antigravity-runner/test/fixtures/fake_bridge.py",
		import.meta.url,
	),
);

describe("AgentSessionManager - Antigravity activity mapping", () => {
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
		process.env.FAKE_BRIDGE_MODE = "normal";
	});

	afterEach(() => {
		delete process.env.FAKE_BRIDGE_MODE;
	});

	it("posts model, tool action, harness note and response activities and records the conversation id", async () => {
		const dir = mkdtempSync(join(tmpdir(), "cyrus-antigravity-activity-"));
		writeFileSync(join(dir, "note.txt"), "synthetic hello\n");
		const runner = new AntigravityRunner({
			pythonPath: process.env.CYRUS_TEST_PYTHON || "python3",
			bridgeScriptPath: FAKE_BRIDGE,
			workingDirectory: dir,
			cyrusHome: dir,
			model: "qwen3:8b",
			baseUrl: "http://127.0.0.1:11434/v1",
			allowedTools: ["Read"],
		});
		manager.addAgentRunner(sessionId, runner);

		const info = await runner.start("Read note.txt");
		for (const message of runner.getMessages()) {
			await manager.handleClaudeMessage(sessionId, message);
		}

		const session = manager.getSession(sessionId);
		expect(session?.antigravitySessionId).toBe(info.sessionId);
		expect(session?.claudeSessionId).toBeUndefined();

		const activities = postActivitySpy.mock.calls.map((call: any[]) => call[1]);
		expect(activities).toContainEqual(
			expect.objectContaining({
				type: "thought",
				body: "Using model: antigravity/qwen3:8b",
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
		expect(activities).toContainEqual(
			expect.objectContaining({
				type: "thought",
				body: 'Antigravity harness: Denied by policy "deny_all".',
			}),
		);
		expect(activities.at(-1)).toEqual(
			expect.objectContaining({
				type: "response",
				body: "echo: Read note.txt",
			}),
		);
	});
});
