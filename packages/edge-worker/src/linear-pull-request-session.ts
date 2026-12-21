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
	const w = webhook as {
		pullRequestId?: unknown;
		agentSession?: {
			issue?: unknown;
			issueId?: unknown;
			pullRequestId?: unknown;
			context?: unknown;
		};
	};
	if (!w?.agentSession || w.agentSession.issue || w.agentSession.issueId) {
		return null;
	}
	const candidates = new Set<string>();
	for (const id of [w.pullRequestId, w.agentSession.pullRequestId]) {
		if (typeof id === "string" && id) candidates.add(id);
	}
	const context = w.agentSession.context;
	if (Array.isArray(context)) {
		for (const entry of context) {
			const e = entry as { type?: unknown; id?: unknown };
			if (e?.type === "PullRequest" && typeof e.id === "string" && e.id) {
				candidates.add(e.id);
			}
		}
	}
	// Disagreeing PR ids are ambiguous; refuse rather than guess.
	return candidates.size === 1 ? [...candidates][0]! : null;
}

export function getPromptContext(webhook: unknown): string | undefined {
	const w = webhook as {
		promptContext?: unknown;
		agentSession?: { promptContext?: unknown };
	};
	const value = w?.promptContext ?? w?.agentSession?.promptContext;
	return typeof value === "string" && value.trim() ? value : undefined;
}

const PR_URL_RE =
	/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/;

export function parseGitHubPullRequestUrl(
	url: string,
): LinearPullRequestRef | null {
	const match = PR_URL_RE.exec(url.trim());
	if (!match) return null;
	const [, owner, repo, num] = match;
	if ([owner, repo].some((part) => part === "." || part === "..")) return null;
	const number = Number(num);
	if (!Number.isSafeInteger(number) || number <= 0) return null;
	return {
		owner: owner!,
		repo: repo!,
		number,
		fullName: `${owner}/${repo}`.toLowerCase(),
		url: `https://github.com/${owner}/${repo}/pull/${number}`,
	};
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
 * Only `<pull-request>` elements are considered. When `expectedId` is given,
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
	const blockRe = /<pull-request(?=[\s>])([^>]*)>([\s\S]*?)<\/pull-request>/g;
	const nestedRe =
		/<(checks|check|description|comments|comment|reviews|review|author|repository|body|labels|commits)\b[^>]*>[\s\S]*?<\/\1>/g;
	const found = new Map<string, LinearPullRequestRef>();
	let sawBlock = false;
	for (const m of promptContext.matchAll(blockRe)) {
		const attrs = m[1] ?? "";
		const id = /\bid\s*=\s*"([^"]*)"/.exec(attrs)?.[1];
		if (expectedId && id !== expectedId) continue;
		sawBlock = true;
		const numberAttr = /\bnumber\s*=\s*"(\d+)"/.exec(attrs)?.[1];
		const direct = (m[2] ?? "").replace(nestedRe, "");
		for (const u of direct.matchAll(/<url>\s*([^<\s]+)\s*<\/url>/g)) {
			const pr = parseGitHubPullRequestUrl(u[1]!);
			if (!pr) continue;
			if (!numberAttr || Number(numberAttr) !== pr.number) continue;
			found.set(`${pr.fullName}#${pr.number}`, pr);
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
			? "the pull request context has no matching GitHub pull request URL"
			: "the session's pull request context is missing or not in a recognized format",
	};
}

/** Normalize a configured githubUrl into lowercase `owner/repo`, or null. */
export function normalizeGitHubRepoUrl(url: string | undefined): string | null {
	if (!url) return null;
	const m =
		/^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(
			url.trim(),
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
	| { ok: false; reason: string };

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
	const headRef = data.head?.ref;
	const baseRef = data.base?.ref;
	if (!headRef || !baseRef || headRef === baseRef) {
		return {
			ok: false,
			reason: `${pr.url} has ambiguous head/base branches`,
		};
	}
	const headSha = data.head?.sha;
	if (!headSha || !/^[0-9a-f]{40}$/.test(headSha))
		return {
			ok: false,
			reason: "GitHub did not provide a valid PR head commit",
		};
	return { ok: true, headSha, headRef, baseRef, title: data.title ?? "" };
}
