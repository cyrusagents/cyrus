import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
	query: vi.fn(),
}));

// Keep the real filesystem (fake executables must run) but stub session log
// streams so nothing writes into the temp dir after it is removed.
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		createWriteStream: vi.fn(() => ({
			write: vi.fn(),
			end: vi.fn(),
			on: vi.fn(),
		})),
	};
});

import { query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeRunner } from "../src/ClaudeRunner";
import {
	clearClaudeCodeVersionCache,
	compareVersions,
	hasExternalMcpServers,
	MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_MCP_DELIVERY,
	parseClaudeCodeVersion,
	probeClaudeCodeVersion,
	resolveMcpServersDelivery,
	UnsupportedMcpDeliveryError,
} from "../src/mcp-delivery";

const workDir = mkdtempSync(join(tmpdir(), "cyrus-mcp-delivery-"));

/** Write a fake `claude` executable that reports the given version. */
function fakeClaude(name: string, versionOutput: string, exitCode = 0): string {
	const path = join(workDir, name);
	writeFileSync(
		path,
		`#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${versionOutput}"; exit ${exitCode}; fi\nexit 1\n`,
	);
	chmodSync(path, 0o755);
	return path;
}

const stdioServers = {
	linear: {
		type: "http",
		url: "https://mcp.linear.app/mcp",
		headers: { Authorization: "Bearer secret" },
	},
};

afterAll(() => {
	rmSync(workDir, { force: true, recursive: true });
});

describe("resolveMcpServersDelivery policy", () => {
	beforeEach(() => clearClaudeCodeVersionCache());

	it("does not choose a delivery when only in-process servers are configured", () => {
		expect(
			resolveMcpServersDelivery({
				mcpServers: { tools: { type: "sdk", name: "tools" } },
				pathToClaudeCodeExecutable: "/does/not/matter",
				hasSpawnOverride: false,
				probeVersion: () => {
					throw new Error("must not probe");
				},
			}),
		).toEqual({ delivery: undefined, runtime: "none" });
		expect(hasExternalMcpServers({})).toBe(false);
		expect(hasExternalMcpServers({ a: { command: "node" } })).toBe(true);
	});

	it("uses initialize for the bundled runtime", () => {
		expect(
			resolveMcpServersDelivery({
				mcpServers: stdioServers,
				hasSpawnOverride: false,
			}),
		).toEqual({ delivery: "initialize", runtime: "bundled" });
	});

	it("uses argv for a spawn override unless initialize is explicitly configured", () => {
		expect(
			resolveMcpServersDelivery({
				mcpServers: stdioServers,
				hasSpawnOverride: true,
			}).delivery,
		).toBe("argv");
		expect(
			resolveMcpServersDelivery({
				configured: "initialize",
				mcpServers: stdioServers,
				hasSpawnOverride: true,
			}).delivery,
		).toBe("initialize");
	});

	it("keeps initialize at exactly the minimum supported version", () => {
		expect(
			resolveMcpServersDelivery({
				mcpServers: stdioServers,
				pathToClaudeCodeExecutable: "/claude",
				hasSpawnOverride: false,
				probeVersion: () => MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_MCP_DELIVERY,
			}),
		).toMatchObject({ delivery: "initialize", executableVersion: "2.1.326" });
	});

	it("rejects explicit initialize for a known-older executable", () => {
		expect(() =>
			resolveMcpServersDelivery({
				configured: "initialize",
				mcpServers: stdioServers,
				pathToClaudeCodeExecutable: "/old/claude",
				hasSpawnOverride: false,
				probeVersion: () => "2.1.325",
			}),
		).toThrow(UnsupportedMcpDeliveryError);
	});

	it("honors explicit argv without probing", () => {
		const probeVersion = vi.fn();
		expect(
			resolveMcpServersDelivery({
				configured: "argv",
				mcpServers: stdioServers,
				pathToClaudeCodeExecutable: "/claude",
				hasSpawnOverride: false,
				probeVersion,
			}).delivery,
		).toBe("argv");
		expect(probeVersion).not.toHaveBeenCalled();
	});

	it("parses and compares Claude Code versions", () => {
		expect(parseClaudeCodeVersion("2.1.333 (Claude Code)")).toBe("2.1.333");
		expect(parseClaudeCodeVersion("garbage")).toBeUndefined();
		expect(compareVersions("2.1.326", "2.1.326")).toBe(0);
		expect(compareVersions("2.1.325", "2.1.326")).toBeLessThan(0);
		expect(compareVersions("2.2.0", "2.1.999")).toBeGreaterThan(0);
		expect(compareVersions("10.0.0", "9.9.9")).toBeGreaterThan(0);
	});
});

describe("ClaudeRunner MCP delivery on the custom-executable path", () => {
	const mockQuery = vi.mocked(query);

	beforeEach(() => {
		vi.clearAllMocks();
		clearClaudeCodeVersionCache();
		mockQuery.mockImplementation(async function* () {
			yield {
				type: "assistant",
				message: { content: [{ type: "text", text: "Done" }] },
				parent_tool_use_id: null,
				session_id: "test-session",
			} as any;
		} as any);
	});

	function lastOptions(): Record<string, unknown> {
		const call = mockQuery.mock.calls[mockQuery.mock.calls.length - 1];
		return (call[0] as { options: Record<string, unknown> }).options;
	}

	function runner(extra: Record<string, unknown>) {
		return new ClaudeRunner({
			workingDirectory: workDir,
			cyrusHome: join(workDir, "cyrus-home"),
			mcpConfig: stdioServers as any,
			...extra,
		});
	}

	it("falls back to argv for a custom Claude Code older than 2.1.326", async () => {
		const exe = fakeClaude("claude-old", "2.1.322 (Claude Code)");
		await runner({ pathToClaudeCodeExecutable: exe }).start("hi");
		const options = lastOptions();
		expect(options.pathToClaudeCodeExecutable).toBe(exe);
		expect(options.mcpServersDelivery).toBe("argv");
		expect(options.settingsDelivery).toBe("argv");
		expect(Object.keys(options.mcpServers as object)).toEqual(["linear"]);
	});

	it("keeps initialize for a custom Claude Code at or above 2.1.326", async () => {
		const exe = fakeClaude("claude-new", "2.1.333 (Claude Code)");
		await runner({ pathToClaudeCodeExecutable: exe }).start("hi");
		expect(lastOptions().mcpServersDelivery).toBe("initialize");
		expect(lastOptions().settingsDelivery).toBe("initialize");
	});

	it("falls back to argv when the custom executable version cannot be read", async () => {
		const exe = fakeClaude("claude-broken", "oops", 3);
		expect(probeClaudeCodeVersion(exe)).toBeUndefined();
		await runner({ pathToClaudeCodeExecutable: exe }).start("hi");
		expect(lastOptions().mcpServersDelivery).toBe("argv");
		expect(lastOptions().settingsDelivery).toBe("argv");
	});

	it("fails clearly before spawning when initialize is forced on an old executable", async () => {
		const exe = fakeClaude("claude-old-forced", "2.1.300 (Claude Code)");
		await expect(
			runner({
				pathToClaudeCodeExecutable: exe,
				mcpServersDelivery: "initialize",
			}).start("hi"),
		).rejects.toThrow(/requires Claude Code >= 2\.1\.326/);
		expect(mockQuery).not.toHaveBeenCalled();
	});

	it("uses initialize for the bundled runtime", async () => {
		await runner({}).start("hi");
		const options = lastOptions();
		expect(options).not.toHaveProperty("pathToClaudeCodeExecutable");
		expect(options.mcpServersDelivery).toBe("initialize");
		expect(options.settingsDelivery).toBe("initialize");
	});
});

describe("bundled Claude Code runtime", () => {
	// The SDK's `exports` map hides package.json, so resolve it on disk.
	const sdkRoot = realpathSync(
		join(
			dirname(fileURLToPath(import.meta.url)),
			"../node_modules/@anthropic-ai/claude-agent-sdk",
		),
	);
	const sdkManifest = JSON.parse(
		readFileSync(join(sdkRoot, "package.json"), "utf8"),
	);

	it("pins a Claude Code version that supports initialize delivery", () => {
		expect(
			compareVersions(
				sdkManifest.claudeCodeVersion,
				MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_MCP_DELIVERY,
			),
		).toBeGreaterThanOrEqual(0);
	});

	const nativePackage = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
	let nativeExecutable: string | undefined;
	try {
		const sdkRequire = createRequire(join(sdkRoot, "package.json"));
		nativeExecutable = join(
			dirname(sdkRequire.resolve(`${nativePackage}/package.json`)),
			process.platform === "win32" ? "claude.exe" : "claude",
		);
	} catch {
		nativeExecutable = undefined;
	}

	it.skipIf(!nativeExecutable)(
		"installed native executable reports the pinned version",
		() => {
			expect(probeClaudeCodeVersion(nativeExecutable as string)).toBe(
				sdkManifest.claudeCodeVersion,
			);
		},
	);
});
