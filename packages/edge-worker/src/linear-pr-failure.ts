import type { ILogger } from "cyrus-core";
import type { LinearPullRequestRef } from "./linear-pull-request-session.js";

type Provider = LinearPullRequestRef["provider"] | "unknown";
type Stage =
	| "context"
	| "lookup"
	| "checkout"
	| "start"
	| "run"
	| "stream"
	| "activity"
	| "create"
	| "resume";
const checkoutReasons = {
	"Git status timed out":
		"Git timed out checking the worktree. Check the runner load and retry.",
	"Git status failed":
		"Git could not read the worktree status. Check the repository and runner permissions before retrying.",
	"Setup output blocks update":
		"The PR advanced and setup left local changes. Preserve or move those changes before retrying the update.",
	"Unexpected origin":
		"Check that the fetch and push URLs for origin both match the configured repository.",
	"PR head changed":
		"The branch changed during checkout. Retry from the latest revision.",
	"Branch already in use":
		"The branch is checked out elsewhere. Finish that work before retrying.",
	"Missing worktree":
		"The saved worktree is missing. Start a new session from the review.",
	"Local branch diverged":
		"The local branch differs from the remote. Preserve local commits and reconcile the branch before retrying.",
	"Worktree changed":
		"The checkout has local changes or a different revision. Preserve your work and check the branch before retrying.",
} as const;

export class ReviewFailure extends Error {
	constructor(
		readonly reason:
			| "invalid context"
			| "tracker missing"
			| "activity rejected"
			| "invalid provider response",
	) {
		super(reason);
	}
}
export class CheckoutFailure extends Error {
	constructor(readonly reason: keyof typeof checkoutReasons) {
		super(reason);
	}
}

// Only carry known categories and bounded numeric diagnostics across the
// logging boundary. SDK errors, stderr and command lines can contain secrets.
export function diagnose(error: unknown) {
	if (error instanceof CheckoutFailure || error instanceof ReviewFailure)
		return error.reason;
	const e = error as {
		code?: unknown;
		status?: unknown;
		killed?: unknown;
		stderr?: unknown;
		cause?: { code?: unknown };
	};
	const status =
		e?.status ??
		(typeof e?.stderr === "string"
			? Number(
					/\bHTTP(?:\/\d(?:\.\d)?)?\s+(\d{3})\b/i.exec(
						e.stderr.slice(0, 2048),
					)?.[1],
				)
			: undefined);
	if (
		typeof status === "number" &&
		Number.isInteger(status) &&
		status >= 400 &&
		status <= 599
	)
		return `HTTP ${status}`;
	const code = e?.cause?.code ?? e?.code;
	if (
		e?.killed === true ||
		code === "ETIMEDOUT" ||
		(error instanceof Error &&
			["TimeoutError", "AbortError"].includes(error.name))
	)
		return "timeout";
	if (
		typeof code === "string" &&
		[
			"ENOENT",
			"EACCES",
			"ENOSPC",
			"ENOTFOUND",
			"ECONNREFUSED",
			"ECONNRESET",
			"EAI_AGAIN",
		].includes(code)
	)
		return code;
	if (
		typeof code === "number" &&
		Number.isInteger(code) &&
		code > 0 &&
		code <= 255
	)
		return `exit ${code}`;
	if (error instanceof SyntaxError) return "invalid JSON";
	if (error instanceof TypeError) return "TypeError";
	return "unexpected";
}

export function reportPRFailure(
	logger: ILogger,
	sessionId: string,
	provider: Provider,
	stage: Stage,
	error: unknown,
) {
	const reason = diagnose(error);
	// Logger.error is forwarded to the runtime's configured Sentry reporter.
	const frame =
		error instanceof Error
			? /\b(EdgeWorker|linear-pr-provider|linear-pr-worktree|linear-pull-request-session)\.[jt]s:\d+:\d+\b/.exec(
					error.stack?.split("\n").slice(1).join("\n") ?? "",
				)?.[0]
			: undefined;
	logger.error(`Linear review failed during ${stage}`, {
		provider,
		stage,
		sessionId:
			typeof sessionId === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(sessionId)
				? sessionId
				: "unknown",
		reason,
		frame,
	});
}

export function checkoutAdvice(error: unknown) {
	if (error instanceof CheckoutFailure) return checkoutReasons[error.reason];
	switch (diagnose(error)) {
		case "timeout":
			return "Git timed out. Check the runner’s connection and retry.";
		case "ENOSPC":
			return "The runner is out of disk space. Free space before retrying.";
		case "ENOENT":
			return "Check that Git is installed and the repository and worktree paths exist on the runner.";
		case "EACCES":
			return "Check the runner’s filesystem permissions for the repository and worktree.";
		default:
			return "Git could not prepare the branch. Check repository access and the runner logs before retrying.";
	}
}

export function lookupAdvice(provider: Provider, error: unknown) {
	const name =
		provider === "origin"
			? "Cursor Origin"
			: provider === "gitlab"
				? "GitLab"
				: "GitHub";
	const code = diagnose(error);
	if (code === "ENOENT")
		return provider === "origin"
			? "Install the Origin CLI and run origin auth login on the runner"
			: "Install glab and sign in on the runner for this GitLab host";
	if (code === "invalid JSON")
		return `${name} returned an unreadable response. Check the runner’s provider configuration`;
	if (code === "timeout") return `${name} timed out. Retry in a moment`;
	if (code === "HTTP 401" || code === "HTTP 403")
		return `${name} denied access (${code}). Check the runner’s credentials and repository permissions`;
	if (code === "HTTP 404")
		return `${name} could not find the review (HTTP 404). Check the link and the runner’s access`;
	if (code.startsWith("HTTP "))
		return `${name} returned ${code}. Retry in a moment`;
	if (code.startsWith("exit "))
		return `The ${name} CLI failed (${code}). Check its sign-in and repository access on the runner`;
	return `Could not read the review from ${name}. Check connectivity and the runner logs`;
}
