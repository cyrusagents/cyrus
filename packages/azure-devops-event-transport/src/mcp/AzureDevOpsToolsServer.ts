/**
 * MCP tools for Azure Repos pull requests.
 *
 * Ported from microsoft/azure-devops-mcp (src/tools/repositories.ts, v2.11.1),
 * Copyright (c) Microsoft Corporation, MIT License (see THIRD_PARTY_NOTICES.md
 * in this package). Reduced to the pull
 * request actions Cyrus needs and rewritten on AzureDevOpsApiClient.
 */
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type {
	AzureDevOpsApiClient,
	UpdatePullRequestInput,
} from "../AzureDevOpsApiClient.js";
import { appendMarker } from "../marker.js";
import type {
	AzureDevOpsComment,
	AzureDevOpsPullRequest,
	AzureDevOpsThread,
} from "../types.js";

type ToolResult = {
	content: Array<{ type: "text"; text: string }>;
	isError?: boolean;
};

function ok(data: unknown): ToolResult {
	return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(error: unknown): ToolResult {
	const message = error instanceof Error ? error.message : String(error);
	return { content: [{ type: "text", text: message }], isError: true };
}

const toRef = (branch: string) =>
	branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;
const fromRef = (ref: string) => ref.replace(/^refs\/heads\//, "");

function summarizePr(pr: AzureDevOpsPullRequest) {
	return {
		pullRequestId: pr.pullRequestId,
		title: pr.title,
		status: pr.status,
		isDraft: pr.isDraft ?? false,
		sourceBranch: fromRef(pr.sourceRefName),
		targetBranch: fromRef(pr.targetRefName),
		createdBy: pr.createdBy?.displayName,
		description: pr.description,
	};
}

function summarizeComment(c: AzureDevOpsComment) {
	return {
		id: c.id,
		parentCommentId: c.parentCommentId || undefined,
		author: c.author?.displayName,
		content: c.content,
	};
}

/** User-visible threads only: drops system threads and deleted comments. */
function summarizeThreads(threads: AzureDevOpsThread[]) {
	return threads
		.filter((t) => !t.isDeleted)
		.map((t) => ({
			id: t.id,
			status: t.status,
			comments: t.comments
				.filter((c) => !c.isDeleted && (c.commentType ?? "text") === "text")
				.map(summarizeComment),
		}))
		.filter((t) => t.comments.length > 0);
}

const BRANCH_DESC =
	"Branch name, either the short name (feat/x) or the full ref (refs/heads/feat/x).";

const repoArgs = {
	project: z
		.string()
		.describe("Azure DevOps project name (from <azure_devops_project>)"),
	repositoryId: z
		.string()
		.describe("Repository name or GUID (from <azure_devops_repo>)"),
};

const threadStatus = z.enum([
	"active",
	"fixed",
	"wontFix",
	"closed",
	"byDesign",
	"pending",
]);

export function createAzureDevOpsToolsServer(
	api: AzureDevOpsApiClient,
): McpServer {
	const server = new McpServer({ name: "azure-devops", version: "1.0.0" });

	server.registerTool(
		"repo_pull_request",
		{
			description:
				"Read Azure Repos pull requests. action=get returns one PR by id; action=list lists PRs, optionally filtered by source/target branch and status (default active).",
			inputSchema: {
				action: z.enum(["get", "list"]),
				...repoArgs,
				pullRequestId: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("Pull request id (required for get)"),
				sourceBranch: z.string().optional().describe(BRANCH_DESC),
				targetBranch: z.string().optional().describe(BRANCH_DESC),
				status: z
					.enum(["active", "abandoned", "completed", "all"])
					.optional()
					.describe('Status filter for list (default "active")'),
				top: z
					.number()
					.int()
					.positive()
					.max(100)
					.optional()
					.describe("Max PRs returned by list (default 20, max 100)"),
			},
		},
		async (args) => {
			try {
				if (args.action === "get") {
					if (!args.pullRequestId)
						throw new Error("pullRequestId is required for get");
					return ok(
						summarizePr(
							await api.getPullRequest(
								args.project,
								args.repositoryId,
								args.pullRequestId,
							),
						),
					);
				}
				const prs = await api.listPullRequests(
					args.project,
					args.repositoryId,
					{
						sourceRefName: args.sourceBranch
							? toRef(args.sourceBranch)
							: undefined,
						targetRefName: args.targetBranch
							? toRef(args.targetBranch)
							: undefined,
						status: args.status ?? "active",
						top: args.top ?? 20,
					},
				);
				return ok(prs.map(summarizePr));
			} catch (error) {
				return fail(error);
			}
		},
	);

	server.registerTool(
		"repo_pull_request_write",
		{
			description:
				"Create or update an Azure Repos pull request. action=create needs sourceBranch, targetBranch and title (created as draft unless isDraft=false). action=update needs pullRequestId and changes only the fields you pass; set isDraft=false to publish. The Cyrus attribution marker is added to the description automatically.",
			inputSchema: {
				action: z.enum(["create", "update"]),
				...repoArgs,
				pullRequestId: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("Pull request id (required for update)"),
				sourceBranch: z
					.string()
					.optional()
					.describe(
						`${BRANCH_DESC} Required for create; cannot be changed on update.`,
					),
				targetBranch: z.string().optional().describe(BRANCH_DESC),
				title: z.string().optional().describe("Pull request title"),
				description: z
					.string()
					.optional()
					.describe("Pull request description, in markdown"),
				isDraft: z
					.boolean()
					.optional()
					.describe(
						"Draft flag. Defaults to true on create; on update, false publishes the PR",
					),
			},
		},
		async (args) => {
			try {
				if (args.action === "create") {
					if (!args.sourceBranch || !args.targetBranch || !args.title) {
						throw new Error(
							"sourceBranch, targetBranch and title are required for create",
						);
					}
					const pr = await api.createPullRequest(
						args.project,
						args.repositoryId,
						{
							sourceRefName: toRef(args.sourceBranch),
							targetRefName: toRef(args.targetBranch),
							title: args.title,
							description: appendMarker(args.description),
							isDraft: args.isDraft ?? true,
						},
					);
					return ok(summarizePr(pr));
				}
				if (!args.pullRequestId)
					throw new Error("pullRequestId is required for update");
				if (args.sourceBranch !== undefined)
					throw new Error("sourceBranch cannot be changed on update");
				const patch: UpdatePullRequestInput = {};
				if (args.title !== undefined) patch.title = args.title;
				if (args.description !== undefined)
					patch.description = appendMarker(args.description);
				if (args.targetBranch !== undefined)
					patch.targetRefName = toRef(args.targetBranch);
				if (args.isDraft !== undefined) patch.isDraft = args.isDraft;
				const pr = await api.updatePullRequest(
					args.project,
					args.repositoryId,
					args.pullRequestId,
					patch,
				);
				return ok(summarizePr(pr));
			} catch (error) {
				return fail(error);
			}
		},
	);

	server.registerTool(
		"repo_pull_request_thread",
		{
			description:
				"Read review comments on an Azure Repos pull request. action=list returns user comment threads; action=list_comments returns the comments of one thread (threadId).",
			inputSchema: {
				action: z.enum(["list", "list_comments"]),
				...repoArgs,
				pullRequestId: z.number().int().positive().describe("Pull request id"),
				threadId: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("Thread id (required for list_comments)"),
			},
		},
		async (args) => {
			try {
				if (args.action === "list") {
					return ok(
						summarizeThreads(
							await api.listThreads(
								args.project,
								args.repositoryId,
								args.pullRequestId,
							),
						),
					);
				}
				if (!args.threadId)
					throw new Error("threadId is required for list_comments");
				const comments = await api.listComments(
					args.project,
					args.repositoryId,
					args.pullRequestId,
					args.threadId,
				);
				return ok(comments.filter((c) => !c.isDeleted).map(summarizeComment));
			} catch (error) {
				return fail(error);
			}
		},
	);

	server.registerTool(
		"repo_pull_request_thread_write",
		{
			description:
				"Write review comments on an Azure Repos pull request. action=create starts a new thread (content); action=reply answers in a thread (threadId, content, optional parentCommentId); action=update_status sets a thread status, e.g. fixed or closed (threadId, status).",
			inputSchema: {
				action: z.enum(["create", "reply", "update_status"]),
				...repoArgs,
				pullRequestId: z.number().int().positive().describe("Pull request id"),
				threadId: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("Thread id (required for reply and update_status)"),
				content: z
					.string()
					.optional()
					.describe(
						"Comment text, in markdown (required for create and reply)",
					),
				parentCommentId: z
					.number()
					.int()
					.nonnegative()
					.optional()
					.describe(
						"Comment id to reply to for reply; 0 or omitted means the thread root comment",
					),
				status: threadStatus
					.optional()
					.describe(
						"Thread status (required for update_status; optional initial status for create)",
					),
			},
		},
		async (args) => {
			try {
				const { project, repositoryId, pullRequestId } = args;
				if (args.action === "create") {
					if (!args.content) throw new Error("content is required for create");
					const thread = await api.createThread(
						project,
						repositoryId,
						pullRequestId,
						{
							content: args.content,
							status: args.status,
						},
					);
					return ok({ threadId: thread.id });
				}
				if (!args.threadId)
					throw new Error(`threadId is required for ${args.action}`);
				if (args.action === "reply") {
					if (!args.content) throw new Error("content is required for reply");
					const comment = await api.createComment(
						project,
						repositoryId,
						pullRequestId,
						args.threadId,
						{ content: args.content, parentCommentId: args.parentCommentId },
					);
					return ok({ commentId: comment.id });
				}
				if (!args.status)
					throw new Error("status is required for update_status");
				const thread = await api.updateThread(
					project,
					repositoryId,
					pullRequestId,
					args.threadId,
					{ status: args.status },
				);
				return ok({ threadId: thread.id, status: thread.status });
			} catch (error) {
				return fail(error);
			}
		},
	);

	return server;
}

/**
 * Stdio MCP server config the edge worker injects for Azure DevOps repos.
 *
 * The PAT is deliberately NOT part of `env`: some runners (Gemini) persist MCP
 * `env` into files in the worktree. The stdio child reads AZURE_DEVOPS_PAT from
 * the environment it inherits from the Cyrus session.
 */
export function azureDevOpsToolsMcpServerConfig(options: { org: string }): {
	type: "stdio";
	command: string;
	args: string[];
	env: Record<string, string>;
} {
	return {
		type: "stdio",
		command: process.execPath,
		args: [fileURLToPath(new URL("./stdio.js", import.meta.url))],
		env: {
			AZURE_DEVOPS_ORG: options.org,
		},
	};
}
