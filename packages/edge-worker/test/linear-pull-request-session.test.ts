import { describe, expect, it } from "vitest";
import {
	extractCanonicalPullRequest,
	getLinearPullRequestId,
	matchesRemote,
	normalizeGitHubRepoUrl,
	validatePullRequestMetadata,
} from "../src/linear-pull-request-session.js";
import {
	PR_ID,
	realPromptContext,
} from "./fixtures/linear-pull-request-context.js";

describe("getLinearPullRequestId", () => {
	it("returns the PR id for issue-less PullRequest sessions", () => {
		expect(
			getLinearPullRequestId({
				agentSession: {
					id: "s",
					pullRequestId: PR_ID,
					context: [{ type: "PullRequest", id: PR_ID }],
				},
			}),
		).toBe(PR_ID);
	});

	it("returns null for issue sessions and for conflicting PR ids", () => {
		expect(
			getLinearPullRequestId({
				agentSession: { issue: { id: "i" }, pullRequestId: PR_ID },
			}),
		).toBeNull();
		expect(
			getLinearPullRequestId({
				agentSession: {
					pullRequestId: PR_ID,
					context: [{ type: "PullRequest", id: "other" }],
				},
			}),
		).toBeNull();
	});
});

describe("extractCanonicalPullRequest", () => {
	it("uses the structured pull-request url, not free-text URLs", () => {
		const result = extractCanonicalPullRequest(realPromptContext, PR_ID);
		expect(result).toEqual({
			ok: true,
			pr: {
				provider: "github",
				host: "github.com",
				owner: "cyrusagents",
				repo: "cyrus-hosted",
				number: 1642,
				fullName: "cyrusagents/cyrus-hosted",
				url: "https://github.com/cyrusagents/cyrus-hosted/pull/1642",
			},
		});
	});

	it("rejects context with only free-text PR URLs", () => {
		const result = extractCanonicalPullRequest(
			"Please fix https://github.com/cyrusagents/cyrus-hosted/pull/1642",
			PR_ID,
		);
		expect(result.ok).toBe(false);
	});

	it("ignores pull-request elements for a different Linear PR id", () => {
		const result = extractCanonicalPullRequest(realPromptContext, "other-id");
		expect(result.ok).toBe(false);
	});

	it("rejects a url whose number disagrees with the number attribute", () => {
		const result = extractCanonicalPullRequest(
			`<pull-request id="${PR_ID}" number="5"><url>https://github.com/a/b/pull/6</url></pull-request>`,
			PR_ID,
		);
		expect(result.ok).toBe(false);
	});

	it("rejects missing context", () => {
		expect(extractCanonicalPullRequest(undefined).ok).toBe(false);
	});
});

describe("normalizeGitHubRepoUrl", () => {
	it("normalizes https and ssh URLs exactly", () => {
		expect(normalizeGitHubRepoUrl("https://github.com/A/B.git")).toBe("a/b");
		expect(normalizeGitHubRepoUrl("git@github.com:a/b.git")).toBe("a/b");
		expect(normalizeGitHubRepoUrl("https://github.com/a/b-other")).toBe(
			"a/b-other",
		);
		expect(normalizeGitHubRepoUrl(undefined)).toBeNull();
	});
});

describe("validatePullRequestMetadata", () => {
	const pr = {
		provider: "github" as const,
		host: "github.com",
		owner: "o",
		repo: "r",
		number: 1,
		fullName: "o/r",
		url: "https://github.com/o/r/pull/1",
	};
	const ok = {
		state: "open",
		title: "T",
		head: { sha: "a".repeat(40), ref: "feature", repo: { full_name: "o/r" } },
		base: { ref: "main", repo: { full_name: "o/r" } },
	};

	it("accepts open same-repo PRs", () => {
		expect(validatePullRequestMetadata(pr, ok)).toEqual({
			ok: true,
			headRef: "feature",
			headSha: "a".repeat(40),
			baseRef: "main",
			title: "T",
		});
	});

	it.each([
		["closed", { ...ok, state: "closed" }],
		["fork", { ...ok, head: { ref: "feature", repo: { full_name: "x/r" } } }],
		["deleted fork", { ...ok, head: { ref: "feature", repo: null } }],
		[
			"other repo",
			{ ...ok, base: { ref: "main", repo: { full_name: "o/z" } } },
		],
		[
			"same branch",
			{ ...ok, head: { ref: "main", repo: { full_name: "o/r" } } },
		],
	])("rejects %s", (_name, data) => {
		expect(validatePullRequestMetadata(pr, data).ok).toBe(false);
	});
});

it.each([
	["github", "github.com"],
	["gitlab", "gitlab.example.org"],
	["origin", "origin.cursor.com"],
] as const)("matches %s SSH URLs with optional ports only for the exact host and path", (provider, host) => {
	const pr = { provider, host, fullName: "team/project" };
	for (const port of ["", ":22", ":2222"])
		expect(matchesRemote(`ssh://git@${host}${port}/team/project.git`, pr)).toBe(
			true,
		);
	for (const url of [
		`ssh://git@${host}.invalid:22/team/project`,
		`ssh://git@${host}:2222/other/project`,
		`ssh://git@${host}:65536/team/project`,
		`https://${host}:2222/team/project`,
	])
		expect(matchesRemote(url, pr)).toBe(false);
});
