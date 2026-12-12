import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeRunner } from "../src/ClaudeRunner.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));

vi.mock("node:fs", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:fs")>()),
	createWriteStream: vi.fn(() => ({
		write: vi.fn(),
		end: vi.fn(),
		on: vi.fn(),
	})),
}));

const roots: string[] = [];
afterEach(() => {
	vi.clearAllMocks();
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

describe("Cyrus permission policy", () => {
	it("passes pre-scaffolded local plugins without requesting a synchronous fetch", async () => {
		const root = mkdtempSync(join(tmpdir(), "cyrus-local-plugin-"));
		roots.push(root);
		const pluginPath = join(root, "cyrus-skills-plugin");
		mkdirSync(pluginPath);
		vi.mocked(query).mockImplementation(
			async function* () {} as unknown as typeof query,
		);
		const runner = new ClaudeRunner({
			workingDirectory: root,
			cyrusHome: root,
			plugins: [{ type: "local", path: pluginPath }],
		});

		await runner.start("Check local plugin startup");

		const options = vi.mocked(query).mock.calls[0]?.[0].options;
		expect(options?.plugins).toEqual([{ type: "local", path: pluginPath }]);
		expect(options?.env).not.toHaveProperty("CLAUDE_CODE_SYNC_PLUGIN_INSTALL");
	});

	it.each([
		["first party", {}],
		["Bedrock", { CLAUDE_CODE_USE_BEDROCK: "1" }],
		["Vertex", { CLAUDE_CODE_USE_VERTEX: "1" }],
		["Foundry", { CLAUDE_CODE_USE_FOUNDRY: "1" }],
		["Mantle", { CLAUDE_CODE_USE_MANTLE: "1" }],
		["telemetry disabled", { DISABLE_TELEMETRY: "1" }],
		["do not track", { DO_NOT_TRACK: "1" }],
	] as const)("keeps default mode for %s, including settings defaultMode", async (_label, env) => {
		const root = mkdtempSync(join(tmpdir(), "cyrus-permission-mode-"));
		roots.push(root);
		mkdirSync(join(root, ".claude"));
		const settingsPath = join(root, ".claude", "settings.json");
		writeFileSync(
			settingsPath,
			JSON.stringify({ permissions: { defaultMode: "auto" } }),
		);
		writeFileSync(
			join(root, ".claude", "settings.local.json"),
			JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }),
		);
		vi.mocked(query).mockImplementation(
			async function* () {} as unknown as typeof query,
		);
		const onAskUserQuestion = vi.fn();
		const runner = new ClaudeRunner({
			workingDirectory: root,
			cyrusHome: root,
			additionalEnv: { ...env },
			allowedTools: ["Read", "Bash(pwd)"],
			disallowedTools: ["Write"],
			sandbox: {
				enabled: true,
				allowUnsandboxedCommands: false,
				filesystem: { allowWrite: [root] },
			},
			onAskUserQuestion,
			resumeSessionId: "existing-session",
		});
		await runner.start("Check permissions");
		const options = vi.mocked(query).mock.calls[0]?.[0].options;
		expect(options).toMatchObject({
			permissionMode: "default",
			settingSources: ["user", "project", "local"],
			cwd: root,
			resume: "existing-session",
			env,
			allowedTools: expect.arrayContaining(["Read", "Bash(pwd)"]),
			disallowedTools: expect.arrayContaining(["Write"]),
			canUseTool: expect.any(Function),
			sandbox: {
				enabled: true,
				allowUnsandboxedCommands: false,
				filesystem: { allowWrite: [root] },
			},
		});
		// SDK 0.3.323 may consult canUseTool again after a PreToolUse hook
		// returns allow. The callback must preserve the tool input while the
		// independently configured sandbox remains active in the query options.
		await expect(
			options?.canUseTool?.(
				"Bash",
				{ command: "pwd" },
				{
					signal: new AbortController().signal,
					toolUseID: "permission-test",
					suppressAlwaysAllowRule: true,
				},
			),
		).resolves.toEqual({
			behavior: "allow",
			updatedInput: { command: "pwd" },
		});
		expect(onAskUserQuestion).not.toHaveBeenCalled();
		expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
			permissions: { defaultMode: "auto" },
		});
	});

	it.each([
		["Bedrock", { CLAUDE_CODE_USE_BEDROCK: "1" }],
		["Vertex", { CLAUDE_CODE_USE_VERTEX: "1" }],
		["Foundry", { CLAUDE_CODE_USE_FOUNDRY: "1" }],
		["Mantle", { CLAUDE_CODE_USE_MANTLE: "1" }],
	] as const)("preserves custom model, fallback, and hook policy for %s", async (_label, providerEnv) => {
		const root = mkdtempSync(join(tmpdir(), "cyrus-provider-policy-"));
		roots.push(root);
		vi.mocked(query).mockImplementation(
			async function* () {} as unknown as typeof query,
		);
		const promptHook = vi.fn(async () => ({}));
		const stopHook = vi.fn(async () => ({}));
		const runner = new ClaudeRunner({
			workingDirectory: root,
			cyrusHome: root,
			model: "custom-deployment-opus",
			fallbackModel: "fallback-deployment-sonnet",
			additionalEnv: { ...providerEnv },
			allowedTools: ["Read", "Task"],
			hooks: {
				UserPromptSubmit: [
					{ matcher: ".*", hooks: [promptHook], timeout: 0.25 },
				],
				Stop: [{ matcher: ".*", hooks: [stopHook], timeout: 0.25 }],
			},
		});

		await runner.start("Check provider policy");
		const options = vi.mocked(query).mock.calls[0]?.[0].options;
		expect(options).toMatchObject({
			model: "custom-deployment-opus",
			fallbackModel: "fallback-deployment-sonnet",
			permissionMode: "default",
			env: providerEnv,
			allowedTools: ["Read", "Task"],
		});
		expect(options?.env).not.toHaveProperty("CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT");
		expect(options?.env).not.toHaveProperty(
			"CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK",
		);
		expect(options?.env).not.toHaveProperty("CLAUDE_CODE_FORK_SUBAGENT");
		expect(options?.env).not.toHaveProperty(
			"CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS",
		);
		expect(options?.env).not.toHaveProperty("CLAUDE_CODE_SYNC_PLUGIN_INSTALL");
		expect(options?.env?.CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME).toBe("1");
		expect(options?.env?.CLAUDE_CODE_DISABLE_SHELL_HEAD_START).toBe("1");
		expect(options?.env).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
		expect(options?.env).not.toHaveProperty("CLAUDE_CODE_MODEL_CATALOG");
		expect(options?.env?.CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION).toBe(
			process.env.CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION,
		);
		expect(options?.env).not.toHaveProperty(
			"CLAUDE_CODE_DISABLE_NESTED_SESSION_ID",
		);
		expect(options).not.toHaveProperty("agents");
		expect(options).not.toHaveProperty("managedSettings");
		expect(options).not.toHaveProperty("plugins");
		expect(options?.hooks?.UserPromptSubmit).toEqual([
			{ matcher: ".*", hooks: [promptHook], timeout: 0.25 },
		]);
		expect(options?.hooks?.UserPromptSubmit?.[0]).not.toHaveProperty(
			"onFailure",
		);
		expect(options?.hooks?.Stop).toEqual([
			{ matcher: ".*", hooks: [stopHook], timeout: 0.25 },
			expect.objectContaining({
				matcher: ".*",
				hooks: [expect.any(Function)],
			}),
		]);
		expect(
			options?.hooks?.Stop?.every((matcher) => matcher.onFailure === undefined),
		).toBe(true);
	});
});

describe("toolApprovalMode auto", () => {
	const canUseOptions = {
		signal: new AbortController().signal,
		toolUseID: "auto-test",
		suppressAlwaysAllowRule: true,
	};

	async function startAuto(extra: Record<string, unknown> = {}) {
		const root = mkdtempSync(join(tmpdir(), "cyrus-auto-approval-"));
		roots.push(root);
		vi.mocked(query).mockImplementation(async function* () {
			yield { type: "system", subtype: "init", session_id: "auto-session" };
		} as unknown as typeof query);
		const runner = new ClaudeRunner({
			workingDirectory: root,
			cyrusHome: root,
			toolApprovalMode: "auto",
			allowedTools: ["Read", "Edit", "Bash", "mcp__linear"],
			disallowedTools: ["Bash(rm:*)"],
			allowedDirectories: ["/attachments"],
			...extra,
		});
		await runner.start("Check auto approval");
		return { root, options: vi.mocked(query).mock.calls[0]?.[0].options };
	}

	it("uses permissionMode auto without pre-approving the ordinary allow-list", async () => {
		const { options } = await startAuto();
		expect(options?.permissionMode).toBe("auto");
		// Only Cyrus's own directory Read grant remains pre-approved.
		expect(options?.allowedTools).toEqual(["Read(//attachments/**)"]);
		// Explicit denials still apply.
		expect(options?.disallowedTools).toEqual(
			expect.arrayContaining(["Bash(rm:*)"]),
		);
	});

	it("denies calls the classifier escalates to canUseTool", async () => {
		const { options } = await startAuto();
		await expect(
			options?.canUseTool?.("Bash", { command: "pwd" }, canUseOptions),
		).resolves.toMatchObject({ behavior: "deny" });
	});

	it("keeps routing AskUserQuestion to the configured handler", async () => {
		const onAskUserQuestion = vi.fn(async () => ({
			answered: true,
			answers: { "Pick one?": "A" },
		}));
		const { options } = await startAuto({ onAskUserQuestion });
		const questions = [
			{
				question: "Pick one?",
				header: "Pick",
				options: [
					{ label: "A", description: "a" },
					{ label: "B", description: "b" },
				],
				multiSelect: false,
			},
		];
		await expect(
			options?.canUseTool?.("AskUserQuestion", { questions }, canUseOptions),
		).resolves.toEqual({
			behavior: "allow",
			updatedInput: { questions, answers: { "Pick one?": "A" } },
		});
		expect(onAskUserQuestion).toHaveBeenCalledOnce();
	});

	it("keeps the allowlist and default mode when toolApprovalMode is allowlist", async () => {
		const { options } = await startAuto({ toolApprovalMode: "allowlist" });
		expect(options?.permissionMode).toBe("default");
		expect(options?.allowedTools).toEqual(
			expect.arrayContaining(["Read", "Edit", "Bash", "mcp__linear"]),
		);
		// Without onAskUserQuestion no canUseTool is installed (unchanged).
		expect(options?.canUseTool).toBeUndefined();
	});
});

// Synthetic SDK contract fixtures, not recordings of authenticated model turns.
describe("SDK 0.3.293+ result envelopes", () => {
	it("preserves fail-closed auto-mode results and surfaces the terminal SDK error", async () => {
		const root = mkdtempSync(join(tmpdir(), "cyrus-sdk-auto-mode-"));
		roots.push(root);
		const message = {
			type: "result" as const,
			subtype: "success" as const,
			is_error: true,
			result: "Automatic tool review did not produce a verdict.",
			session_id: "sdk-auto-mode-unchecked",
			permission_denials: [
				{
					tool_name: "Bash",
					tool_use_id: "tool-auto-1",
					tool_input: { command: "pwd" },
					auto_mode_unchecked: "no_verdict" as const,
				},
			],
		};
		const terminalError = new Error(
			"Automatic tool review did not produce a verdict.",
		);
		vi.mocked(query).mockImplementation(async function* () {
			yield message;
			throw terminalError;
		} as unknown as typeof query);
		const onMessage = vi.fn();
		const onError = vi.fn();
		const onComplete = vi.fn();
		const runner = new ClaudeRunner({
			workingDirectory: root,
			cyrusHome: root,
			onMessage,
			onError,
			onComplete,
		});

		await runner.start("Check fail-closed auto review");

		expect(onMessage).toHaveBeenCalledExactlyOnceWith(message);
		expect(runner.getMessages()).toEqual([message]);
		expect(onError).toHaveBeenCalledExactlyOnceWith(terminalError);
		expect(onComplete).not.toHaveBeenCalled();
		const options = vi.mocked(query).mock.calls[0]?.[0].options;
		expect(options?.env).not.toHaveProperty(
			"CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR",
		);
	});

	it("preserves the managed sideload startup refusal", async () => {
		const root = mkdtempSync(join(tmpdir(), "cyrus-sdk-sideload-refusal-"));
		roots.push(root);
		const message = {
			type: "result" as const,
			subtype: "error_during_execution" as const,
			is_error: true,
			result: "Managed settings disabled launch-time sideload options.",
			session_id: "sdk-sideload-refusal",
			startup_failure_reason: "sideload_flags_disabled" as const,
		};
		vi.mocked(query).mockImplementation(async function* () {
			yield message;
		} as unknown as typeof query);
		const onMessage = vi.fn();
		const runner = new ClaudeRunner({
			workingDirectory: root,
			cyrusHome: root,
			onMessage,
		});

		await runner.start("Check managed sideload refusal");

		expect(onMessage).toHaveBeenCalledExactlyOnceWith(message);
		expect(runner.getMessages()).toEqual([message]);
	});

	it.each([
		{ detachedToolCall: true },
		{
			type: "text",
			file: { filePath: "notebook.ipynb", cells: [] },
			part: { firstCell: 20, totalCells: 100 },
		},
		{
			type: "text",
			file: { filePath: "encoded.txt", content: "" },
			notText: "not_utf8",
		},
		{
			content: [{ type: "text", text: "MCP response" }],
			structuredContentOmitted: true,
		},
		{
			content: [{ type: "text", text: "MCP error" }],
			_meta: { source: "connector" },
		},
	])("preserves the tool result envelope %j", async (toolUseResult) => {
		const root = mkdtempSync(join(tmpdir(), "cyrus-sdk-envelope-"));
		roots.push(root);
		const message = {
			type: "user" as const,
			session_id: "sdk-envelope-test",
			parent_tool_use_id: null,
			message: {
				role: "user" as const,
				content: [
					{
						type: "tool_result" as const,
						tool_use_id: "tool-1",
						content: "Visible result",
					},
				],
			},
			tool_use_result: toolUseResult,
		};
		vi.mocked(query).mockImplementation(async function* () {
			yield message;
		} as unknown as typeof query);
		const onMessage = vi.fn();
		const runner = new ClaudeRunner({
			workingDirectory: root,
			cyrusHome: root,
			onMessage,
		});
		await runner.start("Check envelope");
		expect(onMessage).toHaveBeenCalledExactlyOnceWith(message);
	});

	it("keeps all sandbox precedence fields in the SDK sandbox option", async () => {
		const root = mkdtempSync(join(tmpdir(), "cyrus-sdk-sandbox-option-"));
		roots.push(root);
		vi.mocked(query).mockImplementation(
			async function* () {} as unknown as typeof query,
		);
		const sandbox = {
			enabled: true,
			filesystem: {
				disabled: true,
				allowRead: [root],
				denyRead: [join(root, "private")],
			},
			credentials: {
				files: [{ path: join(root, ".secret"), mode: "deny" as const }],
			},
		};
		const runner = new ClaudeRunner({
			workingDirectory: root,
			cyrusHome: root,
			autoMemoryDirectory: join(root, "memory"),
			sandbox,
		});

		await runner.start("Check sandbox precedence");

		const options = vi.mocked(query).mock.calls[0]?.[0].options;
		expect(options?.sandbox).toEqual(sandbox);
		expect(options?.settings).toEqual({
			autoMemoryDirectory: join(root, "memory"),
		});
		expect(options?.settings).not.toHaveProperty("sandbox");
		expect(options?.settingsDelivery).toBe("initialize");
	});
});
