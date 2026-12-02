import {
	type AzureDevOpsPrCommentPayload,
	PR_COMMENT_EVENT_TYPE,
} from "./types.js";

const HEADS_PREFIX = "refs/heads/";

function stripHeads(ref: string | undefined): string {
	return ref?.startsWith(HEADS_PREFIX)
		? ref.slice(HEADS_PREFIX.length)
		: (ref ?? "");
}

/** Payload fields are untrusted: anything that isn't a string reads as "". */
function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Azure DevOps renders @mentions in comment text as `@<IDENTITY-GUID>`. */
function mentionPattern(userId: string): RegExp {
	return new RegExp(`@<${escapeRegExp(userId)}>`, "gi");
}

export function isPullRequestComment(
	payload: AzureDevOpsPrCommentPayload,
): boolean {
	const isObj = (v: unknown): v is Record<string, unknown> =>
		typeof v === "object" && v !== null;
	const optStr = (v: unknown) => v === undefined || typeof v === "string";
	if (!isObj(payload) || payload.eventType !== PR_COMMENT_EVENT_TYPE) {
		return false;
	}
	const resource = payload.resource;
	if (!isObj(resource)) return false;
	const { comment, pullRequest } = resource as Record<string, unknown>;
	if (!isObj(comment) || !isObj(pullRequest)) return false;
	if (typeof comment.id !== "number" || !optStr(comment.content)) return false;
	if (!optStr(comment.commentType)) return false;
	if (comment.author !== undefined && !isObj(comment.author)) return false;
	if (typeof pullRequest.pullRequestId !== "number") return false;
	if (
		!optStr(pullRequest.sourceRefName) ||
		!optStr(pullRequest.targetRefName)
	) {
		return false;
	}
	const repo = pullRequest.repository;
	if (!isObj(repo) || typeof repo.id !== "string") return false;
	return isObj(repo.project) && typeof repo.project.name === "string";
}

export function extractPrId(p: AzureDevOpsPrCommentPayload): number {
	return p.resource.pullRequest.pullRequestId;
}

export function extractPrTitle(p: AzureDevOpsPrCommentPayload): string {
	return str(p.resource.pullRequest.title);
}

export function extractRepoId(p: AzureDevOpsPrCommentPayload): string {
	return p.resource.pullRequest.repository.id;
}

export function extractProject(p: AzureDevOpsPrCommentPayload): string {
	return p.resource.pullRequest.repository.project.name;
}

export function extractRepoRemoteUrl(p: AzureDevOpsPrCommentPayload): string {
	return str(p.resource.pullRequest.repository.remoteUrl);
}

export function extractSourceBranch(p: AzureDevOpsPrCommentPayload): string {
	return stripHeads(p.resource.pullRequest.sourceRefName);
}

export function extractTargetBranch(p: AzureDevOpsPrCommentPayload): string {
	return stripHeads(p.resource.pullRequest.targetRefName);
}

export function extractCommentId(p: AzureDevOpsPrCommentPayload): number {
	return p.resource.comment.id;
}

export function extractCommentType(p: AzureDevOpsPrCommentPayload): string {
	return p.resource.comment.commentType ?? "text";
}

export function extractCommentBody(p: AzureDevOpsPrCommentPayload): string {
	return typeof p.resource.comment.content === "string"
		? p.resource.comment.content
		: "";
}

export function extractCommentAuthorId(p: AzureDevOpsPrCommentPayload): string {
	return str(p.resource.comment.author?.id);
}

/**
 * The comment event carries no top-level thread id; it lives in the
 * `/threads/{id}` segment of the comment's links.
 */
export function extractThreadId(p: AzureDevOpsPrCommentPayload): number | null {
	const links = p.resource.comment._links;
	for (const href of [links?.threads?.href, links?.self?.href]) {
		const match = str(href).match(/\/threads\/(\d+)/);
		if (match) return Number(match[1]);
	}
	return null;
}

export function mentionsUser(body: string, userId: string): boolean {
	return mentionPattern(userId).test(body);
}

export function stripMention(body: string, userId: string): string {
	return body.replace(mentionPattern(userId), " ").replace(/\s+/g, " ").trim();
}
