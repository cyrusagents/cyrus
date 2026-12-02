import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AzureDevOpsApiClient,
	AzureDevOpsApiError,
} from "../src/AzureDevOpsApiClient.js";
import { PatTokenProvider } from "../src/AzureDevOpsTokenProvider.js";
import { fakeAzureDevOps, PAT } from "./fakeAzureDevOps.js";

const GIT = "/Web/_apis/git/repositories/repo-1";

describe("AzureDevOpsApiClient", () => {
	it("sends Basic auth and api-version 7.1 to dev.azure.com", async () => {
		const { api, calls } = fakeAzureDevOps({
			[`GET ${GIT}/pullrequests/7`]: { pullRequestId: 7, title: "T" },
		});
		const pr = await api.getPullRequest("Web", "repo-1", 7);
		expect(pr.pullRequestId).toBe(7);
		expect(calls[0]!.url.origin).toBe("https://dev.azure.com");
		expect(calls[0]!.url.searchParams.get("api-version")).toBe("7.1");
		expect(calls[0]!.headers.Authorization).toBe(
			`Basic ${Buffer.from(`:${PAT}`).toString("base64")}`,
		);
	});

	it("uses 7.1-preview for connectionData and maps the identity", async () => {
		const { api, calls } = fakeAzureDevOps({
			"GET /_apis/connectionData": {
				authenticatedUser: { id: "bot-guid", providerDisplayName: "Cyrus Bot" },
			},
		});
		expect(await api.getConnectionData()).toEqual({
			id: "bot-guid",
			displayName: "Cyrus Bot",
		});
		expect(calls[0]!.url.searchParams.get("api-version")).toBe("7.1-preview");
	});

	it("lists PRs by source branch and unwraps value", async () => {
		const { api, calls } = fakeAzureDevOps({
			[`GET ${GIT}/pullrequests`]: { count: 1, value: [{ pullRequestId: 3 }] },
		});
		const prs = await api.listPullRequests("Web", "repo-1", {
			sourceRefName: "refs/heads/feat/x",
			status: "active",
		});
		expect(prs).toEqual([{ pullRequestId: 3 }]);
		expect(calls[0]!.url.searchParams.get("searchCriteria.sourceRefName")).toBe(
			"refs/heads/feat/x",
		);
		expect(calls[0]!.url.searchParams.get("searchCriteria.status")).toBe(
			"active",
		);
	});

	it("creates a PR and a thread reply with the right bodies", async () => {
		const { api, calls } = fakeAzureDevOps({
			[`POST ${GIT}/pullrequests`]: { pullRequestId: 9 },
			[`POST ${GIT}/pullRequests/9/threads/4/comments`]: { id: 2 },
		});
		await api.createPullRequest("Web", "repo-1", {
			sourceRefName: "refs/heads/feat/x",
			targetRefName: "refs/heads/main",
			title: "Add x",
			description: "body",
			isDraft: true,
		});
		await api.createComment("Web", "repo-1", 9, 4, {
			content: "done",
			parentCommentId: 1,
		});
		expect(calls[0]!.body).toEqual({
			sourceRefName: "refs/heads/feat/x",
			targetRefName: "refs/heads/main",
			title: "Add x",
			description: "body",
			isDraft: true,
		});
		expect(calls[1]!.body).toEqual({
			content: "done",
			parentCommentId: 1,
			commentType: 1,
		});
	});

	it("keeps requests on dev.azure.com even for odd org names", async () => {
		const urls: URL[] = [];
		const api = new AzureDevOpsApiClient({
			org: "evil.com@x/..",
			tokenProvider: new PatTokenProvider(PAT),
			fetch: (async (input: URL | string) => {
				urls.push(new URL(String(input)));
				return new Response(JSON.stringify({ authenticatedUser: { id: "x" } }));
			}) as typeof fetch,
		});
		await api.getConnectionData();
		expect(urls[0]!.hostname).toBe("dev.azure.com");
	});

	it("retries once on 429 and then succeeds", async () => {
		let n = 0;
		const { api, fetchImpl } = fakeAzureDevOps({
			[`GET ${GIT}/pullrequests/7`]: () =>
				++n === 1
					? new Response("slow down", {
							status: 429,
							headers: { "Retry-After": "0" },
						})
					: new Response(JSON.stringify({ pullRequestId: 7 })),
		});
		await expect(api.getPullRequest("Web", "repo-1", 7)).resolves.toMatchObject(
			{
				pullRequestId: 7,
			},
		);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("gives a PAT hint on 401 and never leaks the Authorization header", async () => {
		const { api } = fakeAzureDevOps({
			[`GET ${GIT}/pullrequests/7`]: new Response("nope", { status: 401 }),
		});
		const error = await api.getPullRequest("Web", "repo-1", 7).catch((e) => e);
		expect(error).toBeInstanceOf(AzureDevOpsApiError);
		expect(error.status).toBe(401);
		expect(error.message).toContain("PAT expired or missing");
		expect(error.message).not.toContain(
			Buffer.from(`:${PAT}`).toString("base64"),
		);
		expect(error.message).not.toContain(PAT);
	});

	describe("retry policy and response handling", () => {
		afterEach(() => {
			vi.useRealTimers();
		});

		it("does not retry POST on 5xx", async () => {
			const { api, fetchImpl } = fakeAzureDevOps({
				[`POST ${GIT}/pullrequests`]: new Response("boom", { status: 503 }),
			});
			await expect(
				api.createPullRequest("Web", "repo-1", {
					sourceRefName: "a",
					targetRefName: "b",
					title: "t",
					description: "d",
					isDraft: false,
				}),
			).rejects.toMatchObject({ status: 503 });
			expect(fetchImpl).toHaveBeenCalledTimes(1);
		});

		it("retries GET once on 5xx and then throws", async () => {
			const { api, fetchImpl } = fakeAzureDevOps({
				[`GET ${GIT}/pullrequests/7`]: () =>
					new Response("boom", { status: 500 }),
			});
			await expect(
				api.getPullRequest("Web", "repo-1", 7),
			).rejects.toBeInstanceOf(AzureDevOpsApiError);
			expect(fetchImpl).toHaveBeenCalledTimes(2);
		});

		it("does not retry 4xx", async () => {
			const { api, fetchImpl } = fakeAzureDevOps({});
			await expect(
				api.getPullRequest("Web", "repo-1", 7),
			).rejects.toMatchObject({
				status: 404,
			});
			expect(fetchImpl).toHaveBeenCalledTimes(1);
		});

		it("treats 203 with an HTML body as an auth failure", async () => {
			const { api } = fakeAzureDevOps({
				[`GET ${GIT}/pullrequests/7`]: new Response("<html>Sign in</html>", {
					status: 203,
				}),
			});
			const error = await api
				.getPullRequest("Web", "repo-1", 7)
				.catch((e) => e);
			expect(error).toBeInstanceOf(AzureDevOpsApiError);
			expect(error.status).toBe(203);
			expect(error.message).toContain("PAT expired or missing");
		});

		it("treats an empty 203 as an auth failure", async () => {
			const { api } = fakeAzureDevOps({
				[`GET ${GIT}/pullrequests/7`]: () =>
					new Response(null, { status: 203 }),
			});
			const error = await api
				.getPullRequest("Web", "repo-1", 7)
				.catch((e) => e);
			expect(error).toBeInstanceOf(AzureDevOpsApiError);
			expect(error.status).toBe(203);
			expect(error.message).toContain("PAT expired or missing");
		});

		it("maps fetch timeouts to AzureDevOpsApiError and propagates other errors", async () => {
			const timeoutApi = new AzureDevOpsApiClient({
				org: "acme",
				tokenProvider: new PatTokenProvider(PAT),
				timeoutMs: 5,
				fetch: (async () => {
					throw new DOMException("x", "TimeoutError");
				}) as typeof fetch,
			});
			const error = await timeoutApi
				.getPullRequest("Web", "r", 1)
				.catch((e) => e);
			expect(error).toBeInstanceOf(AzureDevOpsApiError);
			expect(error.status).toBe(0);
			expect(error.message).toContain("timed out after 5ms");

			const boom = new TypeError("network down");
			const otherApi = new AzureDevOpsApiClient({
				org: "acme",
				tokenProvider: new PatTokenProvider(PAT),
				fetch: (async () => {
					throw boom;
				}) as typeof fetch,
			});
			await expect(otherApi.getPullRequest("Web", "r", 1)).rejects.toBe(boom);
		});

		it("returns undefined for an empty successful body", async () => {
			const { api } = fakeAzureDevOps({
				[`POST ${GIT}/pullRequests/9/threads/4/comments/1/likes`]: () =>
					new Response(null, { status: 204 }),
			});
			await expect(
				api.likeComment("Web", "repo-1", 9, 4, 1),
			).resolves.toBeUndefined();
		});

		it("caps a large Retry-After at 10 seconds", async () => {
			vi.useFakeTimers();
			let n = 0;
			const { api, fetchImpl } = fakeAzureDevOps({
				[`GET ${GIT}/pullrequests/7`]: () =>
					++n === 1
						? new Response("slow", {
								status: 429,
								headers: { "Retry-After": "120" },
							})
						: new Response(JSON.stringify({ pullRequestId: 7 })),
			});
			const promise = api.getPullRequest("Web", "repo-1", 7);
			await vi.advanceTimersByTimeAsync(10_000);
			await expect(promise).resolves.toMatchObject({ pullRequestId: 7 });
			expect(fetchImpl).toHaveBeenCalledTimes(2);
		});
	});
});
