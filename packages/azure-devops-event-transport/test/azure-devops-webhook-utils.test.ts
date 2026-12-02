import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	extractCommentAuthorId,
	extractCommentBody,
	extractCommentId,
	extractCommentType,
	extractPrId,
	extractProject,
	extractPrTitle,
	extractRepoId,
	extractRepoRemoteUrl,
	extractSourceBranch,
	extractTargetBranch,
	extractThreadId,
	isPullRequestComment,
	mentionsUser,
	stripMention,
} from "../src/azure-devops-webhook-utils.js";
import type { AzureDevOpsPrCommentPayload } from "../src/types.js";

function fixture(): AzureDevOpsPrCommentPayload {
	return JSON.parse(
		readFileSync(
			new URL("./fixtures/pr-comment-event.json", import.meta.url),
			"utf8",
		),
	);
}

const BOT = "6a3b1d2e-0000-4000-8000-0000000000bb";

describe("azure-devops-webhook-utils", () => {
	it("recognizes the PR comment event", () => {
		expect(isPullRequestComment(fixture())).toBe(true);
		expect(isPullRequestComment({ ...fixture(), eventType: "git.push" })).toBe(
			false,
		);
		expect(isPullRequestComment({} as AzureDevOpsPrCommentPayload)).toBe(false);
	});

	it("extracts PR, repo and branch fields", () => {
		const p = fixture();
		expect(extractPrId(p)).toBe(7);
		expect(extractPrTitle(p)).toBe("Add login form");
		expect(extractRepoId(p)).toBe("4bc14d40-c903-45e2-872e-0462c7748079");
		expect(extractProject(p)).toBe("Web");
		expect(extractRepoRemoteUrl(p)).toBe(
			"https://acme@dev.azure.com/acme/Web/_git/frontend",
		);
		expect(extractSourceBranch(p)).toBe("feature/login");
		expect(extractTargetBranch(p)).toBe("main");
	});

	it("extracts comment fields", () => {
		const p = fixture();
		expect(extractCommentId(p)).toBe(2);
		expect(extractCommentType(p)).toBe("text");
		expect(extractCommentAuthorId(p)).toBe(
			"54d125f7-69f7-4191-904f-c5b96b6261c8",
		);
		expect(extractCommentBody(p)).toContain("please add tests");
	});

	it("reads the thread id from _links.threads, falling back to _links.self", () => {
		const p = fixture();
		expect(extractThreadId(p)).toBe(11);
		delete p.resource.comment._links!.threads;
		expect(extractThreadId(p)).toBe(11);
		delete p.resource.comment._links;
		expect(extractThreadId(p)).toBeNull();
	});

	it("reads forged non-string fields as empty instead of throwing", () => {
		const p = fixture() as unknown as {
			resource: {
				comment: {
					author: { id: unknown };
					_links: { threads: { href: unknown } };
				};
				pullRequest: { title: unknown; repository: { remoteUrl: unknown } };
			};
		};
		p.resource.comment.author.id = 42;
		p.resource.comment._links.threads.href = 42;
		p.resource.pullRequest.title = { x: 1 };
		p.resource.pullRequest.repository.remoteUrl = 7;
		const payload = p as unknown as AzureDevOpsPrCommentPayload;
		expect(extractCommentAuthorId(payload)).toBe("");
		expect(extractPrTitle(payload)).toBe("");
		expect(extractRepoRemoteUrl(payload)).toBe("");
		expect(extractThreadId(payload)).toBe(11); // falls back to _links.self
	});

	it("detects and strips GUID mentions case-insensitively", () => {
		const body = extractCommentBody(fixture());
		expect(mentionsUser(body, BOT)).toBe(true);
		expect(mentionsUser(body, "someone-else")).toBe(false);
		expect(stripMention(body, BOT)).toBe("please add tests");
	});

	it("rejects partial resources so no extractor can throw", () => {
		const cases: Array<(p: any) => void> = [
			(p) => delete p.resource.pullRequest.repository,
			(p) => delete p.resource.pullRequest.repository.project,
			(p) => {
				p.resource.comment.content = 42;
			},
			(p) => {
				p.resource.comment.id = "2";
			},
			(p) => delete p.resource.pullRequest.pullRequestId,
			(p) => {
				p.resource.pullRequest.repository.id = 5;
			},
			(p) => {
				p.resource.pullRequest.sourceRefName = 1;
			},
			(p) => {
				p.resource.pullRequest.targetRefName = {};
			},
			(p) => {
				p.resource.comment.author = "x";
			},
		];
		for (const mutate of cases) {
			const p = fixture();
			mutate(p);
			expect(() => isPullRequestComment(p)).not.toThrow();
			expect(isPullRequestComment(p)).toBe(false);
		}
	});

	it("accepts a comment without author or content and extracts safely", () => {
		const p = fixture();
		delete p.resource.comment.author;
		delete p.resource.comment.content;
		expect(isPullRequestComment(p)).toBe(true);
		expect(extractCommentAuthorId(p)).toBe("");
		expect(extractCommentBody(p)).toBe("");
	});

	it("returns an empty body for non-string content", () => {
		const p = fixture();
		(p.resource.comment as { content: unknown }).content = 42;
		expect(extractCommentBody(p)).toBe("");
	});
});
