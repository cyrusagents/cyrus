import type { FastifyInstance } from "fastify";

// ============================================================================
// REST resources (subset of the Azure DevOps Git API 7.1 we use)
// ============================================================================

export interface AzureDevOpsIdentityRef {
	id: string;
	displayName?: string;
	uniqueName?: string;
}

export interface AzureDevOpsRepository {
	id: string;
	name: string;
	remoteUrl?: string;
	webUrl?: string;
	project: { id?: string; name: string };
}

export type AzureDevOpsPullRequestStatus =
	| "active"
	| "abandoned"
	| "completed"
	| "all";

export interface AzureDevOpsPullRequest {
	pullRequestId: number;
	title: string;
	description?: string;
	status: AzureDevOpsPullRequestStatus;
	isDraft?: boolean;
	sourceRefName: string;
	targetRefName: string;
	createdBy?: AzureDevOpsIdentityRef;
	repository: AzureDevOpsRepository;
	url?: string;
}

export type AzureDevOpsThreadStatus =
	| "active"
	| "fixed"
	| "wontFix"
	| "closed"
	| "byDesign"
	| "pending";

export interface AzureDevOpsComment {
	id: number;
	parentCommentId?: number;
	content?: string;
	commentType?: string;
	author?: AzureDevOpsIdentityRef;
	publishedDate?: string;
	isDeleted?: boolean;
}

export interface AzureDevOpsThread {
	id: number;
	status?: AzureDevOpsThreadStatus;
	comments: AzureDevOpsComment[];
	isDeleted?: boolean;
}

export interface AzureDevOpsIdentity {
	id: string;
	displayName: string;
}

export interface AzureDevOpsListResponse<T> {
	count: number;
	value: T[];
}

// ============================================================================
// Service hook payload: "Pull request commented on"
// ============================================================================

export const PR_COMMENT_EVENT_TYPE =
	"ms.vss-code.git-pullrequest-comment-event";

export interface AzureDevOpsPrCommentPayload {
	eventType: string;
	resource: {
		comment: AzureDevOpsComment & {
			_links?: {
				self?: { href: string };
				threads?: { href: string };
			};
		};
		pullRequest: {
			pullRequestId: number;
			title?: string;
			sourceRefName: string;
			targetRefName: string;
			repository: AzureDevOpsRepository;
		};
	};
}

// ============================================================================
// Transport
// ============================================================================

export interface AzureDevOpsEventTransportConfig {
	fastifyServer: FastifyInstance;
	/** Expected value of the X-Cyrus-Webhook-Secret header */
	secret: string;
}

export interface AzureDevOpsEventTransportEvents {
	event: (payload: AzureDevOpsPrCommentPayload) => void;
	error: (error: Error) => void;
}
