import { realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";

/**
 * Cyrus tool policy for agy's ACP permission requests.
 *
 * `agy acp` asks the client (`session/request_permission`) before tool calls
 * that its own rules don't already settle. Cyrus answers every request from
 * its resolved `allowedTools` / `disallowedTools` and the session's directory
 * roots — the same boundaries Claude sessions get:
 *
 * - explicit denies (`disallowedTools`, home-directory denials) win;
 * - nothing is allowed unless the allowlist grants it (unknown → reject);
 * - reads stay inside the worktree + allowed directories, writes inside the
 *   worktree + multi-repo sibling worktrees;
 * - `Bash(pattern)` entries allow a command only if every shell segment
 *   matches, and command substitution never matches an allow.
 *
 * ACP tool calls carry a `kind` (read, edit, delete, move, search, execute,
 * think, fetch, switch_mode, other), affected `locations`, and the raw tool
 * input; those are what the decision uses.
 */

export interface AcpToolCallInfo {
	toolCallId?: string;
	/**
	 * agy-specific (not in ACP v1) tool identifier, e.g. `read_file`,
	 * `write_file`, `edit_file`, `run_command`, `search_web`, or
	 * `mcp_<server>_<tool>` (verified on agy 1.5.21).
	 */
	name?: string | null;
	title?: string | null;
	kind?: string | null;
	rawInput?: unknown;
	locations?: Array<{ path?: string; line?: number | null }> | null;
}

export interface PermissionDecision {
	allow: boolean;
	reason: string;
	/** Cyrus-style tool name the call was mapped to (for logs/activities). */
	cyrusTool: string;
}

export interface PermissionPolicyInput {
	allowedTools?: string[];
	disallowedTools?: string[];
	workingDirectory: string;
	/** Extra writable roots (multi-repo sibling worktrees). */
	additionalDirectories?: string[];
	/** Extra read-only roots (attachments, repository paths, memory). */
	allowedDirectories?: string[];
}

type CommandPattern =
	| { kind: "exact"; value: string }
	| { kind: "prefix_word"; value: string }
	| { kind: "glob"; value: string };

interface ParsedEntry {
	name: string;
	specifier?: string;
}

const READ_TOOLS = new Set(["Read", "Glob", "Grep", "LS"]);
const WRITE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

function parseEntry(entry: string): ParsedEntry | null {
	const match = entry.trim().match(/^([A-Za-z0-9_-]+)(?:\((.*)\))?$/s);
	if (!match?.[1]) return null;
	return { name: match[1], specifier: match[2]?.trim() || undefined };
}

function isUnrestricted(specifier?: string): boolean {
	return !specifier || specifier === "*" || specifier === "**";
}

/** `mcp__server`, `mcp__server__*`, `mcp__server__tool` → [server, tool|"*"]. */
export function parseMcpEntry(entry: string): [string, string] | null {
	if (!entry.startsWith("mcp__")) return null;
	const rest = entry.slice("mcp__".length);
	const separator = rest.indexOf("__");
	if (separator === -1) return rest ? [rest, "*"] : null;
	const server = rest.slice(0, separator);
	const tool = rest.slice(separator + 2);
	return server ? [server, tool || "*"] : null;
}

/** Claude path specifier (`//abs/**`, `./src/**`, `~/x`) → directory root. */
export function specifierToPath(specifier: string, cwd: string): string {
	let path = specifier.trim();
	if (path.startsWith("//")) path = path.slice(1);
	if (path.startsWith("~/"))
		path = `${process.env.HOME ?? ""}/${path.slice(2)}`;
	path = path.replace(/\/\*\*$/, "").replace(/\/\*$/, "");
	if (path === "**" || path === "*" || path === "") return cwd;
	return isAbsolute(path) ? path : resolve(cwd, path);
}

/** Claude Bash specifier (`git:*`, `gh pr *`, `git -C * pull`, `npm test`). */
export function parseCommandSpecifier(specifier: string): CommandPattern {
	const value = specifier.trim();
	if (value.endsWith(":*")) {
		return { kind: "prefix_word", value: value.slice(0, -2).trim() };
	}
	if (value.endsWith(" *") && !value.slice(0, -2).includes("*")) {
		return { kind: "prefix_word", value: value.slice(0, -2).trim() };
	}
	if (value.includes("*")) return { kind: "glob", value };
	return { kind: "exact", value };
}

const SHELL_SPLIT = /\s*(?:&&|\|\||;|\||\n)\s*/;
const UNSAFE_SUBSTITUTION = /`|\$\(|<\(|>\(/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/;

export function commandSegments(command: string): string[] {
	return command
		.trim()
		.split(SHELL_SPLIT)
		.map((raw) => {
			let segment = raw.trim();
			while (ENV_ASSIGNMENT.test(segment)) {
				segment = segment.replace(ENV_ASSIGNMENT, "");
			}
			return segment;
		})
		.filter(Boolean);
}

function segmentMatches(segment: string, pattern: CommandPattern): boolean {
	switch (pattern.kind) {
		case "exact":
			return segment === pattern.value;
		case "prefix_word":
			return (
				segment === pattern.value || segment.startsWith(`${pattern.value} `)
			);
		case "glob": {
			const regex = pattern.value
				.split("*")
				.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
				.join(".*");
			return new RegExp(`^${regex}$`, "s").test(segment);
		}
	}
}

function realpathOrResolve(path: string): string {
	const absolute = resolve(path);
	try {
		return realpathSync(absolute);
	} catch {
		// New files: resolve the nearest existing parent, then re-append.
		const parent = dirname(absolute);
		if (parent === absolute) return absolute;
		return resolve(
			realpathOrResolve(parent),
			absolute.slice(parent.length + 1),
		);
	}
}

export function isWithin(path: string, roots: string[]): boolean {
	const target = realpathOrResolve(path);
	return roots.some((root) => {
		const base = realpathOrResolve(root);
		return (
			target === base ||
			target.startsWith(base.endsWith(sep) ? base : base + sep)
		);
	});
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function firstString(
	record: Record<string, unknown>,
	keys: string[],
): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value) return value;
	}
	return undefined;
}

const PATH_KEYS = [
	"Path", // agy read_file / write_file / edit_file
	"path",
	"file_path",
	"filePath",
	"AbsolutePath",
	"TargetFile",
	"target",
	"source",
	"destination",
	"directory",
	"DirectoryPath",
	"SearchPath",
];

/** All filesystem paths a tool call touches (ACP locations + raw input). */
export function toolCallPaths(call: AcpToolCallInfo): string[] {
	const paths = new Set<string>();
	for (const location of call.locations ?? []) {
		if (location?.path) paths.add(location.path);
	}
	const input = asRecord(call.rawInput);
	for (const key of PATH_KEYS) {
		const value = input[key];
		if (typeof value === "string" && value) paths.add(value);
	}
	return [...paths];
}

export function toolCallCommand(call: AcpToolCallInfo): string | undefined {
	const input = asRecord(call.rawInput);
	const command = firstString(input, [
		"command",
		"CommandLine",
		"commandLine",
		"command_line",
		"cmd",
	]);
	if (command) return command;
	const argv = input.command ?? input.argv;
	if (Array.isArray(argv) && argv.every((a) => typeof a === "string")) {
		return (argv as string[]).join(" ");
	}
	return undefined;
}

function toolCallUrl(call: AcpToolCallInfo): string | undefined {
	return firstString(asRecord(call.rawInput), ["url", "Url", "uri"]);
}

/** Identify an MCP tool call as [server, tool] when the agent exposes it. */
/**
 * agy names MCP tools `mcp_<server>_<tool>` with both parts verbatim (a
 * server called `synth-tools` gives `mcp_synth-tools_shout_loud`), and puts
 * no server field in the payload. Underscores make a blind split ambiguous,
 * so the name is matched against the session's configured server names,
 * longest first. An unrecognized server is not resolved (fail closed).
 */
export function parseAgyMcpToolName(
	name: string | null | undefined,
	serverNames: string[],
): [string, string] | null {
	const raw = (name ?? "").replace(/^Run /, "");
	if (!raw.startsWith("mcp_") || raw.startsWith("mcp__")) return null;
	const rest = raw.slice("mcp_".length);
	const servers = [...serverNames].sort((a, b) => b.length - a.length);
	for (const server of servers) {
		if (rest.startsWith(`${server}_`) && rest.length > server.length + 1) {
			return [server, rest.slice(server.length + 1)];
		}
	}
	return null;
}

function toolCallMcp(
	call: AcpToolCallInfo,
	serverNames: string[],
): [string, string] | null {
	const fromName =
		parseAgyMcpToolName(call.name, serverNames) ??
		parseAgyMcpToolName(call.title, serverNames);
	if (fromName) return fromName;
	const input = asRecord(call.rawInput);
	const server = firstString(input, [
		"server",
		"serverName",
		"server_name",
		"ServerName",
	]);
	const tool = firstString(input, [
		"tool",
		"toolName",
		"tool_name",
		"name",
		"ToolName",
	]);
	if (server && tool) return [server, tool];
	const fromTitle = call.title?.match(/^mcp__([^_].*?)__(.+)$/);
	if (fromTitle?.[1] && fromTitle[2]) return [fromTitle[1], fromTitle[2]];
	return null;
}

export class PermissionPolicy {
	private readonly readRoots: string[];
	private readonly writeRoots: string[];
	private readonly allowedTools: string[];
	private readonly disallowedTools: string[];

	private mcpServerNames: string[] = [];

	constructor(private readonly input: PermissionPolicyInput) {
		const cwd = resolve(input.workingDirectory);
		this.writeRoots = [
			cwd,
			...(input.additionalDirectories ?? []).map((p) => resolve(p)),
		];
		this.readRoots = [
			...this.writeRoots,
			...(input.allowedDirectories ?? []).map((p) => resolve(p)),
		];
		// No explicit allowlist → read-only, the conservative default.
		this.allowedTools = input.allowedTools ?? ["Read", "Glob", "Grep"];
		this.disallowedTools = input.disallowedTools ?? [];
	}

	get roots(): { read: string[]; write: string[] } {
		return { read: [...this.readRoots], write: [...this.writeRoots] };
	}

	/** Decide one ACP permission request. */
	/** MCP server names configured for this session (for agy MCP tool names). */
	setMcpServerNames(names: string[]): void {
		this.mcpServerNames = [...names];
	}

	decide(call: AcpToolCallInfo): PermissionDecision {
		// agy's tool `name` is more precise than the generic ACP `kind`.
		switch (call.name) {
			case "read_file":
				return this.decideFile(call, "Read", READ_TOOLS, this.readRoots);
			case "write_file":
			case "edit_file":
				return this.decideFile(call, "Edit", WRITE_TOOLS, this.writeRoots);
			case "run_command":
				return this.decideCommand(call);
			case "search_web":
				return this.decideFetch({ ...call, rawInput: { query: "" } });
		}
		const kind = (call.kind ?? "other").toLowerCase();
		switch (kind) {
			case "read":
			case "search":
				return this.decideFile(call, "Read", READ_TOOLS, this.readRoots);
			case "edit":
			case "delete":
			case "move":
				return this.decideFile(call, "Edit", WRITE_TOOLS, this.writeRoots);
			case "execute":
				return this.decideCommand(call);
			case "fetch":
				return this.decideFetch(call);
			case "think":
				return { allow: true, reason: "reasoning step", cyrusTool: "Think" };
			case "switch_mode":
				return {
					allow: false,
					reason: "Cyrus does not let the agent change its own permission mode",
					cyrusTool: "SwitchMode",
				};
			default:
				return this.decideOther(call);
		}
	}

	/** Path check for client-side fs/* requests. */
	canRead(path: string): boolean {
		return this.decideFile(
			{ kind: "read", locations: [{ path }] },
			"Read",
			READ_TOOLS,
			this.readRoots,
		).allow;
	}

	canWrite(path: string): boolean {
		return this.decideFile(
			{ kind: "edit", locations: [{ path }] },
			"Edit",
			WRITE_TOOLS,
			this.writeRoots,
		).allow;
	}

	private decideFile(
		call: AcpToolCallInfo,
		cyrusTool: string,
		family: Set<string>,
		defaultRoots: string[],
	): PermissionDecision {
		const paths = toolCallPaths(call);
		const cwd = resolve(this.input.workingDirectory);
		const absolute = paths.map((p) => (isAbsolute(p) ? p : resolve(cwd, p)));

		for (const entry of this.disallowedTools) {
			const parsed = parseEntry(entry);
			if (!parsed || !family.has(parsed.name)) continue;
			if (isUnrestricted(parsed.specifier)) {
				return { allow: false, reason: `denied by ${entry}`, cyrusTool };
			}
			const root = specifierToPath(parsed.specifier as string, cwd);
			if (absolute.some((p) => isWithin(p, [root]))) {
				return { allow: false, reason: `denied by ${entry}`, cyrusTool };
			}
		}

		const roots: string[] = [];
		for (const entry of this.allowedTools) {
			const parsed = parseEntry(entry);
			if (!parsed || !family.has(parsed.name)) continue;
			roots.push(
				...(isUnrestricted(parsed.specifier)
					? defaultRoots
					: [specifierToPath(parsed.specifier as string, cwd)]),
			);
		}
		if (roots.length === 0) {
			return {
				allow: false,
				reason: `${cyrusTool} is not in the allowed tools`,
				cyrusTool,
			};
		}
		if (absolute.length === 0) {
			return {
				allow: false,
				reason: "no file path to check against the workspace",
				cyrusTool,
			};
		}
		const outside = absolute.find((p) => !isWithin(p, roots));
		if (outside) {
			return {
				allow: false,
				reason: `${outside} is outside the allowed directories`,
				cyrusTool,
			};
		}
		return { allow: true, reason: "inside the allowed directories", cyrusTool };
	}

	private decideCommand(call: AcpToolCallInfo): PermissionDecision {
		const command = toolCallCommand(call) ?? "";
		const segments = commandSegments(command);
		const bashDenies = this.disallowedTools
			.map(parseEntry)
			.filter((e) => e?.name === "Bash");
		for (const entry of bashDenies) {
			if (!entry) continue;
			if (isUnrestricted(entry.specifier)) {
				return { allow: false, reason: "denied by Bash", cyrusTool: "Bash" };
			}
			const pattern = parseCommandSpecifier(entry.specifier as string);
			if (segments.some((s) => segmentMatches(s, pattern))) {
				return {
					allow: false,
					reason: `denied by Bash(${entry.specifier})`,
					cyrusTool: "Bash",
				};
			}
		}
		const allows = this.allowedTools
			.map(parseEntry)
			.filter((e) => e?.name === "Bash");
		if (allows.some((e) => e && isUnrestricted(e.specifier))) {
			return { allow: true, reason: "Bash is allowed", cyrusTool: "Bash" };
		}
		if (!command || segments.length === 0) {
			return {
				allow: false,
				reason: "no command to check against the allowlist",
				cyrusTool: "Bash",
			};
		}
		const patterns = allows
			.filter((e): e is ParsedEntry => Boolean(e?.specifier))
			.map((e) => parseCommandSpecifier(e.specifier as string));
		if (patterns.length === 0) {
			return {
				allow: false,
				reason: "Bash is not in the allowed tools",
				cyrusTool: "Bash",
			};
		}
		if (UNSAFE_SUBSTITUTION.test(command)) {
			return {
				allow: false,
				reason: "command substitution is never pre-approved",
				cyrusTool: "Bash",
			};
		}
		const allMatch = segments.every((s) =>
			patterns.some((p) => segmentMatches(s, p)),
		);
		return allMatch
			? {
					allow: true,
					reason: "matches an allowed Bash pattern",
					cyrusTool: "Bash",
				}
			: {
					allow: false,
					reason: "command does not match an allowed Bash pattern",
					cyrusTool: "Bash",
				};
	}

	private decideFetch(call: AcpToolCallInfo): PermissionDecision {
		const url = toolCallUrl(call);
		const cyrusTool = url ? "WebFetch" : "WebSearch";
		const host = url ? safeHost(url) : undefined;
		for (const entry of this.disallowedTools.map(parseEntry)) {
			if (entry?.name !== cyrusTool) continue;
			const domain = entry.specifier
				?.match(/^domain:(.+)$/)?.[1]
				?.toLowerCase();
			if (
				!domain ||
				(host && (host === domain || host.endsWith(`.${domain}`)))
			) {
				return { allow: false, reason: `denied by ${cyrusTool}`, cyrusTool };
			}
		}
		for (const entry of this.allowedTools.map(parseEntry)) {
			if (entry?.name !== cyrusTool) continue;
			const domain = entry.specifier
				?.match(/^domain:(.+)$/)?.[1]
				?.toLowerCase();
			if (!domain)
				return { allow: true, reason: `${cyrusTool} is allowed`, cyrusTool };
			if (host && (host === domain || host.endsWith(`.${domain}`))) {
				return {
					allow: true,
					reason: `${host} is an allowed domain`,
					cyrusTool,
				};
			}
		}
		return {
			allow: false,
			reason: `${cyrusTool} is not in the allowed tools`,
			cyrusTool,
		};
	}

	private decideOther(call: AcpToolCallInfo): PermissionDecision {
		const mcp = toolCallMcp(call, this.mcpServerNames);
		if (!mcp) {
			return {
				allow: false,
				reason: `unrecognized tool "${call.title ?? call.kind ?? "unknown"}" is not pre-approved`,
				cyrusTool: call.title ?? "unknown",
			};
		}
		const [server, tool] = mcp;
		const cyrusTool = `mcp__${server}__${tool}`;
		const matches = (entry: string) => {
			const parsed = parseMcpEntry(entry.trim());
			return (
				parsed !== null &&
				parsed[0] === server &&
				(parsed[1] === "*" || parsed[1] === tool)
			);
		};
		if (this.disallowedTools.some(matches)) {
			return { allow: false, reason: `denied by MCP deny rule`, cyrusTool };
		}
		if (this.allowedTools.some(matches)) {
			return { allow: true, reason: "MCP tool is allowed", cyrusTool };
		}
		return {
			allow: false,
			reason: "MCP tool is not in the allowed tools",
			cyrusTool,
		};
	}
}

function safeHost(url: string): string | undefined {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return undefined;
	}
}
