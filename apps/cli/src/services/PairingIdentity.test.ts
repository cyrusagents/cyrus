import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	pairingRecordFromConfig,
	parseIdentity,
	readPairingRecord,
	refreshIdentity,
	type StoredIdentity,
	writePairingRecord,
} from "./PairingIdentity.js";

// Shared with cyrus-hosted (CYHOST-1574); keep byte-identical there.
const fixture = JSON.parse(
	readFileSync(
		join(
			__dirname,
			"../../../../spikes/macos-app/tests/fixtures/paired-device-identity.v1.json",
		),
		"utf8",
	),
);
const TEAM = "00000000-0000-4000-8000-0000000000aa";
const cases = fixture.cases as Record<
	string,
	{ identity: unknown; display: { type: string | null; value: string | null } }
>;

/** What the app shows for a stored identity (mirrors the Swift view). */
function display(identity: StoredIdentity | null) {
	if (!identity) return { type: null, value: null };
	return identity.kind === "personal"
		? { type: "Personal device", value: identity.ownerEmail }
		: { type: "Team runner", value: identity.workspaceName };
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

describe("PairedDeviceIdentity v1 (shared fixture)", () => {
	it.each(Object.keys(cases))("%s displays as the fixture expects", (name) => {
		const { identity, display: expected } = cases[name]!;
		const parsed = parseIdentity(identity, TEAM);
		expect(display(parsed)).toEqual({
			type: expected.type,
			value: expected.value,
		});
	});

	it("never substitutes the display name when the email is missing", () => {
		const parsed = parseIdentity(cases.personalWithoutEmail!.identity, TEAM);
		expect(parsed).toMatchObject({
			kind: "personal",
			ownerEmail: null,
			ownerDisplayName: "Fixture Owner",
		});
	});

	it("rejects an identity for a different workspace than the pairing", () => {
		expect(
			parseIdentity(cases.personal!.identity, "some-other-team"),
		).toBeNull();
	});

	it("records unknown when Hosted omits identity at pairing", () => {
		const record = pairingRecordFromConfig(
			{ teamId: TEAM },
			"https://staging.app.atcyrus.com",
		);
		expect(record).toMatchObject({ status: "unknown", identity: null });
	});
});

describe("refreshIdentity", () => {
	const env = `CYRUS_API_KEY=synthetic-key\nCYRUS_TEAM_ID=${TEAM}\nCYRUS_APP_URL=http://127.0.0.1:1\n`;
	const json = (status: number, body: unknown) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});

	it("stores the current identity and sends the device's own credentials", async () => {
		const dir = home(env);
		let seen: Headers | undefined;
		const outcome = await refreshIdentity(dir, (async (_url, init) => {
			seen = new Headers(init?.headers);
			return json(200, { success: true, identity: cases.teamRunner!.identity });
		}) as typeof fetch);
		expect(outcome).toBe("current");
		expect(seen?.get("authorization")).toBe("Bearer synthetic-key");
		expect(seen?.get("x-cyrus-team-id")).toBe(TEAM);
		const record = readPairingRecord(dir);
		expect(record).toMatchObject({ status: "current", source: "refresh" });
		expect(record?.identity?.workspaceName).toBe("Fixture Workspace");
		expect(JSON.stringify(record)).not.toContain("synthetic-key");
	});

	it("discards the identity when Hosted revokes the pairing (401)", async () => {
		const dir = home(env);
		writePairingRecord(
			dir,
			pairingRecordFromConfig(
				{ teamId: TEAM, identity: cases.personal!.identity },
				"x",
			),
		);
		const outcome = await refreshIdentity(dir, (async () =>
			json(401, { success: false })) as typeof fetch);
		expect(outcome).toBe("revoked");
		expect(readPairingRecord(dir)).toMatchObject({
			status: "revoked",
			identity: null,
		});
	});

	it.each([
		["503", () => json(503, { success: false, error: "Identity unavailable" })],
		[
			"200 text/html (UI route, endpoint not deployed)",
			() =>
				new Response("<!DOCTYPE html><html></html>", {
					status: 200,
					headers: { "content-type": "text/html; charset=utf-8" },
				}),
		],
		[
			"cross-workspace identity",
			() =>
				json(200, {
					success: true,
					identity: {
						...(cases.personal!.identity as object),
						workspace: { id: "other", name: "Other" },
					},
				}),
		],
		[
			"network error",
			() => {
				throw new Error("offline");
			},
		],
	])("keeps the last identity but marks it stale on %s", async (_name, reply) => {
		const dir = home(env);
		writePairingRecord(
			dir,
			pairingRecordFromConfig(
				{ teamId: TEAM, identity: cases.personal!.identity },
				"x",
			),
		);
		const outcome = await refreshIdentity(dir, (async () =>
			reply()) as typeof fetch);
		expect(outcome).toBe("stale");
		expect(readPairingRecord(dir)).toMatchObject({
			status: "stale",
			identity: { ownerEmail: "owner@example.com" },
		});
	});

	it("reports unlinked without credentials", async () => {
		expect(await refreshIdentity(home())).toBe("unlinked");
	});
});
