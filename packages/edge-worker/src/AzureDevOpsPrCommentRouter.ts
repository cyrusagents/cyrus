import {
	type AzureDevOpsCommentRef,
	type AzureDevOpsPrCommentPayload,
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
	parseAzureDevOpsUrl,
	sameAzureDevOpsRepo,
	stripMention,
} from "cyrus-azure-devops-event-transport";
import type { RepositoryConfig } from "cyrus-core";

const DEFAULT_DEDUPE_WINDOW_MS = 10 * 60_000;

export interface AzureDevOpsBotIdentity {
	id: string;
	displayName: string;
}

export interface AzureDevOpsPrCommentRouterDeps {
	/** Cached identity of the PAT's user in `org`; null when it can't be resolved. */
	getBotIdentity: (org: string) => Promise<AzureDevOpsBotIdentity | null>;
	getRepositories: () => Iterable<RepositoryConfig>;
	now?: () => number;
	dedupeWindowMs?: number;
}

export type AzureDevOpsCommentDecision =
	| { kind: "ignore"; reason: string; level: "debug" | "warn" }
	| {
			kind: "start";
			repository: RepositoryConfig;
			ref: AzureDevOpsCommentRef;
			branch: string;
			baseBranch: string;
			instructions: string;
			identifier: string;
			sessionKey: string;
			prTitle: string;
			requestedBy: string;
	  };

/**
 * Decides whether an Azure DevOps "Pull request commented on" event should
 * start a Cyrus session. Pure apart from the identity lookup and an
 * in-memory dedupe of recently handled comments (service hook retries and
 * comment edits re-deliver the same comment id).
 */
export class AzureDevOpsPrCommentRouter {
	private readonly seen = new Map<string, number>();

	constructor(private readonly deps: AzureDevOpsPrCommentRouterDeps) {}

	async decide(
		payload: AzureDevOpsPrCommentPayload,
	): Promise<AzureDevOpsCommentDecision> {
		// Routine noise (other people's comments, no mention) logs at debug;
		// misconfiguration an operator must see logs at warn.
		const ignore = (reason: string, level: "debug" | "warn" = "debug") =>
			({ kind: "ignore", reason, level }) as const;

		if (!isPullRequestComment(payload)) return ignore("not a PR comment event");

		const remoteUrl = extractRepoRemoteUrl(payload);
		const remote = parseAzureDevOpsUrl(remoteUrl);
		if (!remote) return ignore(`unrecognized remote URL: ${remoteUrl}`, "warn");

		const repository = [...this.deps.getRepositories()].find((repo) =>
			sameAzureDevOpsRepo(remoteUrl, repo.azureDevOpsUrl),
		);
		if (!repository) {
			return ignore(`no repository configured for ${remoteUrl}`, "warn");
		}
		const configured = parseAzureDevOpsUrl(repository.azureDevOpsUrl)!;

		const bot = await this.deps.getBotIdentity(configured.org);
		if (!bot) {
			return ignore(`bot identity unknown for org ${configured.org}`, "warn");
		}

		if (
			extractCommentAuthorId(payload).toLowerCase() === bot.id.toLowerCase()
		) {
			return ignore("comment authored by the bot");
		}
		if (extractCommentType(payload) !== "text")
			return ignore("non-text comment");

		const body = extractCommentBody(payload);
		if (!mentionsUser(body, bot.id)) return ignore("bot not mentioned");

		const threadId = extractThreadId(payload);
		if (threadId === null) {
			return ignore("thread id not found in comment links", "warn");
		}

		const branch = extractSourceBranch(payload);
		if (!branch) {
			return ignore("pull request source branch missing", "warn");
		}

		const repoId = extractRepoId(payload);
		const prId = extractPrId(payload);
		const commentId = extractCommentId(payload);
		const dedupeKey = `${repoId}:${prId}:${commentId}`;
		const now = (this.deps.now ?? Date.now)();
		this.prune(now);
		if (this.seen.has(dedupeKey)) return ignore("comment already handled");
		this.seen.set(dedupeKey, now);

		const project = extractProject(payload);
		const displayName: unknown = payload.resource.comment.author?.displayName;
		return {
			kind: "start",
			repository,
			ref: { org: configured.org, project, repoId, prId, threadId, commentId },
			branch,
			baseBranch: extractTargetBranch(payload) || repository.baseBranch,
			instructions: stripMention(body, bot.id),
			identifier: `${project}/${remote.repo}!${prId}`,
			sessionKey: `azdo:${configured.org}:${repoId}:${prId}`,
			prTitle: extractPrTitle(payload),
			requestedBy:
				typeof displayName === "string" && displayName
					? displayName
					: "unknown",
		};
	}

	/** Let a comment be handled again, e.g. after its session failed to start. */
	forget(ref: AzureDevOpsCommentRef): void {
		this.seen.delete(`${ref.repoId}:${ref.prId}:${ref.commentId}`);
	}

	private prune(now: number): void {
		const windowMs = this.deps.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
		for (const [key, at] of this.seen) {
			if (now - at >= windowMs) this.seen.delete(key);
		}
	}
}

/** Text of the last assistant message in a runner transcript, if any. */
export function lastAssistantText(
	messages: ReadonlyArray<unknown>,
): string | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i] as {
			type?: string;
			message?: { content?: Array<{ type: string; text?: string }> };
		};
		if (message?.type !== "assistant") continue;
		const text = message.message?.content?.find(
			(block) => block.type === "text" && block.text,
		)?.text;
		return text ?? null;
	}
	return null;
}
