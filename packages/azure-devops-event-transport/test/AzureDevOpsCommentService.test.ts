import { describe, expect, it } from "vitest";
import { AzureDevOpsCommentService } from "../src/AzureDevOpsCommentService.js";
import { fakeAzureDevOps, ORG } from "./fakeAzureDevOps.js";

const THREAD = "/Web/_apis/git/repositories/repo-1/pullRequests/7/threads/11";
const ref = {
	org: ORG,
	project: "Web",
	repoId: "repo-1",
	prId: 7,
	threadId: 11,
	commentId: 2,
};

describe("AzureDevOpsCommentService", () => {
	it("likes the triggering comment", async () => {
		const { api, calls } = fakeAzureDevOps({
			[`POST ${THREAD}/comments/2/likes`]: new Response(null, { status: 204 }),
		});
		await new AzureDevOpsCommentService(() => api).likeComment(ref);
		expect(calls[0]!.method).toBe("POST");
		expect(calls[0]!.url.pathname).toBe(`/${ORG}${THREAD}/comments/2/likes`);
	});

	it("rejects instead of throwing synchronously when no client is available", async () => {
		const service = new AzureDevOpsCommentService(() => {
			throw new Error("no PAT for org");
		});
		const promise = service.likeComment(ref);
		await expect(promise).rejects.toThrow("no PAT for org");
	});

	it("replies in the same thread under the triggering comment", async () => {
		const { api, calls } = fakeAzureDevOps({
			[`POST ${THREAD}/comments`]: { id: 3 },
		});
		await new AzureDevOpsCommentService(() => api).replyInThread(ref, "Done.");
		expect(calls[0]!.body).toEqual({
			content: "Done.",
			parentCommentId: 2,
			commentType: 1,
		});
	});
});
