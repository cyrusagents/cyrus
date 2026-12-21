import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readLinearPullRequest } from "../src/linear-pr-provider.js";
import {
	extractCanonicalPullRequest,
	matchesRemote,
	matchesRepository,
	parsePullRequestUrl,
} from "../src/linear-pull-request-session.js";

const origin = parsePullRequestUrl(
	"https://cursor.com/codebase/acme/rocket/pull/17",
)!;
const gitlab = parsePullRequestUrl(
	"https://gitlab.com/acme/dev/rocket/-/merge_requests/17",
)!;
const sha = "1".repeat(40);
const mr = {
	iid: 17,
	state: "opened",
	source_project_id: 8,
	target_project_id: 8,
	source_branch: "topic",
	target_branch: "main",
	sha,
	web_url: gitlab.url,
};
const pr = {
	number: "17",
	webUrl: origin.url,
	state: "open",
	head: { ref: "topic", sha },
	base: { ref: "main" },
};
const githubToken = vi.fn();
let dir: string | undefined;
afterEach(() => {
	expect(githubToken).not.toHaveBeenCalled();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = undefined;
});
function installCli(name: string, args: string, response: unknown) {
	dir = mkdtempSync(join(tmpdir(), "pr-provider-"));
	writeFileSync(
		join(dir, name),
		`#!/bin/sh
[ "$*" = "${args}" ] || exit 1
[ -z "$GITLAB_ACCESS_TOKEN" ] || exit 2
echo '${JSON.stringify(response)}'
`,
		{ mode: 0o700 },
	);
	vi.stubEnv("PATH", dir);
	vi.stubEnv("GITLAB_ACCESS_TOKEN", undefined);
}
it("checks the documented Origin API response using the runner CLI", async () => {
	installCli("origin", "api /repos/acme/rocket/pulls/17", pr);
	expect(await readLinearPullRequest(origin, githubToken)).toMatchObject({
		ok: true,
		headSha: sha,
		baseRef: "main",
		headRef: "topic",
	});
	expect(matchesRemote("git@origin.cursor.com:acme/rocket.git", origin)).toBe(
		true,
	);
	expect(matchesRemote("https://github.com/acme/rocket", origin)).toBe(false);
	expect(
		matchesRepository(
			{ originUrl: "https://origin.cursor.com/acme/rocket", isActive: false },
			origin,
		),
	).toBe(false);
});
it.each([
	{ state: "merged" },
	{ number: "18" },
	{ webUrl: "https://cursor.com/codebase/acme/other/pull/17" },
	{ head: { ref: "topic" } },
])("refuses invalid Origin metadata %o", async (change) => {
	installCli("origin", "api /repos/acme/rocket/pulls/17", { ...pr, ...change });
	expect((await readLinearPullRequest(origin, githubToken)).ok).toBe(false);
});
it("matches nested GitLab projects and verifies current project, IID and head", async () => {
	vi.stubEnv("GITLAB_ACCESS_TOKEN", "test");
	const fetch = vi.fn().mockResolvedValue(Response.json(mr));
	vi.stubGlobal("fetch", fetch);
	expect(await readLinearPullRequest(gitlab, githubToken)).toMatchObject({
		ok: true,
		headSha: sha,
	});
	expect(fetch).toHaveBeenCalledWith(
		"https://gitlab.com/api/v4/projects/acme%2Fdev%2Frocket/merge_requests/17",
		expect.objectContaining({ redirect: "error" }),
	);
	for (const patch of [
		{ state: "closed" },
		{ source_project_id: 9 },
		{ iid: 18 },
		{ web_url: origin.url },
		{ sha: null },
	]) {
		fetch.mockResolvedValue(Response.json({ ...mr, ...patch }));
		expect((await readLinearPullRequest(gitlab, githubToken)).ok).toBe(false);
	}
});
it("uses host-specific glab for a configured self-managed instance", async () => {
	const ref = parsePullRequestUrl(
		gitlab.url.replace("gitlab.com", "git.example.com"),
	)!;
	expect(matchesRemote("https://gitlab.com/acme/dev/rocket", ref)).toBe(false);
	expect(matchesRemote("git@git.example.com:acme/dev/rocket.git", ref)).toBe(
		true,
	);
	installCli(
		"glab",
		"api --hostname git.example.com projects/acme%2Fdev%2Frocket/merge_requests/17",
		{ ...mr, web_url: ref.url },
	);
	vi.stubEnv("GITLAB_ACCESS_TOKEN", "not-for-this-host");
	expect((await readLinearPullRequest(ref, githubToken)).ok).toBe(true);
});
it("does not guess across conflicting structured references", () => {
	const context = (url: string) =>
		`<pull-request id="p" number="17"><url>${url}</url></pull-request>`;
	expect(
		extractCanonicalPullRequest(
			context(origin.url) + context("https://github.com/acme/rocket/pull/17"),
			"p",
		).ok,
	).toBe(false);
	expect(
		extractCanonicalPullRequest(
			context(gitlab.url)
				.replaceAll("pull-request", "merge-request")
				.replace("number=", "iid="),
			"p",
		),
	).toEqual({ ok: true, pr: gitlab });
	expect(
		parsePullRequestUrl("https://cursor.com.fake/codebase/acme/rocket/pull/17"),
	).toBeNull();
});
