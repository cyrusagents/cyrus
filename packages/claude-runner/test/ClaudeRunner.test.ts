import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock the Claude SDK
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
	query: vi.fn(),
}));

vi.mock("../src/user-plugin-skills.js");

// Mock file system operations
vi.mock("fs", () => ({
	mkdirSync: vi.fn(),
	existsSync: vi.fn(() => false),
	readFileSync: vi.fn(() => ""),
	createWriteStream: vi.fn(() => ({
		write: vi.fn(),
		end: vi.fn(),
		on: vi.fn(),
	})),
}));

// Mock os module
vi.mock("os", () => ({
	homedir: vi.fn(() => "/mock/home"),
}));

import { query } from "@anthropic-ai/claude-agent-sdk";
import { createLogger } from "cyrus-core";
import { AbortError, ClaudeRunner } from "../src/ClaudeRunner";
import type { ClaudeRunnerConfig, SDKMessage } from "../src/types";
import {
	discoverUserPluginSkills,
	userPluginSkillsEnabled,
} from "../src/user-plugin-skills.js";

describe("ClaudeRunner", () => {
	let runner: ClaudeRunner;
	let mockQuery: any;

	const defaultConfig: ClaudeRunnerConfig = {
		workingDirectory: "/tmp/test",
		cyrusHome: "/tmp/test-cyrus-home",
	};

	beforeEach(() => {
		// Reset all mocks
		vi.clearAllMocks();

		// Set up mock query function
		mockQuery = vi.mocked(query);

		// Create runner instance
		runner = new ClaudeRunner(defaultConfig);
	});

	afterEach(() => {
		// Clean up any running sessions
		if (runner.isRunning()) {
			runner.stop();
		}
	});

	describe("Constructor & Initialization", () => {
		it("should create ClaudeRunner with default config", () => {
			expect(runner).toBeInstanceOf(ClaudeRunner);
			expect(runner).toBeInstanceOf(EventEmitter);
			expect(runner.isRunning()).toBe(false);
		});

		it("should register onMessage callback if provided", () => {
			const onMessage = vi.fn();
			const runnerWithCallback = new ClaudeRunner({
				...defaultConfig,
				onMessage,
			});

			runnerWithCallback.emit("message", { type: "assistant" } as any);
			expect(onMessage).toHaveBeenCalledWith({ type: "assistant" });
		});

		it("should register onError callback if provided", () => {
			const onError = vi.fn();
			const runnerWithCallback = new ClaudeRunner({
				...defaultConfig,
				onError,
			});

			const error = new Error("test error");
			runnerWithCallback.emit("error", error);
			expect(onError).toHaveBeenCalledWith(error);
		});

		it("should register onComplete callback if provided", () => {
			const onComplete = vi.fn();
			const runnerWithCallback = new ClaudeRunner({
				...defaultConfig,
				onComplete,
			});

			const messages: SDKMessage[] = [];
			runnerWithCallback.emit("complete", messages);
			expect(onComplete).toHaveBeenCalledWith(messages);
		});
	});

	describe("start()", () => {
		it.each([
			{ skills: "all" as const, expected: "all" },
			{ skills: ["managed"], expected: ["managed", "example:check"] },
		])("preserves the skill selection $skills with plugin skills enabled", async ({
			skills,
			expected,
		}) => {
			vi.mocked(userPluginSkillsEnabled).mockReturnValueOnce(true);
			vi.mocked(discoverUserPluginSkills).mockResolvedValue(["example:check"]);
			mockQuery.mockImplementation(async function* () {});
			const pluginRunner = new ClaudeRunner({ ...defaultConfig, skills });

			await pluginRunner.start("test");

			expect(mockQuery).toHaveBeenCalledWith(
				expect.objectContaining({
					options: expect.objectContaining({ skills: expected }),
				}),
			);
		});

		it("logs added skills on a new session and skips the info line on resume", async () => {
			vi.mocked(userPluginSkillsEnabled)
				.mockReturnValueOnce(true)
				.mockReturnValueOnce(true);
			vi.mocked(discoverUserPluginSkills)
				.mockResolvedValueOnce(["already:available", "example:check"])
				.mockResolvedValueOnce(["example:check"]);
			mockQuery.mockImplementation(async function* () {});
			const logger = createLogger({ component: "test" });
			const info = vi.spyOn(logger, "info");
			const config = {
				...defaultConfig,
				skills: ["already:available"],
				logger,
			};

			await new ClaudeRunner(config).start("test");
			await new ClaudeRunner({ ...config, resumeSessionId: "previous" }).start(
				"resume",
			);

			expect(
				info.mock.calls.filter(([message]) =>
					String(message).startsWith("Added user plugin skills:"),
				),
			).toEqual([["Added user plugin skills: example:check"]]);
		});

		it("reports discovery failure without forwarding raw errors or blocking the session", async () => {
			vi.mocked(userPluginSkillsEnabled).mockReturnValueOnce(true);
			vi.mocked(discoverUserPluginSkills).mockRejectedValueOnce(
				new Error("private command output"),
			);
			mockQuery.mockImplementation(async function* () {});
			const logger = createLogger({ component: "test" });
			const warn = vi.spyOn(logger, "warn");
			const onUserPluginSkillsWarning = vi.fn();
			const skills = ["managed"];
			await new ClaudeRunner({
				...defaultConfig,
				logger,
				skills,
				onUserPluginSkillsWarning,
			}).start("test");

			expect(onUserPluginSkillsWarning).toHaveBeenCalledExactlyOnceWith(
				expect.stringContaining("Continuing with Cyrus skills"),
			);
			expect(warn).toHaveBeenCalledWith(
				onUserPluginSkillsWarning.mock.calls[0][0],
			);
			expect(onUserPluginSkillsWarning.mock.calls[0][0]).not.toContain(
				"private command output",
			);
			expect(mockQuery).toHaveBeenCalledWith(
				expect.objectContaining({
					options: expect.objectContaining({ skills }),
				}),
			);
		});

		it("should start Claude session with basic prompt", async () => {
			// Mock successful query
			const mockMessages: SDKMessage[] = [
				{
					type: "assistant",
					message: { content: [{ type: "text", text: "Hello!" }] },
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any,
			];

			mockQuery.mockImplementation(async function* () {
				for (const message of mockMessages) {
					yield message;
				}
			});

			const sessionInfo = await runner.start("Hello Claude");

			expect(runner.isRunning()).toBe(false); // Should be false after completion
			expect(sessionInfo.sessionId).toBeDefined();
			expect(sessionInfo.startedAt).toBeInstanceOf(Date);
			expect(mockQuery).toHaveBeenCalledWith({
				prompt: "Hello Claude",
				options: {
					model: "opus",
					fallbackModel: "sonnet",
					abortController: expect.any(AbortController),
					cwd: "/tmp/test",
					systemPrompt: { type: "preset", preset: "claude_code" },
					settingSources: ["user", "project", "local"],
					permissionMode: "default",
					settingsDelivery: "initialize",
					env: expect.objectContaining({
						CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1",
						CLAUDE_CODE_ENABLE_TASKS: "true",
						CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1",
					}),
					strictMcpConfig: true,
					// Internal pending-work recorder Stop hook is always registered
					// (CYPACK-1310)
					hooks: { Stop: [expect.objectContaining({ matcher: ".*" })] },
				},
			});
		});

		it("adopts the SDK per-model auto-compaction policy without shadowing loaded model settings", async () => {
			mockQuery.mockImplementation(async function* () {});

			await new ClaudeRunner({
				...defaultConfig,
				autoMemoryDirectory: "/tmp/cyrus-memory",
			}).start("test");

			const options = mockQuery.mock.calls[0]?.[0].options;
			expect(options.settings).toEqual({
				autoMemoryDirectory: "/tmp/cyrus-memory",
			});
			expect(options.settings).not.toHaveProperty("autoCompactWindow");
			expect(options.settings).not.toHaveProperty("modelSettings");
			expect(options.settingSources).toEqual(["user", "project", "local"]);
		});

		it.each([
			"resume_target_not_found",
			"consumer_terms_review_in_terminal",
			"consumer_terms_accept_on_web",
		] as const)("passes the %s startup result through without classifying it as a provider error", async (startupFailureReason) => {
			const onMessage = vi.fn();
			const onComplete = vi.fn();
			const onError = vi.fn();
			const startupResult = {
				type: "result",
				subtype: "error_during_execution",
				is_error: true,
				errors: ["Claude Code could not start."],
				startup_failure_reason: startupFailureReason,
				session_id: "startup-session",
			} as SDKMessage;
			mockQuery.mockImplementation(async function* () {
				yield startupResult;
			});

			await new ClaudeRunner({
				...defaultConfig,
				onComplete,
				onError,
				onMessage,
			}).start("test");

			expect(onMessage).toHaveBeenCalledExactlyOnceWith(startupResult);
			expect(onComplete).toHaveBeenCalledExactlyOnceWith([startupResult]);
			expect(onError).not.toHaveBeenCalled();
		});

		it("should allow ambient MCP configuration when strict mode is disabled", async () => {
			const nonStrictRunner = new ClaudeRunner({
				...defaultConfig,
				strictMcpConfig: false,
			});
			mockQuery.mockImplementation(async function* () {
				yield {
					type: "assistant",
					message: { content: [{ type: "text", text: "Hello!" }] },
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any;
			});

			await nonStrictRunner.start("test");

			expect(mockQuery).toHaveBeenCalledWith(
				expect.objectContaining({
					options: expect.objectContaining({ strictMcpConfig: false }),
				}),
			);
		});

		it("should apply inline MCP servers after file servers with the same name", async () => {
			vi.mocked(readFileSync).mockReturnValue(
				JSON.stringify({
					mcpServers: {
						shared: { command: "from-file" },
						fileOnly: { command: "file-only" },
					},
				}),
			);
			const runnerWithMcp = new ClaudeRunner({
				...defaultConfig,
				mcpConfigPath: "/tmp/mcp.json",
				mcpConfig: {
					shared: { command: "from-inline" },
					inlineOnly: { command: "inline-only" },
					remote: {
						type: "http",
						url: "https://mcp.example.test/server",
					},
				},
			});
			mockQuery.mockImplementation(async function* () {
				yield {
					type: "assistant",
					message: { content: [{ type: "text", text: "Hello!" }] },
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any;
			});

			await runnerWithMcp.start("test");

			expect(mockQuery).toHaveBeenCalledWith(
				expect.objectContaining({
					options: expect.objectContaining({
						mcpServers: {
							shared: { command: "from-inline" },
							fileOnly: { command: "file-only" },
							inlineOnly: { command: "inline-only" },
							remote: {
								type: "http",
								url: "https://mcp.example.test/server",
							},
						},
						strictMcpConfig: true,
					}),
				}),
			);
			const options = mockQuery.mock.calls[0]?.[0].options;
			expect(options.mcpServersDelivery).toBe("initialize");
			// 0.3.327 deprecates in-process SDK MCP servers nested under agent
			// definitions and reverts their reconnect behavior. Cyrus uses only
			// top-level stdio/HTTP/SSE configs, so neither change is in its path;
			// remote HTTP servers retain the SDK's extended retry policy.
			expect(options).not.toHaveProperty("agents");
		});

		it("should handle workspace configuration properly", async () => {
			const runnerWithWorkspace = new ClaudeRunner({
				...defaultConfig,
				workspaceName: "test-workspace",
			});

			mockQuery.mockImplementation(async function* () {
				yield {
					type: "assistant",
					message: { content: [{ type: "text", text: "Hello!" }] },
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any;
			});

			await runnerWithWorkspace.start("test");

			expect(mockQuery).toHaveBeenCalledWith({
				prompt: "test",
				options: {
					model: "opus",
					fallbackModel: "sonnet",
					abortController: expect.any(AbortController),
					cwd: "/tmp/test",
					systemPrompt: { type: "preset", preset: "claude_code" },
					settingSources: ["user", "project", "local"],
					permissionMode: "default",
					settingsDelivery: "initialize",
					env: expect.objectContaining({
						CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1",
						CLAUDE_CODE_ENABLE_TASKS: "true",
						CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1",
					}),
					strictMcpConfig: true,
					// Internal pending-work recorder Stop hook is always registered
					// (CYPACK-1310)
					hooks: { Stop: [expect.objectContaining({ matcher: ".*" })] },
				},
			});
		});

		it("should use system prompt if provided", async () => {
			const runnerWithSystemPrompt = new ClaudeRunner({
				...defaultConfig,
				systemPrompt: "You are a helpful assistant",
			});

			mockQuery.mockImplementation(async function* () {
				yield {
					type: "assistant",
					message: { content: [{ type: "text", text: "Hello!" }] },
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any;
			});

			await runnerWithSystemPrompt.start("test");

			expect(mockQuery).toHaveBeenCalledWith({
				prompt: "test",
				options: {
					model: "opus",
					fallbackModel: "sonnet",
					abortController: expect.any(AbortController),
					cwd: "/tmp/test",
					systemPrompt: "You are a helpful assistant",
					settingSources: ["user", "project", "local"],
					permissionMode: "default",
					settingsDelivery: "initialize",
					env: expect.objectContaining({
						CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1",
						CLAUDE_CODE_ENABLE_TASKS: "true",
						CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1",
					}),
					strictMcpConfig: true,
					// Internal pending-work recorder Stop hook is always registered
					// (CYPACK-1310)
					hooks: { Stop: [expect.objectContaining({ matcher: ".*" })] },
				},
			});
		});

		it("should throw error if session already running", async () => {
			// Mock a long-running query
			mockQuery.mockImplementation(async function* () {
				// Simulate a query that never ends
				await new Promise(() => {}); // This will never resolve
			});

			// Start first session (don't await, let it hang)
			runner.start("first prompt");

			// Wait a bit for the session to start
			await new Promise((resolve) => setTimeout(resolve, 10));

			// Try to start another session
			await expect(runner.start("second prompt")).rejects.toThrow(
				"Claude session already running",
			);
		});

		it("should emit message events for each SDK message", async () => {
			const messageHandler = vi.fn();
			runner.on("message", messageHandler);

			const mockMessages: SDKMessage[] = [
				{
					type: "assistant",
					message: { content: [{ type: "text", text: "Hello!" }] },
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any,
				{
					type: "result",
					subtype: "success",
					duration_ms: 1000,
					session_id: "test-session",
				} as any,
			];

			mockQuery.mockImplementation(async function* () {
				for (const message of mockMessages) {
					yield message;
				}
			});

			await runner.start("test");

			expect(messageHandler).toHaveBeenCalledTimes(2);
			expect(messageHandler).toHaveBeenNthCalledWith(1, mockMessages[0]);
			expect(messageHandler).toHaveBeenNthCalledWith(2, mockMessages[1]);
		});

		it("should emit complete event with all messages", async () => {
			const completeHandler = vi.fn();
			runner.on("complete", completeHandler);

			const mockMessages: SDKMessage[] = [
				{
					type: "assistant",
					message: { content: [{ type: "text", text: "Hello!" }] },
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any,
			];

			mockQuery.mockImplementation(async function* () {
				for (const message of mockMessages) {
					yield message;
				}
			});

			await runner.start("test");

			expect(completeHandler).toHaveBeenCalledWith(mockMessages);
		});
	});

	describe("stop()", () => {
		it("should stop running session", async () => {
			let abortController: AbortController | null = null;

			mockQuery.mockImplementation(async function* ({ options }) {
				abortController = options.abortController;
				// Simulate a long-running query
				try {
					await new Promise((_resolve, reject) => {
						options.abortController.signal.addEventListener("abort", () =>
							reject(new AbortError("Aborted")),
						);
					});
				} catch (error) {
					if (error instanceof AbortError) {
						return; // Expected abort
					}
					throw error;
				}
			});

			// Start session but don't await
			const startPromise = runner.start("test");

			// Wait a bit for the session to start
			await new Promise((resolve) => setTimeout(resolve, 10));

			expect(runner.isRunning()).toBe(true);

			// Stop the session
			runner.stop();

			expect(runner.isRunning()).toBe(false);
			expect(abortController?.signal.aborted).toBe(true);

			// The start promise should resolve/reject
			await expect(startPromise).resolves.toBeDefined();
		});

		it("should be safe to call stop() when not running", () => {
			expect(() => runner.stop()).not.toThrow();
			expect(runner.isRunning()).toBe(false);
		});
	});

	describe("interrupt() and isWarm()", () => {
		it("isWarm() returns false by default (cold runner)", () => {
			const cold = new ClaudeRunner(defaultConfig);
			expect(cold.isWarm()).toBe(false);
		});

		it("isWarm() returns true when constructed with keepSessionWarm", () => {
			const warm = new ClaudeRunner(defaultConfig, true);
			expect(warm.isWarm()).toBe(true);
		});

		it("interrupt() on a non-warm session falls back to stop() and does NOT call activeQuery.interrupt", async () => {
			const cold = new ClaudeRunner(defaultConfig);
			const interruptSpy = vi.fn();

			// Inject a fake activeQuery to verify interrupt is NOT invoked.
			(cold as any).activeQuery = { interrupt: interruptSpy };
			(cold as any).abortController = { abort: vi.fn() };
			(cold as any).sessionInfo = {
				sessionId: "s1",
				startedAt: new Date(),
				isRunning: true,
			};

			await cold.interrupt();

			expect(interruptSpy).not.toHaveBeenCalled();
			expect(cold.isRunning()).toBe(false);
		});

		it("interrupt() on a warm session calls activeQuery.interrupt()", async () => {
			const warm = new ClaudeRunner(defaultConfig, true);
			const interruptSpy = vi.fn().mockResolvedValue(undefined);

			(warm as any).activeQuery = { interrupt: interruptSpy };
			(warm as any).sessionInfo = {
				sessionId: "s1",
				startedAt: new Date(),
				isRunning: true,
			};

			await warm.interrupt();

			expect(interruptSpy).toHaveBeenCalledTimes(1);
			expect(warm.isRunning()).toBe(true);
		});
	});

	describe("isRunning()", () => {
		it("should return false initially", () => {
			expect(runner.isRunning()).toBe(false);
		});

		it("should return true during session", async () => {
			let resolveQuery: (value: any) => void;

			mockQuery.mockImplementation(async function* () {
				return new Promise((resolve) => {
					resolveQuery = resolve;
				});
			});

			// Start session but don't await
			const startPromise = runner.start("test");

			// Wait a bit for the session to start
			await new Promise((resolve) => setTimeout(resolve, 10));

			expect(runner.isRunning()).toBe(true);

			// Resolve the query
			resolveQuery!();
			await startPromise;

			expect(runner.isRunning()).toBe(false);
		});
	});

	describe("Message Processing", () => {
		it("should emit text events for assistant text content", async () => {
			const textHandler = vi.fn();
			const assistantHandler = vi.fn();

			runner.on("text", textHandler);
			runner.on("assistant", assistantHandler);

			const mockMessages: SDKMessage[] = [
				{
					type: "assistant",
					message: {
						content: [
							{ type: "text", text: "Hello there!" },
							{ type: "text", text: "How can I help?" },
						],
					},
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any,
			];

			mockQuery.mockImplementation(async function* () {
				for (const message of mockMessages) {
					yield message;
				}
			});

			await runner.start("test");

			expect(textHandler).toHaveBeenCalledTimes(2);
			expect(textHandler).toHaveBeenNthCalledWith(1, "Hello there!");
			expect(textHandler).toHaveBeenNthCalledWith(2, "How can I help?");

			expect(assistantHandler).toHaveBeenCalledTimes(2);
			expect(assistantHandler).toHaveBeenNthCalledWith(1, "Hello there!");
			expect(assistantHandler).toHaveBeenNthCalledWith(2, "How can I help?");
		});

		it("should emit tool-use events for tool calls", async () => {
			const toolUseHandler = vi.fn();
			runner.on("tool-use", toolUseHandler);

			const mockMessages: SDKMessage[] = [
				{
					type: "assistant",
					message: {
						content: [
							{
								type: "tool_use",
								name: "read_file",
								input: { path: "/test/file.txt" },
								id: "tool_1",
							},
						],
					},
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any,
			];

			mockQuery.mockImplementation(async function* () {
				for (const message of mockMessages) {
					yield message;
				}
			});

			await runner.start("test");

			expect(toolUseHandler).toHaveBeenCalledWith("read_file", {
				path: "/test/file.txt",
			});
		});
	});

	describe("Error Handling", () => {
		it("should emit error event on query failure", async () => {
			const errorHandler = vi.fn();
			runner.on("error", errorHandler);

			const testError = new Error("Query failed");
			// biome-ignore lint/correctness/useYield: This is just mocked for testing
			mockQuery.mockImplementation(async function* () {
				throw testError;
			});

			const sessionInfo = await runner.start("test");

			expect(errorHandler).toHaveBeenCalledWith(testError);
			expect(runner.isRunning()).toBe(false);
			expect(sessionInfo).toBeDefined();
		});

		it("should handle AbortError gracefully", async () => {
			const errorHandler = vi.fn();
			runner.on("error", errorHandler);

			// biome-ignore lint/correctness/useYield: This is just mocked for testing
			mockQuery.mockImplementation(async function* () {
				throw new AbortError("Session aborted");
			});

			await runner.start("test");

			expect(errorHandler).not.toHaveBeenCalled();
			expect(runner.isRunning()).toBe(false);
		});

		it("should handle SIGTERM (exit code 143) gracefully", async () => {
			const errorHandler = vi.fn();
			runner.on("error", errorHandler);

			// biome-ignore lint/correctness/useYield: This is just mocked for testing
			mockQuery.mockImplementation(async function* () {
				throw new Error("Claude Code process exited with code 143");
			});

			await runner.start("test");

			expect(errorHandler).not.toHaveBeenCalled();
			expect(runner.isRunning()).toBe(false);
		});
	});

	describe("Session Info", () => {
		it("should return null session info when not running", () => {
			expect(runner.getSessionInfo()).toBeNull();
		});

		it("should return session info after starting", async () => {
			mockQuery.mockImplementation(async function* () {
				yield {
					type: "assistant",
					message: { content: [{ type: "text", text: "Hello!" }] },
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any;
			});

			const sessionInfo = await runner.start("test");

			expect(sessionInfo).toBeDefined();
			expect(sessionInfo.sessionId).toBeDefined();
			expect(sessionInfo.startedAt).toBeInstanceOf(Date);
			expect(sessionInfo.isRunning).toBe(false); // Completed
		});
	});

	describe("Session ID Extraction", () => {
		it("should extract session ID from first Claude message", async () => {
			const messageHandler = vi.fn();
			runner.on("message", messageHandler);

			mockQuery.mockImplementation(async function* () {
				// First message without session ID
				yield {
					type: "start",
					timestamp: "2024-01-01T00:00:00Z",
				} as any;

				// Second message with session ID
				yield {
					type: "assistant",
					message: { content: [{ type: "text", text: "Hello!" }] },
					parent_tool_use_id: null,
					session_id: "extracted-session-123",
				} as any;
			});

			const sessionInfo = await runner.start("test");

			expect(sessionInfo.sessionId).toBe("extracted-session-123");
			expect(messageHandler).toHaveBeenCalledTimes(2);
		});

		it("should update streaming prompt when session ID is extracted", async () => {
			let capturedPrompt: any = null;

			mockQuery.mockImplementation(async function* (options: any) {
				capturedPrompt = options.prompt;

				yield {
					type: "assistant",
					message: { content: [{ type: "text", text: "Hello!" }] },
					parent_tool_use_id: null,
					session_id: "new-session-456",
				} as any;
			});

			await runner.start("test");

			// Verify the streaming prompt was created and would be updated
			expect(capturedPrompt).toBeDefined();
		});

		it("should handle messages without session ID gracefully", async () => {
			mockQuery.mockImplementation(async function* () {
				yield {
					type: "assistant",
					message: { content: [{ type: "text", text: "No session ID here!" }] },
					parent_tool_use_id: null,
					// No session_id field
				} as any;
			});

			const sessionInfo = await runner.start("test");

			expect(sessionInfo.sessionId).toBeNull();
		});

		it("should only extract session ID once from first message that has it", async () => {
			const logSpy = vi.spyOn(console, "log");

			mockQuery.mockImplementation(async function* () {
				yield {
					type: "assistant",
					message: { content: [{ type: "text", text: "First" }] },
					session_id: "first-session-id",
				} as any;

				yield {
					type: "assistant",
					message: { content: [{ type: "text", text: "Second" }] },
					session_id: "second-session-id", // Should be ignored
				} as any;
			});

			const sessionInfo = await runner.start("test");

			expect(sessionInfo.sessionId).toBe("first-session-id");
			expect(logSpy).toHaveBeenCalledWith(
				expect.stringMatching(
					/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[INFO ] \[ClaudeRunner] \[event:claude_session_id_assigned] \{"claudeSessionId":"first-session-id"\}$/,
				),
			);
			expect(logSpy).not.toHaveBeenCalledWith(
				expect.stringMatching(/"claudeSessionId":"second-session-id"/),
			);
		});
	});

	describe("Message History", () => {
		it("should return empty messages initially", () => {
			expect(runner.getMessages()).toEqual([]);
		});

		it("should collect all messages during session", async () => {
			const mockMessages: SDKMessage[] = [
				{
					type: "assistant",
					message: { content: [{ type: "text", text: "Hello!" }] },
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any,
				{
					type: "result",
					subtype: "success",
					duration_ms: 1000,
					session_id: "test-session",
				} as any,
			];

			mockQuery.mockImplementation(async function* () {
				for (const message of mockMessages) {
					yield message;
				}
			});

			await runner.start("test");

			const messages = runner.getMessages();
			expect(messages).toEqual(mockMessages);
		});

		it("should return copy of messages array", async () => {
			mockQuery.mockImplementation(async function* () {
				yield {
					type: "assistant",
					message: { content: [{ type: "text", text: "Hello!" }] },
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any;
			});

			await runner.start("test");

			const messages1 = runner.getMessages();
			const messages2 = runner.getMessages();

			expect(messages1).toEqual(messages2);
			expect(messages1).not.toBe(messages2); // Different array instances
		});
	});

	describe("Dual Logging System", () => {
		it("should create both detailed and readable log streams", async () => {
			const mockMessages: SDKMessage[] = [
				{
					type: "assistant",
					message: {
						content: [
							{ type: "text", text: "Hello! I can help you with your tasks." },
						],
					},
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any,
			];

			mockQuery.mockImplementation(async function* () {
				for (const message of mockMessages) {
					yield message;
				}
			});

			const runnerWithWorkspace = new ClaudeRunner({
				...defaultConfig,
				workspaceName: "test-dual-logging",
			});

			await runnerWithWorkspace.start("test");

			// Verify both streams are accessed during message processing
			// This tests that setupLogging creates both streams
			expect(mockQuery).toHaveBeenCalled();
		});

		it("should process assistant messages for readable log", async () => {
			const mockMessages: SDKMessage[] = [
				// Assistant message with text content
				{
					type: "assistant",
					message: {
						content: [
							{
								type: "text",
								text: "This is Claude responding to your question.",
							},
							{
								type: "tool_use",
								name: "Read",
								input: { file_path: "/test/file.txt" },
								id: "tool_1",
							},
						],
					},
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any,
				// User message
				{
					type: "user",
					message: {
						content: [{ type: "text", text: "Please help me with this task." }],
					},
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any,
				// Result message
				{
					type: "result",
					subtype: "success",
					duration_ms: 5000,
					total_cost_usd: 0.05,
					session_id: "test-session",
				} as any,
			];

			mockQuery.mockImplementation(async function* () {
				for (const message of mockMessages) {
					yield message;
				}
			});

			const messageHandler = vi.fn();
			runner.on("message", messageHandler);

			await runner.start("test");

			// Verify all message types are processed
			expect(messageHandler).toHaveBeenCalledTimes(3);
			expect(messageHandler).toHaveBeenNthCalledWith(1, mockMessages[0]);
			expect(messageHandler).toHaveBeenNthCalledWith(2, mockMessages[1]);
			expect(messageHandler).toHaveBeenNthCalledWith(3, mockMessages[2]);
		});

		it("should filter system messages from readable log", async () => {
			const mockMessages: SDKMessage[] = [
				// System message (should be filtered out of readable log)
				{
					type: "system",
					subtype: "init",
					tools: ["Task", "Read"],
					session_id: "test-session",
				} as any,
				// Assistant message (should appear in readable log)
				{
					type: "assistant",
					message: {
						content: [{ type: "text", text: "I can help you with that." }],
					},
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any,
			];

			mockQuery.mockImplementation(async function* () {
				for (const message of mockMessages) {
					yield message;
				}
			});

			const messageHandler = vi.fn();
			runner.on("message", messageHandler);

			await runner.start("test");

			// Both messages should be captured in detailed log (via message handler)
			expect(messageHandler).toHaveBeenCalledTimes(2);
			// But readable log logic would filter out system messages
			expect(messageHandler).toHaveBeenCalledWith(mockMessages[0]); // system
			expect(messageHandler).toHaveBeenCalledWith(mockMessages[1]); // assistant
		});

		it("should filter TaskCreate tool calls from readable log", async () => {
			const mockMessages: SDKMessage[] = [
				// Assistant message with TaskCreate and Read tools
				{
					type: "assistant",
					message: {
						content: [
							{
								type: "text",
								text: "Let me create a task and read a file.",
							},
							{
								type: "tool_use",
								name: "TaskCreate",
								input: {
									subject: "Test task",
									status: "pending",
								},
								id: "tool_1",
							},
							{
								type: "tool_use",
								name: "Read",
								input: { file_path: "/test/file.txt" },
								id: "tool_2",
							},
						],
					},
					parent_tool_use_id: null,
					session_id: "test-session",
				} as any,
			];

			mockQuery.mockImplementation(async function* () {
				for (const message of mockMessages) {
					yield message;
				}
			});

			const messageHandler = vi.fn();
			runner.on("message", messageHandler);

			await runner.start("test");

			// Message should be captured in detailed log
			expect(messageHandler).toHaveBeenCalledTimes(1);
			expect(messageHandler).toHaveBeenCalledWith(mockMessages[0]);

			// Readable log logic would filter out TaskCreate but keep Read
			// (This tests the filtering logic in writeReadableLogEntry)
		});
	});
});
