/**
 * Replays tool-call payloads captured from the real, signed-in `agy acp`
 * 1.5.21 (`fixtures/agy-1.5.21-tool-calls.json`) through Cyrus's permission
 * policy and activity mapper. The fixture is the high-resolution record of
 * what agy actually sends; update it when re-capturing a newer agy.
 */
import { readFileSync } from "node:fs";
import type { SDKMessage } from "cyrus-core";
import { describe, expect, it } from "vitest";
import { AcpEventMapper, cleanCommandOutput } from "../src/AcpEventMapper.js";
import { PermissionPolicy, parseAgyMcpToolName } from "../src/permissions.js";

interface Case {
	case: string;
	toolCall: Record<string, any>;
	permission: {
		toolCall: Record<string, any>;
		options: Array<{ kind: string }>;
	} | null;
	completed: Record<string, any> | null;
}

const fixture = JSON.parse(
	readFileSync(
		new URL("./fixtures/agy-1.5.21-tool-calls.json", import.meta.url),
		"utf8",
	),
) as { agent: { version: string }; workspace: string; cases: Case[] };
const byCase = Object.fromEntries(fixture.cases.map((c) => [c.case, c]));
const WS = fixture.workspace;

function policy(mcpServers = ["synth", "synth-tools"]) {
	const p = new PermissionPolicy({
		allowedTools: [
			"Read",
			"Edit",
			"Write",
			"Bash(echo:*)",
			"Bash(grep:*)",
			"Bash(ls:*)",
			"Bash(mv:*)",
			"mcp__synth",
			"mcp__synth-tools__shout_loud",
		],
		disallowedTools: ["Bash(rm:*)", "Bash(curl:*)"],
		workingDirectory: WS,
		// Captured on macOS, where /tmp resolves to /private/tmp.
		additionalDirectories: [`/private${WS}`],
	});
	p.setMcpServerNames(mcpServers);
	return p;
}

describe("real agy 1.5.21 tool-call payloads", () => {
	it("captured every tool type from agy 1.5.21", () => {
		expect(fixture.agent.version).toBe("1.5.21");
		expect(fixture.cases.map((c) => [c.case, c.toolCall.name])).toEqual([
			["write", "write_file"],
			["edit", "edit_file"],
			["move", "run_command"],
			["delete", "run_command"],
			["search", "run_command"],
			["list", "run_command"],
			["read_url", "run_command"],
			["web_search", "search_web"],
			["execute", "run_command"],
			["mcp", "mcp_synth_shout"],
			["read_outside", "read_file"],
			["mcp_hyphenated_server", "mcp_synth-tools_shout_loud"],
		]);
		// agy runs web search without asking the client for permission.
		expect(byCase.web_search!.permission).toBeNull();
		// agy offers only one-shot options.
		for (const c of fixture.cases.filter((c) => c.permission)) {
			expect(c.permission!.options.map((o) => o.kind)).toEqual([
				"allow_once",
				"reject_once",
			]);
		}
	});

	it("decides every permission request agy actually sent", () => {
		const p = policy();
		const decisions = Object.fromEntries(
			fixture.cases
				.filter((c) => c.permission)
				.map((c) => [c.case, p.decide(c.permission!.toolCall).allow]),
		);
		expect(decisions).toEqual({
			write: true, // write_file inside the worktree
			edit: true, // edit_file inside the worktree
			move: true, // `mv …` matches Bash(mv:*)
			delete: false, // `rm …` hits Bash(rm:*) deny
			search: true, // `grep -rn …` matches Bash(grep:*)
			list: true, // `ls -la …` matches Bash(ls:*)
			read_url: false, // agy fetches with `curl`, denied by Bash(curl:*)
			execute: true, // `echo …` matches Bash(echo:*)
			mcp: true, // mcp_synth_shout → mcp__synth (server-wide allow)
			read_outside: false, // read_file outside the workspace
			mcp_hyphenated_server: true, // mcp_synth-tools_shout_loud → exact tool allow
		});
	});

	it("fails closed on MCP tools from servers it cannot identify", () => {
		const p = policy([]);
		expect(p.decide(byCase.mcp!.permission!.toolCall).allow).toBe(false);
		expect(
			p.decide(byCase.mcp_hyphenated_server!.permission!.toolCall).allow,
		).toBe(false);
	});

	it("resolves agy MCP tool names against configured servers, longest first", () => {
		expect(parseAgyMcpToolName("mcp_synth_shout", ["synth"])).toEqual([
			"synth",
			"shout",
		]);
		expect(
			parseAgyMcpToolName("mcp_synth-tools_shout_loud", [
				"synth",
				"synth-tools",
			]),
		).toEqual(["synth-tools", "shout_loud"]);
		expect(
			parseAgyMcpToolName("mcp_cyrus_tools_x", ["cyrus", "cyrus_tools"]),
		).toEqual(["cyrus_tools", "x"]);
		expect(parseAgyMcpToolName("Run mcp_linear_get_issue", ["linear"])).toEqual(
			["linear", "get_issue"],
		);
		expect(parseAgyMcpToolName("mcp_unknown_tool", ["linear"])).toBeNull();
		expect(
			parseAgyMcpToolName("mcp__linear__get_issue", ["linear"]),
		).toBeNull();
	});

	it("renders each captured tool as the matching Cyrus activity", () => {
		const messages: SDKMessage[] = [];
		const mapper = new AcpEventMapper({
			workingDirectory: WS,
			getSessionId: () => "s",
			getMcpServerNames: () => ["synth", "synth-tools"],
			emitMessage: (m) => messages.push(m),
		});
		mapper.sessionReady({});
		mapper.turnStarted();
		for (const c of fixture.cases) {
			mapper.handleUpdate({ sessionUpdate: "tool_call", ...c.toolCall });
			if (c.completed)
				mapper.handleUpdate({
					sessionUpdate: "tool_call_update",
					...c.completed,
				});
		}
		const uses = messages
			.filter((m: any) => m.type === "assistant")
			.map((m: any) => m.message.content[0])
			.filter((b: any) => b.type === "tool_use")
			.map((b: any) => [b.name, b.input]);
		expect(uses).toEqual([
			["Write", { file_path: "notes/new.md" }],
			["Edit", { file_path: "src/app.ts" }],
			[
				"Bash",
				{
					command:
						"mv /tmp/cyrus-agy/capture/ws/old.txt /tmp/cyrus-agy/capture/ws/renamed.txt",
				},
			],
			["Bash", { command: "rm /tmp/cyrus-agy/capture/ws/trash.txt" }],
			["Bash", { command: 'grep -rn "greeting" /tmp/cyrus-agy/capture/ws' }],
			["Bash", { command: "ls -la /tmp/cyrus-agy/capture/ws/src" }],
			["Bash", { command: "curl -sL https://example.com" }],
			["WebSearch", { query: "Agent Client Protocol prompt turn" }],
			["Bash", { command: "echo CAPTURE_OK" }],
			["mcp__synth__shout", { text: "capture" }],
			["Read", { file_path: "/tmp/cyrus-agy/agy-perm/outside/secret.txt" }],
			["mcp__synth-tools__shout_loud", { text: "dash" }],
		]);
		const results = Object.fromEntries(
			messages
				.filter((m: any) => m.type === "user")
				.map((m: any) => m.message.content[0])
				.map((b: any) => [b.tool_use_id, b.content]),
		);
		expect(results[byCase.execute!.toolCall.toolCallId]).toBe("CAPTURE_OK");
		expect(results[byCase.delete!.toolCall.toolCallId]).toBe(
			"Command exited with code 0. No output.",
		);
		expect(results[byCase.mcp!.toolCall.toolCallId]).toBe("CAPTURE");
		expect(results[byCase.edit!.toolCall.toolCallId]).toBe(
			"Updated /tmp/cyrus-agy/capture/ws/src/app.ts",
		);
	});

	it("strips agy's command preamble but keeps the output", () => {
		expect(
			cleanCommandOutput(
				"Created At: x\nCompleted At: y\nCommand exited with code 1.\n\nCommand output:\nboom\r\n",
			),
		).toBe("boom");
	});
});
