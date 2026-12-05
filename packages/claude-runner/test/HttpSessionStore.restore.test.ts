import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	CYRUS_REQUEST_ID_HEADER,
	CYRUS_RESTORE_ID_HEADER,
	HttpSessionStore,
	type SessionStoreRestoreEvent,
} from "../src/HttpSessionStore.js";
import {
	findSessionStoreError,
	SessionStoreError,
} from "../src/session-store-errors.js";
import { FakePagedSessionServer } from "./fakePagedSessionServer.js";
import { runSessionStoreConformance } from "./sessionStoreConformance.js";

const key = {
	projectKey: "proj",
	sessionId: "11111111-1111-4111-8111-111111111111",
};

function entries(n: number, pad = 64, offset = 0) {
	return Array.from({ length: n }, (_, i) => ({
		type: i % 2 ? "assistant" : "user",
		uuid: `u-${offset + i}`,
		text: `"quoted" \\ \u0000 ${"x".repeat(pad)}`,
	}));
}

function makeStore(
	server: FakePagedSessionServer,
	opts: Partial<ConstructorParameters<typeof HttpSessionStore>[0]> = {},
) {
	return new HttpSessionStore({
		baseUrl: "http://fake.invalid",
		apiKey: "secret-key",
		teamId: "team-1",
		fetch: server.handle as unknown as typeof fetch,
		retryBaseDelayMs: 1,
		...opts,
	});
}

describe("HttpSessionStore paged restore conformance", () => {
	const server = new FakePagedSessionServer();
	runSessionStoreConformance(() => {
		(server as unknown as { rows: Map<string, unknown> }).rows.clear();
		return makeStore(server);
	});
});

describe("HttpSessionStore paged restore", () => {
	test("restores >1,000 entries in order across byte-bounded pages", async () => {
		const server = new FakePagedSessionServer();
		server.pageMaxBytes = 32 * 1024;
		const seeded = entries(1_500, 200);
		server.seed(key.projectKey, key.sessionId, seeded);
		const events: SessionStoreRestoreEvent[] = [];
		const store = makeStore(server);
		const loaded = await store
			.withRunContext({ onEvent: (e) => events.push(e) })
			.load(key);
		expect(loaded).toEqual(seeded);
		const pages = server.requests.filter((r) =>
			r.path.endsWith("/restore/page"),
		);
		expect(pages.length).toBeGreaterThan(10);
		expect(server.maxRestoreResponseBytes).toBeLessThanOrEqual(
			32 * 1024 + 1024,
		);
		expect(server.requests.some((r) => r.path === "/api/sessions/load")).toBe(
			false,
		);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			type: "restore_completed",
			protocol: "paged",
			entryCount: 1_500,
			pages: pages.length,
		});
		// All requests of one restore share a restore id; request ids are unique.
		const restoreIds = new Set(
			server.requests.map((r) => r.headers.get(CYRUS_RESTORE_ID_HEADER)),
		);
		expect(restoreIds.size).toBe(1);
		const requestIds = new Set(
			server.requests.map((r) => r.headers.get(CYRUS_REQUEST_ID_HEADER)),
		);
		expect(requestIds.size).toBe(server.requests.length);
	});

	test("restores subkeys independently and returns null for a missing key", async () => {
		const server = new FakePagedSessionServer();
		const main = entries(3);
		const sub = entries(1_200, 10, 100);
		server.seed(key.projectKey, key.sessionId, main);
		server.seed(key.projectKey, key.sessionId, sub, "subagents/agent-a");
		const store = makeStore(server);
		expect(await store.listSubkeys(key)).toEqual(["subagents/agent-a"]);
		expect(await store.load({ ...key, subpath: "subagents/agent-a" })).toEqual(
			sub,
		);
		expect(await store.load(key)).toEqual(main);
		expect(await store.load({ ...key, sessionId: "missing" })).toBeNull();
	});

	test("transfers an entry larger than a page through verified chunks", async () => {
		const server = new FakePagedSessionServer();
		server.pageMaxBytes = 4 * 1024;
		server.chunkBytes = 1_000;
		const big = { type: "user", image: "é".repeat(6_000) };
		const seeded = [...entries(2), big, ...entries(2, 10, 50)];
		server.seed(key.projectKey, key.sessionId, seeded);
		const loaded = await makeStore(server).load(key);
		expect(loaded).toEqual(seeded);
		expect(
			server.requests.filter((r) => r.path.endsWith("/restore/chunk")).length,
		).toBeGreaterThan(10);
	});

	test("rejects a corrupted oversized entry instead of returning it", async () => {
		const server = new FakePagedSessionServer();
		server.pageMaxBytes = 2 * 1024;
		server.chunkBytes = 1_000;
		server.seed(key.projectKey, key.sessionId, [
			{ type: "user", blob: "a".repeat(5_000) },
		]);
		const original = server.handle;
		server.handle = async (url, init) => {
			const res = await original(url, init);
			if (String(url).endsWith("/restore/chunk")) {
				const body = (await res.json()) as { chunk: string };
				body.chunk = Buffer.from(
					"b".repeat(Buffer.from(body.chunk, "base64").length),
				).toString("base64");
				return new Response(JSON.stringify(body), { status: 200 });
			}
			return res;
		};
		await expect(makeStore(server).load(key)).rejects.toMatchObject({
			name: "SessionStoreError",
			code: "protocol",
			stage: "validate",
		});
	});

	test("never returns partial history when a page is missing", async () => {
		const server = new FakePagedSessionServer();
		server.pageMaxBytes = 4 * 1024;
		server.seed(key.projectKey, key.sessionId, entries(100, 100));
		server.intercept = (path, _body, index) =>
			path.endsWith("/restore/page") && index === 3
				? new Response(
						JSON.stringify({ success: true, protocol: 1, done: true }),
						{ status: 200 },
					)
				: undefined;
		await expect(makeStore(server).load(key)).rejects.toMatchObject({
			code: "protocol",
			message: expect.stringContaining("restore incomplete"),
		});
	});

	test("restarts once from a new snapshot when the transcript is reset mid-restore", async () => {
		const server = new FakePagedSessionServer();
		server.pageMaxBytes = 4 * 1024;
		server.seed(key.projectKey, key.sessionId, entries(60, 100));
		let reset = false;
		const replacement = entries(5, 10, 900);
		server.intercept = (path) => {
			if (path.endsWith("/restore/page") && !reset) {
				const pages = server.requests.filter((r) =>
					r.path.endsWith("/restore/page"),
				);
				if (pages.length === 2) {
					reset = true;
					server.deleteKey(key.projectKey, key.sessionId);
					server.seed(key.projectKey, key.sessionId, replacement);
				}
			}
			return undefined;
		};
		expect(await makeStore(server).load(key)).toEqual(replacement);
	});

	test("fails closed after repeated concurrent deletes", async () => {
		const server = new FakePagedSessionServer();
		server.pageMaxBytes = 4 * 1024;
		server.seed(key.projectKey, key.sessionId, entries(60, 100));
		server.intercept = (path) =>
			path.endsWith("/restore/page")
				? new Response(
						JSON.stringify({ success: false, error: "restore_conflict" }),
						{ status: 409 },
					)
				: undefined;
		await expect(makeStore(server).load(key)).rejects.toMatchObject({
			code: "conflict",
		});
	});

	test("appends beyond the pinned watermark are excluded from the restore", async () => {
		const server = new FakePagedSessionServer();
		server.pageMaxBytes = 4 * 1024;
		const before = entries(40, 100);
		server.seed(key.projectKey, key.sessionId, before);
		server.intercept = (path) => {
			if (path.endsWith("/restore/page")) {
				server.seed(key.projectKey, key.sessionId, entries(1, 10, 999));
			}
			return undefined;
		};
		expect(await makeStore(server).load(key)).toEqual(before);
	});

	test("retries idempotent pages on 503 honoring Retry-After, but not on 413", async () => {
		const server = new FakePagedSessionServer();
		server.seed(key.projectKey, key.sessionId, entries(5));
		let failures = 0;
		server.intercept = (path) => {
			if (path.endsWith("/restore/page") && failures < 2) {
				failures++;
				return new Response(
					JSON.stringify({
						success: false,
						error: "restore_deadline_exceeded",
					}),
					{
						status: 503,
						headers: { "Retry-After": "0" },
					},
				);
			}
			return undefined;
		};
		const events: SessionStoreRestoreEvent[] = [];
		expect(
			await makeStore(server)
				.withRunContext({ onEvent: (e) => events.push(e) })
				.load(key),
		).toHaveLength(5);
		expect(events[0]).toMatchObject({ type: "restore_completed", retries: 2 });

		const tooLarge = new FakePagedSessionServer();
		tooLarge.seed(key.projectKey, key.sessionId, entries(5));
		tooLarge.intercept = (path) =>
			path.endsWith("/restore/page")
				? new Response(
						JSON.stringify({
							success: false,
							error: "session_restore_too_large",
						}),
						{ status: 413 },
					)
				: undefined;
		await expect(makeStore(tooLarge).load(key)).rejects.toMatchObject({
			code: "too_large",
			serverError: "session_restore_too_large",
		});
		expect(
			tooLarge.requests.filter((r) => r.path.endsWith("/restore/page")),
		).toHaveLength(1);
	});

	test("waits for a global restore slot without spending retry attempts", async () => {
		const server = new FakePagedSessionServer();
		server.seed(key.projectKey, key.sessionId, entries(5));
		let busy = 0;
		server.intercept = (path) => {
			if (path.endsWith("/restore/page") && busy < 6) {
				busy++;
				return new Response(
					JSON.stringify({ success: false, error: "restore_busy" }),
					{
						status: 503,
						headers: { "Retry-After": "1" },
					},
				);
			}
			return undefined;
		};
		const events: SessionStoreRestoreEvent[] = [];
		const loaded = await makeStore(server, { maxRestoreAttempts: 2 })
			.withRunContext({ onEvent: (e) => events.push(e) })
			.load(key);
		expect(loaded).toHaveLength(5);
		expect(busy).toBe(6);
		expect(events[0]).toMatchObject({ type: "restore_completed", retries: 0 });
	});

	test("falls back to the legacy load when the server predates paged restore", async () => {
		const server = new FakePagedSessionServer();
		server.pagedSupported = false;
		const seeded = entries(10);
		server.seed(key.projectKey, key.sessionId, seeded);
		const store = makeStore(server);
		expect(await store.load(key)).toEqual(seeded);
		expect(await store.load(key)).toEqual(seeded);
		// The capability is remembered: one manifest probe, then legacy only.
		expect(
			server.requests.filter((r) => r.path.endsWith("/restore/manifest")),
		).toHaveLength(1);
		expect(
			server.requests.filter((r) => r.path === "/api/sessions/load"),
		).toHaveLength(2);
	});

	test("a running worker moves to paged restore after Hosted is upgraded (TTL re-probe)", async () => {
		const server = new FakePagedSessionServer();
		server.pagedSupported = false;
		const seeded = entries(10);
		server.seed(key.projectKey, key.sessionId, seeded);
		let now = 1_000_000;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
		try {
			const store = makeStore(server, { legacyProbeTtlMs: 60_000 });
			const protocols: string[] = [];
			const view = store.withRunContext({
				onEvent: (e) => protocols.push(e.protocol),
			});
			expect(await view.load(key)).toEqual(seeded);
			server.pagedSupported = true; // Hosted upgraded under the worker
			now += 30_000;
			expect(await view.load(key)).toEqual(seeded); // still within TTL
			now += 31_000;
			expect(await view.load(key)).toEqual(seeded); // TTL expired: re-probe
			expect(protocols).toEqual(["legacy", "legacy", "paged"]);
		} finally {
			clock.mockRestore();
		}
	});

	test("a legacy 413 from an upgraded server re-probes paged restore immediately", async () => {
		const server = new FakePagedSessionServer();
		server.pagedSupported = false;
		const seeded = entries(10);
		server.seed(key.projectKey, key.sessionId, seeded);
		const store = makeStore(server, { legacyProbeTtlMs: 3_600_000 });
		expect(await store.load(key)).toEqual(seeded);
		// Hosted upgraded: paged routes exist and the guarded /load refuses.
		server.pagedSupported = true;
		server.intercept = (path) =>
			path === "/api/sessions/load"
				? new Response(
						JSON.stringify({
							success: false,
							error: "session_restore_too_large",
						}),
						{ status: 413 },
					)
				: undefined;
		const events: SessionStoreRestoreEvent[] = [];
		expect(
			await store.withRunContext({ onEvent: (e) => events.push(e) }).load(key),
		).toEqual(seeded);
		expect(events[0]).toMatchObject({
			type: "restore_completed",
			protocol: "paged",
		});
		// And it stays on paged afterwards.
		const before = server.requests.filter(
			(r) => r.path === "/api/sessions/load",
		).length;
		await store.load(key);
		expect(
			server.requests.filter((r) => r.path === "/api/sessions/load").length,
		).toBe(before);
	});

	test("a legacy 413 is reported unchanged when the server still has no paged restore", async () => {
		const server = new FakePagedSessionServer();
		server.pagedSupported = false;
		server.intercept = (path) =>
			path === "/api/sessions/load"
				? new Response(
						JSON.stringify({
							success: false,
							error: "session_restore_too_large",
						}),
						{ status: 413 },
					)
				: undefined;
		const store = makeStore(server);
		await expect(store.load(key)).rejects.toMatchObject({
			code: "too_large",
			operation: "load",
		});
		await expect(store.load(key)).rejects.toMatchObject({
			code: "too_large",
			operation: "load",
		});
	});

	test("reports the legacy size guard as a typed too_large error", async () => {
		const server = new FakePagedSessionServer();
		server.pagedSupported = false;
		server.intercept = (path) =>
			path === "/api/sessions/load"
				? new Response(
						JSON.stringify({
							success: false,
							error: "session_restore_too_large",
							upgradeRequired: true,
						}),
						{ status: 413 },
					)
				: undefined;
		await expect(makeStore(server).load(key)).rejects.toMatchObject({
			code: "too_large",
			operation: "load",
		});
	});

	test("coalesces identical concurrent restores and bounds in-flight requests", async () => {
		const server = new FakePagedSessionServer();
		server.pageMaxBytes = 4 * 1024;
		for (let s = 0; s < 4; s++) {
			server.seed(key.projectKey, `session-${s}`, entries(50, 100, s * 100));
		}
		let inFlight = 0;
		let peak = 0;
		const original = server.handle;
		server.handle = async (url, init) => {
			inFlight++;
			peak = Math.max(peak, inFlight);
			await new Promise((r) => setTimeout(r, 2));
			try {
				return await original(url, init);
			} finally {
				inFlight--;
			}
		};
		const store = makeStore(server, { maxConcurrentRestoreRequests: 2 });
		const same = await Promise.all([
			store.load({ ...key, sessionId: "session-0" }),
			store.load({ ...key, sessionId: "session-0" }),
		]);
		expect(same[0]).toEqual(same[1]);
		expect(same[0]).not.toBe(same[1]);
		expect(
			server.requests.filter((r) => r.path.endsWith("/restore/manifest")),
		).toHaveLength(1);
		await Promise.all(
			[1, 2, 3].map((s) => store.load({ ...key, sessionId: `session-${s}` })),
		);
		expect(peak).toBeLessThanOrEqual(2);
	});

	test("a cancelled caller detaches without failing a coalesced peer", async () => {
		const server = new FakePagedSessionServer();
		server.seed(key.projectKey, key.sessionId, entries(5));
		const original = server.handle;
		server.handle = async (url, init) => {
			await new Promise((r) => setTimeout(r, 20));
			return original(url, init);
		};
		const store = makeStore(server);
		const stopper = new AbortController();
		const cancelled = store
			.withRunContext({ signal: stopper.signal })
			.load(key);
		const peer = store.load(key);
		stopper.abort();
		await expect(cancelled).rejects.toMatchObject({ code: "aborted" });
		expect(await peer).toHaveLength(5);
	});

	test("fails with a timeout when the overall restore budget is exhausted", async () => {
		const server = new FakePagedSessionServer();
		server.pageMaxBytes = 4 * 1024;
		server.seed(key.projectKey, key.sessionId, entries(200, 100));
		const original = server.handle;
		server.handle = async (url, init) => {
			await new Promise((r) => setTimeout(r, 15));
			return original(url, init);
		};
		const err = await makeStore(server, { restoreBudgetMs: 60 })
			.load(key)
			.catch((e) => e);
		expect(err).toBeInstanceOf(SessionStoreError);
		expect(err.code).toBe("timeout");
	});
});

describe("HttpSessionStore over real HTTP (stalled transport)", () => {
	let server: Server | undefined;
	afterEach(async () => {
		server?.closeAllConnections();
		server?.close();
		server = undefined;
	});

	async function listen(handler: Parameters<typeof createServer>[1]) {
		server = createServer(handler);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	}

	test("HTTP 200 headers followed by a stalled body is a typed body-stage timeout, not an AbortError", async () => {
		const baseUrl = await listen((req, res) => {
			req.resume();
			res.writeHead(200, { "Content-Type": "application/json" });
			res.flushHeaders();
			// never ends the body
		});
		const store = new HttpSessionStore({
			baseUrl,
			apiKey: "k",
			teamId: "t",
			timeoutMs: 150,
			maxRestoreAttempts: 1,
		});
		const started = Date.now();
		const err = await store.load(key).catch((e) => e);
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(err).toBeInstanceOf(SessionStoreError);
		expect(err.name).toBe("SessionStoreError");
		expect(err.name).not.toBe("AbortError");
		expect(err).toMatchObject({
			code: "timeout",
			stage: "body",
			status: 200,
			operation: "restore-manifest",
		});
		expect(err.cause).toBeDefined();
	});

	test("slow response headers are a typed headers-stage timeout", async () => {
		const baseUrl = await listen((req) => {
			req.resume();
		});
		const store = new HttpSessionStore({
			baseUrl,
			apiKey: "k",
			teamId: "t",
			timeoutMs: 150,
			maxRestoreAttempts: 1,
		});
		const err = await store.load(key).catch((e) => e);
		expect(err).toMatchObject({
			code: "timeout",
			stage: "headers",
			operation: "restore-manifest",
		});
		expect(err.status).toBeUndefined();
	});

	test("a response that completes just before the deadline succeeds", async () => {
		const baseUrl = await listen((req, res) => {
			req.resume();
			res.writeHead(200, { "Content-Type": "application/json" });
			res.flushHeaders();
			setTimeout(
				() => res.end('{"success":true,"protocol":1,"exists":false}'),
				200,
			);
		});
		const store = new HttpSessionStore({
			baseUrl,
			apiKey: "k",
			teamId: "t",
			timeoutMs: 400,
		});
		expect(await store.load(key)).toBeNull();
	});

	test("the SDK's own store deadline message is recognised as a restore timeout", () => {
		const found = findSessionStoreError(
			new Error("SessionStore.load() timed out after 60000ms for session abc"),
		);
		expect(found).toMatchObject({
			code: "timeout",
			stage: "sdk_deadline",
			deadlineMs: 60_000,
		});
	});
});
