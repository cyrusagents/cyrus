import { readFileSync } from "node:fs";
import type { AzureDevOpsPrCommentPayload } from "cyrus-azure-devops-event-transport";
import type { RepositoryConfig } from "cyrus-core";
import { describe, expect, it } from "vitest";
import {
	AzureDevOpsPrCommentRouter,
	lastAssistantText,
} from "../src/AzureDevOpsPrCommentRouter.js";

const BOT = {
	id: "6a3b1d2e-0000-4000-8000-0000000000bb",
	displayName: "Cyrus Bot",
};

function payload(): AzureDevOpsPrCommentPayload {
	return JSON.parse(
		readFileSync(
			new URL(
				"../../azure-devops-event-transport/test/fixtures/pr-comment-event.json",
				import.meta.url,
			),
			"utf8",
		),
	);
}

const repo = {
	id: "ado-repo",
	name: "frontend",
	repositoryPath: "/repos/frontend",
	baseBranch: "main",
	azureDevOpsUrl: "https://dev.azure.com/acme/Web/_git/frontend",
} as RepositoryConfig;

function router(opts: { bot?: typeof BOT | null; now?: () => number } = {}) {
	const requestedOrgs: string[] = [];
	const r = new AzureDevOpsPrCommentRouter({
		getBotIdentity: async (org) => {
			requestedOrgs.push(org);
			return opts.bot === undefined ? BOT : opts.bot;
		},
		getRepositories: () => [repo],
		now: opts.now,
	});
	return { r, requestedOrgs };
}

describe("AzureDevOpsPrCommentRouter", () => {
	it("starts a session for a bot mention on a configured repo", async () => {
		const { r, requestedOrgs } = router();
		const decision = await r.decide(payload());
		expect(requestedOrgs).toEqual(["acme"]);
		expect(decision).toEqual({
			kind: "start",
			repository: repo,
			ref: {
				org: "acme",
				project: "Web",
				repoId: "4bc14d40-c903-45e2-872e-0462c7748079",
				prId: 7,
				threadId: 11,
				commentId: 2,
			},
			branch: "feature/login",
			baseBranch: "main",
			instructions: "please add tests",
			identifier: "Web/frontend!7",
			sessionKey: "azdo:acme:4bc14d40-c903-45e2-872e-0462c7748079:7",
			prTitle: "Add login form",
			requestedBy: "Jamal Hartnett",
		});
	});

	it("fails closed when the bot identity is unknown", async () => {
		const { r } = router({ bot: null });
		expect(await r.decide(payload())).toMatchObject({
			kind: "ignore",
			reason: expect.stringContaining("bot identity unknown"),
		});
	});

	it("does not look up the bot identity for an unconfigured repo", async () => {
		const otherRepo = payload();
		otherRepo.resource.pullRequest.repository.remoteUrl =
			"https://dev.azure.com/acme/Web/_git/backend";
		const { r, requestedOrgs } = router();
		expect(await r.decide(otherRepo)).toMatchObject({
			kind: "ignore",
			level: "warn",
		});
		expect(requestedOrgs).toEqual([]);
	});

	it("ignores at warn when the source branch is missing", async () => {
		const p = payload();
		p.resource.pullRequest.sourceRefName = "";
		expect(await router().r.decide(p)).toMatchObject({
			kind: "ignore",
			level: "warn",
			reason: expect.stringContaining("source branch missing"),
		});
	});

	it("falls back to the repository base branch without a target branch", async () => {
		const p = payload();
		p.resource.pullRequest.targetRefName = "";
		expect(await router().r.decide(p)).toMatchObject({
			kind: "start",
			baseBranch: "main",
		});
	});

	it("starts for a mention with a lower-cased GUID", async () => {
		const p = payload();
		p.resource.comment.content = `@<${BOT.id.toLowerCase()}> please add tests`;
		expect(await router().r.decide(p)).toMatchObject({
			kind: "start",
			instructions: "please add tests",
		});
	});

	it("ignores the bot's own comments, system comments and comments without a mention", async () => {
		const own = payload();
		own.resource.comment.author!.id = BOT.id.toUpperCase();
		const system = payload();
		system.resource.comment.commentType = "system";
		const noMention = payload();
		noMention.resource.comment.content = "looks good";
		const cases: Array<[AzureDevOpsPrCommentPayload, string]> = [
			[own, "authored by the bot"],
			[system, "non-text"],
			[noMention, "not mentioned"],
		];
		for (const [p, reason] of cases) {
			expect(await router().r.decide(p)).toMatchObject({
				kind: "ignore",
				reason: expect.stringContaining(reason),
			});
		}
	});

	it("ignores comments without a thread id or on unknown repos", async () => {
		const noThread = payload();
		delete noThread.resource.comment._links;
		const otherRepo = payload();
		otherRepo.resource.pullRequest.repository.remoteUrl =
			"https://dev.azure.com/acme/Web/_git/backend";
		const cases: Array<[AzureDevOpsPrCommentPayload, string]> = [
			[noThread, "thread id"],
			[otherRepo, "no repository configured"],
		];
		for (const [p, reason] of cases) {
			expect(await router().r.decide(p)).toMatchObject({
				kind: "ignore",
				reason: expect.stringContaining(reason),
			});
		}
	});

	it("dedupes the same comment within the window", async () => {
		let t = 0;
		const { r } = router({ now: () => t });
		expect((await r.decide(payload())).kind).toBe("start");
		t = 5 * 60_000;
		expect((await r.decide(payload())).kind).toBe("ignore");
		t = 11 * 60_000;
		expect((await r.decide(payload())).kind).toBe("start");
	});

	it("handles a comment again after forget()", async () => {
		const { r } = router();
		const first = await r.decide(payload());
		if (first.kind !== "start") throw new Error("expected start");
		r.forget(first.ref);
		expect((await r.decide(payload())).kind).toBe("start");
	});

	it("logs misconfiguration at warn and routine noise at debug", async () => {
		const noMention = payload();
		noMention.resource.comment.content = "looks good";
		const otherRepo = payload();
		otherRepo.resource.pullRequest.repository.remoteUrl =
			"https://dev.azure.com/acme/Web/_git/backend";
		expect(await router().r.decide(noMention)).toMatchObject({
			level: "debug",
		});
		expect(await router().r.decide(otherRepo)).toMatchObject({ level: "warn" });
		expect(await router({ bot: null }).r.decide(payload())).toMatchObject({
			level: "warn",
		});
	});
});

describe("lastAssistantText", () => {
	it("returns the first text block of the last assistant message", () => {
		expect(
			lastAssistantText([
				{
					type: "assistant",
					message: { content: [{ type: "text", text: "first" }] },
				},
				{ type: "user" },
				{
					type: "assistant",
					message: {
						content: [{ type: "tool_use" }, { type: "text", text: "final" }],
					},
				},
			]),
		).toBe("final");
		expect(lastAssistantText([])).toBeNull();
	});
});
