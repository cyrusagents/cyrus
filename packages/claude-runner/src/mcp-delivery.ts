import { execFileSync } from "node:child_process";

/**
 * How external (stdio / SSE / HTTP) `mcpServers` reach Claude Code.
 * Mirrors the Claude Agent SDK `mcpServersDelivery` query option
 * (introduced as a breaking default change in SDK 0.3.333).
 *
 * - `"initialize"` — sent over stdin during initialization so server `env`
 *   and `headers` stay off the command line. Requires Claude Code >= 2.1.326;
 *   an older executable fails at startup.
 * - `"argv"` — sent in a single `--mcp-config` flag. Works with any Claude
 *   Code version but exposes server `env` / `headers` on the command line.
 */
export type McpServersDelivery = "argv" | "initialize";

/** First Claude Code version that accepts `initialize`-delivered MCP servers. */
export const MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_MCP_DELIVERY = "2.1.326";

export type McpDeliveryRuntime =
	| "bundled"
	| "custom-executable"
	| "custom-spawn"
	| "none";

export interface McpDeliveryDecision {
	/** Value to forward as the SDK `mcpServersDelivery` option (omitted when undefined). */
	delivery?: McpServersDelivery;
	runtime: McpDeliveryRuntime;
	/** Claude Code version reported by a custom executable, when probed. */
	executableVersion?: string;
	/** Operator-facing warning (e.g. downgrade to argv delivery). */
	warning?: string;
}

export interface ResolveMcpDeliveryOptions {
	/** Explicit operator choice; overrides the automatic policy where safe. */
	configured?: McpServersDelivery;
	mcpServers: Record<string, unknown>;
	pathToClaudeCodeExecutable?: string;
	hasSpawnOverride: boolean;
	/** Injectable for tests; defaults to running `<executable> --version`. */
	probeVersion?: (executablePath: string) => string | undefined;
}

/**
 * Raised when an operator explicitly requests `initialize` delivery for a
 * custom Claude Code executable that is known to be too old to accept it.
 */
export class UnsupportedMcpDeliveryError extends Error {
	constructor(
		readonly executablePath: string,
		readonly executableVersion: string,
	) {
		super(
			`Claude Code at ${executablePath} is version ${executableVersion}, but mcpServersDelivery "initialize" requires Claude Code >= ${MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_MCP_DELIVERY}. Upgrade the executable, unset pathToClaudeCodeExecutable to use the bundled runtime, or set mcpServersDelivery to "argv".`,
		);
		this.name = "UnsupportedMcpDeliveryError";
	}
}

/** True when any configured server is launched/connected by Claude Code itself. */
export function hasExternalMcpServers(
	mcpServers: Record<string, unknown>,
): boolean {
	return Object.values(mcpServers).some((server) => {
		if (!server || typeof server !== "object") return true;
		return (server as { type?: unknown }).type !== "sdk";
	});
}

/** Parse the first `major.minor.patch` triple from `claude --version` output. */
export function parseClaudeCodeVersion(output: string): string | undefined {
	return output.match(/(\d+)\.(\d+)\.(\d+)/)?.[0];
}

export function compareVersions(a: string, b: string): number {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

const versionCache = new Map<string, string | undefined>();

/**
 * Run `<executable> --version` once per path (cached for the process
 * lifetime). JavaScript CLI entry points are run through the current Node
 * binary, matching how the SDK launches them.
 */
export function probeClaudeCodeVersion(
	executablePath: string,
): string | undefined {
	if (versionCache.has(executablePath)) {
		return versionCache.get(executablePath);
	}
	let version: string | undefined;
	try {
		const isScript = /\.(?:c|m)?js$/.test(executablePath);
		const output = execFileSync(
			isScript ? process.execPath : executablePath,
			isScript ? [executablePath, "--version"] : ["--version"],
			{
				encoding: "utf8",
				timeout: 10_000,
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
		version = parseClaudeCodeVersion(output);
	} catch {
		version = undefined;
	}
	versionCache.set(executablePath, version);
	return version;
}

/** Test hook: clear cached executable versions. */
export function clearClaudeCodeVersionCache(): void {
	versionCache.clear();
}

/**
 * Decide how external MCP servers are delivered to Claude Code.
 *
 * Policy:
 * - No external servers: nothing to decide; forward only an explicit choice.
 * - Bundled runtime (no executable/spawn override): the SDK-pinned Claude
 *   Code qualifies, so use `initialize` (or the explicit choice).
 * - Custom executable: probe its version. >= 2.1.326 keeps `initialize`.
 *   Older or unknown versions fall back to `argv` (the pre-0.3.333
 *   behavior) with a warning, unless the operator explicitly asked for
 *   `initialize` on a known-old executable — that is rejected up front.
 * - Custom spawn override: the runtime version cannot be verified, so use
 *   `argv` unless the operator explicitly opts into `initialize`.
 */
export function resolveMcpServersDelivery(
	options: ResolveMcpDeliveryOptions,
): McpDeliveryDecision {
	const { configured, pathToClaudeCodeExecutable, hasSpawnOverride } = options;

	if (!hasExternalMcpServers(options.mcpServers)) {
		return { delivery: configured, runtime: "none" };
	}

	if (pathToClaudeCodeExecutable) {
		if (configured === "argv") {
			return { delivery: "argv", runtime: "custom-executable" };
		}
		const probe = options.probeVersion ?? probeClaudeCodeVersion;
		const executableVersion = probe(pathToClaudeCodeExecutable);
		if (
			executableVersion &&
			compareVersions(
				executableVersion,
				MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_MCP_DELIVERY,
			) >= 0
		) {
			return {
				delivery: "initialize",
				runtime: "custom-executable",
				executableVersion,
			};
		}
		if (executableVersion) {
			if (configured === "initialize") {
				throw new UnsupportedMcpDeliveryError(
					pathToClaudeCodeExecutable,
					executableVersion,
				);
			}
			return {
				delivery: "argv",
				runtime: "custom-executable",
				executableVersion,
				warning: `Claude Code at ${pathToClaudeCodeExecutable} is version ${executableVersion} (< ${MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_MCP_DELIVERY}); delivering MCP servers via --mcp-config (argv). Server env and headers are visible on the command line; upgrade the executable to keep them off it.`,
			};
		}
		if (configured === "initialize") {
			return {
				delivery: "initialize",
				runtime: "custom-executable",
				warning: `Could not determine the Claude Code version at ${pathToClaudeCodeExecutable}; honoring the explicit mcpServersDelivery "initialize" (requires >= ${MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_MCP_DELIVERY}).`,
			};
		}
		return {
			delivery: "argv",
			runtime: "custom-executable",
			warning: `Could not determine the Claude Code version at ${pathToClaudeCodeExecutable}; delivering MCP servers via --mcp-config (argv) for compatibility. Set mcpServersDelivery to "initialize" if the executable is >= ${MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_MCP_DELIVERY}.`,
		};
	}

	if (hasSpawnOverride) {
		return { delivery: configured ?? "argv", runtime: "custom-spawn" };
	}

	return { delivery: configured ?? "initialize", runtime: "bundled" };
}
