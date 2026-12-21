import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import {
	type GitHubPullRequestMetadata,
	normalizeGitHubRepoUrl,
} from "./linear-pull-request-session.js";

const run = promisify(execFile);

// The issue worktree helper may create a new branch off the default branch.
// An existing PR must start at its exact remote commit, even on a fresh clone.
export async function checkoutLinearPullRequest(
	repo: { repositoryPath: string; workspaceBaseDir: string },
	pr: { fullName: string; headRef: string; headSha: string; number: number },
	existingPath?: string,
) {
	const git = async (cwd: string, ...args: string[]) =>
		(await run("git", args, { cwd, timeout: 30000 })).stdout.trim();
	const root = repo.repositoryPath;
	if (
		normalizeGitHubRepoUrl(await git(root, "remote", "get-url", "origin")) !==
			pr.fullName ||
		normalizeGitHubRepoUrl(
			await git(root, "remote", "get-url", "--push", "origin"),
		) !== pr.fullName
	)
		throw new Error("Unexpected origin");
	const branch = pr.headRef;
	await git(root, "check-ref-format", "--branch", branch);
	const ref = `refs/heads/${branch}`;
	const remote = `refs/remotes/origin/${branch}`;
	await git(root, "fetch", "--no-tags", "origin", `${ref}:${remote}`);
	if ((await git(root, "rev-parse", remote)) !== pr.headSha)
		throw new Error("PR head changed");
	let path =
		existingPath ??
		join(
			repo.workspaceBaseDir,
			`linear-pr-${pr.fullName.replace("/", "-")}-${pr.number}`,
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
			throw new Error("Branch already in use");
		path = active;
	} else if (existingPath) {
		throw new Error("Missing worktree");
	} else {
		const local = await git(
			root,
			"for-each-ref",
			"--format=%(objectname)",
			ref,
		);
		if (local && local !== pr.headSha) throw new Error("Local branch diverged");
		await git(
			root,
			"worktree",
			"add",
			...(local ? [path, branch] : ["--track", "-b", branch, path, remote]),
		);
	}
	if (
		(await git(path, "symbolic-ref", "HEAD")) !== ref ||
		(await git(path, "rev-parse", "HEAD")) !== pr.headSha ||
		(await git(path, "status", "--porcelain"))
	)
		throw new Error("Worktree changed");
	return { path, isGitWorktree: true };
}

// Self-hosted runners may only have a signed-in GitHub CLI. Let gh handle
// credentials privately and only ever query github.com.
export async function readPullRequestWithCli(
	fullName: string,
	number: number,
): Promise<GitHubPullRequestMetadata | null> {
	try {
		const { stdout } = await run(
			"gh",
			["api", "--hostname", "github.com", `repos/${fullName}/pulls/${number}`],
			{ timeout: 10000, env: { ...process.env, GH_PROMPT_DISABLED: "1" } },
		);
		return JSON.parse(stdout);
	} catch {
		return null;
	}
}
