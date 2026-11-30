import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { LINEAR_DEFAULT_ALLOWED_TOOLS } from "cyrus-core";
import { describe, expect, it } from "vitest";
import {
	AUTO_ASSESSED_TOOLS,
	AUTO_UNAVAILABLE_REASON,
	buildAntigravityToolPolicy,
	mcpEntryToTarget,
	parseCommandSpecifier,
} from "../src/toolPolicy.js";

const CWD = "/work/repo";
const PYTHON = process.env.CYRUS_TEST_PYTHON || "python3";
const BRIDGE_DIR = fileURLToPath(new URL("../python", import.meta.url));

describe("buildAntigravityToolPolicy", () => {
	it("maps the default Linear allowlist onto scoped Antigravity tools", () => {
		const policy = buildAntigravityToolPolicy({
			allowedTools: [...LINEAR_DEFAULT_ALLOWED_TOOLS],
			workingDirectory: CWD,
			additionalDirectories: ["/work/sibling"],
			allowedDirectories: ["/home/cyrus/.cyrus/attachments"],
		});

		expect(policy.enabledTools.sort()).toEqual(
			[
				"create_file",
				"edit_file",
				"read_url_content",
				"run_command",
				"search_web",
				"view_file",
			].sort(),
		);
		expect(policy.workspaces).toEqual([
			"/work/repo",
			"/work/sibling",
			"/home/cyrus/.cyrus/attachments",
		]);
		// Reads may reach attachments; writes stay in the worktrees.
		expect(policy.rules).toContainEqual({
			tool: "view_file",
			decision: "allow",
			pathPrefixes: [
				"/work/repo",
				"/work/sibling",
				"/home/cyrus/.cyrus/attachments",
			],
			name: "cyrus-allow:view_file",
		});
		expect(policy.rules).toContainEqual({
			tool: "edit_file",
			decision: "allow",
			pathPrefixes: ["/work/repo", "/work/sibling"],
			name: "cyrus-allow:edit_file",
		});
		expect(policy.rules).toContainEqual({
			tool: "run_command",
			decision: "allow",
			name: "cyrus-allow:run_command",
		});
		// MCP prefixes in the default list become server-wide allows.
		expect(policy.rules).toContainEqual({
			tool: "linear/*",
			decision: "allow",
			name: "cyrus-allow:linear/*",
		});
	});

	it("defaults to read-only access when no allowlist is given", () => {
		const policy = buildAntigravityToolPolicy({ workingDirectory: CWD });
		expect(policy.enabledTools.sort()).toEqual(
			["find_file", "list_directory", "search_directory", "view_file"].sort(),
		);
		expect(policy.rules.every((rule) => rule.decision === "allow")).toBe(true);
		expect(
			policy.rules.some((rule) =>
				["run_command", "edit_file", "create_file"].includes(rule.tool),
			),
		).toBe(false);
	});

	it("restricts run_command to Bash patterns and keeps deny rules", () => {
		const policy = buildAntigravityToolPolicy({
			allowedTools: [
				"Read",
				"Bash(git -C * pull)",
				"Bash(npm test)",
				"Bash(ls:*)",
			],
			disallowedTools: [
				"Bash(git push:*)",
				"Read(//home/cyrus/.ssh/**)",
				"WebSearch",
			],
			workingDirectory: CWD,
		});

		expect(policy.rules).toContainEqual({
			tool: "run_command",
			decision: "allow",
			commandPatterns: [
				{ kind: "glob", value: "git -C * pull" },
				{ kind: "exact", value: "npm test" },
				{ kind: "prefix_word", value: "ls" },
			],
			name: "cyrus-allow:run_command",
		});
		expect(policy.rules).toContainEqual({
			tool: "run_command",
			decision: "deny",
			commandPatterns: [{ kind: "prefix_word", value: "git push" }],
			name: "cyrus-deny:Bash(git push:*)",
		});
		expect(policy.rules).toContainEqual({
			tool: "view_file",
			decision: "deny",
			pathPrefixes: ["/home/cyrus/.ssh"],
			name: "cyrus-deny:Read(//home/cyrus/.ssh/**)",
		});
		expect(policy.enabledTools).not.toContain("search_web");
	});

	it("removes unconditionally disallowed tools from the model's view", () => {
		const policy = buildAntigravityToolPolicy({
			allowedTools: ["Read", "Edit", "Bash"],
			disallowedTools: ["Bash", "Edit"],
			workingDirectory: CWD,
		});
		expect(policy.enabledTools).toEqual(["view_file"]);
		expect(
			policy.rules.filter((r) => r.decision === "deny").map((r) => r.tool),
		).toEqual(["run_command", "edit_file", "create_file"]);
	});

	it("reports Claude tools it cannot map without granting them", () => {
		const policy = buildAntigravityToolPolicy({
			allowedTools: ["Read", "FancyNewTool", "Task", "TodoWrite"],
			workingDirectory: CWD,
		});
		expect(policy.unmapped).toEqual(["FancyNewTool"]);
	});
});

describe("buildAntigravityToolPolicy in auto approval mode", () => {
	const input = {
		allowedTools: [
			"Read",
			"Edit",
			"Bash",
			"Bash(git:*)",
			"WebFetch",
			"WebSearch",
			"mcp__linear",
		],
		disallowedTools: ["Bash(rm:*)", "Read(//home/cyrus/.ssh/**)"],
		workingDirectory: CWD,
	};

	it("leaves execution/network tools to the SDK assessor and keeps denies, containment and MCP scope", () => {
		const policy = buildAntigravityToolPolicy({
			...input,
			approvalMode: "auto",
		});
		expect(policy.approvalMode).toBe("auto");
		expect(policy.autoAssessment).toBe(true);
		// Same tools stay visible to the model.
		expect(policy.enabledTools.sort()).toEqual(
			[
				"create_file",
				"edit_file",
				"read_url_content",
				"run_command",
				"search_web",
				"view_file",
			].sort(),
		);
		// No allow rule can preempt policy.auto() for assessed tools...
		expect(
			policy.rules.filter(
				(r) => r.decision === "allow" && AUTO_ASSESSED_TOOLS.has(r.tool),
			),
		).toEqual([]);
		// ...but explicit denies stay in force,
		expect(policy.rules).toContainEqual({
			tool: "run_command",
			decision: "deny",
			commandPatterns: [{ kind: "prefix_word", value: "rm" }],
			name: "cyrus-deny:Bash(rm:*)",
		});
		expect(policy.rules).toContainEqual({
			tool: "view_file",
			decision: "deny",
			pathPrefixes: ["/home/cyrus/.ssh"],
			name: "cyrus-deny:Read(//home/cyrus/.ssh/**)",
		});
		// file tools (not assessed by auto) stay path-contained,
		expect(policy.rules).toContainEqual({
			tool: "edit_file",
			decision: "allow",
			pathPrefixes: ["/work/repo"],
			name: "cyrus-allow:edit_file",
		});
		// and MCP tools (not assessed by auto) stay scoped by the allowlist.
		expect(policy.rules).toContainEqual({
			tool: "linear/*",
			decision: "allow",
			name: "cyrus-allow:linear/*",
		});
	});

	it("fails closed for assessed tools when no safety evaluator is available", () => {
		const policy = buildAntigravityToolPolicy({
			...input,
			approvalMode: "auto",
			autoEvaluatorAvailable: false,
		});
		expect(policy.autoAssessment).toBe(false);
		for (const tool of ["run_command", "read_url_content", "search_web"]) {
			expect(policy.rules).toContainEqual({
				tool,
				decision: "deny",
				name: `cyrus-auto-unavailable:${tool}`,
				reason: AUTO_UNAVAILABLE_REASON,
			});
		}
		// Non-assessed tools keep their scoped allows.
		expect(
			policy.rules.some(
				(r) => r.decision === "allow" && r.tool === "edit_file",
			),
		).toBe(true);
	});

	it("keeps the allowlist behaviour unchanged by default", () => {
		const policy = buildAntigravityToolPolicy(input);
		expect(policy.approvalMode).toBe("allowlist");
		expect(policy).toEqual(
			buildAntigravityToolPolicy({ ...input, approvalMode: "allowlist" }),
		);
		expect(policy.rules).toContainEqual({
			tool: "run_command",
			decision: "allow",
			name: "cyrus-allow:run_command",
		});
	});
});

describe("selector parsing", () => {
	it("parses MCP allow entries", () => {
		expect(mcpEntryToTarget("mcp__linear")).toBe("linear/*");
		expect(mcpEntryToTarget("mcp__cyrus-tools__*")).toBe("cyrus-tools/*");
		expect(mcpEntryToTarget("mcp__cyrus-tools__linear_upload_file")).toBe(
			"cyrus-tools/linear_upload_file",
		);
		expect(mcpEntryToTarget("Read")).toBeNull();
	});

	it("parses Bash specifiers", () => {
		expect(parseCommandSpecifier("git:*")).toEqual({
			kind: "prefix_word",
			value: "git",
		});
		expect(parseCommandSpecifier("gh pr *")).toEqual({
			kind: "prefix_word",
			value: "gh pr",
		});
		expect(parseCommandSpecifier("git -C * pull")).toEqual({
			kind: "glob",
			value: "git -C * pull",
		});
		expect(parseCommandSpecifier("npm test")).toEqual({
			kind: "exact",
			value: "npm test",
		});
	});
});

/**
 * Exercise the bridge's predicates directly (no SDK needed): the rules above
 * are only as strong as their Python evaluation.
 */
describe("bridge policy predicates", () => {
	const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(BRIDGE_DIR)})
import cyrus_antigravity_bridge as b

class ToolCall:
  def __init__(self, args=None, canonical_path=None):
    self.args = args or {}
    self.canonical_path = canonical_path

class FakeTypes:
  ToolCall = ToolCall

cases = json.loads(sys.argv[1])
out = []
for rule, call in cases:
  pred = b.build_predicate(rule, FakeTypes)
  out.append(pred(ToolCall(call.get("args"), call.get("path"))))
b.emit({"results": out})
`;

	function evaluate(
		cases: Array<[Record<string, unknown>, Record<string, unknown>]>,
	) {
		const proc = spawnSync(
			PYTHON,
			["-I", "-c", script, JSON.stringify(cases)],
			{
				encoding: "utf8",
			},
		);
		expect(proc.status, proc.stderr).toBe(0);
		return JSON.parse(proc.stdout.trim()).results as boolean[];
	}

	it("allows a command only when every segment matches and nothing is substituted", () => {
		const allow = {
			tool: "run_command",
			decision: "allow",
			commandPatterns: [
				{ kind: "prefix_word", value: "git" },
				{ kind: "glob", value: "git -C * pull" },
				{ kind: "exact", value: "npm test" },
			],
		};
		const cmd = (command_line: string) => ({ args: { command_line } });
		expect(
			evaluate([
				[allow, cmd("git status")],
				[allow, cmd("git status && git diff")],
				[allow, cmd("FOO=1 git log")],
				[allow, cmd("npm test")],
				[allow, cmd("npm test --watch")],
				[allow, cmd("git status && rm -rf /")],
				[allow, cmd("git log $(rm -rf /)")],
				[allow, cmd("gitx status")],
				[allow, { args: { CommandLine: "git -C /repo pull" } }],
			]),
		).toEqual([true, true, true, true, false, false, false, false, true]);
	});

	it("denies a command when any segment matches a deny pattern", () => {
		const deny = {
			tool: "run_command",
			decision: "deny",
			commandPatterns: [{ kind: "prefix_word", value: "git push" }],
		};
		expect(
			evaluate([
				[deny, { args: { command_line: "git status; git push origin main" } }],
				[deny, { args: { command_line: "git status" } }],
			]),
		).toEqual([true, false]);
	});

	it("confines file tools to path prefixes and refuses traversal", () => {
		const rule = {
			tool: "view_file",
			decision: "allow",
			pathPrefixes: ["/work/repo"],
		};
		expect(
			evaluate([
				[rule, { path: "/work/repo/src/a.ts" }],
				[rule, { path: "/work/repo" }],
				[rule, { path: "/work/repo-evil/a.ts" }],
				[rule, { path: "/work/repo/../secrets.txt" }],
				[rule, { args: { file_path: "/work/repo/b.ts" } }],
				[rule, {}],
			]),
		).toEqual([true, true, false, false, true, false]);
	});

	it("adds policy.auto() and workspace containment only in auto mode, after deny_all", () => {
		const script = `
import json, sys, types
sys.path.insert(0, ${JSON.stringify(BRIDGE_DIR)})
import cyrus_antigravity_bridge as b
calls = []
class P:
  def deny_all(): calls.append("deny_all"); return "deny_all"
  def auto(name="auto", handler=None, model=None):
    calls.append({"auto": name, "handler": handler}); return "auto"
  def workspace_only(ws): calls.append({"workspace_only": ws}); return ["ws_only"]
  def allow(tool, when=None, name=""): calls.append({"allow": tool}); return "allow"
  def deny(tool, when=None, name="", reason=""): calls.append({"deny": tool}); return "deny"
class T:
  class ToolCall: pass
rules = [{"tool": "run_command", "decision": "deny", "commandPatterns": [{"kind": "prefix_word", "value": "rm"}]},
         {"tool": "edit_file", "decision": "allow", "pathPrefixes": ["/w"]}]
out = {}
for mode in ("allowlist", "auto"):
  calls.clear()
  b.build_policies(rules, T, P, approval_mode=mode, workspaces=["/w"])
  out[mode] = list(calls)
b.emit(out)
`;
		const proc = spawnSync(PYTHON, ["-I", "-c", script], { encoding: "utf8" });
		expect(proc.status, proc.stderr).toBe(0);
		const out = JSON.parse(proc.stdout.trim());
		expect(out.allowlist).toEqual([
			"deny_all",
			{ deny: "run_command" },
			{ allow: "edit_file" },
		]);
		// No ask_user handler: a flagged (or unassessable) call is denied.
		expect(out.auto).toEqual([
			"deny_all",
			{ auto: "cyrus-auto", handler: null },
			{ workspace_only: ["/w"] },
			{ deny: "run_command" },
			{ allow: "edit_file" },
		]);
	});

	it("matches URL domains and their subdomains only", () => {
		const rule = {
			tool: "read_url_content",
			decision: "allow",
			urlDomains: ["example.com"],
		};
		expect(
			evaluate([
				[rule, { args: { url: "https://docs.example.com/x" } }],
				[rule, { args: { Url: "https://example.com" } }],
				[rule, { args: { url: "https://example.com.evil.io" } }],
			]),
		).toEqual([true, true, false]);
	});
});
