import crypto from "node:crypto";
import { realpathSync } from "node:fs";
import { cwd } from "node:process";
import type {
	SDKAssistantMessage,
	SDKMessage,
	SDKResultMessage,
	SDKUserMessage,
} from "cyrus-core";
import { parseAgyMcpToolName } from "./permissions.js";

export const DEFAULT_ANTIGRAVITY_MODEL_LABEL = "antigravity";

type SDKSystemInitMessage = Extract<
	SDKMessage,
	{ type: "system"; subtype: "init" }
>;
type Json = Record<string, unknown>;

/** Remediation appended to error results, keyed by runner error code. */
export const ERROR_HINTS: Record<string, string> = {
	agy_not_found:
		"Install the official Antigravity CLI (https://antigravity.google/docs/getting-started?tab=cli) for the user running Cyrus and set antigravity.agyPath in config.json if it is not on PATH.",
	auth_required:
		"agy is not signed in for the user running Cyrus. Sign in natively once with `agy` (interactive) or `agy acp --login`; Cyrus never handles agy credentials.",
	acp_unsupported:
		"This agy build does not speak ACP v1. Update the Antigravity CLI (`agy acp --help` must work).",
	resume_failed:
		"The saved agy session could not be resumed; start a new session.",
};

function withHint(code: string, message: string): string {
	const hint = ERROR_HINTS[code];
	return hint && !message.includes(hint) ? `${message}\n\n${hint}` : message;
}

function asRecord(value: unknown): Json {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Json)
		: {};
}

function str(record: Json, keys: string[]): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value) return value;
	}
	return undefined;
}

function relativize(path: string, workingDirectory?: string): string {
	if (!workingDirectory) return path;
	const roots = new Set([workingDirectory]);
	try {
		roots.add(realpathSync(workingDirectory));
	} catch {
		// ignore
	}
	for (const root of roots) {
		if (path.startsWith(`${root}/`)) return path.slice(root.length + 1);
	}
	return path;
}

/**
 * agy wraps `run_command` results as "Created At … Completed At … Command
 * exited with code N.\n\nCommand output:\n<output>"; keep what matters.
 */
export function cleanCommandOutput(text: string): string {
	const normalized = text.replace(/\r\n/g, "\n");
	const output = normalized.match(/Command output:\n([\s\S]*)$/);
	if (output?.[1] !== undefined) return output[1].trimEnd();
	const exit = normalized.match(/Command exited with code \d+\.?/);
	if (exit) {
		return normalized.includes("No output from the command")
			? `${exit[0]} No output.`
			: exit[0];
	}
	return text;
}

/** Text carried by an ACP ContentBlock or ToolCallContent entry. */
function contentText(block: unknown): string {
	const record = asRecord(block);
	if (record.type === "text" && typeof record.text === "string")
		return record.text;
	if (record.type === "content") return contentText(record.content);
	if (record.type === "diff") {
		const path = typeof record.path === "string" ? record.path : "file";
		return `Updated ${path}`;
	}
	if (record.type === "resource_link" && typeof record.uri === "string")
		return record.uri;
	if (record.type === "resource") return contentText(record.resource);
	return "";
}

interface ToolState {
	id: string;
	/** agy tool name (`read_file`, `run_command`, `mcp_<server>_<tool>`, …). */
	name?: string;
	title?: string;
	kind?: string;
	rawInput?: unknown;
	rawOutput?: unknown;
	locations?: Array<{ path?: string }>;
	content?: unknown[];
	emittedUse: boolean;
}

/**
 * Map an ACP tool call onto Claude-style tool names so Cyrus's activity
 * formatting (Read/Edit/Bash/Grep/WebFetch/mcp__…) renders it.
 */
export function projectAcpTool(
	tool: Pick<ToolState, "name" | "title" | "kind" | "rawInput" | "locations">,
	workingDirectory?: string,
	mcpServerNames: string[] = [],
): { toolName: string; toolInput: Json } {
	const input = asRecord(tool.rawInput);
	const rawPath =
		tool.locations?.find((l) => l?.path)?.path ??
		str(input, [
			"Path",
			"path",
			"file_path",
			"filePath",
			"AbsolutePath",
			"TargetFile",
		]);
	const filePath = rawPath ? relativize(rawPath, workingDirectory) : undefined;
	const title = tool.title ?? "";
	// agy's own tool names (verified on 1.5.21) beat the generic ACP kind.
	const fileInput = filePath ? { file_path: filePath } : { description: title };
	switch (tool.name) {
		case "read_file":
			return { toolName: "Read", toolInput: fileInput };
		case "write_file":
			return { toolName: "Write", toolInput: fileInput };
		case "edit_file":
			return { toolName: "Edit", toolInput: fileInput };
		case "run_command":
			return {
				toolName: "Bash",
				toolInput: { command: str(input, ["CommandLine", "command"]) ?? title },
			};
		case "search_web":
			return {
				toolName: "WebSearch",
				toolInput: { query: str(input, ["query", "Query"]) ?? title },
			};
	}
	const mcp = parseAgyMcpToolName(tool.name ?? tool.title, mcpServerNames);
	if (mcp) {
		const { toolSummary: _summary, ...args } = input;
		return { toolName: `mcp__${mcp[0]}__${mcp[1]}`, toolInput: args };
	}
	switch ((tool.kind ?? "other").toLowerCase()) {
		case "read":
			return {
				toolName: "Read",
				toolInput: filePath ? { file_path: filePath } : { description: title },
			};
		case "edit":
		case "delete":
		case "move":
			return {
				toolName:
					tool.kind === "edit"
						? "Edit"
						: tool.kind === "delete"
							? "Delete"
							: "Move",
				toolInput: filePath ? { file_path: filePath } : { description: title },
			};
		case "execute":
			return {
				toolName: "Bash",
				toolInput: {
					command:
						str(input, [
							"command",
							"CommandLine",
							"commandLine",
							"command_line",
						]) ?? title,
				},
			};
		case "search":
			return {
				toolName: "Grep",
				toolInput: {
					pattern: str(input, ["pattern", "query", "Query", "regex"]) ?? title,
					...(filePath && { path: filePath }),
				},
			};
		case "fetch": {
			const url = str(input, ["url", "Url", "uri"]);
			return url
				? { toolName: "WebFetch", toolInput: { url } }
				: {
						toolName: "WebSearch",
						toolInput: { query: str(input, ["query", "Query"]) ?? title },
					};
		}
		default: {
			const server = str(input, ["server", "serverName", "server_name"]);
			const name = str(input, ["tool", "toolName", "tool_name"]);
			if (server && name) {
				return { toolName: `mcp__${server}__${name}`, toolInput: input };
			}
			return { toolName: title || "Tool", toolInput: input };
		}
	}
}

function emptyUsage(): SDKAssistantMessage["message"]["usage"] {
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
	} as SDKAssistantMessage["message"]["usage"];
}

function resultUsage(): SDKResultMessage["usage"] {
	return {
		input_tokens: 0,
		output_tokens: 0,
		cache_creation_input_tokens: 0,
		cache_read_input_tokens: 0,
		fallback_credit: { status: { type: "not_applied", reason: "not_enabled" } },
		output_tokens_details: { thinking_tokens: 0 },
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

export interface AcpMapperContext {
	workingDirectory?: string;
	/** MCP server names configured for the session (agy MCP tool names). */
	getMcpServerNames?(): string[];
	getSessionId(): string;
	emitMessage(message: SDKMessage): void;
}

/**
 * Translates ACP `session/update` notifications and prompt-turn outcomes into
 * Cyrus `SDKMessage`s. One `result` per completed prompt turn.
 */
export class AcpEventMapper {
	private messages: SDKMessage[] = [];
	private hasInit = false;
	private model: string | undefined;
	private pendingText = "";
	private lastText: string | null = null;
	/** Last runner note this turn (e.g. a denied permission). */
	private lastNote: string | null = null;
	private tools = new Map<string, ToolState>();
	private turnStartedAt = Date.now();
	private turns = 0;
	private resultsEmitted = 0;
	/** True while `session/load` replays history (suppressed). */
	replaying = false;

	constructor(private readonly ctx: AcpMapperContext) {}

	reset(): void {
		this.messages = [];
		this.hasInit = false;
		this.model = undefined;
		this.pendingText = "";
		this.lastText = null;
		this.tools.clear();
		this.turns = 0;
		this.resultsEmitted = 0;
		this.replaying = false;
	}

	getMessages(): SDKMessage[] {
		return [...this.messages];
	}

	get resultCount(): number {
		return this.resultsEmitted;
	}

	/** Emit the init message once the agy session exists. */
	sessionReady(info: {
		model?: string;
		tools?: string[];
		mcpServers?: string[];
	}): void {
		if (info.model) this.model = info.model;
		if (this.hasInit) return;
		this.hasInit = true;
		this.push({
			type: "system",
			subtype: "init",
			agents: undefined,
			apiKeySource: "user",
			claude_code_version: "agy-acp",
			cwd: this.ctx.workingDirectory || cwd(),
			tools: info.tools ?? [],
			mcp_servers: (info.mcpServers ?? []).map((name) => ({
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
		} as SDKSystemInitMessage);
	}

	turnStarted(): void {
		this.turnStartedAt = Date.now();
		this.pendingText = "";
		// Results describe this turn only, never an earlier turn's reply.
		this.lastText = null;
		this.lastNote = null;
	}

	/** Handle one `session/update` notification payload's `update`. */
	handleUpdate(update: Json): void {
		if (this.replaying) return;
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
				this.pendingText += contentText(update.content);
				break;
			case "tool_call":
			case "tool_call_update":
				this.handleTool(update);
				break;
			default:
				// thoughts, plans, usage, mode/config/info updates: not rendered.
				break;
		}
	}

	/** Surface a runner-side note (e.g. a denied permission) in the timeline. */
	note(text: string): void {
		// Don't flush the reply being streamed: it stays one message.
		this.lastNote = text;
		this.emitText(`Antigravity: ${text}`, false);
	}

	/** A prompt turn ended with an ACP stop reason. */
	turnCompleted(stopReason: string): void {
		this.flushText();
		this.turns += 1;
		this.closeOpenTools(
			stopReason === "cancelled" ? "Tool call was cancelled" : null,
		);
		if (stopReason === "cancelled") return;
		if (stopReason === "refusal") {
			this.push(
				this.errorResult(
					"agy refused to continue this turn (stop reason: refusal).",
				),
			);
			return;
		}
		this.push(
			this.successResult(
				this.lastText ||
					// agy 1.5 ends the turn without a reply after a rejected
					// permission; say why instead of a bare "completed".
					(this.lastNote
						? `agy ended the turn without a reply. ${this.lastNote}`
						: "Antigravity turn completed"),
				stopReason,
			),
		);
	}

	/** A prompt turn (or the session) failed. */
	turnFailed(code: string, message: string): void {
		this.flushText();
		this.turns += 1;
		this.closeOpenTools(message);
		this.push(this.errorResult(withHint(code, message)));
	}

	/** Session ended; make sure an init exists and a fatal error is visible. */
	finalize(opts: {
		wasStopped: boolean;
		fatal?: { code: string; message: string };
	}): SDKMessage[] {
		this.flushText();
		if (!this.hasInit) this.sessionReady({});
		if (opts.fatal && !opts.wasStopped) {
			this.push(
				this.errorResult(withHint(opts.fatal.code, opts.fatal.message)),
			);
		}
		return this.getMessages();
	}

	private handleTool(update: Json): void {
		const id =
			typeof update.toolCallId === "string" ? update.toolCallId : undefined;
		if (!id) return;
		let state = this.tools.get(id);
		if (!state) {
			state = { id, emittedUse: false };
			this.tools.set(id, state);
		}
		if (typeof update.name === "string") state.name = update.name;
		if (typeof update.title === "string") state.title = update.title;
		if (typeof update.kind === "string") state.kind = update.kind;
		if (update.rawInput !== undefined) state.rawInput = update.rawInput;
		if (update.rawOutput !== undefined) state.rawOutput = update.rawOutput;
		if (Array.isArray(update.locations))
			state.locations = update.locations as ToolState["locations"];
		if (Array.isArray(update.content)) state.content = update.content;

		if (!state.emittedUse && (state.kind ?? "") !== "think") {
			this.flushText();
			const projection = projectAcpTool(
				state,
				this.ctx.workingDirectory,
				this.ctx.getMcpServerNames?.() ?? [],
			);
			this.push({
				type: "assistant",
				message: this.assistant([
					{
						type: "tool_use",
						id,
						name: projection.toolName,
						input: projection.toolInput,
					},
				]),
				parent_tool_use_id: null,
				uuid: crypto.randomUUID(),
				session_id: this.ctx.getSessionId(),
			} as SDKAssistantMessage);
			state.emittedUse = true;
		}

		const status = update.status;
		if (status === "completed" || status === "failed") {
			this.emitToolResult(state, status === "failed");
		}
	}

	private emitToolResult(
		state: ToolState,
		isError: boolean,
		override?: string,
	): void {
		if (!this.tools.has(state.id)) return;
		this.tools.delete(state.id);
		if (!state.emittedUse) return;
		const raw =
			override ??
			((state.content ?? []).map(contentText).filter(Boolean).join("\n") ||
				(typeof state.rawOutput === "string"
					? state.rawOutput
					: state.rawOutput !== undefined
						? JSON.stringify(state.rawOutput)
						: "")) ??
			"";
		const text =
			override === undefined && state.name === "run_command"
				? cleanCommandOutput(raw)
				: raw;
		this.push({
			type: "user",
			message: {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: state.id,
						content:
							text.trim() || (isError ? "Tool call failed" : "Completed"),
						is_error: isError,
					},
				],
			},
			parent_tool_use_id: null,
			uuid: crypto.randomUUID(),
			session_id: this.ctx.getSessionId(),
		} as unknown as SDKUserMessage);
	}

	private closeOpenTools(error: string | null): void {
		for (const state of [...this.tools.values()]) {
			this.emitToolResult(state, error !== null, error ?? undefined);
		}
	}

	private flushText(): void {
		const text = this.pendingText;
		this.pendingText = "";
		if (text.trim()) this.emitText(text, true);
	}

	private emitText(text: string, remember: boolean): void {
		const normalized = text.trim();
		if (!normalized) return;
		if (remember) this.lastText = normalized;
		this.push({
			type: "assistant",
			message: this.assistant([{ type: "text", text: normalized }]),
			parent_tool_use_id: null,
			uuid: crypto.randomUUID(),
			session_id: this.ctx.getSessionId(),
		} as SDKAssistantMessage);
	}

	private assistant(content: Array<Json>): SDKAssistantMessage["message"] {
		return {
			id: crypto.randomUUID(),
			type: "message",
			role: "assistant",
			content: content as unknown as SDKAssistantMessage["message"]["content"],
			model: this.model || DEFAULT_ANTIGRAVITY_MODEL_LABEL,
			stop_reason: null,
			stop_sequence: null,
			stop_details: null,
			usage: emptyUsage(),
			container: null,
			context_management: null,
			diagnostics: null,
		} as SDKAssistantMessage["message"];
	}

	private push(message: SDKMessage): void {
		if (message.type === "result") this.resultsEmitted += 1;
		this.messages.push(message);
		this.ctx.emitMessage(message);
	}

	private successResult(result: string, stopReason: string): SDKResultMessage {
		return {
			type: "result",
			subtype: "success",
			duration_ms: Math.max(Date.now() - this.turnStartedAt, 0),
			duration_api_ms: 0,
			is_error: false,
			num_turns: this.turns,
			result,
			stop_reason: stopReason === "end_turn" ? null : stopReason,
			total_cost_usd: 0,
			usage: resultUsage(),
			modelUsage: {},
			permission_denials: [],
			uuid: crypto.randomUUID(),
			session_id: this.ctx.getSessionId(),
		} as SDKResultMessage;
	}

	private errorResult(message: string): SDKResultMessage {
		return {
			type: "result",
			subtype: "error_during_execution",
			duration_ms: Math.max(Date.now() - this.turnStartedAt, 0),
			duration_api_ms: 0,
			is_error: true,
			num_turns: this.turns,
			stop_reason: null,
			errors: [message],
			total_cost_usd: 0,
			usage: resultUsage(),
			modelUsage: {},
			permission_denials: [],
			uuid: crypto.randomUUID(),
			session_id: this.ctx.getSessionId(),
		} as SDKResultMessage;
	}
}
