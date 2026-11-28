import { z } from "zod";

/**
 * Supported runner/harness types for agent execution.
 */
export const RunnerTypeSchema = z.enum([
	"claude",
	"gemini",
	"codex",
	"cursor",
	"opencode",
	"antigravity",
]);
export type RunnerType = z.infer<typeof RunnerTypeSchema>;

/** Tool approval mode (`toolApprovalMode` in config.json). */
export const ToolApprovalModeSchema = z.enum(["allowlist", "auto"]);

/**
 * How Cyrus keeps an owned PR branch current when its base branch moves:
 * off (no prompt), or ask the PR's existing session to merge or rebase.
 */
export const PullRequestBranchFreshnessSchema = z.enum([
	"off",
	"merge",
	"rebase",
]);
export type PullRequestBranchFreshness = z.infer<
	typeof PullRequestBranchFreshnessSchema
>;
export type ToolApprovalMode = z.infer<typeof ToolApprovalModeSchema>;

/**
 * User identifier for access control matching.
 * Supports multiple formats for flexibility:
 * - String: treated as Linear user ID (e.g., "usr_abc123")
 * - Object with id: explicit Linear user ID match
 * - Object with email: email-based match (Linear)
 * - Object with slackId: Slack user ID match (e.g., "U012AB3CD"); only
 *   consulted for Slack sessions, never for Linear delegations
 */
export const UserIdentifierSchema = z.union([
	z.string(), // Treated as Linear user ID
	z.object({ id: z.string() }), // Explicit Linear user ID
	z.object({ email: z.string() }), // Email address
	z.object({ slackId: z.string() }), // Slack user ID
]);

/**
 * User access control configuration for whitelisting/blacklisting users.
 */
export const UserAccessControlConfigSchema = z.object({
	/**
	 * Users allowed to delegate issues or prompt the agent from Slack.
	 * If specified, only these users can trigger Linear sessions. Slack
	 * sessions are restricted only when the list contains `slackId` entries;
	 * a list without any leaves Slack open to every user.
	 * Empty array means no one is allowed on either (effectively disables Cyrus).
	 * Omitting this field means everyone is allowed (unless blocked).
	 *
	 * `{ "id": "*" }` is a Linear-only wildcard: it admits every Linear user
	 * with an ID (not one without), never matches Slack, and is not a pattern
	 * anywhere else (a bare `"*"` or a wildcard in `blockedUsers` is literal).
	 * Combine it with `{ slackId }` entries to restrict only Slack users, e.g.
	 * `[{ "id": "*" }, { "slackId": "U012AB3CD" }]`.
	 */
	allowedUsers: z.array(UserIdentifierSchema).optional(),

	/**
	 * Users blocked from delegating issues.
	 * These users cannot trigger Cyrus sessions.
	 * Takes precedence over allowedUsers.
	 */
	blockedUsers: z.array(UserIdentifierSchema).optional(),

	/**
	 * What happens when a blocked user tries to delegate.
	 * - 'silent': Ignore the webhook quietly (default)
	 * - 'comment': Post an activity explaining the user is not authorized
	 */
	blockBehavior: z.enum(["silent", "comment"]).optional(),

	/**
	 * Custom message to post when blockBehavior is 'comment'.
	 * Defaults to: "You are not authorized to delegate issues to this agent."
	 */
	blockMessage: z.string().optional(),
});

export type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonValue[]
	| { [key: string]: JsonValue };

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
	z.union([
		z.string(),
		z.number(),
		z.boolean(),
		z.null(),
		z.array(JsonValueSchema),
		z.record(z.string(), JsonValueSchema),
	]),
);

export type JsonObject = { [key: string]: JsonValue };

export const JsonObjectSchema: z.ZodType<JsonObject> = z.record(
	z.string(),
	JsonValueSchema,
);

export const OpenCodeStateScopeSchema = z.enum([
	"inherit",
	"shared",
	"repository",
]);
export type OpenCodeStateScope = z.infer<typeof OpenCodeStateScopeSchema>;

export const OpenCodeConfigSchema = z.object({
	stateScope: OpenCodeStateScopeSchema.optional(),
	config: JsonObjectSchema.optional(),
});

/**
 * Google Antigravity harness settings (opt-in `antigravity` runner).
 *
 * The runner drives the official `google-antigravity` Python SDK. It
 * authenticates only through documented API paths — a Gemini API key, Vertex
 * AI, or an OpenAI-compatible local endpoint — never consumer Antigravity
 * logins.
 */
export const AntigravityProviderSchema = z.enum([
	"gemini-api",
	"vertex",
	"openai-compatible",
]);
export type AntigravityProvider = z.infer<typeof AntigravityProviderSchema>;

export const AntigravityConfigSchema = z.object({
	/** Python 3.10+ interpreter with `google-antigravity` installed. Defaults to `python3`. */
	pythonPath: z.string().optional(),
	/**
	 * Authentication/model provider. Inferred when omitted: `openai-compatible`
	 * if `baseUrl` is set, `vertex` if `GOOGLE_GENAI_USE_VERTEXAI` is set,
	 * otherwise `gemini-api` (requires `GEMINI_API_KEY`).
	 */
	provider: AntigravityProviderSchema.optional(),
	/** OpenAI-compatible base URL for local models (e.g. `http://127.0.0.1:11434/v1`). */
	baseUrl: z.string().optional(),
	/** Vertex AI project (falls back to `GOOGLE_CLOUD_PROJECT`). */
	vertexProject: z.string().optional(),
	/** Vertex AI location (falls back to `GOOGLE_CLOUD_LOCATION`, then `us-central1`). */
	vertexLocation: z.string().optional(),
	/** Apply the SDK's lightweight preset (smaller prompts for small local models). */
	lightweight: z.boolean().optional(),
	/** Run `run_command` inside the SDK's OS sandbox when the platform supports it. */
	commandSandbox: z.boolean().optional(),
	/** Per-command timeout for `run_command`, in seconds. */
	commandTimeoutSeconds: z.number().positive().optional(),
});
export type AntigravityConfig = z.infer<typeof AntigravityConfigSchema>;

/**
 * Tool restriction options for label-based prompts
 */
const ToolRestrictionSchema = z.union([
	z.array(z.string()),
	z.literal("readOnly"),
	z.literal("safe"),
	z.literal("all"),
	z.literal("coordinator"),
]);

/**
 * Label prompt configuration with optional tool restrictions.
 * Accepts either:
 * - Simple form: string[] (e.g., ["Bug", "Fix"])
 * - Complex form: { labels: string[], allowedTools?: ..., disallowedTools?: ... }
 */
const LabelPromptConfigSchema = z.union([
	// Simple form: just an array of label strings
	z.array(z.string()),
	// Complex form: object with labels and optional tool restrictions
	z.object({
		labels: z.array(z.string()),
		allowedTools: ToolRestrictionSchema.optional(),
		disallowedTools: z.array(z.string()).optional(),
	}),
]);

/**
 * Graphite label configuration (labels only, no tool restrictions).
 * Accepts either:
 * - Simple form: string[] (e.g., ["Bug", "Fix"])
 * - Complex form: { labels: string[] }
 */
const GraphiteLabelConfigSchema = z.union([
	z.array(z.string()),
	z.object({
		labels: z.array(z.string()),
	}),
]);

/**
 * Label-based system prompt configuration
 */
const LabelPromptsSchema = z.object({
	debugger: LabelPromptConfigSchema.optional(),
	builder: LabelPromptConfigSchema.optional(),
	scoper: LabelPromptConfigSchema.optional(),
	orchestrator: LabelPromptConfigSchema.optional(),
	"graphite-orchestrator": LabelPromptConfigSchema.optional(),
	graphite: GraphiteLabelConfigSchema.optional(),
});

/**
 * Prompt type defaults configuration
 */
const PromptTypeDefaultsSchema = z.object({
	allowedTools: ToolRestrictionSchema.optional(),
	disallowedTools: z.array(z.string()).optional(),
});

/**
 * Header transform rule for egress proxy.
 * Injects or overrides HTTP headers on outgoing requests to a specific domain.
 * Follows the Vercel Sandbox Firewall transform interface.
 *
 * @see https://vercel.com/docs/vercel-sandbox/concepts/firewall
 */
const HeaderTransformSchema = z.object({
	/** Headers to inject/override on outgoing requests */
	headers: z.record(z.string(), z.string()),
});

/**
 * Per-domain allow rule with optional header transforms.
 * When transforms are specified, TLS is terminated for that domain
 * so headers can be inspected and modified (credentials brokering).
 */
const DomainRuleSchema = z.array(
	z.object({
		transform: z.array(HeaderTransformSchema).optional(),
	}),
);

/**
 * Network policy for egress sandboxing.
 * Controls which domains/subnets Bash-spawned subprocesses (git, gh, npm,
 * curl, etc.) can reach and enables per-domain header injection
 * (credentials brokering).
 *
 * Three modes (following Vercel Sandbox Firewall conventions):
 * - **allow-all**: No networkPolicy set — unrestricted access (default)
 * - **deny-all**: networkPolicy set with no `allow` rules — blocks all traffic
 * - **user-defined**: networkPolicy with `allow` rules — deny-all by default,
 *   only explicitly listed domains are reachable
 *
 * Scope: Claude Code's sandbox network proxy only intercepts traffic from
 * Bash tool subprocesses. It does NOT apply to Claude's own inference API
 * calls, MCP server traffic, or built-in file tools (Read/Edit/Write).
 *
 * @see https://docs.anthropic.com/en/docs/claude-code/security#sandbox
 * @see https://vercel.com/docs/vercel-sandbox/concepts/firewall#network-policies
 */
export const NetworkPolicySchema = z.object({
	/**
	 * Network policy preset. When set, pre-populates the allow list with
	 * a curated set of domains. Additional `allow` rules are merged on top.
	 *
	 * - `"trusted"`: ~200 domains matching Claude Code on the web's default
	 *   allowlist — package registries, version control, cloud platforms,
	 *   container registries, dev tools, and monitoring services.
	 *
	 * @see https://docs.anthropic.com/en/docs/claude-code/claude-code-on-the-web#default-allowed-domains
	 */
	preset: z.enum(["trusted"]).optional(),

	/**
	 * Domain allow rules with optional transforms.
	 * When present, all unlisted domains are denied (deny-all default).
	 * Keys are domain patterns:
	 * - Exact match: "api.example.com"
	 * - Wildcard subdomain: "*.example.com" (matches any subdomain, NOT parent)
	 * - Wildcard segment: "www.*.com" (matches one segment)
	 *
	 * When a preset is also set, these rules are merged on top of the
	 * preset's domains (custom rules take precedence).
	 */
	allow: z.record(z.string(), DomainRuleSchema).optional(),

	/** Subnet-based rules */
	subnets: z
		.object({
			/** IP ranges to allow (bypasses domain matching) */
			allow: z.array(z.string()).optional(),
			/** IP ranges to deny (takes precedence over all allow rules) */
			deny: z.array(z.string()).optional(),
		})
		.optional(),
});

/**
 * Sandbox configuration for network egress control.
 * Configures the egress proxy that intercepts outbound traffic from
 * Bash-spawned subprocesses in agent sessions.
 *
 * When enabled, the proxy starts on EdgeWorker boot and sandbox
 * network ports are passed to the Claude Agent SDK per-session.
 * Only Bash tool commands (git, gh, npm, curl, etc.) route through
 * the proxy — Claude's inference API, MCP servers, and built-in
 * file tools are unaffected.
 *
 * @see https://docs.anthropic.com/en/docs/claude-code/security#sandbox
 */
export const SandboxConfigSchema = z.object({
	/**
	 * Enable or disable the egress proxy.
	 * When true, the proxy starts on EdgeWorker boot and sandbox network ports
	 * are passed to Claude Agent SDK sessions to route traffic through it.
	 * @default false
	 */
	enabled: z.boolean().optional(),

	/** HTTP proxy port for SDK sandbox.network.httpProxyPort */
	httpProxyPort: z.number().optional().default(9080),

	/** SOCKS proxy port for SDK sandbox.network.socksProxyPort */
	socksProxyPort: z.number().optional().default(9081),

	/**
	 * Network policy controlling allowed domains, transforms, and subnets.
	 * If omitted, all traffic is allowed (passthrough mode with logging).
	 */
	networkPolicy: NetworkPolicySchema.optional(),

	/**
	 * Whether the CA certificate has been trusted system-wide (e.g., via
	 * `sudo security add-trusted-cert` on macOS). When true, per-session
	 * CA cert env vars (NODE_EXTRA_CA_CERTS, GIT_SSL_CAINFO, etc.) are
	 * skipped — the OS cert store handles trust for all tools.
	 * @default false
	 */
	systemWideCert: z.boolean().optional(),

	/**
	 * Extra filesystem paths agent sessions may write to, in addition to the
	 * session worktree (e.g. `~/.supabase`). Sandbox containment is kept —
	 * these paths are added as writable roots rather than loosening the
	 * sandbox. Codex applies them whether or not the egress proxy is
	 * `enabled`; Claude applies them when `enabled` is true (OS sandbox
	 * allowRead/allowWrite plus matching Read/Edit/Write tool permissions).
	 * `~/` is expanded; non-absolute entries are ignored. Merged
	 * with the `CYRUS_SANDBOX_WRITABLE_PATHS` env var (comma- or
	 * path-delimiter-separated).
	 */
	writablePaths: z.array(z.string()).optional(),

	/**
	 * Log all proxied requests (method, URL, domain, status).
	 * @default true
	 */
	logRequests: z.boolean().optional(),
});

/**
 * Global defaults for prompt types
 */
const PromptDefaultsSchema = z.object({
	debugger: PromptTypeDefaultsSchema.optional(),
	builder: PromptTypeDefaultsSchema.optional(),
	scoper: PromptTypeDefaultsSchema.optional(),
	orchestrator: PromptTypeDefaultsSchema.optional(),
	"graphite-orchestrator": PromptTypeDefaultsSchema.optional(),
});

/**
 * Configuration for a Linear workspace's credentials.
 * Keyed by workspace ID in EdgeConfig.linearWorkspaces.
 */
export const LinearWorkspaceConfigSchema = z.object({
	linearToken: z.string(),
	linearRefreshToken: z.string().optional(),
	/** Linear workspace URL slug (e.g., "ceedar" from "https://linear.app/ceedar/...") */
	linearWorkspaceSlug: z.string().optional(),
	/** Human-readable workspace name (e.g., "Ceedar") */
	linearWorkspaceName: z.string().optional(),
});

/**
 * Configuration for a single repository/workspace pair
 */
export const RepositoryConfigSchema = z.object({
	// Repository identification
	id: z.string(),
	name: z.string(),

	// Git configuration
	repositoryPath: z.string(),
	baseBranch: z.string(),
	githubUrl: z.string().optional(),
	gitlabUrl: z.string().optional(),

	// Linear configuration (optional — repos may operate without Linear, e.g. via Slack or GitHub)
	linearWorkspaceId: z.string().optional(),
	teamKeys: z.array(z.string()).optional(),
	routingLabels: z.array(z.string()).optional(),
	projectKeys: z.array(z.string()).optional(),

	/** @deprecated Use EdgeConfig.linearWorkspaces[workspaceId].linearToken */
	linearToken: z.string().optional(),
	/** @deprecated Use EdgeConfig.linearWorkspaces[workspaceId].linearRefreshToken */
	linearRefreshToken: z.string().optional(),
	/** @deprecated Use EdgeConfig.linearWorkspaces[workspaceId].linearWorkspaceName */
	linearWorkspaceName: z.string().optional(),

	// Workspace configuration
	workspaceBaseDir: z.string(),

	// Optional settings
	isActive: z.boolean().optional(),
	promptTemplatePath: z.string().optional(),
	allowedTools: z.array(z.string()).optional(),
	disallowedTools: z.array(z.string()).optional(),
	mcpConfigPath: z.union([z.string(), z.array(z.string())]).optional(),
	appendInstruction: z.string().optional(),
	model: z.string().optional(),
	fallbackModel: z.string().optional(),

	// Label-based system prompt configuration
	labelPrompts: LabelPromptsSchema.optional(),

	// Repository-specific user access control
	userAccessControl: UserAccessControlConfigSchema.optional(),

	// Repository-specific OpenCode runtime config overrides
	opencode: OpenCodeConfigSchema.optional(),
});

/**
 * Edge configuration - the serializable configuration stored in ~/.cyrus/config.json
 *
 * This schema defines all settings that can be persisted to disk.
 * It contains global settings that apply across all repositories,
 * plus the array of repository-specific configurations.
 */
export const EdgeConfigSchema = z.object({
	/** Array of repository configurations */
	repositories: z.array(RepositoryConfigSchema),

	/**
	 * Linear workspace credentials keyed by workspace ID.
	 * Centralizes tokens that were previously duplicated per-repository.
	 */
	linearWorkspaces: z
		.record(z.string(), LinearWorkspaceConfigSchema)
		.optional(),

	/** @deprecated Migrated into linearWorkspaces entries. */
	linearWorkspaceSlug: z.string().optional(),

	/** Ngrok auth token for tunnel creation */
	ngrokAuthToken: z.string().optional(),

	/** Stripe customer ID for billing */
	stripeCustomerId: z.string().optional(),

	/** Default Claude model to use across all repositories (e.g., "opus", "sonnet", "haiku") */
	claudeDefaultModel: z.string().optional(),

	/** Default Claude fallback model if primary Claude model is unavailable */
	claudeDefaultFallbackModel: z.string().optional(),

	/** Default Gemini model to use across all repositories (e.g., "gemini-2.5-pro") */
	geminiDefaultModel: z.string().optional(),

	/** Default Codex model to use across all repositories (e.g., "gpt-6.2-sol", "gpt-6.2-astra") */
	codexDefaultModel: z.string().optional(),

	/** Codex command sandbox mode. Defaults to workspace-write; full host access is opt-in. */
	codexSandboxMode: z
		.enum(["read-only", "workspace-write", "danger-full-access"])
		.optional(),

	/** Default Cursor model to use across all repositories (e.g., "composer-2", "gpt-5.4") */
	cursorDefaultModel: z.string().optional(),

	/** Default Cursor fallback model if primary Cursor model is unavailable */
	cursorDefaultFallbackModel: z.string().optional(),

	/** Default OpenCode model to use across all repositories (e.g., "openai/gpt-5.5", "anthropic/claude-sonnet-4.5") */
	opencodeDefaultModel: z.string().optional(),

	/** Default OpenCode fallback model if primary OpenCode model is unavailable */
	opencodeDefaultFallbackModel: z.string().optional(),

	/** Infer OpenCode runner when a model selector uses OpenCode provider/model syntax (e.g., "openai/gpt-5.5", "anthropic/claude-sonnet-4.5") */
	inferOpenCodeRunnerFromProviderModel: z.boolean().optional(),

	/** Global OpenCode runtime config overrides */
	opencode: OpenCodeConfigSchema.optional(),

	/** Default model for the Antigravity runner (e.g. "gemini-3-flash", or a local model name like "qwen3:8b") */
	antigravityDefaultModel: z.string().optional(),

	/** Google Antigravity harness settings for the opt-in `antigravity` runner */
	antigravity: AntigravityConfigSchema.optional(),

	/**
	 * Default runner/harness to use when no runner is specified via labels or description tags.
	 * If omitted, auto-detected from available API keys (if exactly one is configured),
	 * otherwise falls back to "claude".
	 */
	defaultRunner: RunnerTypeSchema.optional(),

	/**
	 * @deprecated Use claudeDefaultModel instead.
	 * Legacy field retained for backwards compatibility and migrated on load.
	 */
	defaultModel: z.string().optional(),

	/**
	 * @deprecated Use claudeDefaultFallbackModel instead.
	 * Legacy field retained for backwards compatibility and migrated on load.
	 */
	defaultFallbackModel: z.string().optional(),

	/** Optional path to global setup script that runs for all repositories */
	global_setup_script: z.string().optional(),

	/**
	 * Allowed tools for Linear-triggered agent sessions. Renamed from the
	 * old `defaultAllowedTools` to make the platform scope explicit alongside
	 * `slackAllowedTools` and `githubAllowedTools`.
	 */
	linearAllowedTools: z.array(z.string()).optional(),

	/**
	 * @deprecated Use linearAllowedTools instead. Legacy field retained for
	 * older self-host CLI consumers that still write the old name; migrated
	 * forward on load via `migrateEdgeConfig`.
	 */
	defaultAllowedTools: z.array(z.string()).optional(),

	/** Tools to explicitly disallow across all repositories */
	defaultDisallowedTools: z.array(z.string()).optional(),

	/**
	 * Allowed tools for Slack @mention chat sessions. When set, overrides the
	 * built-in read-only chat tool set used by ToolPermissionResolver. The
	 * workspace MCP tool prefixes (mcp__linear, mcp__cyrus-tools, etc.) are
	 * still appended automatically.
	 */
	slackAllowedTools: z.array(z.string()).optional(),

	/**
	 * Allowed tools for GitHub-triggered agent sessions. When set, overrides
	 * `linearAllowedTools` specifically for sessions originating from GitHub
	 * (PR comments, automated fix-on-failure flows, etc.).
	 */
	githubAllowedTools: z.array(z.string()).optional(),

	/**
	 * Filesystem paths to custom-integration MCP config JSON files (Claude
	 * Code `.mcp.json` format) the runtime should load for Slack `@mention`
	 * chat sessions. Chat sessions are repo-agnostic, so
	 * `repository.mcpConfigPath` is not consulted here — only this list
	 * determines which custom `.mcp.json` files load for Slack. When
	 * omitted/empty, no custom files load (native MCP servers — Linear,
	 * Cyrus tools, Slack MCP, Cyrus docs — still run as usual).
	 *
	 * The per-platform lists let cyrus-hosted route custom MCP server
	 * availability per surface — e.g. expose `slack-mcp-server` only on
	 * Slack, or scope a Supabase MCP to GitHub PR sessions but not Linear
	 * issue work. Each entry is passed as-is to Claude Code's
	 * `--mcp-config` mechanism.
	 */
	slackMcpConfigs: z.array(z.string()).optional(),

	/**
	 * Filesystem paths to custom-integration MCP config JSON files for Zulip
	 * @mention chat sessions. Same repo-agnostic semantics as
	 * `slackMcpConfigs`.
	 *
	 * There is deliberately no `zulipAllowedTools`: chat sessions share one
	 * tool policy, and `slackAllowedTools` already sets it for every chat
	 * platform (see `ToolPermissionResolver.buildChatAllowedTools`).
	 */
	zulipMcpConfigs: z.array(z.string()).optional(),

	/**
	 * Filesystem paths to custom-integration MCP config JSON files for
	 * Linear-triggered agent sessions. NOT a blanket override — this list
	 * is only consulted when the routed repo does NOT have its own
	 * `allowedTools` override. If the repo has its own allow-list set, the
	 * agent uses `repository.mcpConfigPath` instead so the repo's
	 * permission rules and its server set always come from the same scope.
	 * When omitted/empty AND the repo has no override, no custom `.mcp.json`
	 * files load.
	 */
	linearMcpConfigs: z.array(z.string()).optional(),

	/**
	 * Filesystem paths to custom-integration MCP config JSON files for
	 * GitHub/GitLab-triggered agent sessions. Same repo-override-coupling
	 * semantics as `linearMcpConfigs`: only consulted when the routed repo
	 * does not have its own `allowedTools` override; otherwise the repo's
	 * `mcpConfigPath` is used.
	 */
	githubMcpConfigs: z.array(z.string()).optional(),

	/**
	 * Restrict Claude sessions to MCP servers explicitly supplied by Cyrus.
	 * When false, Claude Code may also load servers from project/user settings,
	 * plugins, and authenticated claude.ai connectors. Defaults to true when
	 * omitted.
	 */
	strictMcpConfig: z.boolean().optional(),

	/**
	 * How tool calls are approved in Claude and Codex issue sessions.
	 * - `"allowlist"` (default when omitted): existing behavior — the operator
	 *   allowed-tool lists pre-approve tools.
	 * - `"auto"`: provider-native automatic review. Claude runs with
	 *   `permissionMode: "auto"` (model classifier) and Codex threads use
	 *   `approvalPolicy: "on-request"` + `approvalsReviewer: "auto_review"`
	 *   (the `--approve-for-me` equivalent) inside the existing sandbox.
	 *   The ordinary allowed-tool list is no longer pre-approved; explicit
	 *   denials, MCP server scope, sandboxing and prompt-specific (e.g.
	 *   read-only) tool policies still apply. Chat sessions and other runners
	 *   keep allowlists.
	 */
	toolApprovalMode: ToolApprovalModeSchema.optional(),
	slackBlockedChannelIds: z
		.array(z.string().regex(/^[CGD][A-Z0-9]+$/))
		.max(200)
		.optional(),
	/**
	 * Slack channels Cyrus may respond in. Omitted allows every channel that
	 * is not blocked; an empty list allows none. `slackBlockedChannelIds`
	 * still applies first.
	 */
	slackAllowedChannelIds: z
		.array(z.string().regex(/^[CGD][A-Z0-9]+$/))
		.max(200)
		.optional(),
	customSystemInstructions: z.string().trim().max(8000).optional(),

	/**
	 * Whether to trigger agent sessions when issue title, description, or attachments are updated.
	 * When enabled, the agent receives context showing what changed (old vs new values).
	 * Defaults to true if not specified.
	 */
	issueUpdateTrigger: z.boolean().optional(),

	/**
	 * Maximum number of agent runner sessions allowed to execute concurrently
	 * across all repositories and platforms. Additional session starts wait in
	 * FIFO order for a free slot and begin automatically as running sessions
	 * finish. Omit for unlimited (the historical behavior).
	 *
	 * Use this on hosts where an unbounded burst of webhook-driven sessions
	 * can exhaust memory or CPU. Hot-reloads with the config file: raising the
	 * limit admits queued sessions immediately; lowering it applies as
	 * running sessions finish.
	 */
	maxConcurrentSessions: z.number().int().positive().optional(),

	/**
	 * Whether Cyrus follows along with all subsequent replies in a Slack thread
	 * it has been @mentioned in (treating each reply as a follow-up prompt).
	 * When false, Cyrus only responds to explicit @mentions. Defaults to true if
	 * not specified. Can also be force-disabled at runtime via the
	 * `CYRUS_SLACK_THREAD_FOLLOWING_DISABLED` environment variable.
	 */
	slackThreadFollowing: z.boolean().optional(),

	/**
	 * Whether to trigger agent sessions when a pull request review requests changes.
	 * When disabled, a `pull_request_review` event produces no acknowledgement comment
	 * and no agent session. Defaults to true if not specified.
	 */
	prReviewTrigger: z.boolean().optional(),
	/** Explicit GitHub App review grants, scoped to the receiving installation and organization. */
	githubReviewAppPolicies: z
		.array(
			z.object({
				installationId: z.string().regex(/^\d+$/),
				organization: z.string().min(1),
				includeSuggestions: z.boolean().optional(),
				appIds: z.array(
					z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
				),
			}),
		)
		.optional(),

	/** Opt in to continuing existing sessions on GitHub CI failures. Defaults to false. */
	ciFailureTrigger: z.boolean().optional(),

	/**
	 * Opt in to continuing the existing PR session when Cyrus Hosted reports a
	 * merge conflict (GitHub `mergeable: false`). Defaults to false.
	 */
	mergeConflictTrigger: z.boolean().optional(),

	/**
	 * Branch freshness for PRs owned by existing sessions when their base
	 * branch receives a push. Defaults to "off": no base-moved prompt at all.
	 */
	prBranchFreshness: PullRequestBranchFreshnessSchema.optional(),

	/**
	 * Global user access control settings.
	 * Applied to all repositories unless overridden.
	 */
	userAccessControl: UserAccessControlConfigSchema.optional(),

	/** Global defaults for prompt types (tool restrictions per prompt type) */
	promptDefaults: PromptDefaultsSchema.optional(),

	/**
	 * Sandbox configuration for network egress control.
	 * When enabled, starts an egress proxy and configures Claude Code to route
	 * all agent network traffic through it for inspection and filtering.
	 */
	sandbox: SandboxConfigSchema.optional(),
});

/**
 * Payload version of RepositoryConfigSchema for incoming API requests.
 * Makes workspaceBaseDir optional since the handler applies a default.
 */
export const RepositoryConfigPayloadSchema = RepositoryConfigSchema.extend({
	workspaceBaseDir: z.string().optional(),
});

/**
 * Payload version of EdgeConfigSchema for incoming API requests.
 * Uses RepositoryConfigPayloadSchema which has optional workspaceBaseDir.
 */
export const EdgeConfigPayloadSchema = EdgeConfigSchema.extend({
	repositories: z.array(RepositoryConfigPayloadSchema),
});

/**
 * Migrate an EdgeConfig from the legacy per-repo token format to the
 * workspace-keyed format.
 *
 * Old format: each repository has linearToken and linearRefreshToken.
 * New format: linearWorkspaces at EdgeConfig level keyed by workspace ID,
 * repositories no longer carry tokens.
 *
 * This function is idempotent — if linearWorkspaces already exists, it
 * returns the config unchanged.
 */
export function migrateEdgeConfig(
	input: Record<string, unknown>,
): Record<string, unknown> {
	// `defaultAllowedTools` → `linearAllowedTools`. Older self-host CLIs and
	// any config file written before the rename still ship the old key; fold
	// it forward in-place. We do NOT delete the old key — newer consumers
	// ignore it, and an older runtime that still reads the old key keeps
	// working until it's upgraded.
	const raw: Record<string, unknown> =
		Array.isArray(input.defaultAllowedTools) &&
		input.linearAllowedTools === undefined
			? { ...input, linearAllowedTools: input.defaultAllowedTools }
			: input;

	// Already migrated or no repositories — nothing else to do
	if (raw.linearWorkspaces || !Array.isArray(raw.repositories)) {
		return raw;
	}

	const repos = raw.repositories as Record<string, unknown>[];
	const hasLegacyTokens = repos.some((r) => typeof r.linearToken === "string");

	if (!hasLegacyTokens) {
		return raw;
	}

	// Build workspace map from per-repo tokens
	const linearWorkspaces: Record<
		string,
		{
			linearToken: string;
			linearRefreshToken?: string;
			linearWorkspaceSlug?: string;
			linearWorkspaceName?: string;
		}
	> = {};

	// Grab the top-level slug (if present) so it can be folded into each workspace
	const globalSlug = raw.linearWorkspaceSlug as string | undefined;

	for (const repo of repos) {
		const workspaceId = repo.linearWorkspaceId as string | undefined;
		const token = repo.linearToken as string | undefined;
		if (workspaceId && token) {
			// First repo with this workspace wins (they should all have the same token)
			if (!linearWorkspaces[workspaceId]) {
				linearWorkspaces[workspaceId] = {
					linearToken: token,
					...(typeof repo.linearRefreshToken === "string"
						? { linearRefreshToken: repo.linearRefreshToken }
						: {}),
					...(globalSlug ? { linearWorkspaceSlug: globalSlug } : {}),
					...(typeof repo.linearWorkspaceName === "string"
						? { linearWorkspaceName: repo.linearWorkspaceName }
						: {}),
				};
			}
		}
	}

	// Strip legacy token fields and workspace name from repositories
	const migratedRepos = repos.map((repo) => {
		const {
			linearToken: _linearToken,
			linearRefreshToken: _linearRefreshToken,
			linearWorkspaceName: _linearWorkspaceName,
			...rest
		} = repo;
		return rest;
	});

	const { linearWorkspaceSlug: _slug, ...rest } = raw;

	return {
		...rest,
		repositories: migratedRepos,
		linearWorkspaces,
	};
}

// Infer types from schemas
export type UserIdentifier = z.infer<typeof UserIdentifierSchema>;
export type UserAccessControlConfig = z.infer<
	typeof UserAccessControlConfigSchema
>;
export type LinearWorkspaceConfig = z.infer<typeof LinearWorkspaceConfigSchema>;
export type OpenCodeConfigOverrides = z.infer<typeof OpenCodeConfigSchema>;
export type RepositoryConfig = z.infer<typeof RepositoryConfigSchema>;
export type EdgeConfig = z.infer<typeof EdgeConfigSchema>;
export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;
export type NetworkPolicy = z.infer<typeof NetworkPolicySchema>;
export type RepositoryConfigPayload = z.infer<
	typeof RepositoryConfigPayloadSchema
>;
export type EdgeConfigPayload = z.infer<typeof EdgeConfigPayloadSchema>;

/**
 * Assert that a repository has a Linear workspace ID and return it.
 * Use this in code paths that are only reached for Linear-linked repositories
 * (e.g. webhook handlers routed via workspace ID).
 */
export function requireLinearWorkspaceId(repo: RepositoryConfig): string {
	if (!repo.linearWorkspaceId) {
		throw new Error(
			`Repository "${repo.name}" is not linked to a Linear workspace`,
		);
	}
	return repo.linearWorkspaceId;
}
