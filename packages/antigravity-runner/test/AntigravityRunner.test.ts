import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SDKMessage } from "cyrus-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AntigravityRunner,
	resolveAntigravityProvider,
	resolvePythonInterpreter,
} from "../src/AntigravityRunner.js";
import type { AntigravityRunnerConfig } from "../src/types.js";

const FAKE_BRIDGE = fileURLToPath(
	new URL("./fixtures/fake_bridge.py", import.meta.url),
);
const PYTHON = process.env.CYRUS_TEST_PYTHON || "python3";

let workdir: string;
let cyrusHome: string;
let logPath: string;

function readBridgeLog(): Array<Record<string, any>> {
	try {
		return readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	} catch {
		return [];
	}
}

function makeRunner(
	mode: string,
	overrides: Partial<AntigravityRunnerConfig> = {},
): { runner: AntigravityRunner; messages: SDKMessage[]; errors: Error[] } {
	process.env.FAKE_BRIDGE_MODE = mode;
	process.env.FAKE_BRIDGE_LOG = logPath;
	const messages: SDKMessage[] = [];
	const errors: Error[] = [];
	const runner = new AntigravityRunner({
		cyrusHome,
		workingDirectory: workdir,
		pythonPath: PYTHON,
		bridgeScriptPath: FAKE_BRIDGE,
		model: "qwen3:8b",
		baseUrl: "http://127.0.0.1:11434/v1",
		allowedTools: ["Read", "Bash(git:*)", "mcp__linear"],
		disallowedTools: ["Bash(rm:*)"],
		mcpConfig: {
			linear: { type: "http", url: "https://mcp.linear.app/mcp" },
		},
		appendSystemPrompt: "You are Cyrus.",
		stopGraceMs: 200,
		onMessage: (message) => {
			messages.push(message);
		},
		onError: (error) => {
			errors.push(error);
		},
		...overrides,
	});
	return { runner, messages, errors };
}

beforeEach(() => {
	workdir = mkdtempSync(join(tmpdir(), "cyrus-agy-work-"));
	cyrusHome = mkdtempSync(join(tmpdir(), "cyrus-agy-home-"));
	logPath = join(cyrusHome, "bridge-log.jsonl");
	writeFileSync(join(workdir, "note.txt"), "synthetic hello\n");
});

afterEach(() => {
	delete process.env.FAKE_BRIDGE_MODE;
	delete process.env.FAKE_BRIDGE_LOG;
	rmSync(workdir, { recursive: true, force: true });
	rmSync(cyrusHome, { recursive: true, force: true });
});

describe("AntigravityRunner", () => {
	it("streams init, tool activity, assistant text and a result for a turn", async () => {
		const { runner, messages, errors } = makeRunner("normal");
		const info = await runner.start("Read note.txt");

		expect(errors).toEqual([]);
		expect(info.isRunning).toBe(false);
		expect(info.sessionId).toMatch(/^[0-9a-f-]{36}$/);

		const types = messages.map((m) =>
			m.type === "system" ? `system:${(m as any).subtype}` : m.type,
		);
		expect(types).toEqual([
			"system:init",
			"assistant", // tool_use
			"user", // tool_result
			"assistant", // policy denial note
			"assistant", // reply
			"result",
		]);
		for (const message of messages) {
			expect((message as any).session_id).toBe(info.sessionId);
		}

		const toolUse = (messages[1] as any).message.content[0];
		expect(toolUse).toMatchObject({
			type: "tool_use",
			name: "Read",
			input: { file_path: "note.txt" },
		});
		const toolResult = (messages[2] as any).message.content[0];
		expect(toolResult).toMatchObject({
			type: "tool_result",
			tool_use_id: toolUse.id,
			content: "synthetic hello",
			is_error: false,
		});
		expect((messages[3] as any).message.content[0].text).toBe(
			'Antigravity harness: Denied by policy "deny_all".',
		);
		const result = messages[5] as any;
		expect(result).toMatchObject({
			subtype: "success",
			is_error: false,
			result: "echo: Read note.txt",
		});
		expect(result.usage.input_tokens).toBe(10);

		const log = readBridgeLog();
		expect(log.map((m) => m.type)).toEqual(["start", "prompt", "end"]);
		const config = log[0]!.config;
		expect(log[0]!.protocol).toBe(1);
		expect(config).toMatchObject({
			provider: "openai-compatible",
			model: "qwen3:8b",
			conversationId: info.sessionId,
			resume: false,
			saveDir: join(cyrusHome, "antigravity", "conversations"),
			appDataDir: join(cyrusHome, "antigravity", "app-data"),
			systemInstructions: "You are Cyrus.",
			mcpServers: [
				{ type: "http", name: "linear", url: "https://mcp.linear.app/mcp" },
			],
		});
		expect(config.enabledTools).toEqual(["view_file", "run_command"]);
		expect(config.rules).toContainEqual({
			tool: "run_command",
			decision: "deny",
			commandPatterns: [{ kind: "prefix_word", value: "rm" }],
			name: "cyrus-deny:Bash(rm:*)",
		});
		expect(config.rules).toContainEqual({
			tool: "linear/*",
			decision: "allow",
			name: "cyrus-allow:linear/*",
		});
		expect(log[2]).toEqual({ type: "end", force: false });
	});

	it("propagates toolApprovalMode auto to the bridge without allow rules for assessed tools", async () => {
		const { runner, messages } = makeRunner("normal", {
			toolApprovalMode: "auto",
			provider: "gemini-api",
			baseUrl: undefined,
			allowedTools: ["Read", "Bash(git:*)", "WebFetch", "mcp__linear"],
		});
		await runner.start("hello");
		const config = readBridgeLog()[0]!.config;
		expect(config.approvalMode).toBe("auto");
		expect(config.autoAssessment).toBe(true);
		expect(JSON.stringify(messages)).not.toContain(
			"Automatic tool approval is unavailable",
		);
		expect(config.enabledTools).toEqual([
			"view_file",
			"run_command",
			"read_url_content",
		]);
		expect(config.rules.map((r: any) => `${r.decision}:${r.tool}`)).toEqual([
			"deny:run_command",
			"allow:view_file",
			"allow:linear/*",
		]);
	});

	it("fails closed for assessed tools when the provider has no safety evaluator", async () => {
		// openai-compatible (local) endpoint: the SDK cannot resolve its
		// auto-policy safety model, so Cyrus does not trust the assessment.
		const { runner, messages } = makeRunner("normal", {
			toolApprovalMode: "auto",
			allowedTools: ["Read", "Bash", "WebFetch", "mcp__linear"],
		});
		await runner.start("hello");
		const config = readBridgeLog()[0]!.config;
		expect(config.approvalMode).toBe("auto");
		expect(config.autoAssessment).toBe(false);
		expect(config.rules.map((r: any) => `${r.decision}:${r.tool}`)).toEqual([
			"deny:run_command", // explicit Bash(rm:*) deny stays in force
			"allow:view_file",
			"allow:linear/*",
			"deny:run_command",
			"deny:read_url_content",
		]);
		const notice = messages.find(
			(m: any) =>
				m.type === "assistant" &&
				m.message.content[0].text?.includes(
					"Automatic tool approval is unavailable",
				),
		);
		expect(notice).toBeDefined();
	});

	it("defaults the bridge to allowlist approval", async () => {
		const { runner } = makeRunner("normal");
		await runner.start("hello");
		const config = readBridgeLog()[0]!.config;
		expect(config.approvalMode).toBe("allowlist");
		expect(config.autoAssessment).toBe(false);
	});

	it("runs streamed follow-ups as further turns of the same conversation", async () => {
		const { runner, messages } = makeRunner("normal");
		const done = runner.startStreaming("first");
		expect(runner.isStreaming()).toBe(true);
		runner.addStreamMessage("second");
		const info = await done;

		const results = messages.filter((m) => m.type === "result") as any[];
		expect(results.map((r) => r.result)).toEqual([
			"echo: first",
			"echo: second",
		]);
		expect(new Set(messages.map((m: any) => m.session_id))).toEqual(
			new Set([info.sessionId]),
		);
		expect(readBridgeLog().map((m) => m.type)).toEqual([
			"start",
			"prompt",
			"prompt",
			"end",
		]);
		expect(runner.isStreaming()).toBe(false);
		expect(() => runner.addStreamMessage("too late")).toThrow(
			/no active Antigravity session/,
		);
	});

	it("resumes the saved conversation when given a resumeSessionId", async () => {
		const resumeSessionId = "11111111-2222-3333-4444-555555555555";
		const { runner, messages } = makeRunner("normal", { resumeSessionId });
		const info = await runner.start("continue");

		expect(info.sessionId).toBe(resumeSessionId);
		expect(readBridgeLog()[0]!.config).toMatchObject({
			conversationId: resumeSessionId,
			resume: true,
		});
		expect((messages[0] as any).session_id).toBe(resumeSessionId);
	});

	it("interrupt() cancels the active turn without ending the session", async () => {
		const { runner, messages } = makeRunner("slow");
		const done = runner.start("long task");
		await waitFor(() => messages.some((m) => m.type === "assistant"));
		await runner.interrupt();
		await done;

		expect(readBridgeLog().map((m) => m.type)).toEqual([
			"start",
			"prompt",
			"cancel",
			"end",
		]);
		const toolResult = messages.find((m) => m.type === "user") as any;
		expect(toolResult.message.content[0]).toMatchObject({
			is_error: true,
			content: "Tool call was cancelled",
		});
		// A cancelled turn does not produce a success result.
		expect(messages.filter((m) => m.type === "result")).toEqual([]);
	});

	it("stop() force-ends the bridge and reports no error", async () => {
		const { runner, messages, errors } = makeRunner("slow");
		const done = runner.start("long task");
		await waitFor(() => messages.some((m) => m.type === "assistant"));
		runner.stop();
		const info = await done;

		expect(info.isRunning).toBe(false);
		expect(errors).toEqual([]);
		expect(readBridgeLog().at(-1)).toEqual({ type: "end", force: true });
		expect(messages.filter((m) => m.type === "result")).toEqual([]);
	});

	it("kills a bridge that hangs on shutdown after its turns completed", async () => {
		const { runner, messages, errors } = makeRunner("hang", {
			endGraceMs: 200,
		});
		const info = await runner.start("hello");

		expect(info.isRunning).toBe(false);
		expect(errors).toEqual([]);
		const results = messages.filter((m) => m.type === "result") as any[];
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({
			subtype: "success",
			result: "echo: hello",
		});
	});

	it("turns fatal bridge errors into an actionable error result", async () => {
		const { runner, messages, errors } = makeRunner("fatal", {
			baseUrl: undefined,
		});
		await runner.start("hello");

		const result = messages.find((m) => m.type === "result") as any;
		expect(result.is_error).toBe(true);
		expect(result.errors[0]).toContain("needs a Gemini API key");
		expect(result.errors[0]).toContain(
			"Consumer Antigravity logins are not supported",
		);
		expect(errors[0]?.message).toContain("missing_credentials");
	});

	it("reports a crashed bridge with its stderr tail", async () => {
		const { runner, messages, errors } = makeRunner("crash");
		await runner.start("hello");

		const result = messages.find((m) => m.type === "result") as any;
		expect(result.is_error).toBe(true);
		expect(result.errors[0]).toContain("exit code 3");
		expect(result.errors[0]).toContain("simulated harness crash");
		expect(errors).toHaveLength(1);
	});

	it("explains how to fix a missing Python interpreter", async () => {
		const { runner, messages } = makeRunner("normal", {
			pythonPath: join(workdir, "no-such-python"),
		});
		await runner.start("hello");

		const result = messages.find((m) => m.type === "result") as any;
		expect(result.errors[0]).toContain("was not found");
		expect(result.errors[0]).toContain("antigravity.pythonPath");
	});
});

describe("resolveAntigravityProvider", () => {
	it("prefers explicit provider, then baseUrl, then Vertex env, then Gemini API", () => {
		expect(
			resolveAntigravityProvider(
				{ provider: "vertex", baseUrl: "http://x" },
				{},
			),
		).toBe("vertex");
		expect(resolveAntigravityProvider({ baseUrl: "http://x" }, {})).toBe(
			"openai-compatible",
		);
		expect(
			resolveAntigravityProvider({}, { GOOGLE_GENAI_USE_VERTEXAI: "true" }),
		).toBe("vertex");
		expect(resolveAntigravityProvider({}, {})).toBe("gemini-api");
	});
});

async function waitFor(predicate: () => boolean, timeoutMs = 5000) {
	const started = Date.now();
	while (!predicate()) {
		if (Date.now() - started > timeoutMs) {
			throw new Error("Timed out waiting for condition");
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("resolvePythonInterpreter", () => {
	it("expands a leading ~/ and leaves bare commands and other paths untouched", () => {
		const home = process.env.HOME as string;
		expect(
			resolvePythonInterpreter("~/.cyrus/antigravity-venv/bin/python", {}),
		).toBe(join(home, ".cyrus/antigravity-venv/bin/python"));
		expect(resolvePythonInterpreter("/opt/venv/bin/python", {})).toBe(
			"/opt/venv/bin/python",
		);
		expect(resolvePythonInterpreter(undefined, {})).toBe("python3");
		expect(resolvePythonInterpreter("python3.12", {})).toBe("python3.12");
		expect(
			resolvePythonInterpreter(undefined, {
				CYRUS_ANTIGRAVITY_PYTHON: "~/py/bin/python",
			}),
		).toBe(join(home, "py/bin/python"));
	});

	it("spawns the bridge through a documented ~/ pythonPath", async () => {
		// A temporary HOME holding a venv-like symlink to the real interpreter.
		const fakeHome = mkdtempSync(join(tmpdir(), "cyrus-agy-fakehome-"));
		const realPython = execFileSync(
			PYTHON,
			["-c", "import sys; print(sys.executable)"],
			{
				encoding: "utf8",
			},
		).trim();
		mkdirSync(join(fakeHome, ".cyrus/antigravity-venv/bin"), {
			recursive: true,
		});
		symlinkSync(
			realPython,
			join(fakeHome, ".cyrus/antigravity-venv/bin/python"),
		);
		const originalHome = process.env.HOME;
		process.env.HOME = fakeHome;
		try {
			const { runner, messages } = makeRunner("normal", {
				pythonPath: "~/.cyrus/antigravity-venv/bin/python",
			});
			await runner.start("hello");
			expect(messages.at(-1)).toMatchObject({
				type: "result",
				subtype: "success",
				result: "echo: hello",
			});
		} finally {
			process.env.HOME = originalHome;
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});
});
