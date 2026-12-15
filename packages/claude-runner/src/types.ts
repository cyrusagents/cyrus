import type {
	HookCallbackMatcher,
	HookEvent,
	JsonSchemaOutputFormat,
	McpServerConfig,
	OutputFormat,
	SandboxSettings,
	SDKAssistantMessage,
	SDKMessage,
	SDKResultMessage,
	SDKSystemMessage,
	SDKUserMessage,
	SdkPluginConfig,
	SessionStore,
	SpawnedProcess,
	SpawnOptions,
	WarmQuery,
} from "@anthropic-ai/claude-agent-sdk";
import type { ILogger, OnAskUserQuestion, ToolApprovalMode } from "cyrus-core";
import type { McpServersDelivery } from "./mcp-delivery.js";
import type { SettingsDelivery } from "./settings-delivery.js";

export type { OnAskUserQuestion } from "cyrus-core";

/**
 * Output format configuration for structured outputs
 * Re-exported from Claude Agent SDK for convenience
 */
export type OutputFormatConfig = OutputFormat;

export interface ClaudeRunnerConfig {
	workingDirectory?: string;
	allowedTools?: string[];
	disallowedTools?: string[];
	allowedDirectories?: string[];
	/**
	 * Extra working-tree roots passed to the SDK `additionalDirectories` option
	 * (the `--add-dir` flag). Beyond widening the permission scope, `--add-dir`
	 * auto-loads each directory's `.claude/skills/` — the documented exception
	 * that makes repo-local skills in multi-repo sub-worktrees discoverable.
	 */
	additionalDirectories?: string[];
	resumeSessionId?: string; // Session ID to resume from previous Claude session
	workspaceName?: string;
	systemPrompt?: string;
	appendSystemPrompt?: string; // Additional prompt to append to the default system prompt
	mcpConfigPath?: string | string[]; // Single path or array of paths to compose
	mcpConfig?: Record<string, McpServerConfig>; // Additional/override MCP servers
	/**
	 * Only use MCP servers explicitly supplied by Cyrus. When false, Claude Code
	 * may also load project/user MCP settings, plugins, and authenticated
	 * claude.ai connectors. Defaults to true.
	 */
	strictMcpConfig?: boolean;
	/**
	 * `"auto"`: run with `permissionMode: "auto"` (Claude's classifier
	 * review), do not pre-approve `allowedTools`, and deny any call the
	 * classifier escalates to `canUseTool` (AskUserQuestion still routes to
	 * `onAskUserQuestion`). Omitted/`"allowlist"`: existing behavior.
	 */
	toolApprovalMode?: ToolApprovalMode;
	model?: string; // Claude model to use (e.g., "opus", "sonnet", "haiku")
	fallbackModel?: string; // Fallback model if primary model is unavailable
	maxTurns?: number; // Maximum number of turns before completing the session
	tools?: string[]; // Built-in tools available in model context (empty array disables all tools)
	cyrusHome: string; // Cyrus home directory
	logger?: ILogger; // Optional logger instance
	promptVersions?: {
		// Optional prompt template version information
		userPromptVersion?: string;
		systemPromptVersion?: string;
	};
	hooks?: Partial<Record<HookEvent, HookCallbackMatcher[]>>; // Claude SDK hooks
	plugins?: SdkPluginConfig[]; // Plugins providing skills, agents, hooks, and MCP servers
	/**
	 * Filter which Skills the main session can invoke. Passed through to the
	 * SDK's `query()` `skills` option.
	 * - `undefined`: no SDK auto-configuration (CLI defaults apply).
	 * - `'all'`: enable every discovered skill.
	 * - `string[]`: enable only the listed skills (by SKILL.md `name` /
	 *   directory name, or `plugin:skill` for plugin-qualified skills).
	 *
	 * This is a context filter, not a sandbox — unlisted skills are hidden from
	 * the model's listing but the files remain on disk.
	 */
	skills?: string[] | "all";
	outputFormat?: OutputFormatConfig; // Structured output format configuration
	sandbox?: SandboxSettings; // Sandbox settings (enabled, network proxy ports, etc.)
	/** Additional environment variables to pass to the Claude child process (merged after process.env) */
	additionalEnv?: Record<string, string>;
	pathToClaudeCodeExecutable?: string; // Explicit path to Claude Code CLI executable (auto-resolved if not set)
	/**
	 * How external (stdio/SSE/HTTP) MCP servers reach Claude Code. When unset,
	 * Cyrus picks a bounded policy: `initialize` for the bundled runtime or a
	 * custom executable >= 2.1.326, `argv` for older/unknown custom executables
	 * and `spawnClaudeCodeProcess` overrides. Explicit `initialize` with a
	 * known-older custom executable is rejected at session start.
	 * See `resolveMcpServersDelivery` in `mcp-delivery.ts`.
	 */
	mcpServersDelivery?: McpServersDelivery;
	/**
	 * How inline settings and sandbox configuration reach Claude Code. When
	 * unset, Cyrus uses `initialize` for the bundled runtime and custom Claude
	 * Code >= 2.1.327, or `argv` for older/unverifiable custom runtimes and
	 * launch shapes the SDK cannot initialize safely.
	 */
	settingsDelivery?: SettingsDelivery;
	/**
	 * Override how the Claude Code process is spawned. Forwarded to the SDK's
	 * `query()` option of the same name. Lets the CLI run somewhere other than a
	 * local child process — a container, a pod, a remote host — as long as the
	 * returned object proxies stdin/stdout and exit. Since Agent SDK 0.3.347,
	 * every stream-json record written to stdout must end with a newline; the SDK
	 * intentionally drops an unterminated final record. Cyrus forwards this
	 * operator-owned callback unchanged and does not rewrite its byte stream.
	 */
	spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;
	extraArgs?: Record<string, string | null>; // Additional CLI arguments to pass to Claude Code (e.g., { 'output-format': 'json' } for --output-format=json, or { verbose: null } for boolean flags)
	/**
	 * Callback for handling AskUserQuestion tool invocations.
	 * When provided, the ClaudeRunner will intercept AskUserQuestion tool calls
	 * via the canUseTool callback and delegate to this handler.
	 *
	 * Note: Only one question at a time is supported. Multiple questions will be rejected.
	 */
	onAskUserQuestion?: OnAskUserQuestion;
	onMessage?: (message: SDKMessage) => void | Promise<void>;
	onError?: (error: Error) => void | Promise<void>;
	/** Reports a non-fatal warning while discovering enabled Claude plugin skills. */
	onUserPluginSkillsWarning?: (message: string) => void;
	onComplete?: (messages: SDKMessage[]) => void | Promise<void>;
	/**
	 * Pre-warmed session from startup() — when set, the first streaming query uses
	 * this warm instance instead of spawning a cold process (~20x faster first turn).
	 */
	warmSession?: WarmQuery;
	/**
	 * Optional SessionStore that mirrors transcript entries to external storage.
	 * Forwarded to the SDK's `query()` via `options.sessionStore`. Used to ship
	 * session JSONL to the Cyrus hosted control plane so transcripts survive
	 * the ephemeral worktree and can be resumed from any host.
	 */
	sessionStore?: SessionStore;
	/**
	 * Custom directory path for Claude's auto-memory storage. Forwarded to the
	 * Claude SDK as settings.autoMemoryDirectory. When unset, the SDK falls
	 * back to its default (~/.claude/projects/<sanitized-cwd>/memory/).
	 */
	autoMemoryDirectory?: string;
}

export interface ClaudeSessionInfo {
	sessionId: string | null; // Initially null until first message received
	startedAt: Date;
	isRunning: boolean;
}

export interface ClaudeRunnerEvents {
	message: (message: SDKMessage) => void;
	assistant: (content: string) => void;
	"tool-use": (toolName: string, input: any) => void;
	text: (text: string) => void;
	"end-turn": (lastText: string) => void;
	error: (error: Error) => void | Promise<void>;
	complete: (messages: SDKMessage[]) => void | Promise<void>;
}

// Re-export SDK types for convenience
export type {
	JsonSchemaOutputFormat,
	McpServerConfig,
	OutputFormat,
	SandboxSettings,
	SDKAssistantMessage,
	SDKMessage,
	SDKRateLimitEvent,
	SDKResultMessage,
	SDKStatusMessage,
	SDKSystemMessage,
	SDKUserMessage,
	SdkPluginConfig,
	SessionKey,
	SessionStore,
	SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk";

// Legacy alias - JsonSchema type is now part of JsonSchemaOutputFormat['schema']
export type JsonSchema = JsonSchemaOutputFormat["schema"];
export type { BetaMessage as APIAssistantMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
// Re-export Anthropic API message types
export type { MessageParam as APIUserMessage } from "@anthropic-ai/sdk/resources/messages.js";
// Type aliases for re-export
export type ClaudeSystemMessage = SDKSystemMessage;
export type ClaudeUserMessage = SDKUserMessage;
export type ClaudeAssistantMessage = SDKAssistantMessage;
export type ClaudeResultMessage = SDKResultMessage;
