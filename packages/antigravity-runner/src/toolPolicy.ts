import { isAbsolute, resolve } from "node:path";

/**
 * Translates Cyrus/Claude-style tool permission lists (`allowedTools` /
 * `disallowedTools`) into Antigravity SDK builtin tool names plus a
 * deny-by-default policy rule list that the Python bridge materialises with
 * `google.antigravity.hooks.policy`.
 *
 * Semantics preserved from Cyrus:
 * - Nothing is allowed unless it appears in `allowedTools` (the bridge always
 *   prepends `policy.deny_all()`).
 * - `disallowedTools` entries become DENY rules, which the SDK evaluates
 *   before any APPROVE rule for the same tool.
 * - File tools are confined to the session's roots: reads to the working
 *   directory plus allowed/additional directories, writes to the working
 *   directory plus additional (multi-repo) directories.
 * - `Bash(<pattern>)` entries restrict `run_command` to matching commands.
 */

export type AntigravityBuiltinTool =
	| "view_file"
	| "list_directory"
	| "search_directory"
	| "find_file"
	| "create_file"
	| "edit_file"
	| "run_command"
	| "read_url_content"
	| "search_web";

export interface CommandPattern {
	/** `exact`: whole command; `prefix_word`: `git:*`; `glob`: `*` wildcards. */
	kind: "exact" | "prefix_word" | "glob";
	value: string;
}

export interface AntigravityPolicyRule {
	/** Builtin tool name, `server/tool`, `server/*`, or `*`. */
	tool: string;
	decision: "allow" | "deny";
	/** Match only when the call's path is inside one of these roots. */
	pathPrefixes?: string[];
	/** Match only when the command matches (allow: every segment; deny: any). */
	commandPatterns?: CommandPattern[];
	/** Match only when the URL host is (a subdomain of) one of these. */
	urlDomains?: string[];
	name?: string;
	/** Deny message returned to the model. */
	reason?: string;
}

export interface ToolPolicyInput {
	allowedTools?: string[];
	disallowedTools?: string[];
	workingDirectory: string;
	/** Extra writable roots (multi-repo sibling worktrees). */
	additionalDirectories?: string[];
	/** Extra read-only roots (attachments, repository paths, memory). */
	allowedDirectories?: string[];
	/**
	 * Cyrus `toolApprovalMode`. In `auto`, the SDK's native `policy.auto()`
	 * assessor decides execution/network tools instead of allow rules.
	 */
	approvalMode?: AntigravityApprovalMode;
	/**
	 * Whether the SDK safety evaluator can actually assess calls for this
	 * provider (default true). When false in auto mode, assessed tools fail
	 * closed with explicit deny rules instead of trusting the assessor.
	 */
	autoEvaluatorAvailable?: boolean;
}

/** Reason attached to assessed tools when automatic review is unavailable. */
export const AUTO_UNAVAILABLE_REASON =
	"Automatic tool approval is unavailable for this Antigravity provider: the SDK safety evaluator needs a Gemini model (provider gemini-api or vertex). Shell, URL and web-search calls are denied. Use toolApprovalMode allowlist to grant them explicitly.";

export type AntigravityApprovalMode = "allowlist" | "auto";

/**
 * Builtin tools the SDK's auto policy mode assesses (execution / network
 * risk). In auto mode Cyrus emits no allow rules for them: a specific allow
 * is evaluated before `policy.auto()` and would bypass the assessment.
 * Verified against google-antigravity 0.1.24: file tools and MCP tools are
 * not assessed (they fall through to the deny-all wildcard), so their
 * path-scoped / server-scoped allows stay in place.
 */
export const AUTO_ASSESSED_TOOLS: ReadonlySet<string> = new Set([
	"run_command",
	"read_url_content",
	"search_web",
]);

export interface AntigravityToolPolicy {
	enabledTools: AntigravityBuiltinTool[];
	rules: AntigravityPolicyRule[];
	/** Requested approval mode. */
	approvalMode: AntigravityApprovalMode;
	/** True when the bridge should enable the SDK's `policy.auto()` assessor. */
	autoAssessment: boolean;
	/** Read roots, used as the harness `workspaces` list. */
	workspaces: string[];
	/** Entries that have no Antigravity equivalent (reported, not enforced). */
	unmapped: string[];
}

const READ_TOOLS: Record<string, AntigravityBuiltinTool[]> = {
	Read: ["view_file"],
	Glob: ["find_file", "list_directory"],
	Grep: ["search_directory"],
	LS: ["list_directory"],
};

const WRITE_TOOLS: Record<string, AntigravityBuiltinTool[]> = {
	Edit: ["edit_file", "create_file"],
	MultiEdit: ["edit_file", "create_file"],
	Write: ["create_file", "edit_file"],
	NotebookEdit: ["edit_file"],
};

const READ_FILE_TOOLS = new Set<AntigravityBuiltinTool>([
	"view_file",
	"list_directory",
	"search_directory",
	"find_file",
]);
const WRITE_FILE_TOOLS = new Set<AntigravityBuiltinTool>([
	"create_file",
	"edit_file",
]);

/**
 * Claude tools that are Claude-harness features with no Antigravity builtin.
 * They are silently ignored (not reported as unmapped).
 */
const IGNORED_CLAUDE_TOOLS = new Set([
	"Task",
	"Agent",
	"ListAgents",
	"TodoWrite",
	"TodoRead",
	"EnterWorktree",
	"ExitWorktree",
	"SendMessage",
	"PushNotification",
	"TaskCreate",
	"TaskUpdate",
	"TaskGet",
	"TaskList",
	"TaskStop",
	"TaskOutput",
	"KillShell",
	"BashOutput",
	"Skill",
	"ToolSearch",
	"Monitor",
	"ScheduleWakeup",
	"CronCreate",
	"CronDelete",
	"CronList",
	"AskUserQuestion",
	"ExitPlanMode",
	"EnterPlanMode",
	"SlashCommand",
	"LSP",
	"WebBrowser",
]);

interface ParsedEntry {
	name: string;
	specifier?: string;
}

function parseEntry(entry: string): ParsedEntry | null {
	const trimmed = entry.trim();
	if (!trimmed) return null;
	const match = trimmed.match(/^([A-Za-z0-9_-]+)(?:\((.*)\))?$/s);
	if (!match?.[1]) return null;
	return { name: match[1], specifier: match[2]?.trim() || undefined };
}

/**
 * `mcp__server`, `mcp__server__*`, `mcp__server__tool` → `server/*` or
 * `server/tool`. Server names may themselves contain `-` but not `__`.
 */
export function mcpEntryToTarget(entry: string): string | null {
	if (!entry.startsWith("mcp__")) return null;
	const rest = entry.slice("mcp__".length);
	const separator = rest.indexOf("__");
	if (separator === -1) {
		return rest ? `${rest}/*` : null;
	}
	const server = rest.slice(0, separator);
	const tool = rest.slice(separator + 2);
	if (!server) return null;
	if (!tool || tool === "*") return `${server}/*`;
	return `${server}/${tool}`;
}

function isUnrestrictedSpecifier(specifier?: string): boolean {
	return !specifier || specifier === "*" || specifier === "**";
}

/** Convert a Claude path specifier (e.g. `//abs/**`, `./src/**`) to a root. */
export function specifierToPath(
	specifier: string,
	workingDirectory: string,
): string {
	let path = specifier.trim();
	// Claude requires `//` for absolute paths; collapse to a single slash.
	if (path.startsWith("//")) path = path.slice(1);
	if (path.startsWith("~/")) {
		path = `${process.env.HOME ?? ""}/${path.slice(2)}`;
	}
	path = path.replace(/\/\*\*$/, "").replace(/\/\*$/, "");
	if (path === "**" || path === "*" || path === "") return workingDirectory;
	return isAbsolute(path) ? path : resolve(workingDirectory, path);
}

/** Convert a Claude Bash specifier (`git:*`, `npm test`, `git -C * pull`). */
export function parseCommandSpecifier(specifier: string): CommandPattern {
	const value = specifier.trim();
	if (value.endsWith(":*")) {
		return { kind: "prefix_word", value: value.slice(0, -2).trim() };
	}
	if (value.endsWith(" *") && !value.slice(0, -2).includes("*")) {
		return { kind: "prefix_word", value: value.slice(0, -2).trim() };
	}
	if (value.includes("*")) {
		return { kind: "glob", value };
	}
	return { kind: "exact", value };
}

function unique<T>(values: T[]): T[] {
	return Array.from(new Set(values));
}

/**
 * Build the Antigravity tool policy for a session.
 *
 * When `allowedTools` is undefined (no explicit allowlist), the session is
 * read-only within its workspace — the conservative default for an opt-in
 * harness. Cyrus's edge worker always resolves an explicit allowlist for
 * issue and chat sessions.
 */
export function buildAntigravityToolPolicy(
	input: ToolPolicyInput,
): AntigravityToolPolicy {
	const cwd = resolve(input.workingDirectory);
	const writeRoots = unique(
		[cwd, ...(input.additionalDirectories ?? [])].map((p) => resolve(p)),
	);
	const readRoots = unique([
		...writeRoots,
		...(input.allowedDirectories ?? []).map((p) => resolve(p)),
	]);

	const allowedTools = input.allowedTools ?? ["Read", "Glob", "Grep"];
	const unmapped: string[] = [];

	const enabled = new Set<AntigravityBuiltinTool>();
	// tool -> unconditional allow? (true wins over scoped)
	const allowUnconditional = new Set<string>();
	const allowPaths = new Map<AntigravityBuiltinTool, string[]>();
	const allowCommands: CommandPattern[] = [];
	const allowDomains: string[] = [];
	const allowMcpTargets = new Set<string>();

	for (const entry of allowedTools) {
		const mcpTarget = mcpEntryToTarget(entry.trim());
		if (mcpTarget) {
			allowMcpTargets.add(mcpTarget);
			continue;
		}
		const parsed = parseEntry(entry);
		if (!parsed) {
			unmapped.push(entry);
			continue;
		}
		const { name, specifier } = parsed;
		const fileTools = READ_TOOLS[name] ?? WRITE_TOOLS[name];
		if (fileTools) {
			const isWrite = Boolean(WRITE_TOOLS[name]);
			const roots = isUnrestrictedSpecifier(specifier)
				? isWrite
					? writeRoots
					: readRoots
				: [specifierToPath(specifier as string, cwd)];
			for (const tool of fileTools) {
				enabled.add(tool);
				allowPaths.set(
					tool,
					unique([...(allowPaths.get(tool) ?? []), ...roots]),
				);
			}
			continue;
		}
		if (name === "Bash") {
			enabled.add("run_command");
			if (isUnrestrictedSpecifier(specifier)) {
				allowUnconditional.add("run_command");
			} else {
				allowCommands.push(parseCommandSpecifier(specifier as string));
			}
			continue;
		}
		if (name === "WebFetch") {
			enabled.add("read_url_content");
			const domain = specifier?.match(/^domain:(.+)$/)?.[1]?.trim();
			if (domain) {
				allowDomains.push(domain.toLowerCase());
			} else {
				allowUnconditional.add("read_url_content");
			}
			continue;
		}
		if (name === "WebSearch") {
			enabled.add("search_web");
			allowUnconditional.add("search_web");
			continue;
		}
		if (!IGNORED_CLAUDE_TOOLS.has(name)) {
			unmapped.push(entry);
		}
	}

	const rules: AntigravityPolicyRule[] = [];

	// Deny rules first (the SDK also orders DENY before APPROVE).
	for (const entry of input.disallowedTools ?? []) {
		const mcpTarget = mcpEntryToTarget(entry.trim());
		if (mcpTarget) {
			rules.push({
				tool: mcpTarget,
				decision: "deny",
				name: `cyrus-deny:${entry}`,
			});
			continue;
		}
		const parsed = parseEntry(entry);
		if (!parsed) continue;
		const { name, specifier } = parsed;
		const fileTools = READ_TOOLS[name] ?? WRITE_TOOLS[name];
		if (fileTools) {
			for (const tool of fileTools) {
				if (isUnrestrictedSpecifier(specifier)) {
					enabled.delete(tool);
					rules.push({ tool, decision: "deny", name: `cyrus-deny:${name}` });
				} else {
					rules.push({
						tool,
						decision: "deny",
						pathPrefixes: [specifierToPath(specifier as string, cwd)],
						name: `cyrus-deny:${entry}`,
					});
				}
			}
			continue;
		}
		if (name === "Bash") {
			if (isUnrestrictedSpecifier(specifier)) {
				enabled.delete("run_command");
				rules.push({
					tool: "run_command",
					decision: "deny",
					name: "cyrus-deny:Bash",
				});
			} else {
				rules.push({
					tool: "run_command",
					decision: "deny",
					commandPatterns: [parseCommandSpecifier(specifier as string)],
					name: `cyrus-deny:${entry}`,
				});
			}
			continue;
		}
		if (name === "WebFetch" || name === "WebSearch") {
			const tool = name === "WebFetch" ? "read_url_content" : "search_web";
			if (isUnrestrictedSpecifier(specifier)) {
				enabled.delete(tool);
				rules.push({ tool, decision: "deny", name: `cyrus-deny:${name}` });
			}
		}
	}

	// Allow rules for builtin tools that remain enabled.
	for (const tool of enabled) {
		if (READ_FILE_TOOLS.has(tool) || WRITE_FILE_TOOLS.has(tool)) {
			const roots = allowPaths.get(tool);
			if (roots?.length) {
				rules.push({
					tool,
					decision: "allow",
					pathPrefixes: roots,
					name: `cyrus-allow:${tool}`,
				});
			}
			continue;
		}
		if (allowUnconditional.has(tool)) {
			rules.push({ tool, decision: "allow", name: `cyrus-allow:${tool}` });
			continue;
		}
		if (tool === "run_command" && allowCommands.length > 0) {
			rules.push({
				tool,
				decision: "allow",
				commandPatterns: allowCommands,
				name: "cyrus-allow:run_command",
			});
			continue;
		}
		if (tool === "read_url_content" && allowDomains.length > 0) {
			rules.push({
				tool,
				decision: "allow",
				urlDomains: unique(allowDomains),
				name: "cyrus-allow:read_url_content",
			});
		}
	}

	for (const target of allowMcpTargets) {
		rules.push({
			tool: target,
			decision: "allow",
			name: `cyrus-allow:${target}`,
		});
	}

	const approvalMode = input.approvalMode ?? "allowlist";
	const autoAssessment =
		approvalMode === "auto" && (input.autoEvaluatorAvailable ?? true);
	let finalRules = rules;
	if (approvalMode === "auto") {
		// Deny rules always stay in force; the assessed tools get no allow rule
		// so the SDK assessor (not the allowlist) approves them.
		finalRules = rules.filter(
			(rule) => rule.decision === "deny" || !AUTO_ASSESSED_TOOLS.has(rule.tool),
		);
		if (!autoAssessment) {
			// No trustworthy evaluator: fail closed for everything it would decide.
			for (const tool of enabled) {
				if (AUTO_ASSESSED_TOOLS.has(tool)) {
					finalRules.push({
						tool,
						decision: "deny",
						name: `cyrus-auto-unavailable:${tool}`,
						reason: AUTO_UNAVAILABLE_REASON,
					});
				}
			}
		}
	}
	return {
		enabledTools: Array.from(enabled),
		rules: finalRules,
		approvalMode,
		autoAssessment,
		workspaces: readRoots,
		unmapped,
	};
}
