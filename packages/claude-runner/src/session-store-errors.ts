/**
 * Typed failures for the remote Claude session store (CYPACK-1676).
 *
 * Before this existed, a session-store deadline surfaced as a bare
 * `AbortError`, which ClaudeRunner reported as `user_abort`, and a stalled
 * restore left the Linear session at "Getting started". Every transport or
 * protocol failure from {@link HttpSessionStore} is now a
 * `SessionStoreError` carrying the operation, the stage that failed and the
 * original cause, and its `name` is deliberately NOT `AbortError`.
 *
 * Nothing here may contain transcript content, tokens or credentials.
 */

export type SessionStoreOperation =
	| "load"
	| "append"
	| "delete"
	| "list-sessions"
	| "list-subkeys"
	| "restore-manifest"
	| "restore-page"
	| "restore-chunk";

/**
 * Where in a request the failure happened.
 * - `admission`: waiting for a restore concurrency slot.
 * - `headers`:   before an HTTP response arrived (connect, send, server time).
 * - `body`:      after response headers, while reading the body.
 * - `parse`:     the body was not valid JSON.
 * - `validate`:  the response violated the restore protocol (count, order,
 *                length or hash checks).
 * - `sdk_deadline`: the Claude SDK's own per-call store deadline fired.
 */
export type SessionStoreStage =
	| "admission"
	| "headers"
	| "body"
	| "parse"
	| "validate"
	| "sdk_deadline";

export type SessionStoreErrorCode =
	/** A request or the overall restore budget ran out. */
	| "timeout"
	/** The caller (runner stop) cancelled the request. */
	| "aborted"
	/** Network failure before or during the response. */
	| "network"
	/** Non-2xx response not covered by a more specific code. */
	| "http"
	/** The transcript (or one entry) is too large for this path. */
	| "too_large"
	/** The transcript was deleted/reset during the restore. */
	| "conflict"
	/** The server or response broke the restore protocol. */
	| "protocol";

export interface SessionStoreErrorInit {
	code: SessionStoreErrorCode;
	operation: SessionStoreOperation;
	stage: SessionStoreStage;
	/** HTTP status, when a response was received. */
	status?: number;
	/** Server-provided machine-readable error (e.g. `session_restore_too_large`). */
	serverError?: string;
	/** Correlation id sent as `X-Cyrus-Request-Id`. */
	requestId?: string;
	/** Correlation id shared by every request of one restore. */
	restoreId?: string;
	/** Time spent in the failing request or restore, in ms. */
	elapsedMs?: number;
	/** Deadline that fired, in ms, for `timeout`. */
	deadlineMs?: number;
	cause?: unknown;
}

export class SessionStoreError extends Error {
	readonly code: SessionStoreErrorCode;
	readonly operation: SessionStoreOperation;
	readonly stage: SessionStoreStage;
	readonly status?: number;
	readonly serverError?: string;
	readonly requestId?: string;
	readonly restoreId?: string;
	readonly elapsedMs?: number;
	readonly deadlineMs?: number;

	constructor(message: string, init: SessionStoreErrorInit) {
		super(
			message,
			init.cause === undefined ? undefined : { cause: init.cause },
		);
		this.name = "SessionStoreError";
		this.code = init.code;
		this.operation = init.operation;
		this.stage = init.stage;
		this.status = init.status;
		this.serverError = init.serverError;
		this.requestId = init.requestId;
		this.restoreId = init.restoreId;
		this.elapsedMs = init.elapsedMs;
		this.deadlineMs = init.deadlineMs;
	}

	/** Whether retrying the same idempotent request could succeed. */
	get retryable(): boolean {
		if (this.code === "timeout" || this.code === "network") return true;
		if (this.code === "http" && this.status !== undefined) {
			return [429, 500, 502, 503, 504].includes(this.status);
		}
		return false;
	}

	/** Privacy-safe structured fields for logs and telemetry. */
	toLogFields(): Record<string, string | number | boolean | undefined> {
		return {
			code: this.code,
			operation: this.operation,
			stage: this.stage,
			status: this.status,
			serverError: this.serverError,
			requestId: this.requestId,
			restoreId: this.restoreId,
			elapsedMs: this.elapsedMs,
			deadlineMs: this.deadlineMs,
		};
	}
}

export function isSessionStoreError(
	value: unknown,
): value is SessionStoreError {
	return (
		value instanceof SessionStoreError ||
		(value instanceof Error &&
			value.name === "SessionStoreError" &&
			typeof (value as { operation?: unknown }).operation === "string")
	);
}

const SDK_STORE_DEADLINE =
	/^SessionStore\.(load|listSubkeys|listSessions)\(\) timed out after (\d+)ms/;

/**
 * Finds the session-store failure behind an error thrown out of the Claude
 * SDK, following `cause` chains. Also recognises the SDK's own per-call
 * store deadline (`SessionStore.load() timed out after Nms ...`), which the
 * SDK raises as a plain Error.
 */
export function findSessionStoreError(
	error: unknown,
): SessionStoreError | undefined {
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current; depth++) {
		if (isSessionStoreError(current)) return current;
		if (current instanceof Error) {
			const match = SDK_STORE_DEADLINE.exec(current.message);
			if (match) {
				const method = match[1];
				return new SessionStoreError(
					"Claude SDK session-store deadline exceeded while restoring the session",
					{
						code: "timeout",
						operation:
							method === "listSubkeys"
								? "list-subkeys"
								: method === "listSessions"
									? "list-sessions"
									: "load",
						stage: "sdk_deadline",
						deadlineMs: Number(match[2]),
						cause: current,
					},
				);
			}
			current = (current as { cause?: unknown }).cause;
			continue;
		}
		return undefined;
	}
	return undefined;
}

/**
 * One-paragraph, user-facing explanation of a failed session restore, for
 * the Linear activity timeline. Contains no transcript content or secrets.
 */
export function describeSessionRestoreFailure(
	error: SessionStoreError,
): string {
	const what =
		error.code === "timeout"
			? error.stage === "body"
				? "the session store sent a response but did not finish sending the transcript before the deadline"
				: error.stage === "admission"
					? "the restore waited too long for a free restore slot"
					: error.stage === "sdk_deadline"
						? "the Claude SDK's session-store deadline expired"
						: "the session store did not respond before the deadline"
			: error.code === "too_large"
				? "the saved session is too large for this restore path"
				: error.code === "conflict"
					? "the saved session was deleted or reset while it was being restored"
					: error.code === "protocol"
						? "the session store returned an incomplete or inconsistent transcript"
						: error.code === "network"
							? "the session store could not be reached"
							: error.code === "aborted"
								? "the restore was cancelled"
								: `the session store returned HTTP ${error.status ?? "error"}`;
	const next =
		error.code === "too_large"
			? "Upgrade Cyrus to a version that supports paged session restore, then send a new message to retry."
			: "Send a new message to retry. If this keeps happening, check the Cyrus logs for the restore id below.";
	const ids = [
		`operation: ${error.operation}`,
		`stage: ${error.stage}`,
		error.elapsedMs !== undefined
			? `after ${Math.round(error.elapsedMs)} ms`
			: undefined,
		error.restoreId ? `restore id: ${error.restoreId}` : undefined,
		error.requestId ? `request id: ${error.requestId}` : undefined,
	]
		.filter(Boolean)
		.join(", ");
	return `Could not restore the previous Claude session: ${what}. No partial history was used, and Claude was not started. ${next}\n\n(${ids})`;
}
