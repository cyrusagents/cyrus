import { createHash, randomUUID } from "node:crypto";
import type {
	SessionKey,
	SessionStore,
	SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk";
import type { ILogger } from "cyrus-core";
import {
	SessionStoreError,
	type SessionStoreErrorCode,
	type SessionStoreOperation,
} from "./session-store-errors.js";

/**
 * HTTP-backed Claude Agent SDK SessionStore.
 *
 * Mirrors session transcripts from an edge-worker / ClaudeRunner to the
 * Cyrus hosted control plane, which persists them in a per-team Supabase
 * table.
 *
 * References (CYPACK-1121):
 *   - SDK session-storage contract & lifecycle:
 *     https://code.claude.com/docs/en/agent-sdk/session-storage
 *   - Reference adapters + behavioral conformance suite:
 *     https://github.com/anthropics/claude-agent-sdk-typescript/tree/main/examples/session-stores
 *
 * Every request carries two pieces of identity, provided by the edge's
 * environment:
 *
 *   - `Authorization: Bearer <CYRUS_API_KEY>` — proves the caller holds the
 *     team's API key.
 *   - `X-Cyrus-Team-Id:  <CYRUS_TEAM_ID>`    — names the team the request
 *     belongs to.
 *
 * Wire protocol (all POST, JSON body):
 *
 *   POST {baseUrl}/api/sessions/append        { projectKey, sessionId, subpath?, entries }
 *   POST {baseUrl}/api/sessions/list-sessions { projectKey }                                -> { sessions: [{ sessionId, mtime }] }
 *   POST {baseUrl}/api/sessions/delete        { projectKey, sessionId, subpath? }
 *   POST {baseUrl}/api/sessions/list-subkeys  { projectKey, sessionId }                     -> { subpaths: string[] }
 *
 * Restore (`load`) uses the bounded, paged protocol (CYPACK-1676):
 *
 *   POST {baseUrl}/api/sessions/restore/manifest { projectKey, sessionId, subpath? }
 *        -> { protocol: 1, exists: false } | { protocol: 1, exists: true, cursor, entryCount, totalBytes }
 *   POST {baseUrl}/api/sessions/restore/page     { ...key, cursor }
 *        -> { entries, rowCount, byteCount, firstId, lastId, nextCursor } | { oversized } | { done }
 *   POST {baseUrl}/api/sessions/restore/chunk    { ...key, cursor, entryId, offset }
 *        -> { chunk (base64), totalBytes, sha256, nextOffset, nextCursor, complete }
 *
 * Each response is at most 2 MiB. The worker assembles the whole transcript,
 * verifies count, order, byte totals and oversized-entry hashes, and only
 * then returns it to the SDK. A restore never returns partial history: any
 * failure throws a typed {@link SessionStoreError}.
 *
 * Servers that predate the paged protocol (manifest route 404s) are served by
 * the legacy single-response load:
 *
 *   POST {baseUrl}/api/sessions/load          { projectKey, sessionId, subpath? }          -> { entries: SessionStoreEntry[] | null }
 */
export interface HttpSessionStoreOptions {
	/** Base URL of the control-plane, e.g. "https://app.atcyrus.com". */
	baseUrl: string;
	/** Team-scoped API key. Sent as `Authorization: Bearer <apiKey>`. */
	apiKey: string;
	/**
	 * Team id this edge belongs to. Sent as `X-Cyrus-Team-Id: <teamId>`.
	 * The server verifies the bearer token actually belongs to this team.
	 */
	teamId: string;
	/**
	 * Optional fetch override — primarily for tests. Defaults to the global
	 * `fetch`. Signature intentionally matches `globalThis.fetch`.
	 */
	fetch?: typeof fetch;
	/** Optional logger; defaults to a silent no-op. */
	logger?: ILogger;
	/**
	 * Per-request deadline in ms, covering response headers AND body.
	 * Defaults to 15_000.
	 */
	timeoutMs?: number;
	/**
	 * Overall deadline for one `load()` (all pages, retries and time spent
	 * waiting for a restore slot). Defaults to 120_000.
	 */
	restoreBudgetMs?: number;
	/**
	 * Maximum restore HTTP requests in flight per store (shared by all
	 * sessions on this worker). Defaults to 2.
	 */
	maxConcurrentRestoreRequests?: number;
	/** Attempts per idempotent restore request. Defaults to 3. */
	maxRestoreAttempts?: number;
	/** Base retry backoff in ms (doubles per attempt, plus jitter). Defaults to 250. */
	retryBaseDelayMs?: number;
	/** Largest single entry the worker will reassemble. Defaults to 64 MiB. */
	maxEntryBytes?: number;
	/**
	 * How long a "server has no paged restore" result is trusted before the
	 * worker probes again, in ms. Defaults to 60_000. Kept short because
	 * Hosted can be upgraded under a long-running worker (CYPACK-1676).
	 */
	legacyProbeTtlMs?: number;
}

/**
 * Per-run context for a store view. Lets ClaudeRunner cancel restore
 * requests when the session is stopped and observe restore telemetry,
 * without changing the SDK's `SessionStore` contract.
 */
export interface SessionStoreRunContext {
	/** Aborting cancels in-flight store requests made through this view. */
	signal?: AbortSignal;
	/** Privacy-safe restore telemetry (no payloads, no secrets). */
	onEvent?: (event: SessionStoreRestoreEvent) => void;
}

export type SessionStoreRestoreEvent =
	| {
			type: "restore_completed";
			restoreId: string;
			key: string;
			protocol: "paged" | "legacy";
			entryCount: number;
			totalBytes: number;
			pages: number;
			chunks: number;
			retries: number;
			admissionMs: number;
			manifestMs: number;
			totalMs: number;
	  }
	| {
			type: "restore_failed";
			restoreId: string;
			key: string;
			protocol: "paged" | "legacy";
			error: SessionStoreError;
			pages: number;
			retries: number;
			totalMs: number;
	  };

/** A `SessionStore` that can hand out per-run views. */
export interface RunScopedSessionStore extends SessionStore {
	withRunContext(context: SessionStoreRunContext): SessionStore;
	/** Overall restore deadline; the SDK's per-call deadline must exceed it. */
	readonly restoreBudgetMs: number;
}

export function isRunScopedSessionStore(
	store: SessionStore | undefined,
): store is RunScopedSessionStore {
	return (
		!!store &&
		typeof (store as Partial<RunScopedSessionStore>).withRunContext ===
			"function"
	);
}

type JsonBody = Record<string, unknown>;

/**
 * Header name used to identify the team. Extracted as a module-level
 * constant so tests and any future alternate transport stay in sync.
 */
export const CYRUS_TEAM_ID_HEADER = "X-Cyrus-Team-Id";
/** Per-request correlation id (also tags/cancels the Postgres backend). */
export const CYRUS_REQUEST_ID_HEADER = "X-Cyrus-Request-Id";
/** Correlation id shared by all requests of one restore. */
export const CYRUS_RESTORE_ID_HEADER = "X-Cyrus-Restore-Id";

const RESTORE_PROTOCOL_VERSION = 1;
/** Restarts of a restore after a concurrent delete/reset (409). */
const MAX_CONFLICT_RESTARTS = 1;

type RequestContext = {
	signal?: AbortSignal;
	deadlineAt?: number;
	restoreId?: string;
};

type Paged = {
	manifest:
		| { protocol: number; exists: false }
		| {
				protocol: number;
				exists: true;
				cursor: string;
				entryCount: number;
				totalBytes: number;
		  };
	page: {
		protocol: number;
		done?: boolean;
		oversized?: { entryId: number; bytes: number };
		entries?: unknown[];
		rowCount?: number;
		byteCount?: number;
		firstId?: number;
		lastId?: number;
		nextCursor?: string | null;
	};
	chunk: {
		protocol: number;
		chunk: string;
		totalBytes: number;
		sha256: string | null;
		nextOffset: number | null;
		nextCursor: string | null;
		complete: boolean;
	};
};

class LegacyServer extends Error {}

/** FIFO counting semaphore with abort + deadline support. */
class Admission {
	private active = 0;
	private readonly waiters: Array<() => void> = [];
	constructor(private readonly limit: number) {}

	async acquire(signal: AbortSignal | undefined, deadlineAt: number) {
		if (this.active < this.limit && this.waiters.length === 0) {
			this.active++;
			return;
		}
		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const grant = () => {
				if (settled) return;
				settled = true;
				cleanup();
				this.active++;
				resolve();
			};
			const fail = (err: Error) => {
				if (settled) return;
				settled = true;
				cleanup();
				const i = this.waiters.indexOf(grant);
				if (i >= 0) this.waiters.splice(i, 1);
				reject(err);
			};
			const onAbort = () => fail(new Error("aborted"));
			const timer = setTimeout(
				() => fail(new Error("deadline")),
				Math.max(0, deadlineAt - Date.now()),
			);
			const cleanup = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			};
			if (signal?.aborted) return fail(new Error("aborted"));
			signal?.addEventListener("abort", onAbort, { once: true });
			this.waiters.push(grant);
		});
	}

	release() {
		this.active--;
		const next = this.waiters.shift();
		if (next) next();
	}
}

type InflightLoad = {
	promise: Promise<SessionStoreEntry[] | null>;
	controller: AbortController;
	subscribers: number;
};

export class HttpSessionStore implements RunScopedSessionStore {
	private readonly baseUrl: string;
	private readonly apiKey: string;
	private readonly teamId: string;
	private readonly fetchImpl: typeof fetch;
	private readonly logger: ILogger | undefined;
	private readonly timeoutMs: number;
	readonly restoreBudgetMs: number;
	private readonly maxRestoreAttempts: number;
	private readonly retryBaseDelayMs: number;
	private readonly maxEntryBytes: number;
	private readonly admission: Admission;
	private readonly inflightLoads = new Map<string, InflightLoad>();
	private readonly legacyProbeTtlMs: number;
	/**
	 * Until when to skip the paged probe because the manifest route last
	 * answered 404. Expires (and is cleared early on a legacy 413), so a
	 * worker that started against an older Hosted moves to paged restore
	 * after Hosted is upgraded, without a restart.
	 */
	private legacyUntil = 0;

	constructor(opts: HttpSessionStoreOptions) {
		if (!opts.baseUrl) throw new Error("HttpSessionStore: baseUrl required");
		if (!opts.apiKey) throw new Error("HttpSessionStore: apiKey required");
		if (!opts.teamId) throw new Error("HttpSessionStore: teamId required");
		// Strip trailing slash so path concat is predictable.
		this.baseUrl = opts.baseUrl.replace(/\/$/, "");
		this.apiKey = opts.apiKey;
		this.teamId = opts.teamId;
		this.fetchImpl = opts.fetch ?? fetch;
		this.logger = opts.logger;
		this.timeoutMs = opts.timeoutMs ?? 15_000;
		this.restoreBudgetMs = opts.restoreBudgetMs ?? 120_000;
		this.maxRestoreAttempts = Math.max(1, opts.maxRestoreAttempts ?? 3);
		this.retryBaseDelayMs = opts.retryBaseDelayMs ?? 250;
		this.maxEntryBytes = opts.maxEntryBytes ?? 64 * 1024 * 1024;
		this.legacyProbeTtlMs = Math.max(0, opts.legacyProbeTtlMs ?? 60_000);
		this.admission = new Admission(
			Math.max(1, opts.maxConcurrentRestoreRequests ?? 2),
		);
	}

	/** A view of this store bound to one runner's stop signal and telemetry. */
	withRunContext(context: SessionStoreRunContext): SessionStore {
		return {
			append: (key, entries) => this.appendWith(key, entries, context),
			load: (key) => this.loadWith(key, context),
			listSessions: (projectKey) => this.listSessionsWith(projectKey, context),
			delete: (key) => this.deleteWith(key, context),
			listSubkeys: (key) => this.listSubkeysWith(key, context),
		};
	}

	append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
		return this.appendWith(key, entries, {});
	}

	load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
		return this.loadWith(key, {});
	}

	listSessions(
		projectKey: string,
	): Promise<Array<{ sessionId: string; mtime: number }>> {
		return this.listSessionsWith(projectKey, {});
	}

	delete(key: SessionKey): Promise<void> {
		return this.deleteWith(key, {});
	}

	listSubkeys(key: {
		projectKey: string;
		sessionId: string;
	}): Promise<string[]> {
		return this.listSubkeysWith(key, {});
	}

	private async appendWith(
		key: SessionKey,
		entries: SessionStoreEntry[],
		context: SessionStoreRunContext,
	): Promise<void> {
		if (entries.length === 0) return;
		// Appends are not idempotent, so they are never retried here.
		await this.post(
			"append",
			"/api/sessions/append",
			{ ...keyBody(key), entries },
			{ signal: context.signal },
		);
	}

	private async listSessionsWith(
		projectKey: string,
		context: SessionStoreRunContext,
	): Promise<Array<{ sessionId: string; mtime: number }>> {
		const res = await this.post<{
			sessions: Array<{ sessionId: string; mtime: number }>;
		}>(
			"list-sessions",
			"/api/sessions/list-sessions",
			{ projectKey },
			{ signal: context.signal },
		);
		return res.sessions ?? [];
	}

	private async deleteWith(
		key: SessionKey,
		context: SessionStoreRunContext,
	): Promise<void> {
		await this.post("delete", "/api/sessions/delete", keyBody(key), {
			signal: context.signal,
		});
	}

	private async listSubkeysWith(
		key: { projectKey: string; sessionId: string },
		context: SessionStoreRunContext,
	): Promise<string[]> {
		const res = await this.post<{ subpaths: string[] }>(
			"list-subkeys",
			"/api/sessions/list-subkeys",
			{ projectKey: key.projectKey, sessionId: key.sessionId },
			{ signal: context.signal },
		);
		return res.subpaths ?? [];
	}

	/**
	 * Restores one transcript. Identical concurrent loads on this worker share
	 * one restore; a caller that aborts only detaches itself, and the shared
	 * restore is cancelled once no caller is left.
	 */
	private loadWith(
		key: SessionKey,
		context: SessionStoreRunContext,
	): Promise<SessionStoreEntry[] | null> {
		const id = `${key.projectKey}\u0000${key.sessionId}\u0000${key.subpath ?? ""}`;
		let inflight = this.inflightLoads.get(id);
		if (!inflight) {
			const controller = new AbortController();
			const created: InflightLoad = {
				controller,
				subscribers: 0,
				promise: this.restore(key, controller.signal, context.onEvent),
			};
			inflight = created;
			this.inflightLoads.set(id, created);
			created.promise.then(
				() => this.inflightLoads.delete(id),
				() => this.inflightLoads.delete(id),
			);
		}
		const shared = inflight;
		shared.subscribers++;
		return new Promise<SessionStoreEntry[] | null>((resolve, reject) => {
			let done = false;
			const detach = () => {
				context.signal?.removeEventListener("abort", onAbort);
				shared.subscribers--;
				if (shared.subscribers === 0) shared.controller.abort();
			};
			const onAbort = () => {
				if (done) return;
				done = true;
				detach();
				reject(
					new SessionStoreError("Session restore cancelled", {
						code: "aborted",
						operation: "load",
						stage: "headers",
						cause: context.signal?.reason,
					}),
				);
			};
			if (context.signal?.aborted) return onAbort();
			context.signal?.addEventListener("abort", onAbort, { once: true });
			shared.promise.then(
				(entries) => {
					if (done) return;
					done = true;
					context.signal?.removeEventListener("abort", onAbort);
					shared.subscribers--;
					// Each caller gets its own array; entries themselves are shared.
					resolve(entries ? entries.slice() : null);
				},
				(err) => {
					if (done) return;
					done = true;
					context.signal?.removeEventListener("abort", onAbort);
					shared.subscribers--;
					reject(err);
				},
			);
		});
	}

	private async restore(
		key: SessionKey,
		signal: AbortSignal,
		onEvent: SessionStoreRunContext["onEvent"],
	): Promise<SessionStoreEntry[] | null> {
		const restoreId = randomUUID();
		const started = Date.now();
		const deadlineAt = started + this.restoreBudgetMs;
		const fingerprint = keyFingerprint(key);
		const stats = { pages: 0, chunks: 0, retries: 0, admissionMs: 0 };
		let protocol: "paged" | "legacy" =
			Date.now() < this.legacyUntil ? "legacy" : "paged";
		const ctx: RequestContext = { signal, deadlineAt, restoreId };
		const emit = (event: SessionStoreRestoreEvent) => {
			const { type, ...rest } = event;
			const fields =
				event.type === "restore_failed"
					? {
							...rest,
							error: undefined,
							...event.error.toLogFields(),
						}
					: rest;
			if (event.type === "restore_failed") {
				this.logger?.warn?.(
					`[SessionStore] restore failed (${event.error.code}/${event.error.stage})`,
					fields,
				);
			}
			this.logger?.event?.(`session_store_${type}`, fields as never);
			try {
				onEvent?.(event);
			} catch {
				// Telemetry must never affect the restore.
			}
		};

		try {
			let result: {
				entries: SessionStoreEntry[] | null;
				totalBytes: number;
				manifestMs: number;
			};
			if (protocol === "legacy") {
				try {
					result = await this.legacyLoad(key, ctx, stats);
				} catch (err) {
					// A legacy 413 comes from an upgraded server that refuses
					// full-history loads; it also serves paged restore. Drop the
					// cached fallback and re-probe once instead of failing until
					// the cache expires.
					if (!(err instanceof SessionStoreError) || err.code !== "too_large") {
						throw err;
					}
					this.legacyUntil = 0;
					try {
						result = await this.pagedLoad(key, ctx, stats);
						protocol = "paged";
					} catch (probeErr) {
						if (probeErr instanceof LegacyServer) throw err;
						throw probeErr;
					}
				}
			} else {
				try {
					result = await this.pagedLoad(key, ctx, stats);
				} catch (err) {
					if (!(err instanceof LegacyServer)) throw err;
					protocol = "legacy";
					this.legacyUntil = Date.now() + this.legacyProbeTtlMs;
					this.logger?.warn?.(
						"[SessionStore] Server does not support paged session restore; using the legacy full-history load. Upgrade Cyrus Hosted to bound restore memory.",
					);
					result = await this.legacyLoad(key, ctx, stats);
				}
			}
			emit({
				type: "restore_completed",
				restoreId,
				key: fingerprint,
				protocol,
				entryCount: result.entries?.length ?? 0,
				totalBytes: result.totalBytes,
				pages: stats.pages,
				chunks: stats.chunks,
				retries: stats.retries,
				admissionMs: stats.admissionMs,
				manifestMs: result.manifestMs,
				totalMs: Date.now() - started,
			});
			return result.entries;
		} catch (err) {
			const error =
				err instanceof SessionStoreError
					? err
					: new SessionStoreError("Session restore failed", {
							code: "protocol",
							operation: "load",
							stage: "validate",
							restoreId,
							cause: err,
						});
			emit({
				type: "restore_failed",
				restoreId,
				key: fingerprint,
				protocol,
				error,
				pages: stats.pages,
				retries: stats.retries,
				totalMs: Date.now() - started,
			});
			throw error;
		}
	}

	private async legacyLoad(
		key: SessionKey,
		ctx: RequestContext,
		stats: { admissionMs: number; retries: number },
	) {
		const started = Date.now();
		// Not retried: a legacy load is a single unbounded read on old servers.
		const res = await this.admitted(ctx, stats, () =>
			this.post<{ entries: SessionStoreEntry[] | null }>(
				"load",
				"/api/sessions/load",
				keyBody(key),
				ctx,
			),
		);
		// Server returns `entries: null` when no transcript exists. Preserve that
		// distinction — returning `[]` would look like an empty-but-present
		// session, which the SDK treats differently from "no session found".
		const entries = res.entries ?? null;
		if (entries !== null && !Array.isArray(entries)) {
			throw this.protocolError(
				"load",
				ctx,
				"legacy load entries is not an array",
			);
		}
		return { entries, totalBytes: 0, manifestMs: Date.now() - started };
	}

	private async pagedLoad(
		key: SessionKey,
		ctx: RequestContext,
		stats: {
			pages: number;
			chunks: number;
			retries: number;
			admissionMs: number;
		},
	) {
		for (let restart = 0; ; restart++) {
			try {
				return await this.pagedLoadOnce(key, ctx, stats);
			} catch (err) {
				if (
					err instanceof SessionStoreError &&
					err.code === "conflict" &&
					restart < MAX_CONFLICT_RESTARTS
				) {
					this.logger?.info?.(
						"[SessionStore] Transcript changed during restore; restarting from a new snapshot",
						{ restoreId: ctx.restoreId },
					);
					continue;
				}
				throw err;
			}
		}
	}

	private async pagedLoadOnce(
		key: SessionKey,
		ctx: RequestContext,
		stats: {
			pages: number;
			chunks: number;
			retries: number;
			admissionMs: number;
		},
	) {
		const manifestStarted = Date.now();
		let manifest: Paged["manifest"];
		try {
			manifest = await this.restoreRequest<Paged["manifest"]>(
				"restore-manifest",
				"/api/sessions/restore/manifest",
				keyBody(key),
				ctx,
				stats,
			);
		} catch (err) {
			if (err instanceof SessionStoreError && err.status === 404) {
				throw new LegacyServer();
			}
			throw err;
		}
		if (manifest?.protocol !== RESTORE_PROTOCOL_VERSION) {
			// A 200 that is not a manifest means the route is not ours (e.g. an
			// old server or proxy answering every path); treat as legacy.
			throw new LegacyServer();
		}
		const manifestMs = Date.now() - manifestStarted;
		if (!manifest.exists) return { entries: null, totalBytes: 0, manifestMs };
		if (
			typeof manifest.cursor !== "string" ||
			!Number.isSafeInteger(manifest.entryCount) ||
			!Number.isSafeInteger(manifest.totalBytes) ||
			manifest.entryCount < 1
		) {
			throw this.protocolError("restore-manifest", ctx, "malformed manifest");
		}

		const entries: SessionStoreEntry[] = [];
		let bytes = 0;
		let lastId = 0;
		let cursor: string | null = manifest.cursor;
		while (cursor !== null) {
			const page: Paged["page"] = await this.restoreRequest<Paged["page"]>(
				"restore-page",
				"/api/sessions/restore/page",
				{ ...keyBody(key), cursor },
				ctx,
				stats,
			);
			stats.pages++;
			if (page.done) break;
			if (page.oversized) {
				const { entryId, bytes: entryBytes } = page.oversized;
				if (!Number.isSafeInteger(entryId) || entryId <= lastId) {
					throw this.protocolError(
						"restore-page",
						ctx,
						"oversized entry out of order",
					);
				}
				const chunked = await this.fetchOversizedEntry(
					key,
					cursor,
					entryId,
					entryBytes,
					ctx,
					stats,
				);
				entries.push(chunked.entry);
				bytes += chunked.bytes;
				lastId = entryId;
				cursor = chunked.nextCursor;
			} else {
				const pageEntries = page.entries;
				if (
					!Array.isArray(pageEntries) ||
					pageEntries.length === 0 ||
					pageEntries.length !== page.rowCount ||
					!Number.isSafeInteger(page.firstId) ||
					!Number.isSafeInteger(page.lastId) ||
					(page.firstId as number) <= lastId ||
					(page.lastId as number) < (page.firstId as number) ||
					!Number.isSafeInteger(page.byteCount)
				) {
					throw this.protocolError(
						"restore-page",
						ctx,
						"malformed or out-of-order page",
					);
				}
				for (const entry of pageEntries) {
					if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
						throw this.protocolError(
							"restore-page",
							ctx,
							"entry is not an object",
						);
					}
					entries.push(entry as SessionStoreEntry);
				}
				bytes += page.byteCount as number;
				lastId = page.lastId as number;
				cursor = page.nextCursor ?? null;
			}
			if (entries.length > manifest.entryCount || bytes > manifest.totalBytes) {
				throw this.protocolError(
					"restore-page",
					ctx,
					"restore exceeded its manifest",
				);
			}
		}
		if (
			entries.length !== manifest.entryCount ||
			bytes !== manifest.totalBytes
		) {
			throw this.protocolError(
				"restore-page",
				ctx,
				`restore incomplete: ${entries.length}/${manifest.entryCount} entries, ${bytes}/${manifest.totalBytes} bytes`,
			);
		}
		return { entries, totalBytes: bytes, manifestMs };
	}

	private async fetchOversizedEntry(
		key: SessionKey,
		cursor: string,
		entryId: number,
		expectedBytes: number,
		ctx: RequestContext,
		stats: { chunks: number; retries: number; admissionMs: number },
	): Promise<{
		entry: SessionStoreEntry;
		bytes: number;
		nextCursor: string | null;
	}> {
		if (
			!Number.isSafeInteger(expectedBytes) ||
			expectedBytes > this.maxEntryBytes
		) {
			throw new SessionStoreError(
				`Session entry of ${expectedBytes} bytes exceeds the worker limit`,
				{
					code: "too_large",
					operation: "restore-chunk",
					stage: "validate",
					restoreId: ctx.restoreId,
				},
			);
		}
		const parts: Buffer[] = [];
		let received = 0;
		let sha256: string | null = null;
		let offset: number | null = 0;
		let nextCursor: string | null = null;
		let complete = false;
		while (offset !== null) {
			const chunk: Paged["chunk"] = await this.restoreRequest<Paged["chunk"]>(
				"restore-chunk",
				"/api/sessions/restore/chunk",
				{ ...keyBody(key), cursor, entryId, offset },
				ctx,
				stats,
			);
			stats.chunks++;
			if (
				typeof chunk.chunk !== "string" ||
				chunk.totalBytes !== expectedBytes
			) {
				throw this.protocolError("restore-chunk", ctx, "malformed chunk");
			}
			if (offset === 0) sha256 = chunk.sha256;
			const buf = Buffer.from(chunk.chunk, "base64");
			if (buf.length === 0) {
				throw this.protocolError("restore-chunk", ctx, "empty chunk");
			}
			parts.push(buf);
			received += buf.length;
			if (received > expectedBytes) {
				throw this.protocolError("restore-chunk", ctx, "chunk overrun");
			}
			if (chunk.nextOffset === null) {
				nextCursor = chunk.nextCursor;
				complete = chunk.complete;
				offset = null;
			} else if (chunk.nextOffset !== received) {
				throw this.protocolError("restore-chunk", ctx, "chunk offset mismatch");
			} else {
				offset = chunk.nextOffset;
			}
		}
		const bytes = Buffer.concat(parts, received);
		if (
			received !== expectedBytes ||
			!sha256 ||
			createHash("sha256").update(bytes).digest("hex") !== sha256 ||
			(nextCursor === null && !complete)
		) {
			throw this.protocolError(
				"restore-chunk",
				ctx,
				"oversized entry failed length/hash verification",
			);
		}
		let entry: unknown;
		try {
			entry = JSON.parse(
				new TextDecoder("utf-8", { fatal: true }).decode(bytes),
			);
		} catch (cause) {
			throw this.protocolError(
				"restore-chunk",
				ctx,
				"oversized entry is not valid JSON",
				cause,
			);
		}
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			throw this.protocolError(
				"restore-chunk",
				ctx,
				"oversized entry is not an object",
			);
		}
		return { entry: entry as SessionStoreEntry, bytes: received, nextCursor };
	}

	/** Idempotent restore request: admission slot + bounded retries. */
	private async restoreRequest<T>(
		operation: SessionStoreOperation,
		path: string,
		body: JsonBody,
		ctx: RequestContext,
		stats: { retries: number; admissionMs: number },
	): Promise<T> {
		let attempt = 0;
		let busyWaits = 0;
		for (;;) {
			try {
				return await this.admitted(ctx, stats, () =>
					this.post<T>(operation, path, body, ctx),
				);
			} catch (err) {
				// The server's global restore slots are full: wait our turn
				// within the overall budget without spending a retry attempt.
				const busy =
					err instanceof SessionStoreError &&
					err.serverError === "restore_busy";
				if (busy) busyWaits++;
				else attempt++;
				if (
					!(err instanceof SessionStoreError) ||
					!err.retryable ||
					(!busy && attempt >= this.maxRestoreAttempts) ||
					busyWaits > 200 ||
					ctx.signal?.aborted
				) {
					throw err;
				}
				const retryAfterMs = (err as { retryAfterMs?: number }).retryAfterMs;
				const backoff = busy
					? // Short jittered waits: slots free up as soon as a page ends.
						50 + Math.random() * 200
					: (retryAfterMs ??
						this.retryBaseDelayMs * 2 ** (attempt - 1) +
							Math.random() * this.retryBaseDelayMs);
				const remaining =
					(ctx.deadlineAt ?? Number.POSITIVE_INFINITY) - Date.now();
				if (backoff >= remaining) throw err;
				if (!busy) stats.retries++;
				this.logger?.debug?.(
					`[SessionStore] retrying ${operation} after ${err.code}`,
					{ restoreId: ctx.restoreId, attempt, status: err.status },
				);
				await sleep(backoff, ctx.signal);
			}
		}
	}

	private async admitted<T>(
		ctx: RequestContext,
		stats: { admissionMs: number },
		run: () => Promise<T>,
	): Promise<T> {
		const waitStarted = Date.now();
		try {
			await this.admission.acquire(
				ctx.signal,
				ctx.deadlineAt ?? Date.now() + this.restoreBudgetMs,
			);
		} catch (cause) {
			const aborted = ctx.signal?.aborted;
			throw new SessionStoreError(
				aborted
					? "Session restore cancelled while waiting for a restore slot"
					: "Session restore budget exhausted while waiting for a restore slot",
				{
					code: aborted ? "aborted" : "timeout",
					operation: "load",
					stage: "admission",
					restoreId: ctx.restoreId,
					elapsedMs: Date.now() - waitStarted,
					deadlineMs: this.restoreBudgetMs,
					cause,
				},
			);
		}
		stats.admissionMs += Date.now() - waitStarted;
		try {
			return await run();
		} finally {
			this.admission.release();
		}
	}

	private protocolError(
		operation: SessionStoreOperation,
		ctx: RequestContext,
		detail: string,
		cause?: unknown,
	) {
		return new SessionStoreError(`Session restore protocol error: ${detail}`, {
			code: "protocol",
			operation,
			stage: "validate",
			restoreId: ctx.restoreId,
			cause,
		});
	}

	/**
	 * Builds the headers for every request. Kept as a separate method so the
	 * auth scheme can be extended (extra headers, different schemes) by
	 * subclassing without rewriting the transport.
	 */
	protected buildRequestHeaders(): Record<string, string> {
		return {
			"Content-Type": "application/json",
			Authorization: `Bearer ${this.apiKey}`,
			[CYRUS_TEAM_ID_HEADER]: this.teamId,
		};
	}

	/**
	 * One HTTP request with a deadline covering headers AND body. Every failure
	 * is a typed {@link SessionStoreError} that records the stage it failed in;
	 * a deadline is never reported as a bare `AbortError`.
	 */
	private async post<T = unknown>(
		operation: SessionStoreOperation,
		path: string,
		body: JsonBody,
		ctx: RequestContext = {},
	): Promise<T> {
		const requestId = randomUUID();
		const started = Date.now();
		const remaining =
			ctx.deadlineAt !== undefined ? ctx.deadlineAt - started : this.timeoutMs;
		if (remaining <= 0) {
			throw new SessionStoreError(
				`HttpSessionStore ${operation} restore budget exhausted`,
				{
					code: "timeout",
					operation,
					stage: "headers",
					requestId,
					restoreId: ctx.restoreId,
					elapsedMs: 0,
					deadlineMs: this.restoreBudgetMs,
				},
			);
		}
		const deadlineMs = Math.max(0, Math.min(this.timeoutMs, remaining));
		const controller = new AbortController();
		let timedOut = false;
		const timeout = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, deadlineMs);
		const onCallerAbort = () => controller.abort();
		if (ctx.signal?.aborted) controller.abort();
		ctx.signal?.addEventListener("abort", onCallerAbort, { once: true });
		let stage: "headers" | "body" | "parse" = "headers";
		let status: number | undefined;

		const fail = (
			code: SessionStoreErrorCode,
			message: string,
			extra: { cause?: unknown; serverError?: string } = {},
		) => {
			const err = new SessionStoreError(
				`HttpSessionStore ${operation} ${message}`,
				{
					code,
					operation,
					stage,
					status,
					requestId,
					restoreId: ctx.restoreId,
					elapsedMs: Date.now() - started,
					deadlineMs,
					...extra,
				},
			);
			return err;
		};

		try {
			const headers: Record<string, string> = {
				...this.buildRequestHeaders(),
				[CYRUS_REQUEST_ID_HEADER]: requestId,
				...(ctx.restoreId && { [CYRUS_RESTORE_ID_HEADER]: ctx.restoreId }),
			};
			let response: Response;
			try {
				response = await this.fetchImpl(`${this.baseUrl}${path}`, {
					method: "POST",
					headers,
					body: JSON.stringify(body),
					signal: controller.signal,
				});
			} catch (cause) {
				throw this.transportFailure(fail, timedOut, ctx.signal, cause);
			}
			status = response.status;
			stage = "body";
			let text: string;
			try {
				text = await response.text();
			} catch (cause) {
				throw this.transportFailure(fail, timedOut, ctx.signal, cause);
			}
			if (!response.ok) {
				const serverError = parseServerError(text);
				const code: SessionStoreErrorCode =
					response.status === 413 || serverError === "session_restore_too_large"
						? "too_large"
						: response.status === 409
							? "conflict"
							: "http";
				const err = fail(
					code,
					`${path} ${response.status}: ${text.slice(0, 500)}`,
					{ serverError },
				);
				const retryAfter = Number(response.headers.get("retry-after"));
				if (Number.isFinite(retryAfter) && retryAfter >= 0) {
					(err as { retryAfterMs?: number }).retryAfterMs = Math.min(
						retryAfter * 1000,
						30_000,
					);
				}
				this.logger?.error?.(err.message.slice(0, 200), err.toLogFields());
				throw err;
			}
			// Empty bodies (append / delete) are fine — don't blow up on JSON
			// parse if the server omits the body.
			if (!text) return {} as T;
			stage = "parse";
			try {
				return JSON.parse(text) as T;
			} catch (cause) {
				throw fail("protocol", `${path} returned invalid JSON`, { cause });
			}
		} finally {
			clearTimeout(timeout);
			ctx.signal?.removeEventListener("abort", onCallerAbort);
		}
	}

	private transportFailure(
		fail: (
			code: SessionStoreErrorCode,
			message: string,
			extra?: { cause?: unknown },
		) => SessionStoreError,
		timedOut: boolean,
		callerSignal: AbortSignal | undefined,
		cause: unknown,
	): SessionStoreError {
		if (timedOut) return fail("timeout", "deadline exceeded", { cause });
		if (callerSignal?.aborted) return fail("aborted", "cancelled", { cause });
		return fail("network", "transport failed", { cause });
	}
}

function keyBody(key: SessionKey): JsonBody {
	return {
		projectKey: key.projectKey,
		sessionId: key.sessionId,
		...(key.subpath !== undefined && { subpath: key.subpath }),
	};
}

/** Non-reversible short key fingerprint for logs. */
function keyFingerprint(key: SessionKey): string {
	return createHash("sha256")
		.update(`${key.projectKey}\u0000${key.sessionId}\u0000${key.subpath ?? ""}`)
		.digest("hex")
		.slice(0, 12);
}

function parseServerError(text: string): string | undefined {
	try {
		const parsed = JSON.parse(text) as { error?: unknown };
		return typeof parsed.error === "string"
			? parsed.error.slice(0, 100)
			: undefined;
	} catch {
		return undefined;
	}
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		signal?.addEventListener("abort", done, { once: true });
	});
}
