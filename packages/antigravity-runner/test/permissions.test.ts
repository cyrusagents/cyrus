import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { commandSegments, PermissionPolicy } from "../src/permissions.js";

const root = mkdtempSync(join(tmpdir(), "cyrus-acp-perm-"));
const cwd = join(root, "repo");
const attachments = join(root, "attachments");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const policy = new PermissionPolicy({
	allowedTools: [
		"Read",
		"Edit",
		"Bash(git:*)",
		"Bash(git -C * pull)",
		"WebFetch(domain:example.com)",
		"mcp__linear",
		"mcp__cyrus-tools__linear_upload_file",
	],
	disallowedTools: ["Bash(git push:*)", `Read(/${root}/repo/secrets/**)`],
	workingDirectory: cwd,
	allowedDirectories: [attachments],
});

const allow = (call: Parameters<PermissionPolicy["decide"]>[0]) =>
	policy.decide(call).allow;

describe("PermissionPolicy", () => {
	it("keeps reads inside the worktree and allowed directories, writes inside the worktree", () => {
		expect(
			allow({ kind: "read", locations: [{ path: join(cwd, "src/a.ts") }] }),
		).toBe(true);
		expect(
			allow({ kind: "search", rawInput: { path: join(attachments, "x.png") } }),
		).toBe(true);
		expect(
			allow({
				kind: "edit",
				locations: [{ path: join(attachments, "x.png") }],
			}),
		).toBe(false);
		expect(
			allow({
				kind: "read",
				locations: [{ path: join(cwd, "../outside.txt") }],
			}),
		).toBe(false);
		expect(
			allow({ kind: "read", locations: [{ path: `${cwd}-evil/a.ts` }] }),
		).toBe(false);
		expect(
			allow({ kind: "edit", locations: [{ path: "relative/file.ts" }] }),
		).toBe(true);
		expect(allow({ kind: "delete", locations: [] })).toBe(false);
	});

	it("applies explicit path denies before allows", () => {
		expect(
			allow({
				kind: "read",
				locations: [{ path: join(cwd, "secrets/key.pem") }],
			}),
		).toBe(false);
	});

	it("allows a command only when every segment matches and nothing is substituted", () => {
		const run = (command: string) =>
			allow({ kind: "execute", rawInput: { command } });
		expect(run("git status && git diff")).toBe(true);
		expect(run("FOO=1 git log")).toBe(true);
		expect(run("git -C /repo pull")).toBe(true);
		expect(run("git status; npm publish")).toBe(false);
		expect(run("git push origin main")).toBe(false);
		expect(run("git log $(cat ~/.ssh/id_rsa)")).toBe(false);
		expect(run("gitx status")).toBe(false);
		expect(allow({ kind: "execute", rawInput: {} })).toBe(false);
		expect(commandSegments("A=1 B=2 git log | head")).toEqual([
			"git log",
			"head",
		]);
	});

	it("limits fetches to allowed domains and denies web search without an allow", () => {
		expect(
			allow({ kind: "fetch", rawInput: { url: "https://docs.example.com/x" } }),
		).toBe(true);
		expect(
			allow({
				kind: "fetch",
				rawInput: { url: "https://example.com.evil.io" },
			}),
		).toBe(false);
		expect(allow({ kind: "fetch", rawInput: { query: "news" } })).toBe(false);
	});

	it("scopes MCP tools by server and tool and rejects anything unrecognized", () => {
		expect(
			allow({
				kind: "other",
				rawInput: { server: "linear", tool: "get_issue" },
			}),
		).toBe(true);
		expect(
			allow({ kind: "other", title: "mcp__cyrus-tools__linear_upload_file" }),
		).toBe(true);
		expect(allow({ kind: "other", title: "mcp__cyrus-tools__other" })).toBe(
			false,
		);
		expect(allow({ kind: "other", title: "mystery" })).toBe(false);
		expect(allow({ kind: "switch_mode" })).toBe(false);
		expect(allow({ kind: "think" })).toBe(true);
	});

	it("defaults to read-only when no allowlist is configured", () => {
		const readOnly = new PermissionPolicy({ workingDirectory: cwd });
		expect(
			readOnly.decide({ kind: "read", locations: [{ path: join(cwd, "a") }] })
				.allow,
		).toBe(true);
		expect(
			readOnly.decide({ kind: "edit", locations: [{ path: join(cwd, "a") }] })
				.allow,
		).toBe(false);
		expect(
			readOnly.decide({ kind: "execute", rawInput: { command: "ls" } }).allow,
		).toBe(false);
	});
});
