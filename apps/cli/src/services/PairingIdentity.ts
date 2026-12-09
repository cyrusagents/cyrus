import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Paired-device identity for display (CYHOST-1574 contract, agreed at
 * cyrus-hosted #1594 @ 7e9ad56a, docs/paired-device-identity.md).
 *
 * Pairing (`GET /api/config`): `config.device { id, kind, name, ownerName,
 * ownerEmail, pairedAt }` and `config.team { id, name }`.
 * Refresh (`GET /api/devices/identity`): `{ success, device, team, retrievedAt }`.
 * The fixture `spikes/macos-app/tests/fixtures/paired-device-identity.json` is
 * a byte-identical copy of cyrus-hosted `docs/fixtures/paired-device-identity.json`.
 *
 * Nothing is inferred: kind, team and email come only from Hosted. Missing
 * fields stay null and are shown as "not reported".
 */
export interface StoredIdentity {
	kind: "personal" | "shared";
	teamId: string;
	teamName: string | null;
	/** Personal devices only: the owner's Cyrus account email (displayed). */
	ownerEmail: string | null;
	/** Personal devices only. Not displayed. */
	ownerName: string | null;
	deviceId: string | null;
	deviceName: string | null;
	pairedAt: string | null;
	retrievedAt: string;
}

/** `<cyrusHome>/pairing.json`: no secrets, mode 600. */
export interface PairingRecord {
	schemaVersion: 1;
	/**
	 * current: from pairing or a successful refresh; stale: refresh failed
	 * (kept for display, not authoritative); revoked: Hosted rejected the
	 * device's credentials (identity discarded); unknown: Hosted didn't report
	 * an identity.
	 */
	status: "current" | "stale" | "revoked" | "unknown";
	source: "pairing" | "refresh";
	identity: StoredIdentity | null;
	teamId: string | null;
	hostedUrl: string;
	updatedAt: string;
}

function text(value: unknown, max = 200): string | null {
	return typeof value === "string" && value.trim().length > 0
		? value.trim().slice(0, max)
		: null;
}

function email(value: unknown): string | null {
	const v = text(value, 254);
	return v && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
}

function iso(value: unknown): string | null {
	const v = text(value, 40);
	return v && Number.isFinite(Date.parse(v)) ? v : null;
}

/**
 * Validate Hosted's `device` + `team` pair. Returns null when either is
 * missing or malformed, or the team differs from the paired team.
 */
export function parseIdentity(
	device: unknown,
	team: unknown,
	options: { expectedTeamId?: string | null; retrievedAt: string },
): StoredIdentity | null {
	if (
		!device ||
		typeof device !== "object" ||
		!team ||
		typeof team !== "object"
	)
		return null;
	const d = device as Record<string, unknown>;
	const t = team as Record<string, unknown>;
	if (d.kind !== "personal" && d.kind !== "shared") return null;
	const teamId = text(t.id, 100);
	if (!teamId) return null;
	if (options.expectedTeamId && teamId !== options.expectedTeamId) return null;
	const personal = d.kind === "personal";
	return {
		kind: d.kind,
		teamId,
		teamName: text(t.name, 100),
		ownerEmail: personal ? email(d.ownerEmail) : null,
		ownerName: personal ? text(d.ownerName, 100) : null,
		deviceId: text(d.id, 100),
		deviceName: text(d.name, 100),
		pairedAt: iso(d.pairedAt),
		retrievedAt: iso(options.retrievedAt) ?? new Date().toISOString(),
	};
}

export function pairingFile(cyrusHome: string): string {
	return join(cyrusHome, "pairing.json");
}

export function readPairingRecord(cyrusHome: string): PairingRecord | null {
	try {
		const record = JSON.parse(readFileSync(pairingFile(cyrusHome), "utf8"));
		return record?.schemaVersion === 1 ? (record as PairingRecord) : null;
	} catch {
		return null;
	}
}

export function writePairingRecord(
	cyrusHome: string,
	record: PairingRecord,
): void {
	const file = pairingFile(cyrusHome);
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, file);
}

/** The record written by `cyrus auth` from the pairing response. */
export function pairingRecordFromConfig(
	config: { device?: unknown; team?: unknown; teamId?: string },
	hostedUrl: string,
	now: Date = new Date(),
): PairingRecord {
	const identity = parseIdentity(config.device, config.team, {
		expectedTeamId: config.teamId,
		retrievedAt: now.toISOString(),
	});
	return {
		schemaVersion: 1,
		status: identity ? "current" : "unknown",
		source: "pairing",
		identity,
		teamId: text(config.teamId, 100),
		hostedUrl,
		updatedAt: now.toISOString(),
	};
}

export type RefreshOutcome = "current" | "stale" | "revoked" | "unlinked";

/** Exit codes for `cyrus __refresh-identity`. */
export const REFRESH_EXIT: Record<RefreshOutcome, number> = {
	current: 0,
	unlinked: 2,
	revoked: 3,
	stale: 4,
};

function readEnv(cyrusHome: string): Record<string, string> {
	const out: Record<string, string> = {};
	try {
		for (const line of readFileSync(join(cyrusHome, ".env"), "utf8").split(
			"\n",
		)) {
			const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
			if (m) out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
		}
	} catch {
		// No pairing.
	}
	return out;
}

/**
 * Refresh the identity from `GET /api/devices/identity` using this home's own
 * pairing credentials (never logged or written to pairing.json).
 */
export async function refreshIdentity(
	cyrusHome: string,
	fetchImpl: typeof fetch = fetch,
	now: () => Date = () => new Date(),
	confirmDelayMs = 1_500,
): Promise<RefreshOutcome> {
	const env = readEnv(cyrusHome);
	const apiKey = env.CYRUS_API_KEY;
	const teamId = env.CYRUS_TEAM_ID;
	const hostedUrl = (env.CYRUS_APP_URL || "https://app.atcyrus.com").replace(
		/\/$/,
		"",
	);
	if (!apiKey || !teamId) return "unlinked";
	const previous = readPairingRecord(cyrusHome);
	const write = (
		status: PairingRecord["status"],
		identity: StoredIdentity | null,
	) =>
		writePairingRecord(cyrusHome, {
			schemaVersion: 1,
			status,
			source:
				status === "current" ? "refresh" : (previous?.source ?? "refresh"),
			identity,
			teamId,
			hostedUrl,
			updatedAt: now().toISOString(),
		});
	const request = () =>
		fetchImpl(`${hostedUrl}/api/devices/identity`, {
			headers: {
				Authorization: `Bearer ${apiKey}`,
				"X-Cyrus-Team-Id": teamId,
				Accept: "application/json",
			},
			signal: AbortSignal.timeout(10_000),
		});
	const isJson = (r: Response) =>
		(r.headers.get("content-type") ?? "").includes("application/json");
	let response: Response;
	try {
		response = await request();
		// Revocation stops the runtime and blocks restarts, so confirm a 401
		// with one more request before acting on it. Anything else on the
		// second try (503, HTML, network) is treated as temporary.
		if (isJson(response) && response.status === 401) {
			await new Promise((r) => setTimeout(r, confirmDelayMs));
			response = await request();
		}
	} catch {
		write("stale", previous?.identity ?? null);
		return "stale";
	}
	// Only the JSON API counts. A UI route answering 200 text/html (seen on a
	// staging build without the endpoint) is not an identity.
	if (isJson(response) && response.status === 401) {
		write("revoked", null);
		return "revoked";
	}
	if (isJson(response) && response.status === 200) {
		const body = (await response.json().catch(() => null)) as {
			success?: boolean;
			device?: unknown;
			team?: unknown;
			retrievedAt?: string;
		} | null;
		const identity = body?.success
			? parseIdentity(body.device, body.team, {
					expectedTeamId: teamId,
					retrievedAt: body.retrievedAt ?? now().toISOString(),
				})
			: null;
		if (identity) {
			write("current", identity);
			return "current";
		}
	}
	write("stale", previous?.identity ?? null);
	return "stale";
}
