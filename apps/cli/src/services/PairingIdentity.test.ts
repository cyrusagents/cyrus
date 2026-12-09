import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type PairingRecord,
	pairingRecordFromConfig,
	readPairingRecord,
	refreshIdentity,
	type StoredIdentity,
	writePairingRecord,
} from "./PairingIdentity.js";

// Byte-identical copy of cyrus-hosted docs/fixtures/paired-device-identity.json
// (#1594 @ 7e9ad56a). spikes/macos-app/tests/contract-check.sh verifies the bytes.
const fixture = JSON.parse(
	readFileSync(
		join(
			__dirname,
			"../../../../spikes/macos-app/tests/fixtures/paired-device-identity.json",
		),
		"utf8",
	),
);
const TEAM = fixture.configPersonal.config.teamId as string;

/** What the app shows (mirrors the Swift view). */
function display(identity: StoredIdentity | null) {
	if (!identity) return null;
	return identity.kind === "personal"
		? { type: "Personal device", label: "Account", value: identity.ownerEmail }
		: { type: "Team runner", label: "Team", value: identity.teamName };
}

const homes: string[] = [];
afterEach(() => {
	for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});
function home(env?: string): string {
	const dir = mkdtempSync(join(tmpdir(), "cyrus-identity-"));
	homes.push(dir);
	if (env) writeFileSync(join(dir, ".env"), env);
	return dir;
}

describe("pairing response (Hosted fixture, exact bodies)", () => {
	it.each([
		[
			"configPersonal",
			{ type: "Personal device", label: "Account", value: "owner@example.com" },
		],
		[
			"configShared",
			{ type: "Team runner", label: "Team", value: "Fixture Team" },
		],
		[
			"configLegacyTeamKey",
			{ type: "Team runner", label: "Team", value: "Fixture Team" },
		],
		["configWithoutIdentity", null],
	])("%s", (name, expected) => {
		const record = pairingRecordFromConfig(
			fixture[name].config,
			"https://staging.app.atcyrus.com",
		);
		expect(display(record.identity)).toEqual(expected);
		expect(record.status).toBe(expected ? "current" : "unknown");
		expect(JSON.stringify(record)).not.toContain("fixture-api-key");
		expect(JSON.stringify(record)).not.toContain("fixture-tunnel-token");
	});

	it("never keeps owner fields for a team runner", () => {
		const record = pairingRecordFromConfig(
			{
				...fixture.configShared.config,
				device: {
					...fixture.configShared.config.device,
					ownerEmail: "x@example.com",
					ownerName: "X",
				},
			},
			"x",
		);
		expect(record.identity).toMatchObject({
			kind: "shared",
			ownerEmail: null,
			ownerName: null,
		});
	});

	it("rejects an identity for a different team than the pairing", () => {
		const record = pairingRecordFromConfig(
			{ ...fixture.configPersonal.config, teamId: "another-team" },
			"x",
		);
		expect(record).toMatchObject({ status: "unknown", identity: null });
	});

	it("does not substitute the name when a personal email is missing", () => {
		const config = structuredClone(fixture.configPersonal.config);
		config.device.ownerEmail = null;
		const identity = pairingRecordFromConfig(config, "x").identity;
		expect(display(identity)).toEqual({
			type: "Personal device",
			label: "Account",
			value: null,
		});
	});
});

describe("refresh (Hosted fixture, exact bodies)", () => {
	const env = `CYRUS_API_KEY=fixture-api-key\nCYRUS_TEAM_ID=${TEAM}\nCYRUS_APP_URL=http://127.0.0.1:1\n`;
	const json = (status: number, body: unknown) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});
	const seed = (dir: string): PairingRecord => {
		const record = pairingRecordFromConfig(fixture.configPersonal.config, "x");
		writePairingRecord(dir, record);
		return record;
	};

	it("currentPersonal (200) -> current, sent with the device's own credentials", async () => {
		const dir = home(env);
		let headers: Headers | undefined;
		const outcome = await refreshIdentity(dir, (async (_u, init) => {
			headers = new Headers(init?.headers);
			return json(200, fixture.currentPersonal);
		}) as typeof fetch);
		expect(outcome).toBe("current");
		expect(headers?.get("authorization")).toBe("Bearer fixture-api-key");
		expect(headers?.get("x-cyrus-team-id")).toBe(TEAM);
		const record = readPairingRecord(dir);
		expect(record).toMatchObject({
			status: "current",
			source: "refresh",
			identity: {
				ownerEmail: "owner@example.com",
				retrievedAt: fixture.currentPersonal.retrievedAt,
			},
		});
		expect(JSON.stringify(record)).not.toContain("fixture-api-key");
	});

	it("currentRejected (401), confirmed by a second 401 -> revoked, identity discarded", async () => {
		const dir = home(env);
		seed(dir);
		let calls = 0;
		const outcome = await refreshIdentity(
			dir,
			(async () => {
				calls++;
				return json(401, fixture.currentRejected);
			}) as typeof fetch,
			undefined,
			0,
		);
		expect(outcome).toBe("revoked");
		expect(calls).toBe(2);
		expect(readPairingRecord(dir)).toMatchObject({
			status: "revoked",
			identity: null,
		});
	});

	it.each([
		["401 then 200", [401, 200], "current"],
		["401 then 503", [401, 503], "stale"],
	])("a single 401 is not revocation: %s -> %s", async (_n, statuses, expected) => {
		const dir = home(env);
		seed(dir);
		const replies = [...(statuses as number[])];
		const outcome = await refreshIdentity(
			dir,
			(async () => {
				const status = replies.shift() ?? 503;
				if (status === 200) return json(200, fixture.currentPersonal);
				if (status === 401) return json(401, fixture.currentRejected);
				return json(503, { success: false, error: "Identity unavailable" });
			}) as typeof fetch,
			undefined,
			0,
		);
		expect(outcome).toBe(expected);
		expect(readPairingRecord(dir)?.status).toBe(expected);
		expect(readPairingRecord(dir)?.identity?.ownerEmail).toBe(
			"owner@example.com",
		);
	});

	it.each([
		["503", () => json(503, { success: false, error: "Identity unavailable" })],
		[
			"200 text/html (route not deployed)",
			() =>
				new Response("<!DOCTYPE html><html></html>", {
					status: 200,
					headers: { "content-type": "text/html; charset=utf-8" },
				}),
		],
		[
			"cross-team body",
			() =>
				json(200, {
					...fixture.currentPersonal,
					team: { id: "other", name: "Other" },
				}),
		],
		[
			"network error",
			() => {
				throw new Error("offline");
			},
		],
	])("%s -> stale, last identity kept", async (_n, reply) => {
		const dir = home(env);
		seed(dir);
		expect(
			await refreshIdentity(dir, (async () => reply()) as typeof fetch),
		).toBe("stale");
		expect(readPairingRecord(dir)).toMatchObject({
			status: "stale",
			identity: { ownerEmail: "owner@example.com" },
		});
	});

	it("unlinked without credentials", async () => {
		expect(await refreshIdentity(home())).toBe("unlinked");
	});
});
