import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { CYRUS_PR_MARKER } from "../src/marker.js";
import {
	azureDevOpsToolsMcpServerConfig,
	createAzureDevOpsToolsServer,
} from "../src/mcp/AzureDevOpsToolsServer.js";
import { fakeAzureDevOps } from "./fakeAzureDevOps.js";

const GIT = "/Web/_apis/git/repositories/repo-1";
const PR = {
	pullRequestId: 7,
	title: "T",
	status: "active",
	sourceRefName: "refs/heads/feat/x",
	targetRefName: "refs/heads/main",
	isDraft: true,
	repository: { id: "repo-1", name: "frontend", project: { name: "Web" } },
};

async function connect(routes: Record<string, unknown>) {
	const fake = fakeAzureDevOps(routes);
	const server = createAzureDevOpsToolsServer(fake.api);
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "test", version: "1.0.0" });
	await client.connect(clientTransport);
	const call = async (name: string, args: Record<string, unknown>) => {
		const result = (await client.callTool({ name, arguments: args })) as {
			content: Array<{ text: string }>;
			isError?: boolean;
		};
		return { ...result, text: result.content[0]!.text };
	};
	return { ...fake, client, call };
}

const base = { project: "Web", repositoryId: "repo-1" };

describe("AzureDevOpsToolsServer", () => {
	it("exposes exactly the four ported tools", async () => {
		const { client } = await connect({});
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual([
			"repo_pull_request",
			"repo_pull_request_thread",
			"repo_pull_request_thread_write",
			"repo_pull_request_write",
		]);
	});

	it("repo_pull_request list filters by source branch ref", async () => {
		const { call, calls } = await connect({
			[`GET ${GIT}/pullrequests`]: { count: 1, value: [PR] },
		});
		const res = await call("repo_pull_request", {
			...base,
			action: "list",
			sourceBranch: "feat/x",
		});
		expect(res.isError).toBeFalsy();
		expect(calls[0]!.url.searchParams.get("searchCriteria.sourceRefName")).toBe(
			"refs/heads/feat/x",
		);
		expect(JSON.parse(res.text)[0].pullRequestId).toBe(7);
	});

	it("repo_pull_request_write create adds the Cyrus marker and draft flag", async () => {
		const { call, calls } = await connect({
			[`POST ${GIT}/pullrequests`]: PR,
		});
		await call("repo_pull_request_write", {
			...base,
			action: "create",
			sourceBranch: "feat/x",
			targetBranch: "main",
			title: "Add x",
			description: "Work in progress",
		});
		expect(calls[0]!.body).toEqual({
			sourceRefName: "refs/heads/feat/x",
			targetRefName: "refs/heads/main",
			title: "Add x",
			description: `Work in progress\n\n${CYRUS_PR_MARKER}`,
			isDraft: true,
		});
	});

	it("repo_pull_request_write update keeps the marker idempotent and skips untouched fields", async () => {
		const { call, calls } = await connect({
			[`PATCH ${GIT}/pullrequests/7`]: PR,
		});
		await call("repo_pull_request_write", {
			...base,
			action: "update",
			pullRequestId: 7,
			description: `Full body\n\n${CYRUS_PR_MARKER}`,
			isDraft: false,
		});
		await call("repo_pull_request_write", {
			...base,
			action: "update",
			pullRequestId: 7,
			title: "Better title",
		});
		expect(calls[0]!.body).toEqual({
			description: `Full body\n\n${CYRUS_PR_MARKER}`,
			isDraft: false,
		});
		expect(calls[1]!.body).toEqual({ title: "Better title" });
	});

	it("repo_pull_request_write create without required fields is an error", async () => {
		const { call } = await connect({});
		const res = await call("repo_pull_request_write", {
			...base,
			action: "create",
		});
		expect(res.isError).toBe(true);
	});

	it("repo_pull_request_thread_write reply and update_status", async () => {
		const { call, calls } = await connect({
			[`POST ${GIT}/pullRequests/7/threads/11/comments`]: { id: 3 },
			[`PATCH ${GIT}/pullRequests/7/threads/11`]: {
				id: 11,
				status: "fixed",
				comments: [],
			},
		});
		await call("repo_pull_request_thread_write", {
			...base,
			action: "reply",
			pullRequestId: 7,
			threadId: 11,
			content: "Fixed",
			parentCommentId: 1,
		});
		await call("repo_pull_request_thread_write", {
			...base,
			action: "update_status",
			pullRequestId: 7,
			threadId: 11,
			status: "fixed",
		});
		expect(calls[0]!.body).toEqual({
			content: "Fixed",
			parentCommentId: 1,
			commentType: 1,
		});
		expect(calls[1]!.body).toEqual({ status: "fixed" });
	});

	it("repo_pull_request_thread list drops system threads and deleted comments", async () => {
		const { call } = await connect({
			[`GET ${GIT}/pullRequests/7/threads`]: {
				count: 2,
				value: [
					{
						id: 1,
						status: "active",
						comments: [
							{
								id: 1,
								content: "hi",
								commentType: "text",
								author: { id: "u", displayName: "Ann" },
							},
							{ id: 2, isDeleted: true, commentType: "text" },
						],
					},
					{
						id: 2,
						comments: [{ id: 1, content: "vote", commentType: "system" }],
					},
				],
			},
		});
		const res = await call("repo_pull_request_thread", {
			...base,
			action: "list",
			pullRequestId: 7,
		});
		expect(JSON.parse(res.text)).toEqual([
			{
				id: 1,
				status: "active",
				comments: [
					{ id: 1, parentCommentId: undefined, author: "Ann", content: "hi" },
				],
			},
		]);
	});

	it("returns isError with the API message on failure", async () => {
		const { call } = await connect({});
		const res = await call("repo_pull_request", {
			...base,
			action: "get",
			pullRequestId: 99,
		});
		expect(res.isError).toBe(true);
		expect(res.text).toContain("404");
	});
});

describe("AzureDevOpsToolsServer additional coverage", () => {
	it("repo_pull_request get returns a summary", async () => {
		const { call } = await connect({ [`GET ${GIT}/pullrequests/7`]: PR });
		const res = await call("repo_pull_request", {
			...base,
			action: "get",
			pullRequestId: 7,
		});
		expect(res.isError).toBeFalsy();
		expect(JSON.parse(res.text)).toMatchObject({
			pullRequestId: 7,
			sourceBranch: "feat/x",
			targetBranch: "main",
			isDraft: true,
		});
	});

	it("repo_pull_request_write update rejects sourceBranch", async () => {
		const { call, calls } = await connect({});
		const res = await call("repo_pull_request_write", {
			...base,
			action: "update",
			pullRequestId: 7,
			sourceBranch: "other",
		});
		expect(res.isError).toBe(true);
		expect(res.text).toBe("sourceBranch cannot be changed on update");
		expect(calls).toHaveLength(0);
	});

	it("repo_pull_request_thread list_comments drops deleted comments", async () => {
		const { call } = await connect({
			[`GET ${GIT}/pullRequests/7/threads/11/comments`]: {
				count: 2,
				value: [
					{
						id: 1,
						content: "a",
						commentType: "text",
						author: { displayName: "Ann" },
					},
					{ id: 2, isDeleted: true, commentType: "text" },
				],
			},
		});
		const res = await call("repo_pull_request_thread", {
			...base,
			action: "list_comments",
			pullRequestId: 7,
			threadId: 11,
		});
		expect(JSON.parse(res.text)).toEqual([
			{ id: 1, author: "Ann", content: "a" },
		]);
	});

	it("repo_pull_request_thread_write create returns the thread id", async () => {
		const { call, calls } = await connect({
			[`POST ${GIT}/pullRequests/7/threads`]: { id: 42, comments: [] },
		});
		const res = await call("repo_pull_request_thread_write", {
			...base,
			action: "create",
			pullRequestId: 7,
			content: "Hello",
		});
		expect(JSON.parse(res.text)).toEqual({ threadId: 42 });
		expect(calls).toHaveLength(1);
	});

	it("azureDevOpsToolsMcpServerConfig describes a stdio server", () => {
		const config = azureDevOpsToolsMcpServerConfig({ org: "acme" });
		expect(config.type).toBe("stdio");
		expect(config.command).toBe(process.execPath);
		expect(config.args[0]).toMatch(/stdio\.js$/);
		expect(config.env).toEqual({ AZURE_DEVOPS_ORG: "acme" });
		expect(config.env).not.toHaveProperty("AZURE_DEVOPS_PAT");
	});
});
