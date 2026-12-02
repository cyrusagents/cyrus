import type { AzureDevOpsTokenProvider } from "./AzureDevOpsTokenProvider.js";
import type {
	AzureDevOpsComment,
	AzureDevOpsIdentity,
	AzureDevOpsListResponse,
	AzureDevOpsPullRequest,
	AzureDevOpsPullRequestStatus,
	AzureDevOpsThread,
	AzureDevOpsThreadStatus,
} from "./types.js";

const API_HOST = "dev.azure.com";
const API_VERSION = "7.1";
const MAX_RETRY_DELAY_MS = 10_000;

export class AzureDevOpsApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "AzureDevOpsApiError";
	}
}

export interface AzureDevOpsApiClientConfig {
	org: string;
	tokenProvider: AzureDevOpsTokenProvider;
	fetch?: typeof fetch;
	/** Delay before the single retry when the server sends no Retry-After. */
	retryDelayMs?: number;
	/** Per-attempt request timeout in milliseconds (default 30s). */
	timeoutMs?: number;
}

export interface ListPullRequestsFilter {
	sourceRefName?: string;
	targetRefName?: string;
	status?: AzureDevOpsPullRequestStatus;
	top?: number;
}

export interface CreatePullRequestInput {
	sourceRefName: string;
	targetRefName: string;
	title: string;
	description: string;
	isDraft: boolean;
}

export interface UpdatePullRequestInput {
	title?: string;
	description?: string;
	targetRefName?: string;
	isDraft?: boolean;
}

interface RequestOptions {
	body?: unknown;
	query?: Record<string, string | number | undefined>;
	apiVersion?: string;
}

const enc = encodeURIComponent;

/**
 * Minimal Azure DevOps Services REST client for the Git pull request APIs
 * Cyrus needs. Every request goes to https://dev.azure.com/{org}; the
 * Authorization header is never sent anywhere else and never logged.
 */
export class AzureDevOpsApiClient {
	readonly org: string;
	private readonly tokenProvider: AzureDevOpsTokenProvider;
	private readonly fetchImpl: typeof fetch;
	private readonly retryDelayMs: number;
	private readonly timeoutMs: number;

	constructor(config: AzureDevOpsApiClientConfig) {
		this.org = config.org;
		this.tokenProvider = config.tokenProvider;
		this.fetchImpl = config.fetch ?? fetch;
		this.retryDelayMs = config.retryDelayMs ?? 1000;
		this.timeoutMs = config.timeoutMs ?? 30_000;
	}

	get baseUrl(): string {
		return `https://${API_HOST}/${enc(this.org)}`;
	}

	// ==========================================================================
	// Identity
	// ==========================================================================

	async getConnectionData(): Promise<AzureDevOpsIdentity> {
		const data = await this.request<{
			authenticatedUser: {
				id: string;
				providerDisplayName?: string;
				customDisplayName?: string;
			};
		}>("GET", "_apis/connectionData", { apiVersion: "7.1-preview" });
		const user = data.authenticatedUser;
		return {
			id: user.id,
			displayName: user.customDisplayName || user.providerDisplayName || "",
		};
	}

	// ==========================================================================
	// Pull requests
	// ==========================================================================

	getPullRequest(
		project: string,
		repoId: string,
		prId: number,
	): Promise<AzureDevOpsPullRequest> {
		return this.request(
			"GET",
			this.git(project, repoId, `pullrequests/${prId}`),
		);
	}

	async listPullRequests(
		project: string,
		repoId: string,
		filter: ListPullRequestsFilter = {},
	): Promise<AzureDevOpsPullRequest[]> {
		const res = await this.request<
			AzureDevOpsListResponse<AzureDevOpsPullRequest>
		>("GET", this.git(project, repoId, "pullrequests"), {
			query: {
				"searchCriteria.sourceRefName": filter.sourceRefName,
				"searchCriteria.targetRefName": filter.targetRefName,
				"searchCriteria.status": filter.status,
				$top: filter.top,
			},
		});
		return res.value;
	}

	createPullRequest(
		project: string,
		repoId: string,
		input: CreatePullRequestInput,
	): Promise<AzureDevOpsPullRequest> {
		return this.request("POST", this.git(project, repoId, "pullrequests"), {
			body: input,
		});
	}

	updatePullRequest(
		project: string,
		repoId: string,
		prId: number,
		patch: UpdatePullRequestInput,
	): Promise<AzureDevOpsPullRequest> {
		return this.request(
			"PATCH",
			this.git(project, repoId, `pullrequests/${prId}`),
			{ body: patch },
		);
	}

	// ==========================================================================
	// Threads and comments
	// ==========================================================================

	async listThreads(
		project: string,
		repoId: string,
		prId: number,
	): Promise<AzureDevOpsThread[]> {
		const res = await this.request<AzureDevOpsListResponse<AzureDevOpsThread>>(
			"GET",
			this.git(project, repoId, `pullRequests/${prId}/threads`),
		);
		return res.value;
	}

	async listComments(
		project: string,
		repoId: string,
		prId: number,
		threadId: number,
	): Promise<AzureDevOpsComment[]> {
		const res = await this.request<AzureDevOpsListResponse<AzureDevOpsComment>>(
			"GET",
			this.git(
				project,
				repoId,
				`pullRequests/${prId}/threads/${threadId}/comments`,
			),
		);
		return res.value;
	}

	createThread(
		project: string,
		repoId: string,
		prId: number,
		input: { content: string; status?: AzureDevOpsThreadStatus },
	): Promise<AzureDevOpsThread> {
		return this.request(
			"POST",
			this.git(project, repoId, `pullRequests/${prId}/threads`),
			{
				body: {
					comments: [
						{ parentCommentId: 0, content: input.content, commentType: 1 },
					],
					status: input.status ?? "active",
				},
			},
		);
	}

	createComment(
		project: string,
		repoId: string,
		prId: number,
		threadId: number,
		input: { content: string; parentCommentId?: number },
	): Promise<AzureDevOpsComment> {
		return this.request(
			"POST",
			this.git(
				project,
				repoId,
				`pullRequests/${prId}/threads/${threadId}/comments`,
			),
			{
				body: {
					content: input.content,
					parentCommentId: input.parentCommentId ?? 0,
					commentType: 1,
				},
			},
		);
	}

	updateThread(
		project: string,
		repoId: string,
		prId: number,
		threadId: number,
		input: { status: AzureDevOpsThreadStatus },
	): Promise<AzureDevOpsThread> {
		return this.request(
			"PATCH",
			this.git(project, repoId, `pullRequests/${prId}/threads/${threadId}`),
			{ body: input },
		);
	}

	async likeComment(
		project: string,
		repoId: string,
		prId: number,
		threadId: number,
		commentId: number,
	): Promise<void> {
		await this.request(
			"POST",
			this.git(
				project,
				repoId,
				`pullRequests/${prId}/threads/${threadId}/comments/${commentId}/likes`,
			),
		);
	}

	// ==========================================================================
	// Transport
	// ==========================================================================

	private git(project: string, repoId: string, rest: string): string {
		return `${enc(project)}/_apis/git/repositories/${enc(repoId)}/${rest}`;
	}

	private async request<T>(
		method: string,
		path: string,
		options: RequestOptions = {},
	): Promise<T> {
		const url = new URL(`${this.baseUrl}/${path}`);
		for (const [name, value] of Object.entries(options.query ?? {})) {
			if (value !== undefined) url.searchParams.set(name, String(value));
		}
		url.searchParams.set("api-version", options.apiVersion ?? API_VERSION);
		if (url.protocol !== "https:" || url.hostname !== API_HOST) {
			throw new Error(
				`Refusing to send Azure DevOps credentials to ${url.origin}`,
			);
		}

		const headers: Record<string, string> = {
			Authorization: await this.tokenProvider.getAuthHeader(),
			Accept: "application/json",
		};
		if (options.body !== undefined) {
			headers["Content-Type"] = "application/json";
		}
		const body =
			options.body === undefined ? undefined : JSON.stringify(options.body);

		for (let attempt = 0; ; attempt++) {
			let res: Response;
			try {
				res = await this.fetchImpl(url, {
					method,
					headers,
					body,
					signal: AbortSignal.timeout(this.timeoutMs),
				});
			} catch (error) {
				if (
					error instanceof Error &&
					(error.name === "TimeoutError" || error.name === "AbortError")
				) {
					throw new AzureDevOpsApiError(
						0,
						`Azure DevOps ${method} ${url.pathname} timed out after ${this.timeoutMs}ms`,
					);
				}
				throw error;
			}
			if (res.ok) {
				const text = await res.text();
				// 203 + HTML sign-in page is how Azure DevOps rejects a bad PAT on some endpoints
				if (res.status === 203) {
					throw toAuthError(method, url, res.status, text);
				}
				if (!text) return undefined as T;
				try {
					return JSON.parse(text) as T;
				} catch {
					throw toAuthError(method, url, res.status, text);
				}
			}
			// POST is not idempotent: only 429 (request not processed) is safe to retry
			const retryable =
				res.status === 429 ||
				(res.status >= 500 && (method === "GET" || method === "PATCH"));
			if (retryable && attempt === 0) {
				await res.text().catch(() => undefined); // release the connection
				await sleep(this.retryDelay(res));
				continue;
			}
			throw await toError(method, url, res);
		}
	}

	private retryDelay(res: Response): number {
		// HTTP-date Retry-After values are not parsed and fall back to retryDelayMs
		const raw = res.headers.get("Retry-After");
		const seconds = raw === null ? Number.NaN : Number(raw);
		return Number.isFinite(seconds) && seconds >= 0
			? Math.min(seconds * 1000, MAX_RETRY_DELAY_MS)
			: this.retryDelayMs;
	}
}

async function toError(
	method: string,
	url: URL,
	res: Response,
): Promise<AzureDevOpsApiError> {
	const detail = (await res.text().catch(() => "")).slice(0, 500);
	return buildError(method, url, res.status, detail);
}

/** A "successful" response that is not JSON: treat as an auth failure. */
function toAuthError(
	method: string,
	url: URL,
	status: number,
	text: string,
): AzureDevOpsApiError {
	return buildError(method, url, status, text.slice(0, 500), true);
}

function buildError(
	method: string,
	url: URL,
	status: number,
	detail: string,
	authHint = false,
): AzureDevOpsApiError {
	const hint =
		authHint || status === 401 || status === 403 || status === 203
			? " (PAT expired or missing Code (Read & Write) / Pull Request Threads (Read & Write) scope)"
			: "";
	return new AzureDevOpsApiError(
		status,
		`Azure DevOps ${method} ${url.pathname} failed: ${status}${hint}${detail ? ` - ${detail}` : ""}`,
	);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
