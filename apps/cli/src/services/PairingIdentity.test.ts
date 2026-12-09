import { describe, expect, it } from "vitest";
import { pairingIdentityFrom } from "./PairingIdentity.js";

const base = { cloudflareToken: "t", apiKey: "k", teamId: "team-1" };
const now = new Date("2026-12-09T00:00:00Z");

describe("pairingIdentityFrom", () => {
	it("records a personal device with its owner and team", () => {
		expect(
			pairingIdentityFrom(
				{
					...base,
					deviceId: "dev-1",
					device: { kind: "personal", name: " Studio ", ownerName: "Connor" },
					team: { name: "Ceedar" },
				},
				"https://staging.app.atcyrus.com",
				now,
			),
		).toEqual({
			kind: "personal",
			deviceName: "Studio",
			ownerName: "Connor",
			teamName: "Ceedar",
			teamId: "team-1",
			deviceId: "dev-1",
			hostedUrl: "https://staging.app.atcyrus.com",
			linkedAt: "2026-12-09T00:00:00.000Z",
		});
	});

	it("never keeps an owner for a shared machine", () => {
		const identity = pairingIdentityFrom(
			{ ...base, device: { kind: "shared", ownerName: "Someone" } },
			"https://app.atcyrus.com",
			now,
		);
		expect(identity).toMatchObject({ kind: "shared", ownerName: null });
	});

	it("leaves the kind unknown when Hosted does not report it (never inferred)", () => {
		const today = pairingIdentityFrom(base, "https://app.atcyrus.com", now);
		expect(today).toMatchObject({
			kind: null,
			deviceName: null,
			ownerName: null,
			teamName: null,
			teamId: "team-1",
		});
		const bogus = pairingIdentityFrom(
			{
				...base,
				device: { kind: "laptop" as never, ownerName: "x" },
				team: { name: 42 as never },
			},
			"https://app.atcyrus.com",
			now,
		);
		expect(bogus).toMatchObject({
			kind: null,
			ownerName: null,
			teamName: null,
		});
	});
});
