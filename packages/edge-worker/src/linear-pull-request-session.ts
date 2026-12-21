/**
 * Helpers for issue-less Linear agent sessions started from a Linear
 * PullRequest surface (for example "Fix conflicts with agent").
 *
 * These webhooks carry no `agentSession.issue`. Instead they carry a
 * PullRequest context entry (`agentSession.context` / `pullRequestId`) and a
 * top-level `promptContext` describing the PR. All parsing here is strict:
 * a PR is only accepted from structured PR context, never from the first URL
 * that happens to appear in free text.
 */

export interface LinearPullRequestRef {
	provider: "github" | "gitlab" | "origin";
	host: string;
	owner: string;
	repo: string;
	number: number;
	/** Normalized `owner/repo` (lowercase) */
	fullName: string;
	url: string;
}

/** Durable binding persisted on the Cyrus session metadata */
export interface LinearPullRequestBinding extends LinearPullRequestRef {
	linearPullRequestId: string;
	repositoryId: string;
	headRef: string;
	baseRef: string;
}

/**
 * Return the Linear PullRequest id when this agent-session webhook targets a
 * pull request rather than an issue, otherwise null.
 */
export function getLinearPullRequestId(webhook: unknown): string | null {
	const ids = reviewIds(webhook);
	return ids?.size === 1 ? [...ids][0]! : null;
}

export function hasReviewContext(webhook: unknown) {
	const ids = reviewIds(webhook);
	return (
		!!ids &&
		(ids.size > 0 ||
			hasReviewMarker(webhook) ||
			/<(?:pull|merge)-request(?:-context)?[ >]/.test(
				getPromptContext(webhook) ?? "",
			))
	);
}
function hasReviewMarker(webhook: unknown) {
	const context = (webhook as { agentSession?: { context?: unknown } })
		?.agentSession?.context;
	return (
		Array.isArray(context) &&
		context.some(
			(entry) =>
				entry?.type === "PullRequest" || entry?.type === "MergeRequest",
		)
	);
}
function reviewIds(webhook: unknown) {
	const w = webhook as {
		pullRequestId?: unknown;
		mergeRequestId?: unknown;
		agentSession?: {
			issue?: unknown;
			issueId?: unknown;
			pullRequestId?: unknown;
			mergeRequestId?: unknown;
			context?: unknown;
		};
	};
	if (!w?.agentSession || w.agentSession.issue || w.agentSession.issueId) {
		return null;
	}
	const candidates = new Set<string>();
	for (const id of [
		w.pullRequestId,
		w.agentSession.pullRequestId,
		w.mergeRequestId,
		w.agentSession.mergeRequestId,
	]) {
		if (typeof id === "string" && id) candidates.add(id);
	}
	const context = w.agentSession.context;
	if (Array.isArray(context)) {
		for (const entry of context) {
			const e = entry as { type?: unknown; id?: unknown };
			if (
				(e?.type === "PullRequest" || e?.type === "MergeRequest") &&
				typeof e.id === "string" &&
				e.id
			) {
				candidates.add(e.id);
			}
		}
	}
	return candidates;
}

export function getPromptContext(webhook: unknown): string | undefined {
	const w = webhook as {
		promptContext?: unknown;
		agentSession?: { promptContext?: unknown };
	};
	const value = w?.promptContext ?? w?.agentSession?.promptContext;
	return typeof value === "string" && value.trim() ? value : undefined;
}

// Parse only provider web links. Never use a host from the prompt for a
// network request until it has matched a configured repository exactly.
export function parsePullRequestUrl(
	input: string,
): LinearPullRequestRef | null {
	const url = input.trim().replace(/\/$/, "");
	const github = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(
		url,
	);
	const origin =
		/^https:\/\/cursor\.com\/codebase\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(
			url,
		);
	const gitlab =
		/^https:\/\/([a-z0-9][a-z0-9.-]*(?::\d+)?)\/(.+)\/([^/]+)\/-\/merge_requests\/(\d+)$/.exec(
			url,
		);
	const match = github ?? origin ?? gitlab;
	if (!match) return null;
	const provider = github ? "github" : origin ? "origin" : "gitlab";
	const host = github ? "github.com" : origin ? "origin.cursor.com" : match[1]!;
	const [owner, repo, num] = match.slice(-3) as [string, string, string];
	const number = Number(num);
	if (
		!Number.isSafeInteger(number) ||
		number <= 0 ||
		![...owner.split("/"), repo].every(
			(part) => part !== "." && part !== ".." && /^[A-Za-z0-9_.-]+$/.test(part),
		)
	)
		return null;
	return {
		provider,
		host,
		owner,
		repo,
		number,
		fullName: `${owner}/${repo}`.toLowerCase(),
		url,
	};
}

// SSH ports select the transport, not the repository's web origin.
function normalizeSshRemote(remote: string): string {
	return remote
		.trim()
		.replace(
			/^ssh:\/\/git@([a-z0-9.-]+)(?::(\d{1,5}))?\//i,
			(prefix, host, port) =>
				port && (+port < 1 || +port > 65535)
					? prefix
					: `https://${host.toLowerCase()}/`,
		);
}

export function matchesRemote(
	remote: string | undefined,
	pr: Pick<LinearPullRequestRef, "provider" | "host" | "fullName">,
): boolean {
	if (!remote) return false;
	if (pr.provider === "github")
		return normalizeGitHubRepoUrl(remote) === pr.fullName;
	const path = normalizeSshRemote(remote)
		.replace(/^git@([^:]+):/, "https://$1/")
		.replace(/\/$/, "")
		.replace(/\.git$/, "")
		.toLowerCase();
	return (
		path === `https://${pr.host}/${pr.fullName}` ||
		(pr.provider === "origin" &&
			path === `https://cursor.com/codebase/${pr.fullName}`)
	);
}
export function matchesRepository(
	repo: {
		githubUrl?: string;
		gitlabUrl?: string;
		originUrl?: string;
		isActive?: boolean;
	},
	pr: LinearPullRequestRef,
) {
	return (
		repo.isActive !== false &&
		matchesRemote(
			pr.provider === "github"
				? repo.githubUrl
				: pr.provider === "gitlab"
					? repo.gitlabUrl
					: repo.originUrl,
			pr,
		)
	);
}
export type CanonicalPullRequestResult =
	| { ok: true; pr: LinearPullRequestRef }
	| { ok: false; reason: string };

/**
 * Extract the canonical PR from Linear's promptContext.
 *
 * Linear sends (inside `<pull-request-context>`):
 *   <pull-request id="<linear PR id>" number="1642">
 *     <title>…</title>
 *     <url>https://github.com/owner/repo/pull/1642</url>
 *     <repository>…</repository> … <checks>…more urls…</checks>
 *   </pull-request>
 *
 * Only `<pull-request>` or `<merge-request>` elements are considered. When `expectedId` is given,
 * elements with a different `id` are ignored. The URL must be a direct `<url>`
 * child (nested elements such as checks/description are stripped first) and
 * its number must equal the element's `number` attribute. All accepted
 * elements must agree on one PR. Free-text URLs are never used.
 */
export function extractCanonicalPullRequest(
	promptContext: string | undefined,
	expectedId?: string,
): CanonicalPullRequestResult {
	if (!promptContext) {
		return { ok: false, reason: "the session has no pull request context" };
	}
	const blockRe =
		/<(?:pull|merge)-request(?=[\s>])([^>]*)>([\s\S]*?)<\/(?:pull|merge)-request>/g;
	const nestedRe =
		/<(title|checks|check|description|comments|comment|reviews|review|author|repository|body|labels|commits)\b[^>]*>[\s\S]*?<\/\1>/g;
	const found = new Map<string, LinearPullRequestRef>();
	let sawBlock = false;
	for (const m of promptContext.matchAll(blockRe)) {
		const attrs = m[1] ?? "";
		const id = /\bid\s*=\s*"([^"]*)"/.exec(attrs)?.[1];
		if (expectedId && id !== expectedId) continue;
		sawBlock = true;
		const numberAttr = /\b(?:number|iid)\s*=\s*"(\d+)"/.exec(attrs)?.[1];
		const direct = (m[2] ?? "").replace(nestedRe, "");
		for (const u of direct.matchAll(/<url>\s*([^<\s]+)\s*<\/url>/g)) {
			const pr = parsePullRequestUrl(u[1]!);
			if (!pr) continue;
			if (!numberAttr || Number(numberAttr) !== pr.number) continue;
			found.set(`${pr.provider}:${pr.host}/${pr.fullName}#${pr.number}`, pr);
		}
	}
	if (found.size === 1) return { ok: true, pr: [...found.values()][0]! };
	if (found.size > 1) {
		return {
			ok: false,
			reason: `the pull request context references ${found.size} different pull requests`,
		};
	}
	return {
		ok: false,
		reason: sawBlock
			? "the pull request context has no matching GitHub, GitLab or Origin URL"
			: "the session's pull request context is missing or not in a recognized format",
	};
}

/** Normalize a configured githubUrl into lowercase `owner/repo`, or null. */
export function normalizeGitHubRepoUrl(url: string | undefined): string | null {
	if (!url) return null;
	const m =
		/^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(
			normalizeSshRemote(url),
		);
	return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

/** Minimal shape of GitHub's GET /repos/{o}/{r}/pulls/{n} response we rely on */
export interface GitHubPullRequestMetadata {
	state?: string;
	merged?: boolean;
	title?: string;
	head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null };
	base?: { ref?: string; repo?: { full_name?: string } | null };
}

export type PullRequestValidation =
	| {
			ok: true;
			headSha: string;
			headRef: string;
			baseRef: string;
			title: string;
	  }
	| { ok: false; invalidResponse?: boolean; reason: string };

/**
 * Validate current GitHub metadata: open, same-repository head and base
 * (no forks), and distinct, non-empty branch refs.
 */
export function validatePullRequestMetadata(
	pr: LinearPullRequestRef,
	data: GitHubPullRequestMetadata,
): PullRequestValidation {
	if (data.state !== "open" || data.merged) {
		return { ok: false, reason: `${pr.url} is not open` };
	}
	const headRepo = data.head?.repo?.full_name?.toLowerCase();
	const baseRepo = data.base?.repo?.full_name?.toLowerCase();
	if (!headRepo || !baseRepo) {
		return {
			ok: false,
			reason: `${pr.url} has a missing head or base repository (the fork may have been deleted)`,
		};
	}
	if (baseRepo !== pr.fullName) {
		return {
			ok: false,
			reason: `${pr.url} now belongs to ${baseRepo}, not ${pr.fullName}`,
		};
	}
	if (headRepo !== baseRepo) {
		return {
			ok: false,
			reason: `${pr.url} comes from a fork (${headRepo}); only same-repository pull requests are supported`,
		};
	}
	return validateBranches(
		data.head?.ref,
		data.base?.ref,
		data.head?.sha,
		data.title,
	);
}
export function validateBranches(
	headRef: unknown,
	baseRef: unknown,
	headSha: unknown,
	title: unknown,
): PullRequestValidation {
	if (
		typeof headRef !== "string" ||
		typeof baseRef !== "string" ||
		!headRef ||
		!baseRef ||
		headRef === baseRef ||
		[headRef, baseRef].some((ref) => /^[.-]|[\s\p{Cc}]/u.test(ref))
	) {
		return {
			ok: false,
			invalidResponse: true,
			reason: "The pull request has ambiguous head/base branches",
		};
	}

	if (typeof headSha !== "string" || !/^[0-9a-f]{40}$/.test(headSha))
		return {
			ok: false,
			invalidResponse: true,
			reason: "The provider did not provide a valid PR head commit",
		};
	return {
		ok: true,
		headSha,
		headRef,
		baseRef,
		title: typeof title === "string" ? title : "",
	};
}
