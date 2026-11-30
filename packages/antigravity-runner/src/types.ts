import type {
	AgentRunnerConfig,
	AgentSessionInfo,
	SDKMessage,
} from "cyrus-core";
import type { BridgeMcpServer } from "./mcp.js";
import type {
	AntigravityApprovalMode,
	AntigravityBuiltinTool,
	AntigravityPolicyRule,
} from "./toolPolicy.js";

/**
 * Which documented, non-consumer authentication path the Antigravity SDK
 * uses. Consumer Antigravity logins are never used.
 *
 * - `gemini-api`: Gemini API key from `GEMINI_API_KEY` (or `GOOGLE_API_KEY`).
 * - `vertex`: Vertex AI via Application Default Credentials and a project.
 * - `openai-compatible`: a local or self-hosted OpenAI-compatible endpoint
 *   (Ollama, LM Studio, vLLM) via `baseUrl`.
 */
export type AntigravityProvider = "gemini-api" | "vertex" | "openai-compatible";

/** Operator-facing settings (the `antigravity` block in config.json). */
export interface AntigravitySettings {
	/** Python interpreter with `google-antigravity` installed (default `python3`). */
	pythonPath?: string;
	/** Auth/model provider. Inferred from `baseUrl` / env when omitted. */
	provider?: AntigravityProvider;
	/** OpenAI-compatible base URL, e.g. `http://127.0.0.1:11434/v1`. */
	baseUrl?: string;
	/** Vertex AI project (falls back to `GOOGLE_CLOUD_PROJECT`). */
	vertexProject?: string;
	/** Vertex AI location (falls back to `GOOGLE_CLOUD_LOCATION`, then us-central1). */
	vertexLocation?: string;
	/** Apply the SDK's lightweight preset (smaller prompts for small local models). */
	lightweight?: boolean;
	/** Run `run_command` inside the SDK's OS sandbox when available. */
	commandSandbox?: boolean;
	/** Per-command timeout for `run_command`, in seconds. */
	commandTimeoutSeconds?: number;
}

export interface AntigravityRunnerConfig
	extends AgentRunnerConfig,
		AntigravitySettings {
	/** Override the bridge script location (tests). */
	bridgeScriptPath?: string;
	/** Grace period before SIGTERM / SIGKILL on stop (ms). */
	stopGraceMs?: number;
	/** Grace period for a normal shutdown after the last turn (ms). */
	endGraceMs?: number;
}

export interface AntigravitySessionInfo extends AgentSessionInfo {
	sessionId: string | null;
}

export interface AntigravityRunnerEvents {
	message: (message: SDKMessage) => void;
	error: (error: Error) => void;
	complete: (messages: SDKMessage[]) => void;
}

/** Config sent to the Python bridge in the `start` message. */
export interface BridgeStartConfig {
	provider: AntigravityProvider;
	model?: string;
	baseUrl?: string;
	vertexProject?: string;
	vertexLocation?: string;
	workspaces: string[];
	conversationId: string;
	resume: boolean;
	saveDir: string;
	appDataDir: string;
	systemInstructions?: string;
	enabledTools: AntigravityBuiltinTool[];
	rules: AntigravityPolicyRule[];
	mcpServers: BridgeMcpServer[];
	lightweight?: boolean;
	commandSandbox?: boolean;
	commandTimeoutSeconds?: number;
	/** Requested Cyrus approval mode. */
	approvalMode: AntigravityApprovalMode;
	/** Enable the SDK's native `policy.auto()` assessor. */
	autoAssessment: boolean;
}

export interface BridgeUsage {
	inputTokens?: number;
	outputTokens?: number;
	cachedInputTokens?: number;
	thoughtTokens?: number;
}

/** Events emitted by the Python bridge on stdout. */
export type BridgeEvent =
	| {
			type: "ready";
			conversationId: string;
			resumed: boolean;
			sdkVersion?: string | null;
			provider: AntigravityProvider;
			model?: string | null;
			enabledTools: string[];
			mcpServers: string[];
			approvalMode?: string;
			autoAssessment?: boolean;
			sandbox?: { available: boolean; reason?: string | null } | null;
	  }
	| {
			type: "tool_call";
			id: string;
			name: string;
			serverName?: string | null;
			args?: Record<string, unknown>;
			path?: string | null;
	  }
	| {
			type: "tool_result";
			id: string;
			name: string;
			serverName?: string | null;
			result?: string;
			error?: string | null;
	  }
	| { type: "assistant_text"; text: string; final: boolean }
	| { type: "step_error"; message: string }
	| {
			type: "turn_complete";
			cancelled: boolean;
			failed: boolean;
			text?: string;
			stopReason?: string;
			usage?: BridgeUsage;
			totalUsage?: BridgeUsage;
	  }
	| { type: "idle" }
	| { type: "error"; code: string; message: string; fatal: boolean }
	| { type: "exit" };
