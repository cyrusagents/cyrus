import crypto from "node:crypto";
import { realpathSync } from "node:fs";
import { cwd } from "node:process";
import type {
	SDKAssistantMessage,
	SDKMessage,
	SDKResultMessage,
	SDKUserMessage,
} from "cyrus-core";
import { AUTO_UNAVAILABLE_REASON } from "./toolPolicy.js";
import type { BridgeEvent, BridgeUsage } from "./types.js";

export const DEFAULT_ANTIGRAVITY_MODEL_LABEL = "antigravity";

type SDKSystemInitMessage = Extract<
	SDKMessage,
	{ type: "system"; subtype: "init" }
>;
type ToolInput = Record<string, unknown>;

/** Human-readable remediation for each bridge error code. */
const ERROR_HINTS: Record<string, string> = {
	python_not_found:
		"Install Python 3.10+ and set antigravity.pythonPath in config.json (or CYRUS_ANTIGRAVITY_PYTHON).",
	sdk_not_installed:
		"Install the official SDK into that interpreter: <python> -m pip install google-antigravity.",
	missing_credentials:
		"Configure a Gemini API key, Vertex AI, or an OpenAI-compatible local endpoint. Consumer Antigravity logins are not supported.",
	auth_failed:
		"The provider rejected the credentials. Check GEMINI_API_KEY or your Vertex AI Application Default Credentials.",
	quota_exhausted:
		"The provider reported a quota or rate limit. Wait and retry, or use a different key/project.",
	provider_unavailable:
		"The model endpoint could not be reached. For local models, make sure the server at antigravity.baseUrl is running.",
	model_not_found:
		"The configured model is not available from this provider. Check antigravityDefaultModel or the [model=...] selector.",
	resume_failed:
		"The saved Antigravity conversation could not be resumed (it may have been created on another machine or deleted).",
};

function errorWithHint(code: string, message: string): string {
	const hint = ERROR_HINTS[code];
	return hint && !message.includes(hint) ? `${message}\n\n${hint}` : message;
}

export interface MapperContext {
	workingDirectory?: string;
	model?: string;
	getSessionId(): string;
	emitMessage(message: SDKMessage): void;
}

function realpathOrSelf(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** Strip the working directory (or its realpath, e.g. macOS /private/tmp). */
function relativize(path: string, workingDirectory?: string): string {
	if (!workingDirectory) return path;
	for (const root of new Set([
		workingDirectory,
		realpathOrSelf(workingDirectory),
	])) {
		if (path.startsWith(`${root}/`)) {
			return path.slice(root.length + 1);
		}
	}
	return path;
}

function firstString(args: ToolInput, keys: string[]): string | undefined {
	for (const key of keys) {
		const value = args[key];
		if (typeof value === "string" && value) return value;
	}
	return undefined;
}

function normalizeMcpIdentifier(value: string): string {
	return value.replace(/[^a-zA-Z0-9_-]+/g, "_") || "unknown";
}

/**
 * Project an Antigravity tool call onto the Claude-style tool names that
 * Cyrus's activity formatting understands.
 */
export function projectAntigravityTool(
	name: string,
	args: ToolInput,
	options: {
		serverName?: string | null;
		path?: string | null;
		workingDirectory?: string;
	},
): { toolName: string; toolInput: ToolInput } {
	if (options.serverName) {
		return {
			toolName: `mcp__${normalizeMcpIdentifier(options.serverName)}__${normalizeMcpIdentifier(name)}`,
			toolInput: args,
		};
	}
	const rawPath =
		options.path ??
		firstString(args, [
			"file_path",
			"path",
			"AbsolutePath",
			"TargetFile",
			"directory_path",
			"DirectoryPath",
			"SearchPath",
		]);
	const filePath = rawPath
		? relativize(rawPath, options.workingDirectory)
		: undefined;
	switch (name) {
		case "view_file":
			return {
				toolName: "Read",
				toolInput: { ...(filePath && { file_path: filePath }) },
			};
		case "create_file":
			return {
				toolName: "Write",
				toolInput: { ...(filePath && { file_path: filePath }) },
			};
		case "edit_file":
			return {
				toolName: "Edit",
				toolInput: { ...(filePath && { file_path: filePath }) },
			};
		case "run_command":
			return {
				toolName: "Bash",
				toolInput: {
					command:
						firstString(args, ["command_line", "CommandLine", "command"]) ?? "",
				},
			};
		case "list_directory":
		case "find_file":
			return {
				toolName: "Glob",
				toolInput: {
					pattern:
						firstString(args, ["pattern", "Pattern", "query"]) ??
						filePath ??
						"*",
					...(filePath && { path: filePath }),
				},
			};
		case "search_directory":
			return {
				toolName: "Grep",
				toolInput: {
					pattern: firstString(args, ["query", "Query", "pattern"]) ?? "",
					...(filePath && { path: filePath }),
				},
			};
		case "read_url_content":
			return {
				toolName: "WebFetch",
				toolInput: { url: firstString(args, ["url", "Url", "uri"]) ?? "" },
			};
		case "search_web":
			return {
				toolName: "WebSearch",
				toolInput: { query: firstString(args, ["query", "Query"]) ?? "" },
			};
		default:
			return { toolName: name, toolInput: args };
	}
}

function emptyUsageBlock(): SDKAssistantMessage["message"]["usage"] {
	return {
		input_tokens: 0,
		output_tokens: 0,
		cache_creation_input_tokens: 0,
		cache_read_input_tokens: 0,
		fallback_credit: null,
		output_tokens_details: null,
		cache_creation: null,
		inference_geo: null,
		iterations: null,
		server_tool_use: null,
		service_tier: null,
		speed: null,
	};
}

function resultUsage(usage: BridgeUsage): SDKResultMessage["usage"] {
	return {
		input_tokens: usage.inputTokens ?? 0,
		output_tokens: usage.outputTokens ?? 0,
		cache_creation_input_tokens: 0,
		cache_read_input_tokens: usage.cachedInputTokens ?? 0,
		fallback_credit: {
			status: { type: "not_applied", reason: "not_enabled" },
		},
		output_tokens_details: { thinking_tokens: usage.thoughtTokens ?? 0 },
		cache_creation: {
			ephemeral_1h_input_tokens: 0,
			ephemeral_5m_input_tokens: 0,
		},
		inference_geo: "unknown",
		iterations: [],
		server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
		service_tier: "standard",
		speed: "standard",
	} as SDKResultMessage["usage"];
}

/**
 * Translates Python-bridge events into Cyrus `SDKMessage`s and accumulates
 * the session message list. One `result` message is emitted per completed
 * turn so follow-up prompts behave like Claude streaming sessions.
 */
export class AntigravityEventMapper {
	private messages: SDKMessage[] = [];
	private hasInit = false;
	private startedAtMs = Date.now();
	private turnStartedAtMs = Date.now();
	private turns = 0;
	private resultsEmitted = 0;
	private lastAssistantText: string | null = null;
	private fatalError: { code: string; message: string } | null = null;
	private turnError: { code: string; message: string } | null = null;
	private openTools = new Map<
		string,
		{ toolName: string; toolInput: ToolInput }
	>();
	private tools: string[] = [];
	private mcpServers: string[] = [];
	private model: string | undefined;

	constructor(private readonly ctx: MapperContext) {
		this.model = ctx.model;
	}

	reset(): void {
		this.messages = [];
		this.hasInit = false;
		this.startedAtMs = Date.now();
		this.turnStartedAtMs = Date.now();
		this.turns = 0;
		this.resultsEmitted = 0;
		this.lastAssistantText = null;
		this.fatalError = null;
		this.turnError = null;
		this.openTools.clear();
		this.tools = [];
		this.mcpServers = [];
		this.model = this.ctx.model;
	}

	getMessages(): SDKMessage[] {
		return [...this.messages];
	}

	getFatalError(): { code: string; message: string } | null {
		return this.fatalError;
	}

	handle(event: BridgeEvent): void {
		switch (event.type) {
			case "ready":
				this.tools = event.enabledTools;
				this.mcpServers = event.mcpServers;
				if (event.model) this.model = event.model;
				this.emitInit();
				if (event.approvalMode === "auto" && event.autoAssessment === false) {
					this.emitText(
						`Antigravity harness: ${AUTO_UNAVAILABLE_REASON}`,
						false,
					);
				}
				this.turnStartedAtMs = Date.now();
				break;
			case "tool_call": {
				const projection = projectAntigravityTool(
					event.name,
					event.args ?? {},
					{
						serverName: event.serverName,
						path: event.path,
						workingDirectory: this.ctx.workingDirectory,
					},
				);
				this.openTools.set(event.id, projection);
				this.push({
					type: "assistant",
					message: this.assistantMessage([
						{
							type: "tool_use",
							id: event.id,
							name: projection.toolName,
							input: projection.toolInput,
						},
					]),
					parent_tool_use_id: null,
					uuid: crypto.randomUUID(),
					session_id: this.ctx.getSessionId(),
				} as SDKAssistantMessage);
				break;
			}
			case "tool_result": {
				if (!this.openTools.has(event.id)) break;
				this.openTools.delete(event.id);
				const isError = Boolean(event.error);
				const content = isError
					? (event.error as string)
					: event.result?.trim() || "Completed";
				this.push({
					type: "user",
					message: {
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: event.id,
								content,
								is_error: isError,
							},
						],
					},
					parent_tool_use_id: null,
					uuid: crypto.randomUUID(),
					session_id: this.ctx.getSessionId(),
				} as unknown as SDKUserMessage);
				break;
			}
			case "assistant_text":
				this.emitText(event.text);
				break;
			case "step_error":
				// Policy denials and recoverable step failures: surface them in the
				// timeline so operators can see what the harness refused.
				this.emitText(`Antigravity harness: ${event.message}`, false);
				break;
			case "error":
				if (event.fatal) {
					this.fatalError = { code: event.code, message: event.message };
				} else {
					this.turnError = { code: event.code, message: event.message };
				}
				break;
			case "turn_complete": {
				this.turns += 1;
				if (event.cancelled) {
					this.turnError = null;
					break;
				}
				if (event.failed || this.turnError) {
					const error = this.turnError ?? {
						code: "execution_error",
						message: "Antigravity turn failed",
					};
					this.push(
						this.errorResult(
							errorWithHint(error.code, error.message),
							event.usage ?? {},
						),
					);
				} else {
					const text =
						event.text?.trim() ||
						this.lastAssistantText ||
						"Antigravity session completed";
					this.push(
						this.successResult(text, event.usage ?? {}, event.stopReason),
					);
				}
				this.turnError = null;
				this.turnStartedAtMs = Date.now();
				break;
			}
			case "idle":
			case "exit":
				break;
		}
	}

	/**
	 * Close the session: make sure an init message exists and that a failure
	 * which never produced a turn result is reported as an error result.
	 */
	finalize(opts: { wasStopped: boolean; processError?: string }): SDKMessage[] {
		if (!this.hasInit) this.emitInit();
		if (!opts.wasStopped && this.resultsEmitted === 0) {
			const error = this.fatalError
				? errorWithHint(this.fatalError.code, this.fatalError.message)
				: opts.processError
					? errorWithHint("bridge_crashed", opts.processError)
					: this.turnError
						? errorWithHint(this.turnError.code, this.turnError.message)
						: null;
			if (error) {
				this.push(this.errorResult(error, {}));
			}
		} else if (!opts.wasStopped && this.fatalError) {
			this.push(
				this.errorResult(
					errorWithHint(this.fatalError.code, this.fatalError.message),
					{},
				),
			);
		}
		return this.getMessages();
	}

	private push(message: SDKMessage): void {
		if (message.type === "result") this.resultsEmitted += 1;
		this.messages.push(message);
		this.ctx.emitMessage(message);
	}

	private emitText(text: string, rememberAsResponse = true): void {
		const normalized = text.trim();
		if (!normalized) return;
		if (rememberAsResponse) this.lastAssistantText = normalized;
		this.push({
			type: "assistant",
			message: this.assistantMessage([{ type: "text", text: normalized }]),
			parent_tool_use_id: null,
			uuid: crypto.randomUUID(),
			session_id: this.ctx.getSessionId(),
		} as SDKAssistantMessage);
	}

	private assistantMessage(
		content: Array<Record<string, unknown>>,
	): SDKAssistantMessage["message"] {
		return {
			id: crypto.randomUUID(),
			type: "message",
			role: "assistant",
			content: content as unknown as SDKAssistantMessage["message"]["content"],
			model: this.model || DEFAULT_ANTIGRAVITY_MODEL_LABEL,
			stop_reason: null,
			stop_sequence: null,
			stop_details: null,
			usage: emptyUsageBlock(),
			container: null,
			context_management: null,
			diagnostics: null,
		} as SDKAssistantMessage["message"];
	}

	private emitInit(): void {
		if (this.hasInit) return;
		this.hasInit = true;
		const init: SDKSystemInitMessage = {
			type: "system",
			subtype: "init",
			agents: undefined,
			apiKeySource: "user",
			claude_code_version: "antigravity-sdk",
			cwd: this.ctx.workingDirectory || cwd(),
			tools: this.tools,
			mcp_servers: this.mcpServers.map((name) => ({
				name,
				status: "connected",
			})),
			model: this.model || DEFAULT_ANTIGRAVITY_MODEL_LABEL,
			permissionMode: "default",
			slash_commands: [],
			output_style: "default",
			skills: [],
			plugins: [],
			uuid: crypto.randomUUID(),
			session_id: this.ctx.getSessionId(),
		} as SDKSystemInitMessage;
		this.push(init);
	}

	private successResult(
		result: string,
		usage: BridgeUsage,
		stopReason?: string,
	): SDKResultMessage {
		return {
			type: "result",
			subtype: "success",
			duration_ms: Math.max(Date.now() - this.turnStartedAtMs, 0),
			duration_api_ms: 0,
			is_error: false,
			num_turns: this.turns,
			result,
			stop_reason:
				stopReason && stopReason !== "UNSPECIFIED" ? stopReason : null,
			total_cost_usd: 0,
			usage: resultUsage(usage),
			modelUsage: {},
			permission_denials: [],
			uuid: crypto.randomUUID(),
			session_id: this.ctx.getSessionId(),
		} as SDKResultMessage;
	}

	private errorResult(message: string, usage: BridgeUsage): SDKResultMessage {
		return {
			type: "result",
			subtype: "error_during_execution",
			duration_ms: Math.max(Date.now() - this.startedAtMs, 0),
			duration_api_ms: 0,
			is_error: true,
			num_turns: this.turns,
			stop_reason: null,
			errors: [message],
			total_cost_usd: 0,
			usage: resultUsage(usage),
			modelUsage: {},
			permission_denials: [],
			uuid: crypto.randomUUID(),
			session_id: this.ctx.getSessionId(),
		} as SDKResultMessage;
	}
}
