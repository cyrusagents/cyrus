import type { AzureDevOpsApiClient } from "./AzureDevOpsApiClient.js";

/** Identifies one comment on an Azure DevOps pull request thread. */
export interface AzureDevOpsCommentRef {
	org: string;
	project: string;
	repoId: string;
	prId: number;
	threadId: number;
	commentId: number;
}

/** Acknowledges and answers PR comments that started a Cyrus session. */
export class AzureDevOpsCommentService {
	constructor(
		private readonly clientForOrg: (org: string) => AzureDevOpsApiClient,
	) {}

	// async so a missing client (no PAT) rejects instead of throwing synchronously
	async likeComment(ref: AzureDevOpsCommentRef): Promise<void> {
		await this.clientForOrg(ref.org).likeComment(
			ref.project,
			ref.repoId,
			ref.prId,
			ref.threadId,
			ref.commentId,
		);
	}

	async replyInThread(
		ref: AzureDevOpsCommentRef,
		content: string,
	): Promise<void> {
		await this.clientForOrg(ref.org).createComment(
			ref.project,
			ref.repoId,
			ref.prId,
			ref.threadId,
			{ content, parentCommentId: ref.commentId },
		);
	}
}
