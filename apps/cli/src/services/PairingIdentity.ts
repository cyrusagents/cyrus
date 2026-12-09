import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Paired-device identity for display (CYHOST-1574 contract).
 *
 * Source: Hosted's `PairedDeviceIdentity` schema v1, returned at pairing as
 * `config.identity` and later by `GET /api/devices/identity`, plus the
 * additive `owner.email` (personal devices only). The shared fixture
 * `spikes/macos-app/tests/fixtures/paired-device-identity.v1.json` is kept
 * byte-identical in cyrus-hosted.
 *
 * Nothing here is inferred: the kind, workspace and email come only from
 * Hosted. Fields Hosted omits stay null and are shown as "not reported".
 */
export interface StoredIdentity {
	kind: "personal" | "shared";
	workspaceId: string;
	workspaceName: string | null;
	/** Personal devices only. */
	ownerEmail: string | null;
	/** Personal devices only. Not displayed (Connor: show the email). */
	ownerDisplayName: string | null;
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
 * Validate a `PairedDeviceIdentity` v1 object. Returns null for anything that
 * isn't one, or whose workspace doesn't match the paired team.
 */
export function parseIdentity(
	raw: unknown,
	expectedTeamId?: string | null,
): StoredIdentity | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (r.schemaVersion !== 1) return null;
	if (r.kind !== "personal" && r.kind !== "shared") return null;
	const workspace = r.workspace as Record<string, unknown> | null | undefined;
	const workspaceId = text(workspace?.id, 100);
	if (!workspaceId) return null;
	if (expectedTeamId && workspaceId !== expectedTeamId) return null;
	const retrievedAt = iso(r.retrievedAt);
	if (!retrievedAt) return null;
	const owner =
		r.kind === "personal" && r.owner && typeof r.owner === "object"
			? (r.owner as Record<string, unknown>)
			: null;
	return {
		kind: r.kind,
		workspaceId,
		workspaceName: text(workspace?.name, 100),
		ownerEmail: owner ? email(owner.email) : null,
		ownerDisplayName: owner ? text(owner.displayName, 100) : null,
		deviceId: text(r.deviceId, 100),
		deviceName: text(r.deviceName, 100),
		pairedAt: iso(r.pairedAt),
		retrievedAt,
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
	config: { identity?: unknown; teamId?: string },
	hostedUrl: string,
	now: Date = new Date(),
): PairingRecord {
	const identity = parseIdentity(config.identity, config.teamId);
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
	let response: Response;
	try {
		response = await fetchImpl(`${hostedUrl}/api/devices/identity`, {
			headers: {
				Authorization: `Bearer ${apiKey}`,
				"X-Cyrus-Team-Id": teamId,
				Accept: "application/json",
			},
			signal: AbortSignal.timeout(10_000),
		});
	} catch {
		write("stale", previous?.identity ?? null);
		return "stale";
	}
	// Only the JSON API counts. A UI route answering 200 text/html (seen on a
	// staging build without the endpoint) is not an identity.
	const isJson = (response.headers.get("content-type") ?? "").includes(
		"application/json",
	);
	if (isJson && response.status === 401) {
		write("revoked", null);
		return "revoked";
	}
	if (isJson && response.status === 200) {
		const body = (await response.json().catch(() => null)) as {
			success?: boolean;
			identity?: unknown;
		} | null;
		const identity = body?.success
			? parseIdentity(body.identity, teamId)
			: null;
		if (identity) {
			write("current", identity);
			return "current";
		}
	}
	write("stale", previous?.identity ?? null);
	return "stale";
}
