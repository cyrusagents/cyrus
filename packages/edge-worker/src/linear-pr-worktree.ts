import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import { CheckoutFailure } from "./linear-pr-failure.js";
import {
	type LinearPullRequestRef,
	matchesRemote,
} from "./linear-pull-request-session.js";

const run = promisify(execFile);

// Setup may generate unignored files. Remember only a fingerprint of the
// resulting changes, never the file contents. Any later edits still block reuse.
async function setupFingerprint(cwd: string) {
	const child = spawn(
		"git",
		["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"],
		{ cwd, timeout: 30000, stdio: ["ignore", "pipe", "ignore"] },
	);
	const exit = once(child, "close").then(
		([code]) => code,
		() => -1,
	);
	const hash = createHash("sha256");
	let partial = "";
	let dirty = false;
	try {
		for await (const chunk of child.stdout.setEncoding("utf8")) {
			const records = (partial + chunk).split("\0");
			partial = records.pop() ?? "";
			for (const record of records) {
				dirty = true;
				hash.update(record).update("\0");
				const stat = await lstat(join(cwd, record.slice(3)), {
					bigint: true,
				}).catch((error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") return null;
					throw error;
				});
				hash.update(
					stat ? `:${stat.ino}:${stat.ctimeNs}:${stat.size}` : ":missing",
				);
			}
		}
		const code = await exit;
		if (child.killed) throw new CheckoutFailure("Git status timed out");
		if (code !== 0 || partial) throw new CheckoutFailure("Git status failed");
		return dirty ? hash.digest("hex") : "clean";
	} finally {
		if (child.exitCode === null) child.kill();
	}
}

// The issue worktree helper may create a new branch off the default branch.
// An existing PR must start at its exact remote commit, even on a fresh clone.
export async function checkoutLinearPullRequest(
	repo: { repositoryPath: string; workspaceBaseDir: string },
	pr: Pick<LinearPullRequestRef, "provider" | "host" | "fullName"> & {
		headRef: string;
		headSha: string;
		number: number;
	},
	existingPath?: string,
) {
	const git = async (cwd: string, ...args: string[]) =>
		(await run("git", args, { cwd, timeout: 30000 })).stdout.trim();
	const root = repo.repositoryPath;
	const pushUrls = await git(
		root,
		"remote",
		"get-url",
		"--push",
		"--all",
		"origin",
	);
	if (
		!matchesRemote(await git(root, "remote", "get-url", "origin"), pr) ||
		!matchesRemote(pushUrls, pr)
	)
		throw new CheckoutFailure("Unexpected origin");
	const branch = pr.headRef;
	await git(root, "check-ref-format", "--branch", branch);
	const ref = `refs/heads/${branch}`;
	const remote = `refs/remotes/origin/${branch}`;
	await git(root, "fetch", "--no-tags", "origin", `${ref}:${remote}`);
	if ((await git(root, "rev-parse", remote)) !== pr.headSha)
		throw new CheckoutFailure("PR head changed");
	const requireAncestor = async (local: string) => {
		if (local === pr.headSha) return;
		try {
			await git(root, "merge-base", "--is-ancestor", local, pr.headSha);
		} catch (error) {
			if ((error as { code?: number }).code === 1)
				throw new CheckoutFailure("Local branch diverged");
			throw error;
		}
	};
	let path =
		existingPath ??
		join(
			repo.workspaceBaseDir,
			`linear-pr-${pr.provider}-${pr.fullName.replaceAll("/", "-")}-${pr.number}`,
		);
	const listed = (
		await git(root, "worktree", "list", "--porcelain", "-z")
	).split("\0\0");
	const active = listed
		.find((entry) => entry.split("\0").includes(`branch ${ref}`))
		?.split("\0")[0]
		?.slice("worktree ".length);
	if (active) {
		const actual = await realpath(active);
		if (
			!actual.startsWith((await realpath(repo.workspaceBaseDir)) + sep) ||
			actual === (await realpath(root)) ||
			(existingPath && actual !== (await realpath(existingPath)))
		)
			throw new CheckoutFailure("Branch already in use");
		path = active;
	} else if (existingPath) {
		throw new CheckoutFailure("Missing worktree");
	} else {
		const local = await git(
			root,
			"for-each-ref",
			"--format=%(objectname)",
			ref,
		);
		if (local) await requireAncestor(local);
		await git(
			root,
			"worktree",
			"add",
			...(local ? [path, branch] : ["--track", "-b", branch, path, remote]),
		);
	}
	// Git removes this private metadata directory with the linked worktree.
	// Leave unrelated existing worktrees alone. A pending marker survives Stop
	// and process restarts until both setup stages have returned.
	const marker = join(
		await git(path, "rev-parse", "--absolute-git-dir"),
		"cyrus-linear-pr-setup",
	);
	if (!active) await writeFile(marker, "pending", { flag: "wx" });
	const baseline = await readFile(marker, "utf8").catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		},
	);
	const pending = baseline === "pending" || baseline?.startsWith("pending:");
	const expected = baseline?.replace(/^pending:/, "");
	const checkWorkspace = async () => {
		if ((await git(path, "symbolic-ref", "HEAD")) !== ref)
			throw new CheckoutFailure("Worktree changed");
		const current = await setupFingerprint(path);
		if (current !== "clean" && current !== expected)
			throw new CheckoutFailure("Worktree changed");
		return current;
	};
	const initialState = await checkWorkspace();
	const head = await git(path, "rev-parse", "HEAD");
	if (head !== pr.headSha) {
		// A setup snapshot only describes the revision where it was taken.
		if (initialState !== "clean")
			throw new CheckoutFailure("Setup output blocks update");
		await requireAncestor(head);
		await git(
			path,
			"merge",
			"--ff-only",
			"--no-edit",
			"--no-overwrite-ignore",
			pr.headSha,
		);
		if ((await checkWorkspace()) !== "clean")
			throw new CheckoutFailure("Worktree changed");
		if ((await git(path, "rev-parse", "HEAD")) !== pr.headSha)
			throw new CheckoutFailure("Worktree changed");
	}
	const finishSetup = pending
		? async (completed = true) => {
				const snapshot = await setupFingerprint(path);
				await writeFile(
					`${marker}.tmp`,
					completed ? snapshot : `pending:${snapshot}`,
				);
				await rename(`${marker}.tmp`, marker);
			}
		: undefined;
	return { path, isGitWorktree: true, finishSetup };
}
