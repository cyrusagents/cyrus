import type {
	BackgroundTaskSummary,
	HookCallbackMatcher,
	HookEvent,
	McpServerConfig,
	SDKMessage,
	SDKUserMessage,
	SdkPluginConfig,
	SessionCronSummary,
} from "@anthropic-ai/claude-agent-sdk";
// Import the AskUserQuestionInput type from the SDK's tool input types
// This ensures we use the SDK's official type definitions
import type { AskUserQuestionInput as SDKAskUserQuestionInput } from "@anthropic-ai/claude-agent-sdk/sdk-tools";
import type {
	OpenCodeStateScope,
	RunnerType,
	ToolApprovalMode,
} from "./config-schemas.js";
import type { ILogger } from "./logging/ILogger.js";

// ============================================================================
// ASK USER QUESTION TYPES
// ============================================================================
// Re-export the SDK's AskUserQuestionInput type as the canonical input type.
// The SDK's type has complex tuple structures for questions and options.
// We also provide simplified types for easier consumption in our callback API.

/**
 * The canonical AskUserQuestionInput type from the Claude SDK.
 *
 * @see {@link https://platform.claude.com/docs/en/agent-sdk/typescript#ask-user-question}
 */
export type AskUserQuestionInput = SDKAskUserQuestionInput;

// ============================================================================
// PENDING WORK TYPES
// ============================================================================

/**
 * Work that will wake an agent session later, reported by the SDK's Stop
 * hook (`session_crons` / `background_tasks` on `StopHookInput`). These are
 * the only signals that distinguish "session is done" from "session is
 * paused waiting to be woken" — the message stream itself (including the
 * `result` message) carries no pending-work information. See the F1 test
 * drive `2026-06-11-cypack-1310-schedulewakeup.md` for the evidence.
 */
export interface AgentPendingWork {
	/**
	 * Session-scoped cron tasks (CronCreate, ScheduleWakeup, /loop) that will
	 * wake the session later. One-shot wakeups have `recurring: false` and a
	 * cron `schedule` encoding their single fire time.
	 */
	sessionCrons: SessionCronSummary[];
	/** In-flight background work (running/pending + backgrounded tasks). */
	backgroundTasks: BackgroundTaskSummary[];
}

/**
 * Simplified option type for easier API consumption.
 * Matches the structure within AskUserQuestionInput but without tuple constraints.
 */
export interface AskUserQuestionOption {
	/** The display text for this option */
	label: string;
	/** Explanation of what this option means */
	description: string;
}

/**
 * Simplified question type for easier API consumption.
 * Matches the structure within AskUserQuestionInput but without tuple constraints.
 */
export interface AskUserQuestion {
	/** The complete question to ask the user */
	question: string;
	/** Short label for the question (max 12 chars) */
	header: string;
	/** The available choices (2-4 options) */
	options: AskUserQuestionOption[];
	/** Whether multiple options can be selected */
	multiSelect: boolean;
}

/**
 * Result of user responding to questions.
 * Maps question text to selected option label(s).
 *
 * For single-select: the value is the selected option's label
 * For multi-select: the value is a comma-separated string of selected labels
 *
 * @see {@link https://platform.claude.com/docs/en/agent-sdk/permissions#returning-answers}
 */
export type AskUserQuestionAnswers = Record<string, string>;

/**
 * Result of presenting questions to the user.
 */
export interface AskUserQuestionResult {
	/** Whether the user provided answers (true) or not (false) */
	answered: boolean;
	/** The user's answers, if answered is true */
	answers?: AskUserQuestionAnswers;
	/**
	 * True when the question never reached a human — aborted, replaced by a
	 * later question, the session ended, or the elicitation could not be posted.
	 *
	 * This is deliberately distinct from a human seeing the question and
	 * declining. Both produce `answered: false`, but they mean opposite things:
	 * a decline is a decision, whereas a cancellation is the *absence* of one.
	 * Collapsing them lets an agent read "nobody answered" as tacit approval and
	 * carry on, which is worse than never having asked — the thread then reads
	 * as though a human signed off.
	 */
	cancelled?: boolean;
	/**
	 * Explains why no answer was obtained, when `answered` is false.
	 *
	 * This string is surfaced to the model, so for cancellations it must say
	 * plainly that the question was not answered and must not be treated as
	 * approval. See {@link cancelled}.
	 */
	message?: string;
}

/**
 * Callback for handling AskUserQuestion tool invocations.
 *
 * This callback is invoked when Claude uses the AskUserQuestion tool to ask
 * the user clarifying questions. Implementations should present the questions
 * to the user (e.g., via Linear's select signal) and return their answers.
 *
 * @param input - The questions to present to the user
 * @param sessionId - The agent session ID (used for tracking pending responses)
 * @param signal - AbortSignal to cancel the operation if needed
 * @returns Promise resolving to the user's answers or a denial
 *
 * @example
 * ```typescript
 * const onAskUserQuestion: OnAskUserQuestion = async (input, sessionId, signal) => {
 *   // Present questions to user via Linear select signal
 *   const answers = await presentToLinear(input.questions, sessionId);
 *
 *   if (answers) {
 *     return {
 *       answered: true,
 *       answers: {
 *         "Which database should we use?": "PostgreSQL",
 *         "Which features should we enable?": "Authentication, Caching"
 *       }
 *     };
 *   } else {
 *     return {
 *       answered: false,
 *       message: "User did not respond"
 *     };
 *   }
 * };
 * ```
 */
export type OnAskUserQuestion = (
	input: AskUserQuestionInput,
	sessionId: string,
	signal: AbortSignal,
) => Promise<AskUserQuestionResult>;

/**
 * Message Formatter Interface
 *
 * Forward declaration - implemented by each runner (e.g., ClaudeMessageFormatter, GeminiMessageFormatter)
 *
 * Formatter output is UI-facing activity content, not model input. These strings
 * are consumed by the edge worker session pipeline (AgentSessionManager) and then
 * posted to the issue tracker via `createAgentActivity` for timeline rendering
 * (for example in Linear agent activity entries).
 */
export interface IMessageFormatter {
	/**
	 * Format TodoWrite tool parameter as a nice checklist
	 * @deprecated TodoWrite has been replaced by Task tools (TaskCreate, TaskUpdate, etc.)
	 */
	formatTodoWriteParameter(jsonContent: string): string;
	/**
	 * Format Task tool parameter (TaskCreate, TaskUpdate, TaskList, TaskGet)
	 */
	formatTaskParameter(toolName: string, toolInput: any): string;
	formatToolParameter(toolName: string, toolInput: any): string;
	formatToolActionName(
		toolName: string,
		toolInput: any,
		isError: boolean,
	): string;
	formatToolResult(
		toolName: string,
		toolInput: any,
		result: string,
		isError: boolean,
	): string;
}

/**
 * Agent Runner Interface
 *
 * This interface provides a provider-agnostic abstraction for AI agent runners.
 * It follows the same pattern as IIssueTrackerService, where type aliases point
 * to provider-specific SDK types (currently Claude SDK).
 *
 * The interface is designed to support multiple AI providers (Claude, Gemini, etc.)
 * through adapter implementations, while maintaining a consistent API surface.
 *
 * ## Architecture Pattern
 *
 * This abstraction uses type aliasing to external SDK types rather than creating
 * new types. This approach:
 * - Maintains compatibility with existing Claude SDK code
 * - Allows gradual migration to provider-agnostic code
 * - Enables adapter pattern implementations for other providers
 * - Preserves type safety and IDE autocomplete
 *
 * ## Usage Example
 *
 * ```typescript
 * class ClaudeRunnerAdapter implements IAgentRunner {
 *   async start(prompt: string): Promise<AgentSessionInfo> {
 *     // Implementation using Claude SDK
 *   }
 *
 *   async startStreaming(initialPrompt?: string): Promise<AgentSessionInfo> {
 *     // Implementation using Claude SDK streaming
 *   }
 *
 *   // ... other methods
 * }
 *
 * class GeminiRunnerAdapter implements IAgentRunner {
 *   async start(prompt: string): Promise<AgentSessionInfo> {
 *     // Implementation using Gemini SDK
 *   }
 *
 *   // ... other methods
 * }
 * ```
 *
 * @see {@link AgentRunnerConfig} for configuration options
 * @see {@link AgentSessionInfo} for session information structure
 */
export interface IAgentRunner {
	/**
	 * Indicates whether this runner supports streaming input
	 *
	 * When true, the runner supports `startStreaming()`, `addStreamMessage()`, and `completeStream()`.
	 * When false, only `start()` should be used - streaming methods may throw or be unavailable.
	 *
	 * @example
	 * ```typescript
	 * if (runner.supportsStreamingInput) {
	 *   await runner.startStreaming(initialPrompt);
	 *   runner.addStreamMessage("Additional context");
	 * } else {
	 *   await runner.start(fullPrompt);
	 * }
	 * ```
	 */
	readonly supportsStreamingInput: boolean;

	/**
	 * Start a new agent session with a string prompt (legacy/simple mode)
	 *
	 * This method initiates a complete agent session with a single prompt string.
	 * The session runs until completion or until stopped.
	 *
	 * @param prompt - The initial prompt to send to the agent
	 * @returns Session information including session ID and status
	 *
	 * @example
	 * ```typescript
	 * const runner = new ClaudeRunnerAdapter(config);
	 * const session = await runner.start("Please analyze this codebase");
	 * console.log(`Session started: ${session.sessionId}`);
	 * ```
	 */
	start(prompt: string): Promise<AgentSessionInfo>;

	/**
	 * Start a new agent session with streaming input support
	 *
	 * This method enables adding messages to the session dynamically after it has started.
	 * Use this for interactive sessions where prompts arrive over time (e.g., from webhooks).
	 *
	 * Only available when `supportsStreamingInput` is true.
	 *
	 * @param initialPrompt - Optional initial prompt to send immediately
	 * @returns Session information including session ID and status
	 *
	 * @example
	 * ```typescript
	 * if (runner.supportsStreamingInput) {
	 *   const session = await runner.startStreaming("Initial task");
	 *   runner.addStreamMessage("Additional context");
	 *   runner.completeStream();
	 * }
	 * ```
	 */
	startStreaming?(initialPrompt?: string): Promise<AgentSessionInfo>;

	/**
	 * Add a message to the streaming prompt
	 *
	 * Only works when the session was started with `startStreaming()`.
	 * Messages are queued and sent to the agent as it processes them.
	 *
	 * Only available when `supportsStreamingInput` is true.
	 *
	 * @param content - The message content to add to the stream
	 * @throws Error if not in streaming mode or if stream is already completed
	 *
	 * @example
	 * ```typescript
	 * runner.addStreamMessage("New comment from user: Fix the bug in auth.ts");
	 * ```
	 */
	addStreamMessage?(content: string, options?: { isSynthetic?: boolean }): void;

	/**
	 * Complete the streaming prompt (no more messages will be added)
	 *
	 * This signals to the agent that no more messages will be added to the stream.
	 * The agent will complete processing and finish the session.
	 *
	 * Only available when `supportsStreamingInput` is true.
	 *
	 * @example
	 * ```typescript
	 * runner.addStreamMessage("Final message");
	 * runner.completeStream(); // Agent will finish processing
	 * ```
	 */
	completeStream?(): void;

	/**
	 * Check if the session is in streaming mode and still accepting messages
	 *
	 * Returns true only when the session was started with `startStreaming()`,
	 * the stream has not been completed, and the session is running.
	 * Use this to guard calls to `addStreamMessage()`.
	 *
	 * Only available when `supportsStreamingInput` is true.
	 */
	isStreaming?(): boolean;

	/**
	 * Stop the current agent session
	 *
	 * Gracefully terminates the running session. Any in-progress operations
	 * will be aborted, and the session will transition to stopped state.
	 *
	 * @example
	 * ```typescript
	 * // User unassigned from issue - stop the agent
	 * if (runner.isRunning()) {
	 *   runner.stop();
	 * }
	 * ```
	 */
	stop(): void;

	/**
	 * Interrupt the current turn without killing the session.
	 * The session stays warm and can accept new messages.
	 * Only supported on Claude runner (streaming mode).
	 */
	interrupt?(): Promise<void>;

	/**
	 * Whether this runner keeps its session warm between turns (i.e., the
	 * underlying SDK query stays open after a `result` so additional messages
	 * can be streamed in). Only warm sessions can be safely interrupted —
	 * calling `interrupt()` on a non-warm session aborts the in-flight request
	 * and surfaces an error. Callers should branch on this to decide between
	 * `interrupt()` and `stop()`.
	 */
	isWarm?(): boolean;

	/**
	 * Pending work that will wake this session later (scheduled wakeups,
	 * session crons, in-flight background tasks), as last reported by the
	 * SDK's Stop hook. Runners that support this return the latest snapshot;
	 * both arrays are empty when nothing is scheduled or in flight.
	 *
	 * Consult this when a `result` message arrives to decide whether the
	 * session is truly finished or merely paused until a wakeup fires.
	 */
	getPendingWork?(): AgentPendingWork;

	/**
	 * Check if the session is currently running
	 *
	 * @returns True if the session is active and processing, false otherwise
	 *
	 * @example
	 * ```typescript
	 * if (runner.isRunning()) {
	 *   console.log("Session still active");
	 * } else {
	 *   console.log("Session completed or not started");
	 * }
	 * ```
	 */
	isRunning(): boolean;

	/**
	 * Get all messages from the current session
	 *
	 * Returns a copy of all messages exchanged in the session, including
	 * user prompts, assistant responses, system messages, and tool results.
	 *
	 * @returns Array of all session messages (copy, not reference)
	 *
	 * @example
	 * ```typescript
	 * const messages = runner.getMessages();
	 * console.log(`Session has ${messages.length} messages`);
	 *
	 * // Analyze assistant responses
	 * const assistantMessages = messages.filter(m => m.type === 'assistant');
	 * ```
	 */
	getMessages(): AgentMessage[];

	/**
	 * Get the message formatter for this runner
	 *
	 * Returns a formatter that can convert tool messages into human-readable
	 * format suitable for display in Linear or other issue trackers.
	 * Each runner provides its own formatter that understands its specific message format.
	 *
	 * @returns The message formatter instance for this runner
	 *
	 * @example
	 * ```typescript
	 * const formatter = runner.getFormatter();
	 * const formatted = formatter.formatToolParameter("Read", { file_path: "/test.ts" });
	 * console.log(formatted); // "/test.ts"
	 * ```
	 */
	getFormatter(): IMessageFormatter;
}

export type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonValue[]
	| JsonObject;
export type JsonObject = { [key: string]: JsonValue };

/**
 * Configuration for agent runner
 *
 * This type aliases to the Claude SDK configuration structure. When implementing
 * adapters for other providers (e.g., Gemini), they should map their config to
 * this structure or extend it with provider-specific options.
 *
 * @example
 * ```typescript
 * const config: AgentRunnerConfig = {
 *   workingDirectory: '/path/to/repo',
 *   allowedDirectories: ['/path/to/repo'],
 *   mcpConfig: {
 *     'linear': { command: 'npx', args: ['-y', '@linear/mcp-server'] }
 *   },
 *   cyrusHome: '/home/user/.cyrus'
 * };
 * ```
 */
export interface AgentRunnerConfig {
	/** Working directory for the agent session */
	workingDirectory?: string;
	/** List of allowed tool names (e.g., ["Read", "Edit", "Bash"]) */
	allowedTools?: string[];
	/** List of disallowed tool patterns */
	disallowedTools?: string[];
	/** Directories the agent can read from */
	allowedDirectories?: string[];
	/**
	 * Extra working-tree roots to register with the agent beyond the cwd.
	 * For Claude this maps to the SDK `additionalDirectories` option (the
	 * `--add-dir` flag), which — unlike a plain permission grant — also
	 * auto-loads each directory's `.claude/skills/`. Used for multi-repo
	 * sessions where the participating repos live in sibling sub-worktrees of
	 * the cwd, so their repo-local skills get discovered.
	 */
	additionalDirectories?: string[];
	/** Session ID to resume from a previous session */
	resumeSessionId?: string;
	/** Runner implementation that owns resumeSessionId, used to avoid cross-runner resumes */
	runnerType?: RunnerType;
	/** Workspace name for logging and organization */
	workspaceName?: string;
	/** Additional text to append to default system prompt */
	appendSystemPrompt?: string;
	/** Path(s) to MCP configuration file(s) */
	mcpConfigPath?: string | string[];
	/** MCP server configurations (inline) */
	mcpConfig?: Record<string, McpServerConfig>;
	/**
	 * Whether Claude should use only MCP servers explicitly supplied by Cyrus.
	 * Defaults to true for Claude sessions.
	 */
	strictMcpConfig?: boolean;
	/**
	 * Tool approval mode for this run. `"auto"` asks the runner to use
	 * provider-native automatic review instead of pre-approving
	 * `allowedTools` (Claude: `permissionMode: "auto"`; Codex:
	 * `approvalsReviewer: "auto_review"`). Omitted/`"allowlist"` keeps the
	 * allowlist behavior. Runners without native review ignore it.
	 */
	toolApprovalMode?: ToolApprovalMode;
	/** Global OpenCode runtime config overrides from Cyrus config */
	opencodeGlobalConfig?: JsonObject;
	/** Repository OpenCode runtime config overrides from Cyrus config */
	opencodeRepositoryConfig?: JsonObject;
	/** OpenCode CLI config/state/cache scope. Defaults to inheriting parent env. */
	opencodeStateScope?: OpenCodeStateScope;
	/** Stable key used when opencodeStateScope is repository. */
	opencodeStateKey?: string;
	/** AI model to use (e.g., "opus", "sonnet", "haiku") */
	model?: string;
	/** Fallback model if primary is unavailable */
	fallbackModel?: string;
	/** Maximum number of turns before completing session */
	maxTurns?: number;
	/** Built-in tools available in model context (empty array disables all tools) */
	tools?: string[];
	/** Cyrus home directory (required) */
	cyrusHome: string;
	/**
	 * Additional environment variables for the agent child process, merged on
	 * top of the inherited process env. Used for per-session credentials
	 * (e.g. org-matched GH_TOKEN) and sandbox CA cert paths. Currently only
	 * the Claude runner consumes this.
	 */
	additionalEnv?: Record<string, string>;
	/**
	 * Custom directory path for Claude's auto-memory storage. Forwarded to the
	 * Claude SDK as settings.autoMemoryDirectory. When unset, the SDK falls
	 * back to its default (~/.claude/projects/<sanitized-cwd>/memory/). Chat
	 * sessions set this to a per-platform shared directory so memory built up
	 * in one chat thread carries over to every other thread on that platform.
	 */
	autoMemoryDirectory?: string;
	/** Prompt template version information */
	promptVersions?: {
		userPromptVersion?: string;
		systemPromptVersion?: string;
	};
	/** Event hooks for customizing agent behavior */
	hooks?: Partial<Record<HookEvent, HookCallbackMatcher[]>>;
	/** Plugins that provide skills, agents, hooks, and MCP servers to the session */
	plugins?: SdkPluginConfig[];
	/**
	 * Optional allow-list of skill names enabled for the session. Mirrors the
	 * Claude Agent SDK's `skills` option:
	 * - `undefined`: no filter (provider defaults).
	 * - `'all'`: enable every discovered skill.
	 * - `string[]`: enable only the listed skills.
	 *
	 * Used to enforce per-skill scope (repository / Linear team / Linear label).
	 * Claude passes this to its SDK; Codex uses it to stage only allowed skills
	 * into its native repository skill discovery layout.
	 */
	skills?: string[] | "all";
	/**
	 * Callback for handling AskUserQuestion tool invocations.
	 * When provided, intercepts the AskUserQuestion tool to allow presenting
	 * questions to users via external interfaces (e.g., Linear's select signal).
	 *
	 * Note: Only one question at a time is supported. Multiple questions in
	 * a single tool call will be rejected.
	 */
	onAskUserQuestion?: OnAskUserQuestion;
	/** Logger instance for the runner */
	logger?: ILogger;
	/** Callback for each message received */
	onMessage?: (message: AgentMessage) => void | Promise<void>;
	/** Callback for errors */
	onError?: (error: Error) => void | Promise<void>;
	/** Reports a non-fatal warning while discovering enabled Claude plugin skills. */
	onUserPluginSkillsWarning?: (message: string) => void;
	/** Callback when session completes */
	onComplete?: (messages: AgentMessage[]) => void | Promise<void>;
}

/**
 * Information about an agent session
 *
 * Tracks the lifecycle and status of an agent session.
 * The sessionId is initially null and gets assigned by the provider
 * when the first message is processed.
 *
 * @example
 * ```typescript
 * const info: AgentSessionInfo = {
 *   sessionId: 'claude-session-abc123',
 *   startedAt: new Date(),
 *   isRunning: true
 * };
 * ```
 */
export interface AgentSessionInfo {
	/** Unique session identifier (null until first message) */
	sessionId: string | null;
	/** When the session started */
	startedAt: Date;
	/** Whether the session is currently active */
	isRunning: boolean;
}

/**
 * Type alias for agent messages
 *
 * Maps to Claude SDK's SDKMessage type, which is a union of:
 * - SDKUserMessage (user inputs)
 * - SDKAssistantMessage (agent responses)
 * - SDKSystemMessage (system prompts)
 * - SDKResultMessage (completion/error results)
 *
 * Other provider adapters should map their message types to this structure.
 */
export type AgentMessage = SDKMessage;

/**
 * Type alias for user messages
 *
 * Maps to Claude SDK's SDKUserMessage type.
 * Used for prompts and user inputs to the agent.
 */
export type AgentUserMessage = SDKUserMessage;

/**
 * Re-export SDK types for convenience
 *
 * These re-exports allow consumers to import all necessary types
 * from a single location (packages/core) without knowing the
 * underlying provider SDK.
 */
export type {
	BackgroundTaskSummary,
	HookCallbackMatcher,
	HookEvent,
	McpServerConfig,
	SDKAssistantMessage,
	SDKAssistantMessageError,
	SDKMessage,
	SDKResultMessage,
	SDKUserMessage,
	SessionCronSummary,
} from "@anthropic-ai/claude-agent-sdk";
