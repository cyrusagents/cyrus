import { describe, expect, it } from "bun:test";
import { type Channels, type Entry, handle } from "./index";

const entry = (over: Partial<Entry> = {}): Entry => ({
	version: "1.0.0",
	tag: "mac-v1.0.0",
	file: "Cyrus-1.0.0-apple-silicon.dmg",
	size: 1,
	sha256: "a".repeat(64),
	url: "https://github.com/cyrusagents/cyrus/releases/download/mac-v1.0.0/Cyrus-1.0.0-apple-silicon.dmg",
	gitCommit: "deadbeef",
	verifiedAt: "2026-12-09T00:00:00Z",
	...over,
});
const get = (path: string, config: Channels, method = "GET") =>
	handle(
		new Request(`https://downloads.atcyrus.com${path}`, { method }),
		config,
	);
const empty: Channels = {
	production: { "apple-silicon": null, intel: null },
	staging: {},
};

describe("downloads.atcyrus.com", () => {
	it("says not available until a production build is approved", async () => {
		const r = get("/mac/intel", empty);
		expect(r.status).toBe(404);
		expect(await r.text()).toContain(
			"Cyrus for Mac (Intel) is not available yet.",
		);
	});

	it("redirects an approved architecture, uncached, with its digest", () => {
		const r = get("/mac/apple-silicon", {
			...empty,
			production: { "apple-silicon": entry(), intel: null },
		});
		expect(r.status).toBe(302);
		expect(r.headers.get("location")).toBe(entry().url);
		expect(r.headers.get("cache-control")).toBe("no-store");
		expect(r.headers.get("x-cyrus-sha256")).toBe("a".repeat(64));
		expect(
			get("/mac/intel", {
				...empty,
				production: { "apple-silicon": entry(), intel: null },
			}).status,
		).toBe(404);
	});

	it("serves staging only by explicit version, never as latest", () => {
		const config: Channels = {
			...empty,
			staging: {
				"0.1.0-staging.1": { intel: entry({ version: "0.1.0-staging.1" }) },
			},
		};
		const r = get("/staging/mac/0.1.0-staging.1/intel", config);
		expect(r.status).toBe(302);
		expect(r.headers.get("x-cyrus-channel")).toBe("staging");
		expect(r.headers.get("x-robots-tag")).toBe("noindex");
		expect(get("/staging/mac/latest/intel", config).status).toBe(404);
		expect(get("/mac/intel", config).status).toBe(404); // staging never leaks into production
	});

	it("refuses to redirect outside the cyrus releases", () => {
		const r = get("/mac/apple-silicon", {
			...empty,
			production: {
				"apple-silicon": entry({ url: "https://evil.example/x.dmg" }),
				intel: null,
			},
		});
		expect(r.status).toBe(500);
	});

	it("publishes approved metadata and supports HEAD", async () => {
		const config = {
			...empty,
			production: { "apple-silicon": entry(), intel: null },
		};
		const body = await get("/mac/releases.json", config).json();
		expect(body).toEqual({
			"apple-silicon": {
				version: "1.0.0",
				file: entry().file,
				size: 1,
				sha256: "a".repeat(64),
			},
			intel: null,
		});
		expect(get("/mac/apple-silicon", config, "HEAD").status).toBe(302);
		expect(get("/mac/apple-silicon", config, "POST").status).toBe(405);
	});
});
