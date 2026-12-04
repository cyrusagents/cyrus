import { createHash } from "node:crypto";

type Entry = { type: string; [k: string]: unknown };
type Row = { id: number; text: string };

/**
 * In-memory implementation of the Cyrus Hosted session-store HTTP contract,
 * including the paged restore protocol (CYPACK-1676). Mirrors the server's
 * semantics: ids allocated in commit order, (generation, watermark) pinning,
 * byte-bounded pages, oversized-entry chunks with SHA-256, 409 on a
 * generation change, and the legacy `/load` route.
 *
 * Hooks let tests inject faults per request.
 */
export class FakePagedSessionServer {
	private rows = new Map<string, Row[]>();
	private generations = new Map<string, number>();
	private nextId = 1;
	private clock = 1_700_000_000_000;
	private mtimes = new Map<string, number>();
	pageMaxBytes = 2 * 1024 * 1024 - 16 * 1024;
	pageMaxRows = 256;
	chunkBytes = 1024 * 1024;
	/** When false, restore routes 404 like an old server. */
	pagedSupported = true;
	/** Every request, in order (path + parsed body). */
	requests: Array<{
		path: string;
		body: Record<string, unknown>;
		headers: Headers;
	}> = [];
	/** Max bytes of any response body produced by the restore routes. */
	maxRestoreResponseBytes = 0;
	/** Optional fault injection; return a Response to short-circuit. */
	intercept?: (
		path: string,
		body: Record<string, unknown>,
		index: number,
	) => Response | Promise<Response> | undefined;

	private keyOf(
		projectKey: string,
		sessionId: string,
		subpath?: string | null,
	) {
		return `${projectKey}\u0000${sessionId}\u0000${subpath ?? ""}`;
	}

	/** Directly seed entries (bypassing HTTP). */
	seed(
		projectKey: string,
		sessionId: string,
		entries: Entry[],
		subpath?: string,
	) {
		const k = this.keyOf(projectKey, sessionId, subpath);
		const list = this.rows.get(k) ?? [];
		for (const e of entries)
			list.push({ id: this.nextId++, text: JSON.stringify(e) });
		this.rows.set(k, list);
		this.mtimes.set(k, ++this.clock);
	}

	deleteKey(projectKey: string, sessionId: string, subpath?: string) {
		const k = this.keyOf(projectKey, sessionId, subpath);
		this.rows.delete(k);
		this.generations.set(k, (this.generations.get(k) ?? 0) + 1);
	}

	private json(body: unknown, status = 200, restore = false) {
		const text = JSON.stringify(body);
		if (restore) {
			this.maxRestoreResponseBytes = Math.max(
				this.maxRestoreResponseBytes,
				Buffer.byteLength(text),
			);
		}
		return new Response(text, {
			status,
			headers: { "Content-Type": "application/json" },
		});
	}

	private cursor(c: { g: number; w: number; a: number; n: number; k: string }) {
		return Buffer.from(JSON.stringify(c)).toString("base64url");
	}

	private readCursor(raw: unknown, k: string) {
		const c = JSON.parse(Buffer.from(String(raw), "base64url").toString()) as {
			g: number;
			w: number;
			a: number;
			n: number;
			k: string;
		};
		if (c.k !== k) throw new Error("cursor key mismatch");
		return c;
	}

	handle = async (url: string | URL | Request, init?: RequestInit) => {
		const request =
			url instanceof Request ? url : new Request(url.toString(), init);
		const { pathname } = new URL(request.url);
		const body = (await request.json()) as Record<string, unknown>;
		const index = this.requests.length;
		this.requests.push({ path: pathname, body, headers: request.headers });
		const injected = await this.intercept?.(pathname, body, index);
		if (injected) return injected;

		const projectKey = body.projectKey as string;
		const sessionId = body.sessionId as string;
		const subpath = (body.subpath as string | undefined) ?? undefined;
		const k = this.keyOf(projectKey, sessionId, subpath);
		const gen = this.generations.get(k) ?? 0;

		if (pathname.startsWith("/api/sessions/restore/") && !this.pagedSupported) {
			return new Response("Not Found", { status: 404 });
		}

		switch (pathname) {
			case "/api/sessions/append": {
				this.seed(
					projectKey,
					sessionId,
					(body.entries as Entry[]) ?? [],
					subpath,
				);
				return this.json({ success: true });
			}
			case "/api/sessions/load": {
				const list = this.rows.get(k);
				return this.json({
					entries:
						list && list.length > 0
							? list.map((r) => JSON.parse(r.text))
							: null,
				});
			}
			case "/api/sessions/list-subkeys": {
				const prefix = `${projectKey}\u0000${sessionId}\u0000`;
				const subpaths = [...this.rows.keys()]
					.filter((key) => key.startsWith(prefix) && key !== prefix)
					.filter((key) => (this.rows.get(key)?.length ?? 0) > 0)
					.map((key) => key.slice(prefix.length))
					.sort();
				return this.json({ subpaths });
			}
			case "/api/sessions/list-sessions": {
				const sessions = [...this.rows.entries()]
					.filter(([key, list]) => {
						const [pk, , sp] = key.split("\u0000");
						return pk === projectKey && !sp && list.length > 0;
					})
					.map(([key]) => ({
						sessionId: key.split("\u0000")[1] as string,
						mtime: this.mtimes.get(key) ?? 0,
					}));
				return this.json({ sessions });
			}
			case "/api/sessions/delete": {
				if (subpath === undefined) {
					const prefix = `${projectKey}\u0000${sessionId}\u0000`;
					for (const key of [...this.rows.keys()]) {
						if (key.startsWith(prefix)) {
							this.rows.delete(key);
							this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
						}
					}
				} else {
					this.deleteKey(projectKey, sessionId, subpath);
				}
				return this.json({ success: true });
			}
			case "/api/sessions/restore/manifest": {
				const list = this.rows.get(k) ?? [];
				if (list.length === 0)
					return this.json(
						{ success: true, protocol: 1, exists: false },
						200,
						true,
					);
				const w = list[list.length - 1]!.id;
				return this.json(
					{
						success: true,
						protocol: 1,
						exists: true,
						cursor: this.cursor({ g: gen, w, a: 0, n: 0, k }),
						entryCount: list.length,
						totalBytes: list.reduce(
							(sum, r) => sum + Buffer.byteLength(r.text),
							0,
						),
						maxEntryBytes: Math.max(
							...list.map((r) => Buffer.byteLength(r.text)),
						),
						pageMaxBytes: this.pageMaxBytes,
					},
					200,
					true,
				);
			}
			case "/api/sessions/restore/page": {
				const c = this.readCursor(body.cursor, k);
				if (c.g !== gen) {
					return this.json(
						{ success: false, error: "restore_conflict" },
						409,
						true,
					);
				}
				const list = (this.rows.get(k) ?? []).filter(
					(r) => r.id > c.a && r.id <= c.w,
				);
				if (list.length === 0)
					return this.json(
						{ success: true, protocol: 1, done: true },
						200,
						true,
					);
				const take: Row[] = [];
				let total = 0;
				for (const r of list.slice(0, this.pageMaxRows)) {
					const size = Buffer.byteLength(r.text) + 1;
					if (total + size > this.pageMaxBytes) break;
					total += size;
					take.push(r);
				}
				if (take.length === 0) {
					const head = list[0]!;
					return this.json(
						{
							success: true,
							protocol: 1,
							oversized: {
								entryId: head.id,
								bytes: Buffer.byteLength(head.text),
							},
						},
						200,
						true,
					);
				}
				const last = take[take.length - 1]!;
				return this.json(
					{
						success: true,
						protocol: 1,
						entries: take.map((r) => JSON.parse(r.text)),
						rowCount: take.length,
						byteCount: total - take.length,
						firstId: take[0]!.id,
						lastId: last.id,
						nextCursor:
							last.id >= c.w
								? null
								: this.cursor({ ...c, a: last.id, n: c.n + take.length }),
					},
					200,
					true,
				);
			}
			case "/api/sessions/restore/chunk": {
				const c = this.readCursor(body.cursor, k);
				if (c.g !== gen) {
					return this.json(
						{ success: false, error: "restore_conflict" },
						409,
						true,
					);
				}
				const row = (this.rows.get(k) ?? []).find((r) => r.id === body.entryId);
				if (!row)
					return this.json(
						{ success: false, error: "restore_conflict" },
						409,
						true,
					);
				const bytes = Buffer.from(row.text, "utf8");
				const offset = body.offset as number;
				const slice = bytes.subarray(offset, offset + this.chunkBytes);
				const end = offset + slice.length;
				const last = end >= bytes.length;
				return this.json(
					{
						success: true,
						protocol: 1,
						chunk: slice.toString("base64"),
						totalBytes: bytes.length,
						sha256:
							offset === 0
								? createHash("sha256").update(bytes).digest("hex")
								: null,
						nextOffset: last ? null : end,
						nextCursor:
							last && row.id < c.w
								? this.cursor({ ...c, a: row.id, n: c.n + 1 })
								: null,
						complete: last && row.id >= c.w,
					},
					200,
					true,
				);
			}
			default:
				return new Response("Not Found", { status: 404 });
		}
	};
}
