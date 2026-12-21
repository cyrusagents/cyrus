import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
	type GitHubPullRequestMetadata,
	type LinearPullRequestRef,
	type PullRequestValidation,
	validateBranches,
	validatePullRequestMetadata,
} from "./linear-pull-request-session.js";

const run = promisify(execFile);
export async function readLinearPullRequest(
	pr: LinearPullRequestRef,
	githubToken: () => Promise<string | undefined | null>,
): Promise<PullRequestValidation> {
	if (pr.provider !== "github") return readOtherProvider(pr);
	const headers: Record<string, string> = {
		Accept: "application/vnd.github+json",
		"X-GitHub-Api-Version": "2022-11-28",
	};
	const token = await githubToken();
	if (token) headers.Authorization = `Bearer ${token}`;
	else {
		const metadata = await readPullRequestWithCli(pr.fullName, pr.number);
		if (metadata) return validatePullRequestMetadata(pr, metadata);
	}
	try {
		const response = await fetch(
			`https://api.github.com/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`,
			{ headers, signal: AbortSignal.timeout(10000) },
		);
		if (!response.ok) {
			return {
				ok: false,
				reason: `GitHub returned HTTP ${response.status} for ${pr.url}. Check that Cyrus's GitHub access covers ${pr.fullName}`,
			};
		}
		return validatePullRequestMetadata(
			pr,
			(await response.json()) as GitHubPullRequestMetadata,
		);
	} catch {
		return {
			ok: false,
			reason: `could not reach GitHub to read ${pr.url} due to a network error`,
		};
	}
}
// Self-hosted runners may only have a signed-in GitHub CLI. Let gh handle
// credentials privately and only ever query github.com.
async function readPullRequestWithCli(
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

// The Origin API encodes pull numbers as decimal strings. Its web URL
// identifies the repository, while the Git remote uses origin.cursor.com.
async function readOtherProvider(
	pr: LinearPullRequestRef,
): Promise<PullRequestValidation> {
	const mismatch = {
		ok: false,
		reason: "The provider returned a different repository or pull request",
	} as const;
	try {
		if (pr.provider === "origin") {
			const { stdout } = await run(
				"origin",
				["api", `/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`],
				{ timeout: 10000 },
			);
			const data = JSON.parse(stdout);
			if (String(data.number) !== String(pr.number) || data.webUrl !== pr.url)
				return mismatch;
			if (data.state !== "open")
				return { ok: false, reason: "The Origin pull request is not open" };
			return validateBranches(
				data.head?.ref,
				data.base?.ref,
				data.head?.sha,
				data.title,
			);
		}
		const path = `projects/${encodeURIComponent(`${pr.owner}/${pr.repo}`)}/merge_requests/${pr.number}`;
		const data = await readGitLab(pr.host, path);
		if (data.iid !== pr.number || data.web_url !== pr.url) return mismatch;
		if (data.state !== "opened")
			return { ok: false, reason: "The GitLab merge request is not open" };
		if (
			!Number.isSafeInteger(data.source_project_id) ||
			data.source_project_id !== data.target_project_id
		)
			return {
				ok: false,
				reason: "Only same-project GitLab merge requests are supported",
			};
		return validateBranches(
			data.source_branch,
			data.target_branch,
			data.sha,
			data.title,
		);
	} catch {
		return {
			ok: false,
			reason:
				pr.provider === "origin"
					? "Could not read the Origin pull request. Install the Origin CLI and run origin auth login on the runner"
					: "Could not read the GitLab merge request. Check glab authentication for the repository host on the runner",
		};
	}
}

async function readGitLab(host: string, path: string) {
	// Do not forward the global token to a self-managed instance or redirect.
	if (host === "gitlab.com" && process.env.GITLAB_ACCESS_TOKEN) {
		const response = await fetch(`https://gitlab.com/api/v4/${path}`, {
			headers: { "PRIVATE-TOKEN": process.env.GITLAB_ACCESS_TOKEN },
			signal: AbortSignal.timeout(10000),
			redirect: "error",
		});
		if (!response.ok) throw new Error("GitLab lookup failed");
		return response.json();
	}
	const env = { ...process.env };
	if (host !== "gitlab.com") {
		for (const key of [
			"GITLAB_TOKEN",
			"GITLAB_ACCESS_TOKEN",
			"OAUTH_TOKEN",
			"CI_JOB_TOKEN",
			"GLAB_TOKEN",
		])
			delete env[key];
	}
	const { stdout } = await run("glab", ["api", "--hostname", host, path], {
		timeout: 10000,
		env,
	});
	return JSON.parse(stdout);
}
