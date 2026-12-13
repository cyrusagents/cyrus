import { lstatSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { GitHubTokenStore, getDefaultReposDir } from "cyrus-core";
import type {
	ApiResponse,
	DeleteRepositoryPayload,
	RepositoryPayload,
} from "../types.js";
import {
	CLONE_ERROR_DETAILS,
	CLONE_ERROR_HTTP_STATUS,
	CLONE_PROTOCOL_VERSION,
	type CloneErrorCategory,
	type CloneRequest,
	type CloneResult,
	getRepositoryCloneManager,
	isValidRepositoryName,
	normalizeRepoUrl,
	type RepositoryCloneManager,
	redactRepoUrl,
} from "./repositoryClone.js";

/**
 * Extract repository name from URL
 */
function getRepoNameFromUrl(repoUrl: string): string {
	// Handle URLs like: https://github.com/user/repo.git or git@github.com:user/repo.git
	const match = repoUrl.match(/[/:]([^/:]+?)(\.git)?\/?$/);
	if (match?.[1]) {
		return match[1];
	}
	// Fallback: use last part of URL
	return basename(repoUrl, ".git");
}

export type CloneMode = "ensure" | "status" | "legacy";

function cloneError(category: CloneErrorCategory): ApiResponse {
	return {
		success: false,
		error: category,
		category,
		details: CLONE_ERROR_DETAILS[category],
		httpStatus: CLONE_ERROR_HTTP_STATUS[category],
	};
}

/** Previous human-readable `error` strings, kept for legacy (mode-less) callers. */
const LEGACY_ERROR_MESSAGES: Partial<Record<CloneErrorCategory, string>> = {
	invalid_repository_url: "Repository URL is required",
	invalid_repository_name: "Invalid repository name",
	destination_conflict: "Directory exists but is not a Git repository",
	clone_verification_failed: "Repository clone verification failed",
	internal_error: "Repository operation failed",
};

function legacyError(category: CloneErrorCategory): ApiResponse {
	return {
		success: false,
		error: LEGACY_ERROR_MESSAGES[category] ?? "Failed to clone repository",
		details: CLONE_ERROR_DETAILS[category],
		category,
	};
}

interface ParsedRequest {
	request: CloneRequest;
	manager: RepositoryCloneManager;
}

function parseRequest(
	payload: RepositoryPayload,
	cyrusHome: string,
	managerOverride?: RepositoryCloneManager,
): ParsedRequest | CloneErrorCategory {
	if (!payload || typeof payload !== "object") return "invalid_request";
	const normalized = normalizeRepoUrl(payload.repository_url);
	if (!normalized) return "invalid_repository_url";
	const name =
		payload.repository_name === undefined || payload.repository_name === ""
			? getRepoNameFromUrl(payload.repository_url)
			: payload.repository_name;
	if (!isValidRepositoryName(name)) return "invalid_repository_name";

	// Clone with plain `git clone` when cyrus-hosted has pushed per-installation
	// GitHub tokens (cloud runtime), so auth flows through the Cyrus git
	// credential helper, which resolves the token for the repo's OWN org —
	// `gh repo clone` would authenticate with gh's stored login (the first
	// org's token) and fail for repos added from a different org. Without
	// pushed tokens (self-host), use `gh repo clone` with the user's own gh
	// authentication.
	const tokenStore = new GitHubTokenStore(cyrusHome);
	const useGit = Boolean(
		tokenStore.getTokenForRepoUrl(payload.repository_url) ??
			tokenStore.getFallbackToken(),
	);
	const manager =
		managerOverride ?? getRepositoryCloneManager(getDefaultReposDir(cyrusHome));
	return {
		request: { name, url: payload.repository_url.trim(), normalized, useGit },
		manager,
	};
}

function protocolResponse(
	parsed: ParsedRequest,
	result: CloneResult,
): ApiResponse {
	if (!result.ok) return cloneError(result.category);
	const { request, manager } = parsed;
	const messages = {
		pending: "Repository clone in progress",
		missing: "Repository is not cloned",
		verified: "Repository already exists",
		cloned: "Repository cloned successfully",
	} as const;
	return {
		success: true,
		message: messages[result.action],
		data: {
			action: result.action,
			name: request.name,
			path:
				result.action === "verified" || result.action === "cloned"
					? manager.destinationFor(request.name)
					: undefined,
			repository_url: redactRepoUrl(request.url),
			clone_protocol: CLONE_PROTOCOL_VERSION,
			...(result.reason ? { reason: result.reason } : {}),
			...(result.startedAt ? { started_at: result.startedAt } : {}),
		},
	};
}

/**
 * Resolve the clone mode for `POST /api/update/repository`. Returns null for
 * an unsupported value.
 */
export function resolveCloneMode(payload: unknown): CloneMode | null {
	const mode =
		payload && typeof payload === "object"
			? (payload as { clone_mode?: unknown }).clone_mode
			: undefined;
	if (mode === undefined || mode === null) return "legacy";
	if (mode === "ensure" || mode === "status") return mode;
	return null;
}

/**
 * Handle repository cloning or verification (`POST /api/update/repository`).
 *
 * - `clone_mode: "ensure"` starts or joins a background clone and returns
 *   promptly with `action: pending|verified|cloned`.
 * - `clone_mode: "status"` only checks (`pending|missing|verified|cloned`).
 * - No `clone_mode` (legacy callers) clones synchronously and returns
 *   `verified|cloned`, using the same atomic staging pipeline.
 *
 * Clones land in `<repos dir>/<repository_name>` (default ~/.cyrus/repos,
 * overridable via CYRUS_REPOS_DIR).
 */
export async function handleRepository(
	payload: RepositoryPayload,
	cyrusHome: string,
	options: { mode?: CloneMode; manager?: RepositoryCloneManager } = {},
): Promise<ApiResponse> {
	const mode = options.mode ?? resolveCloneMode(payload);
	if (mode === null) return cloneError("invalid_clone_mode");
	const fail = mode === "legacy" ? legacyError : cloneError;

	try {
		const parsed = parseRequest(payload, cyrusHome, options.manager);
		if (typeof parsed === "string") return fail(parsed);
		const { request, manager } = parsed;

		if (mode === "status") {
			return protocolResponse(parsed, await manager.status(request));
		}

		const started = await manager.ensure(request);
		if (mode === "ensure") return protocolResponse(parsed, started.result);

		// Legacy: wait for the clone to finish.
		// Without a running job the checkout was already there: "verified", as
		// legacy runtimes always reported for an existing repository.
		const result: CloneResult = started.job
			? await started.job
			: started.result.ok
				? { ok: true, action: "verified" }
				: started.result;
		if (!result.ok) return legacyError(result.category);
		const response = protocolResponse(parsed, result);
		if (response.success && response.data) {
			delete response.data.clone_protocol;
		}
		return response;
	} catch {
		console.error("[RepositoryClone] request failed: internal_error");
		return fail("internal_error");
	}
}

/**
 * `POST /api/update/repository/status`: always a read-only check, whatever
 * `clone_mode` the payload carries. Its existence is the capability signal
 * for the clone protocol (legacy runtimes answer 404).
 */
export async function handleRepositoryStatus(
	payload: RepositoryPayload,
	cyrusHome: string,
	options: { manager?: RepositoryCloneManager } = {},
): Promise<ApiResponse> {
	return handleRepository(payload, cyrusHome, { ...options, mode: "status" });
}

/** A real directory (not a symlink); null when absent. Throws on other lstat errors. */
function realDirectory(path: string): boolean | null {
	try {
		return lstatSync(path).isDirectory();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

function deleteError(error: string, category: CloneErrorCategory): ApiResponse {
	return {
		success: false,
		error,
		category,
		details: CLONE_ERROR_DETAILS[category],
	};
}

/**
 * Handle repository deletion
 * - Cancels a clone still running for the name (it can never publish after)
 * - Removes the repository directory `<repos dir>/<repo-name>`
 * - Removes worktrees from ~/.cyrus/workspaces/<linear-team-key>/<repo-name>
 * Symlinks are never followed; quarantined clone residue is never touched.
 */
export async function handleRepositoryDelete(
	payload: DeleteRepositoryPayload,
	cyrusHome: string,
	options: { manager?: RepositoryCloneManager } = {},
): Promise<ApiResponse> {
	const repoName = payload?.repository_name;
	if (!isValidRepositoryName(repoName)) {
		return deleteError("Invalid repository name", "invalid_repository_name");
	}
	const reposDir = getDefaultReposDir(cyrusHome);
	const repoPath = join(reposDir, repoName);
	const manager = options.manager ?? getRepositoryCloneManager(reposDir);

	const cancelledClone = await manager.beginDelete(repoName);
	if (cancelledClone === "busy")
		return deleteError("Repository destination busy", "destination_conflict");
	try {
		const repoState = realDirectory(repoPath);
		if (repoState === null) {
			return {
				success: true,
				message: "Repository does not exist (already deleted)",
				data: {
					name: repoName,
					action: "skipped",
					cancelled_clone: cancelledClone,
				},
			};
		}
		if (!repoState) {
			// A symlink or file: deleting would act on something we do not own.
			return deleteError(
				"Repository path is not a directory",
				"destination_conflict",
			);
		}
		rmSync(repoPath, { recursive: true, force: true });

		const deletedWorktrees: string[] = [];
		const teamKey = payload.linear_team_key;
		if (teamKey && isValidRepositoryName(teamKey)) {
			const teamDir = join(cyrusHome, "workspaces", teamKey);
			const teamRepoDir = join(teamDir, repoName);
			try {
				if (realDirectory(teamDir) && realDirectory(teamRepoDir)) {
					rmSync(teamRepoDir, { recursive: true, force: true });
					deletedWorktrees.push(teamRepoDir);
				}
			} catch {
				// Not fatal: the repository itself is already deleted.
				console.warn("[RepositoryClone] worktree cleanup failed");
			}
		}

		return {
			success: true,
			message: "Repository deleted successfully",
			data: {
				name: repoName,
				path: repoPath,
				action: "deleted",
				cancelled_clone: cancelledClone,
				worktrees_deleted: deletedWorktrees,
			},
		};
	} catch {
		console.error("[RepositoryClone] delete failed: internal_error");
		return deleteError(
			"Failed to delete repository directory",
			"internal_error",
		);
	} finally {
		manager.endDelete(repoName);
	}
}
