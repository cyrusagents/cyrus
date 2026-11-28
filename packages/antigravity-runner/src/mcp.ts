import { readFileSync } from "node:fs";
import type { McpServerConfig } from "cyrus-core";

/** Serializable MCP server description consumed by the Python bridge. */
export type BridgeMcpServer =
	| {
			type: "http";
			name: string;
			url: string;
			headers?: Record<string, string>;
	  }
	| {
			type: "stdio";
			name: string;
			command: string;
			args?: string[];
			env?: Record<string, string>;
	  };

export interface McpTranslationResult {
	servers: BridgeMcpServer[];
	/** Servers that could not be passed to Antigravity, with reasons. */
	skipped: Array<{ name: string; reason: string }>;
}

function loadMcpConfigFile(
	path: string,
	skipped: McpTranslationResult["skipped"],
): Record<string, McpServerConfig> {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		const servers = parsed?.mcpServers;
		if (servers && typeof servers === "object" && !Array.isArray(servers)) {
			return servers as Record<string, McpServerConfig>;
		}
	} catch (error) {
		skipped.push({
			name: path,
			reason: `could not read MCP config file: ${error instanceof Error ? error.message : String(error)}`,
		});
	}
	return {};
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const entries = Object.entries(value as Record<string, unknown>).filter(
		(entry): entry is [string, string] => typeof entry[1] === "string",
	);
	return entries.length ? Object.fromEntries(entries) : undefined;
}

/**
 * Merge `mcpConfigPath` files and the inline `mcpConfig` (inline wins) and
 * convert them to bridge descriptors. In-process SDK servers (Claude-only)
 * and SSE servers cannot cross the process boundary and are skipped.
 */
export function translateMcpServers(input: {
	mcpConfig?: Record<string, McpServerConfig>;
	mcpConfigPath?: string | string[];
}): McpTranslationResult {
	const skipped: McpTranslationResult["skipped"] = [];
	const paths = input.mcpConfigPath
		? Array.isArray(input.mcpConfigPath)
			? input.mcpConfigPath
			: [input.mcpConfigPath]
		: [];
	let merged: Record<string, McpServerConfig> = {};
	for (const path of paths) {
		merged = { ...merged, ...loadMcpConfigFile(path, skipped) };
	}
	merged = { ...merged, ...(input.mcpConfig ?? {}) };

	const servers: BridgeMcpServer[] = [];
	for (const [name, raw] of Object.entries(merged)) {
		const config = raw as Record<string, unknown>;
		const type = typeof config.type === "string" ? config.type : undefined;
		if (type === "http" && typeof config.url === "string") {
			servers.push({
				type: "http",
				name,
				url: config.url,
				headers: toStringRecord(config.headers),
			});
			continue;
		}
		if (
			(type === undefined || type === "stdio") &&
			typeof config.command === "string"
		) {
			servers.push({
				type: "stdio",
				name,
				command: config.command,
				args: Array.isArray(config.args)
					? config.args.filter((a): a is string => typeof a === "string")
					: undefined,
				env: toStringRecord(config.env),
			});
			continue;
		}
		skipped.push({
			name,
			reason:
				type === "sdk"
					? "in-process SDK MCP servers are only available to the Claude runner"
					: `unsupported MCP transport ${type ?? "(unknown)"}`,
		});
	}
	return { servers, skipped };
}
