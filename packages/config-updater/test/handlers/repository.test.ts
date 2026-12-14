import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubTokenStore } from "cyrus-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	handleRepository,
	handleRepositoryDelete,
	handleRepositoryStatus,
} from "../../src/handlers/repository.js";
import {
	buildCloneEnv,
	CLONE_STAGING_DIRNAME,
	normalizeRepoUrl,
	RepositoryCloneManager,
	repoUrlsMatch,
} from "../../src/handlers/repositoryClone.js";
import type { ApiResponse } from "../../src/types.js";

// Real git against local bare repositories. `gh` is replaced by a shim on
// PATH that records its arguments and performs a real `git clone`, optionally
// after sleeping (to exercise pending / timeout / cancellation paths).

const GIT_ID = [
	"-c",
	"user.name=Test",
	"-c",
	"user.email=test@example.invalid",
	"-c",
	"commit.gpgsign=false",
	"-c",
	"init.defaultBranch=main",
];

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", [...GIT_ID, ...args], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
	}).trim();
}

let root: string;
let cyrusHome: string;
let reposDir: string;
let shimLog: string;
let manager: RepositoryCloneManager;
const savedEnv: Record<string, string | undefined> = {};

function makeRemote(name: string, withCommit: boolean): string {
	const bare = join(root, "remotes", `${name}.git`);
	mkdirSync(bare, { recursive: true });
	git(bare, "init", "--bare", "-q");
	if (withCommit) {
		const work = join(root, "work", name);
		mkdirSync(work, { recursive: true });
		git(work, "init", "-q");
		writeFileSync(join(work, "README.md"), `# ${name}\n`);
		git(work, "add", "README.md");
		git(work, "commit", "-q", "-m", "init");
		git(work, "push", "-q", bare, "HEAD:refs/heads/main");
	}
	return `file://${bare}`;
}

function installGhShim(dir: string) {
	mkdirSync(dir, { recursive: true });
	const shim = join(dir, "gh");
	writeFileSync(
		shim,
		`#!/bin/sh
echo "$*" >> "${shimLog}"
if [ "$GH_SHIM_SLEEP" = "orphan" ]; then
 (trap '' TERM; exec sleep 12) >&2 &
 wait
fi
if [ -n "$GH_SHIM_SLEEP" ]; then sleep "$GH_SHIM_SLEEP"; fi
[ "$1" = "repo" ] && [ "$2" = "clone" ] || exit 64
exec git clone -q -- "$3" "$4"
`,
	);
	chmodSync(shim, 0o755);
}

function ghCalls(): string[] {
	return existsSync(shimLog)
		? readFileSync(shimLog, "utf8").trim().split("\n").filter(Boolean)
		: [];
}

function savePushedToken() {
	new GitHubTokenStore(cyrusHome).save([
		{
			installationId: "111",
			organization: "OrgOne",
			accountType: "Organization",
			token: "ghs_synthetic_fixture",
			expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
		},
	]);
}

function data(response: ApiResponse): any {
	expect(response.success).toBe(true);
	return response.success ? response.data : undefined;
}

async function waitForSettled(
	payload: { repository_url: string; repository_name: string },
	timeoutMs = 20_000,
): Promise<ApiResponse> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const res = await handleRepositoryStatus(payload, cyrusHome, { manager });
		if (!(res.success && res.data?.action === "pending")) return res;
		if (Date.now() > deadline) throw new Error("clone did not settle");
		await new Promise((r) => setTimeout(r, 50));
	}
}

/** Entries in the shared staging root (job dirs and quarantined residue). */
function stagingEntries(): string[] {
	const dir = join(reposDir, CLONE_STAGING_DIRNAME);
	return existsSync(dir) ? readdirSync(dir) : [];
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "cyrus-clone-")));
	cyrusHome = join(root, "home");
	reposDir = join(cyrusHome, "repos");
	mkdirSync(cyrusHome, { recursive: true });
	shimLog = join(root, "gh-calls.log");
	installGhShim(join(root, "bin"));
	for (const key of [
		"PATH",
		"CYRUS_REPOS_DIR",
		"GH_SHIM_SLEEP",
		"GIT_CONFIG_GLOBAL",
		"GIT_ALLOW_PROTOCOL",
		"GIT_PROTOCOL_FROM_USER",
	]) {
		savedEnv[key] = process.env[key];
	}
	delete process.env.CYRUS_REPOS_DIR;
	delete process.env.GH_SHIM_SLEEP;
	process.env.PATH = `${join(root, "bin")}:${process.env.PATH}`;
	manager = new RepositoryCloneManager(reposDir);
});

afterEach(() => {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

describe("clone protocol: status", () => {
	it("reports missing without creating anything", async () => {
		const url = makeRemote("alpha", true);
		const res = await handleRepositoryStatus(
			{ repository_url: url, repository_name: "alpha", clone_mode: "ensure" },
			cyrusHome,
			{ manager },
		);
		expect(data(res)).toMatchObject({
			action: "missing",
			reason: "absent",
			clone_protocol: 1,
		});
		expect(existsSync(reposDir)).toBe(false);
		expect(ghCalls()).toHaveLength(0);
	});

	it("clone_mode status on the main route is read-only too", async () => {
		const url = makeRemote("alpha", true);
		const res = await handleRepository(
			{ repository_url: url, repository_name: "alpha", clone_mode: "status" },
			cyrusHome,
			{ manager },
		);
		expect(data(res).action).toBe("missing");
		expect(existsSync(reposDir)).toBe(false);
	});
});

describe("clone protocol: ensure", () => {
	it("returns pending promptly, then publishes a complete checkout atomically", async () => {
		const url = makeRemote("alpha", true);
		process.env.GH_SHIM_SLEEP = "1";
		const payload = { repository_url: url, repository_name: "alpha" };

		const t0 = Date.now();
		const res = await handleRepository(
			{ ...payload, clone_mode: "ensure" },
			cyrusHome,
			{ manager },
		);
		expect(Date.now() - t0).toBeLessThan(900);
		expect(data(res)).toMatchObject({ action: "pending", clone_protocol: 1 });
		expect(data(res).started_at).toBeTypeOf("string");
		// The destination is not written in place while cloning.
		expect(existsSync(join(reposDir, "alpha"))).toBe(false);

		const settled = await waitForSettled(payload);
		expect(data(settled)).toMatchObject({
			action: "cloned",
			path: join(reposDir, "alpha"),
		});
		const dest = join(reposDir, "alpha");
		expect(readFileSync(join(dest, "README.md"), "utf8")).toBe("# alpha\n");
		expect(git(dest, "config", "--get", "remote.origin.url")).toBe(url);
		expect(stagingEntries()).toEqual([]);
		expect(ghCalls()).toHaveLength(1);

		// Ensure on a complete checkout does not clone again.
		const again = await handleRepository(
			{ ...payload, clone_mode: "ensure" },
			cyrusHome,
			{ manager },
		);
		expect(data(again).action).toBe("verified");
		const fresh = new RepositoryCloneManager(reposDir);
		const afterRestart = await handleRepositoryStatus(payload, cyrusHome, {
			manager: fresh,
		});
		expect(data(afterRestart).action).toBe("verified");
		expect(ghCalls()).toHaveLength(1);
	});

	it("joins concurrent ensures into a single clone", async () => {
		const url = makeRemote("alpha", true);
		process.env.GH_SHIM_SLEEP = "1";
		const payload = {
			repository_url: url,
			repository_name: "alpha",
			clone_mode: "ensure" as const,
		};
		const results = await Promise.all(
			Array.from({ length: 5 }, () =>
				handleRepository(payload, cyrusHome, { manager }),
			),
		);
		for (const r of results) expect(data(r).action).toBe("pending");
		expect(manager.activeCount).toBe(1);
		expect(data(await waitForSettled(payload)).action).toBe("cloned");
		expect(ghCalls()).toHaveLength(1);
	});

	it("rejects a concurrent ensure for the same name but a different repository", async () => {
		const url = makeRemote("alpha", true);
		const other = makeRemote("beta", true);
		process.env.GH_SHIM_SLEEP = "1";
		await handleRepository(
			{ repository_url: url, repository_name: "alpha", clone_mode: "ensure" },
			cyrusHome,
			{ manager },
		);
		const res = await handleRepository(
			{ repository_url: other, repository_name: "alpha", clone_mode: "ensure" },
			cyrusHome,
			{ manager },
		);
		expect(res).toMatchObject({
			success: false,
			error: "destination_conflict",
			httpStatus: 409,
		});
		await waitForSettled({ repository_url: url, repository_name: "alpha" });
	});

	it("clones a legitimately empty repository and validates it", async () => {
		const url = makeRemote("empty", false);
		const payload = { repository_url: url, repository_name: "empty" };
		await handleRepository({ ...payload, clone_mode: "ensure" }, cyrusHome, {
			manager,
		});
		expect(data(await waitForSettled(payload)).action).toBe("cloned");
		const fresh = new RepositoryCloneManager(reposDir);
		expect(
			data(await handleRepositoryStatus(payload, cyrusHome, { manager: fresh }))
				.action,
		).toBe("verified");
	});

	it("uses plain git clone (credential helper path) when pushed tokens exist", async () => {
		savePushedToken();
		const url = makeRemote("alpha", true);
		const payload = { repository_url: url, repository_name: "alpha" };
		await handleRepository({ ...payload, clone_mode: "ensure" }, cyrusHome, {
			manager,
		});
		expect(data(await waitForSettled(payload)).action).toBe("cloned");
		expect(ghCalls()).toHaveLength(0);
	});

	it("uses gh repo clone without pushed tokens (self-host)", async () => {
		const url = makeRemote("alpha", true);
		const payload = { repository_url: url, repository_name: "alpha" };
		await handleRepository({ ...payload, clone_mode: "ensure" }, cyrusHome, {
			manager,
		});
		await waitForSettled(payload);
		expect(ghCalls()[0]).toMatch(
			/^repo clone file:\/\/.+alpha\.git .+\/job-[^/]+\/checkout$/,
		);
	});
});

describe("clone protocol: failures", () => {
	it.each([
		['[protocol "file"]\n allow = never', "1"],
		["[protocol]\n allow = never", "1"],
		['[protocol "file"]\n allow = user', "0"],
	])("respects operator Git restrictions: %s", async (config, fromUser) => {
		savePushedToken();
		const url = makeRemote("alpha", true);
		delete process.env.GIT_ALLOW_PROTOCOL;
		process.env.GIT_PROTOCOL_FROM_USER = fromUser;
		process.env.GIT_CONFIG_GLOBAL = join(root, "gitconfig");
		writeFileSync(process.env.GIT_CONFIG_GLOBAL, config);
		const result = await handleRepository(
			{ repository_url: url, repository_name: "alpha" },
			cyrusHome,
			{ manager },
		);
		expect(result.category).toBe("clone_failed");
		expect(existsSync(join(reposDir, "alpha"))).toBe(false);
		expect(stagingEntries()).toEqual([]);
	});
	it("reports an unavailable repository explicitly and leaves nothing behind", async () => {
		savePushedToken();
		const url = `file://${join(root, "remotes", "nope.git")}`;
		const payload = { repository_url: url, repository_name: "nope" };
		const res = await handleRepository(
			{ ...payload, clone_mode: "ensure" },
			cyrusHome,
			{ manager },
		);
		expect(data(res).action).toBe("pending");
		const settled = await waitForSettled(payload);
		expect(settled).toMatchObject({
			success: false,
			error: "repository_unavailable",
			httpStatus: 422,
		});
		// The failure is sticky for status: never silently "missing".
		expect(
			(await handleRepositoryStatus(payload, cyrusHome, { manager })).success,
		).toBe(false);
		expect(existsSync(join(reposDir, "nope"))).toBe(false);
		expect(stagingEntries()).toEqual([]);
	});

	it("does not join or cancel a different destination spelling", async () => {
		const repository_url = makeRemote("alpha", true);
		process.env.GH_SHIM_SLEEP = "0.3";
		const first = { repository_url, repository_name: "Alpha" };
		const other = { repository_url, repository_name: "alpha" };
		await handleRepository({ ...first, clone_mode: "ensure" }, cyrusHome, {
			manager,
		});
		expect(
			(await handleRepository(other, cyrusHome, { manager })).category,
		).toBe("destination_conflict");
		expect(
			(await handleRepositoryStatus(other, cyrusHome, { manager })).error,
		).toBe("destination_conflict");
		expect(
			(await handleRepositoryDelete(other, cyrusHome, { manager })).success,
		).toBe(false);
		expect((await waitForSettled(first)).success).toBe(true);
		expect(ghCalls()).toHaveLength(1);
	});
	it.each([
		"30",
		"orphan",
	])("bounds a hung clone and its descendants (%s)", async (mode) => {
		const url = makeRemote("alpha", true);
		process.env.GH_SHIM_SLEEP = mode;
		const bounded = new RepositoryCloneManager(reposDir, {
			timeoutMs: 400,
			killGraceMs: 200,
		});
		manager = bounded;
		const payload = { repository_url: url, repository_name: "alpha" };
		const t0 = Date.now();
		await handleRepository({ ...payload, clone_mode: "ensure" }, cyrusHome, {
			manager,
		});
		const settled = await waitForSettled(payload);
		expect(Date.now() - t0).toBeLessThan(5000);
		expect(settled).toMatchObject({ success: false, error: "clone_timeout" });
		expect(existsSync(join(reposDir, "alpha"))).toBe(false);
		expect(stagingEntries()).toEqual([]);
	});

	it.each([
		"permission denied creating directory",
		"helper: not found",
	])("keeps local failures distinct from GitHub access: %s", async (message) => {
		const url = makeRemote("alpha", true);
		writeFileSync(
			join(root, "bin", "gh"),
			`#!/bin/sh
echo "${message}" >&2
exit 1
`,
		);
		const result = await handleRepository(
			{ repository_url: url, repository_name: "alpha" },
			cyrusHome,
			{ manager },
		);
		expect(result.category).toBe("clone_failed");
	});
	it("rejects traversal and option-like inputs", async () => {
		const url = makeRemote("alpha", true);
		for (const repository_name of ["..", "../escape", ".", "a/b"]) {
			const res = await handleRepository(
				{ repository_url: url, repository_name, clone_mode: "ensure" },
				cyrusHome,
				{ manager },
			);
			expect(res).toMatchObject({
				error: "invalid_repository_name",
				httpStatus: 400,
			});
		}
		for (const repository_url of [
			"--upload-pack=touch /tmp/x",
			"",
			"ext::sh -c x",
			"ext::invalid",
			"custom::org/repo",
			"https::https://example.invalid/org/repo",
		]) {
			const res = await handleRepository(
				{ repository_url, repository_name: "x", clone_mode: "ensure" },
				cyrusHome,
				{ manager },
			);
			expect(res).toMatchObject({ error: "invalid_repository_url" });
		}
		const badMode = await handleRepository(
			{ repository_url: url, repository_name: "x", clone_mode: "now" as any },
			cyrusHome,
			{ manager },
		);
		expect(badMode).toMatchObject({
			error: "invalid_clone_mode",
			httpStatus: 400,
		});
		expect(ghCalls()).toHaveLength(0);
	});
});

describe("destination protection and partial directories", () => {
	it("never touches a non-git directory", async () => {
		const url = makeRemote("alpha", true);
		const dest = join(reposDir, "alpha");
		mkdirSync(dest, { recursive: true });
		writeFileSync(join(dest, "notes.txt"), "user data");
		const payload = { repository_url: url, repository_name: "alpha" };
		for (const res of [
			await handleRepositoryStatus(payload, cyrusHome, { manager }),
			await handleRepository({ ...payload, clone_mode: "ensure" }, cyrusHome, {
				manager,
			}),
		]) {
			expect(res).toMatchObject({
				success: false,
				error: "destination_conflict",
				httpStatus: 409,
			});
		}
		expect(readdirSync(dest)).toEqual(["notes.txt"]);
		expect(ghCalls()).toHaveLength(0);
	});

	it("never touches a checkout of a different repository", async () => {
		const url = makeRemote("alpha", true);
		const other = makeRemote("beta", true);
		git(
			reposDir.replace(/repos$/, ""),
			"clone",
			"-q",
			other,
			join(reposDir, "alpha"),
		);
		const res = await handleRepository(
			{ repository_url: url, repository_name: "alpha", clone_mode: "ensure" },
			cyrusHome,
			{ manager },
		);
		expect(res).toMatchObject({ error: "destination_conflict" });
		expect(
			git(join(reposDir, "alpha"), "config", "--get", "remote.origin.url"),
		).toBe(other);
	});

	it("reports uncertain partial checkouts as conflicts instead of moving them", async () => {
		const url = makeRemote("alpha", true);
		const dest = join(reposDir, "alpha");
		mkdirSync(dest, { recursive: true });
		git(dest, "init", "-q");
		git(dest, "remote", "add", "origin", url);
		writeFileSync(join(dest, "work-in-progress.txt"), "maybe user work");
		const res = await handleRepository(
			{ repository_url: url, repository_name: "alpha", clone_mode: "ensure" },
			cyrusHome,
			{ manager },
		);
		expect(res).toMatchObject({ error: "destination_conflict" });
		expect(existsSync(join(dest, "work-in-progress.txt"))).toBe(true);
	});

	it("sets aside an interrupted-clone residue (only .git, no refs) and re-clones", async () => {
		const url = makeRemote("alpha", true);
		const dest = join(reposDir, "alpha");
		mkdirSync(dest, { recursive: true });
		git(dest, "init", "-q");
		git(dest, "remote", "add", "origin", url);
		const payload = { repository_url: url, repository_name: "alpha" };

		// A legacy runtime would have called this "verified".
		expect(
			data(await handleRepositoryStatus(payload, cyrusHome, { manager })),
		).toMatchObject({ action: "missing", reason: "incomplete" });

		await handleRepository({ ...payload, clone_mode: "ensure" }, cyrusHome, {
			manager,
		});
		expect(data(await waitForSettled(payload)).action).toBe("cloned");
		expect(readFileSync(join(dest, "README.md"), "utf8")).toBe("# alpha\n");
		const kept = stagingEntries();
		expect(kept).toHaveLength(1);
		expect(kept[0]).toMatch(/^quarantine-/);
	});

	it("replaces an empty destination directory", async () => {
		const url = makeRemote("alpha", true);
		mkdirSync(join(reposDir, "alpha"), { recursive: true });
		const payload = { repository_url: url, repository_name: "alpha" };
		await handleRepository({ ...payload, clone_mode: "ensure" }, cyrusHome, {
			manager,
		});
		expect(data(await waitForSettled(payload)).action).toBe("cloned");
	});

	it("leaves another process's staging leftovers untouched and never reuses them", async () => {
		const url = makeRemote("alpha", true);
		const leftover = join(reposDir, CLONE_STAGING_DIRNAME, "job-dead01");
		mkdirSync(join(leftover, "checkout", ".git"), { recursive: true });
		writeFileSync(join(leftover, "checkout", "keep.txt"), "x");
		const payload = { repository_url: url, repository_name: "alpha" };
		// A restart forgets in-memory state: status reports missing, not pending.
		expect(
			data(await handleRepositoryStatus(payload, cyrusHome, { manager }))
				.action,
		).toBe("missing");
		await handleRepository({ ...payload, clone_mode: "ensure" }, cyrusHome, {
			manager,
		});
		expect(data(await waitForSettled(payload)).action).toBe("cloned");
		expect(stagingEntries()).toEqual(["job-dead01"]);
		expect(existsSync(join(leftover, "checkout", "keep.txt"))).toBe(true);
	});
});

describe("cancellation and deletion races", () => {
	it("delete during a running clone stops it and nothing is published", async () => {
		const url = makeRemote("alpha", true);
		process.env.GH_SHIM_SLEEP = "30";
		const payload = { repository_url: url, repository_name: "alpha" };
		await handleRepository({ ...payload, clone_mode: "ensure" }, cyrusHome, {
			manager,
		});
		await new Promise((r) => setTimeout(r, 200));

		const t0 = Date.now();
		const del = await handleRepositoryDelete(
			{ repository_name: "alpha", linear_team_key: "" },
			cyrusHome,
			{ manager },
		);
		expect(Date.now() - t0).toBeLessThan(5000);
		expect(data(del)).toMatchObject({ cancelled_clone: true });
		expect(manager.activeCount).toBe(0);
		expect(existsSync(join(reposDir, "alpha"))).toBe(false);
		expect(stagingEntries()).toEqual([]);
		expect(
			data(await handleRepositoryStatus(payload, cyrusHome, { manager }))
				.action,
		).toBe("missing");
	});

	it("delete after git finished but before publication still wins", async () => {
		const url = makeRemote("alpha", true);
		let release!: () => void;
		let reached!: () => void;
		const atPublish = new Promise<void>((r) => {
			reached = r;
		});
		manager = new RepositoryCloneManager(reposDir, {
			beforePublish: () => {
				reached();
				return new Promise<void>((r) => {
					release = r;
				});
			},
		});
		const payload = { repository_url: url, repository_name: "alpha" };
		await handleRepository({ ...payload, clone_mode: "ensure" }, cyrusHome, {
			manager,
		});
		await atPublish;
		const del = handleRepositoryDelete(
			{ repository_name: "alpha", linear_team_key: "" },
			cyrusHome,
			{ manager },
		);
		await new Promise((r) => setTimeout(r, 50));
		release();
		await del;
		expect(existsSync(join(reposDir, "alpha"))).toBe(false);
		expect(stagingEntries()).toEqual([]);
	});

	it("delete rejects traversal names", async () => {
		const res = await handleRepositoryDelete(
			{ repository_name: "..", linear_team_key: "" },
			cyrusHome,
			{ manager },
		);
		expect(res.success).toBe(false);
		expect(existsSync(cyrusHome)).toBe(true);
	});
});

describe("legacy (no clone_mode) stays synchronous", () => {
	it("clones and returns cloned in one call, then verified", async () => {
		const url = makeRemote("alpha", true);
		const payload = { repository_url: url, repository_name: "alpha" };
		const res = await handleRepository(payload, cyrusHome, { manager });
		expect(data(res)).toMatchObject({
			action: "cloned",
			path: join(reposDir, "alpha"),
		});
		expect(data(res).clone_protocol).toBeUndefined();
		expect(existsSync(join(reposDir, "alpha", "README.md"))).toBe(true);
		const again = await handleRepository(payload, cyrusHome, { manager });
		expect(data(again).action).toBe("verified");
	});

	it("joins an in-flight async clone instead of starting another", async () => {
		const url = makeRemote("alpha", true);
		process.env.GH_SHIM_SLEEP = "1";
		const payload = { repository_url: url, repository_name: "alpha" };
		await handleRepository({ ...payload, clone_mode: "ensure" }, cyrusHome, {
			manager,
		});
		const res = await handleRepository(payload, cyrusHome, { manager });
		expect(data(res).action).toBe("cloned");
		expect(ghCalls()).toHaveLength(1);
	});

	it("keeps the legacy error shape on failure", async () => {
		savePushedToken();
		const res = await handleRepository(
			{
				repository_url: `file://${join(root, "missing.git")}`,
				repository_name: "missing",
			},
			cyrusHome,
			{ manager },
		);
		expect(res).toMatchObject({
			success: false,
			error: "Failed to clone repository",
			category: "repository_unavailable",
		});
		expect((res as any).httpStatus).toBeUndefined();
	});

	it("derives the name from the URL when repository_name is omitted", async () => {
		const url = makeRemote("alpha", true);
		const res = await handleRepository(
			{ repository_url: url } as any,
			cyrusHome,
			{ manager },
		);
		expect(data(res)).toMatchObject({ action: "cloned", name: "alpha" });
	});
});

describe("url helpers", () => {
	it("matches equivalent https/ssh/credentialed forms of one repository", () => {
		const a = normalizeRepoUrl("https://github.com/Org/Repo.git");
		for (const b of [
			"https://github.com/org/repo",
			"https://x-access-token:ghs_x@github.com/org/repo.git",
			"git@github.com:org/repo.git",
			"ssh://git@github.com/org/repo",
		]) {
			expect(repoUrlsMatch(a, normalizeRepoUrl(b))).toBe(true);
		}
		expect(
			repoUrlsMatch(a, normalizeRepoUrl("https://github.com/org/other.git")),
		).toBe(false);
		expect(
			repoUrlsMatch(a, normalizeRepoUrl("https://gitlab.com/org/repo.git")),
		).toBe(false);
	});

	it("keeps different services, paths and unverified aliases distinct", () => {
		const matches = (a: string, b: string) =>
			repoUrlsMatch(normalizeRepoUrl(a), normalizeRepoUrl(b));
		expect(
			matches(
				"https://git.example.com:8443/org/repo.git",
				"https://git.example.com:9443/org/repo.git",
			),
		).toBe(false);
		expect(
			matches("https://git:8443/org/repo", "https://git:9443/org/repo"),
		).toBe(false);
		expect(
			matches(
				"https://git.example.com/org/Repo",
				"https://git.example.com/org/repo",
			),
		).toBe(false);
		expect(
			matches("https://github.com/org/repo", "git@github-work:org/repo.git"),
		).toBe(false);
		expect(
			matches("https://github.com:443/org/repo", "git@github.com:org/repo.git"),
		).toBe(true);
		expect(matches("file:///tmp/foo", "file:///tmp/foo.git")).toBe(false);
	});
	it("preserves SSH home-relative and absolute paths", () => {
		const a = normalizeRepoUrl("git@host:org/repo.git");
		expect(repoUrlsMatch(a, normalizeRepoUrl("git@host:/org/repo.git"))).toBe(
			false,
		);
		expect(repoUrlsMatch(a, normalizeRepoUrl("alice@host:org/repo.git"))).toBe(
			false,
		);
		expect(repoUrlsMatch(a, normalizeRepoUrl("git@host:org/repo.git"))).toBe(
			true,
		);
	});
	it("permits supported transports and SCP-style SSH", () => {
		for (const url of [
			"https://example.invalid/org/repo",
			"http://example.invalid/org/repo",
			"git://example.invalid/org/repo",
			"ssh://git@example.invalid/org/repo",
			"file:///tmp/repo",
			"git@example.invalid:org/repo",
			"host:org/repo",
		])
			expect(normalizeRepoUrl(url)).not.toBeNull();
	});
	it("restricts child Git transports without widening an inherited allowlist", () => {
		expect(buildCloneEnv({}).GIT_ALLOW_PROTOCOL).toBe(
			"https:http:ssh:git:file",
		);
		expect(
			buildCloneEnv({ GIT_ALLOW_PROTOCOL: "ssh:ext" }).GIT_ALLOW_PROTOCOL,
		).toBe("ssh");
		expect(buildCloneEnv({ GIT_ALLOW_PROTOCOL: "" }).GIT_ALLOW_PROTOCOL).toBe(
			"",
		);
	});
	it("appends stall limits without dropping scoped credential helper entries", () => {
		const env = buildCloneEnv({
			GIT_CONFIG_COUNT: "2",
			GIT_CONFIG_KEY_0: "credential.https://github.com.helper",
			GIT_CONFIG_VALUE_0: "",
			GIT_CONFIG_KEY_1: "credential.https://github.com.helper",
			GIT_CONFIG_VALUE_1: "!cyrus __git-credential",
		});
		expect(env.GIT_CONFIG_COUNT).toBe("4");
		expect(env.GIT_CONFIG_VALUE_1).toBe("!cyrus __git-credential");
		expect(env.GIT_CONFIG_KEY_2).toBe("http.lowSpeedLimit");
		expect(env.GIT_TERMINAL_PROMPT).toBe("0");
	});
});

describe("names, encodings and symlinks", () => {
	it("accepts dot-names such as .github", async () => {
		const url = makeRemote(".github", true);
		const payload = { repository_url: url, repository_name: ".github" };
		await handleRepository({ ...payload, clone_mode: "ensure" }, cyrusHome, {
			manager,
		});
		expect(data(await waitForSettled(payload)).action).toBe("cloned");
		const derived = await handleRepositoryStatus(
			{ repository_url: url } as any,
			cyrusHome,
			{ manager },
		);
		expect(data(derived)).toMatchObject({ name: ".github", action: "cloned" });
	});

	it("rejects reserved names, including the staging directory", async () => {
		const url = makeRemote("alpha", true);
		for (const repository_name of [".git", CLONE_STAGING_DIRNAME, "a\nb"]) {
			const res = await handleRepository(
				{ repository_url: url, repository_name, clone_mode: "ensure" },
				cyrusHome,
				{ manager },
			);
			expect(res).toMatchObject({
				error: "invalid_repository_name",
				category: "invalid_repository_name",
			});
		}
	});

	it("fails safely on invalid percent-encoding", async () => {
		for (const mode of ["ensure", "status"] as const) {
			const res = await handleRepository(
				{
					repository_url: "https://github.com/org/%E0%A4%A.git",
					repository_name: "x",
					clone_mode: mode,
				},
				cyrusHome,
				{ manager },
			);
			expect(res).toMatchObject({
				error: "invalid_repository_url",
				httpStatus: 400,
			});
		}
	});

	it("never follows a symlinked destination (status, ensure, delete)", async () => {
		const url = makeRemote("alpha", true);
		const elsewhere = join(root, "elsewhere");
		git(root, "clone", "-q", url, elsewhere);
		mkdirSync(reposDir, { recursive: true });
		symlinkSync(elsewhere, join(reposDir, "alpha"));
		const payload = { repository_url: url, repository_name: "alpha" };
		expect(
			await handleRepositoryStatus(payload, cyrusHome, { manager }),
		).toMatchObject({ error: "destination_conflict" });
		expect(
			await handleRepository({ ...payload, clone_mode: "ensure" }, cyrusHome, {
				manager,
			}),
		).toMatchObject({ error: "destination_conflict" });
		expect(
			await handleRepositoryDelete(
				{ repository_name: "alpha", linear_team_key: "" },
				cyrusHome,
				{ manager },
			),
		).toMatchObject({ success: false, category: "destination_conflict" });
		expect(existsSync(join(elsewhere, "README.md"))).toBe(true);
		expect(ghCalls()).toHaveLength(0);
	});

	it("refuses a symlinked staging root without writing through it", async () => {
		const url = makeRemote("alpha", true);
		const target = join(root, "redirect-target");
		mkdirSync(target);
		mkdirSync(reposDir, { recursive: true });
		symlinkSync(target, join(reposDir, CLONE_STAGING_DIRNAME));
		const payload = { repository_url: url, repository_name: "alpha" };
		await handleRepository({ ...payload, clone_mode: "ensure" }, cyrusHome, {
			manager,
		});
		const settled = await waitForSettled(payload);
		expect(settled.success).toBe(false);
		expect(readdirSync(target)).toEqual([]);
		expect(existsSync(join(reposDir, "alpha"))).toBe(false);
	});

	it("delete skips a symlinked worktree directory", async () => {
		const outside = join(root, "outside");
		mkdirSync(join(outside, "alpha"), { recursive: true });
		writeFileSync(join(outside, "alpha", "keep.txt"), "x");
		mkdirSync(join(cyrusHome, "workspaces"), { recursive: true });
		symlinkSync(outside, join(cyrusHome, "workspaces", "TEAM"));
		mkdirSync(join(reposDir, "alpha"), { recursive: true });
		const res = await handleRepositoryDelete(
			{ repository_name: "alpha", linear_team_key: "TEAM" },
			cyrusHome,
			{ manager },
		);
		expect(data(res)).toMatchObject({
			action: "deleted",
			worktrees_deleted: [],
		});
		expect(existsSync(join(outside, "alpha", "keep.txt"))).toBe(true);
	});

	it("delete never removes quarantined residue", async () => {
		const quarantine = join(reposDir, CLONE_STAGING_DIRNAME, "quarantine-abc");
		mkdirSync(join(quarantine, ".git"), { recursive: true });
		mkdirSync(join(reposDir, "alpha"), { recursive: true });
		await handleRepositoryDelete(
			{ repository_name: "alpha", linear_team_key: "" },
			cyrusHome,
			{ manager },
		);
		expect(existsSync(join(quarantine, ".git"))).toBe(true);
	});
});

describe("delete racing an ensure that is still inspecting", () => {
	it("the ensure is cancelled and no clone starts", async () => {
		const url = makeRemote("alpha", true);
		let release!: () => void;
		let reached!: () => void;
		const inspected = new Promise<void>((r) => {
			reached = r;
		});
		manager = new RepositoryCloneManager(reposDir, {
			afterEnsureInspect: () => {
				reached();
				return new Promise<void>((r) => {
					release = r;
				});
			},
		});
		const payload = { repository_url: url, repository_name: "alpha" };
		const ensure = handleRepository(
			{ ...payload, clone_mode: "ensure" },
			cyrusHome,
			{ manager },
		);
		await inspected;
		const del = await handleRepositoryDelete(
			{ repository_name: "alpha", linear_team_key: "" },
			cyrusHome,
			{ manager },
		);
		expect(data(del).cancelled_clone).toBe(false);
		release();
		expect(await ensure).toMatchObject({
			success: false,
			error: "clone_cancelled",
			httpStatus: 409,
		});
		expect(manager.activeCount).toBe(0);
		expect(existsSync(join(reposDir, "alpha"))).toBe(false);
		expect(ghCalls()).toHaveLength(0);
	});
});

describe("checkout completeness", () => {
	async function cloneAlpha() {
		const url = makeRemote("alpha", true);
		const payload = { repository_url: url, repository_name: "alpha" };
		await handleRepository(payload, cyrusHome, { manager });
		return { url, payload, dest: join(reposDir, "alpha") };
	}

	async function statusOf(payload: object) {
		// Fresh manager: judge only what is on disk.
		return handleRepositoryStatus(payload as any, cyrusHome, {
			manager: new RepositoryCloneManager(reposDir),
		});
	}

	it("an edited, valid checkout stays verified", async () => {
		const { payload, dest } = await cloneAlpha();
		writeFileSync(join(dest, "README.md"), "edited\n");
		writeFileSync(join(dest, "untracked.txt"), "x");
		git(dest, "checkout", "-q", "-b", "feature");
		git(dest, "commit", "-q", "-am", "edit");
		expect(data(await statusOf(payload)).action).toBe("verified");
	});

	it("a missing index is not complete, even with the marker", async () => {
		const { payload, dest } = await cloneAlpha();
		rmSync(join(dest, ".git", "index"));
		expect(await statusOf(payload)).toMatchObject({
			error: "destination_conflict",
		});
	});

	it("a corrupt index is not complete", async () => {
		const { payload, dest } = await cloneAlpha();
		writeFileSync(join(dest, ".git", "index"), "DIRCgarbage");
		expect(await statusOf(payload)).toMatchObject({
			error: "destination_conflict",
		});
	});

	it("a missing HEAD is not complete", async () => {
		const { payload, dest } = await cloneAlpha();
		rmSync(join(dest, ".git", "HEAD"));
		expect(await statusOf(payload)).toMatchObject({
			error: "destination_conflict",
		});
	});

	it("a dangling default branch with refs is not complete, even with the marker", async () => {
		const { payload, dest } = await cloneAlpha();
		git(dest, "symbolic-ref", "HEAD", "refs/heads/nope");
		expect(git(dest, "config", "--get", "cyrus.clonecomplete")).toBe("true");
		expect(await statusOf(payload)).toMatchObject({
			error: "destination_conflict",
		});
	});

	it("a remote whose HEAD names a missing branch fails verification", async () => {
		savePushedToken();
		const url = makeRemote("alpha", true);
		git(url.replace("file://", ""), "symbolic-ref", "HEAD", "refs/heads/nope");
		const res = await handleRepository(
			{ repository_url: url, repository_name: "alpha" },
			cyrusHome,
			{ manager },
		);
		expect(res).toMatchObject({ category: "clone_verification_failed" });
		expect(existsSync(join(reposDir, "alpha"))).toBe(false);
		expect(stagingEntries()).toEqual([]);
	});
});

describe("logs and read-only status", () => {
	it("logs carry categories only: no names, URLs, paths or git output", async () => {
		savePushedToken();
		const lines: string[] = [];
		const capture = (...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		};
		const spies = (["log", "warn", "error"] as const).map((m) =>
			vi.spyOn(console, m).mockImplementation(capture),
		);
		try {
			const url = makeRemote("secretrepo", true);
			await handleRepository(
				{ repository_url: url, repository_name: "secretrepo" },
				cyrusHome,
				{ manager },
			);
			await handleRepository(
				{
					repository_url: `file://${join(root, "missing-secret.git")}`,
					repository_name: "secretmissing",
				},
				cyrusHome,
				{ manager },
			);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		expect(lines.length).toBeGreaterThanOrEqual(2);
		for (const line of lines) {
			expect(line).toMatch(/^\[RepositoryClone\] job [0-9a-f]{8}: [a-z_]+$/);
		}
	});

	it("status never changes the filesystem", async () => {
		const url = makeRemote("alpha", true);
		const dest = join(reposDir, "alpha");
		mkdirSync(dest, { recursive: true });
		git(dest, "init", "-q");
		git(dest, "remote", "add", "origin", url);
		const snapshot = () =>
			execFileSync("find", [cyrusHome, "-print"], { encoding: "utf8" });
		const before = snapshot();
		const payload = { repository_url: url, repository_name: "alpha" };
		expect(
			data(await handleRepositoryStatus(payload, cyrusHome, { manager })),
		).toMatchObject({ action: "missing", reason: "incomplete" });
		expect(snapshot()).toBe(before);
	});
});
