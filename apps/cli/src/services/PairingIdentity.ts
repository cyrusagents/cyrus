import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConfigApiResponse } from "cyrus-cloudflare-tunnel-client";

/**
 * What a pairing linked this home to, as reported by Hosted in the pairing
 * response. Stored in `<cyrusHome>/pairing.json` (no secrets) so a host such
 * as the macOS app can show it. Fields Hosted did not report are null: the
 * kind is never inferred from the URL, key format or anything else.
 */
export interface PairingIdentity {
	kind: "personal" | "shared" | null;
	deviceName: string | null;
	ownerName: string | null;
	teamName: string | null;
	teamId: string | null;
	deviceId: string | null;
	hostedUrl: string;
	linkedAt: string;
}

function text(value: unknown, max = 200): string | null {
	return typeof value === "string" && value.trim().length > 0
		? value.trim().slice(0, max)
		: null;
}

export function pairingIdentityFrom(
	config: NonNullable<ConfigApiResponse["config"]>,
	hostedUrl: string,
	now: Date = new Date(),
): PairingIdentity {
	const kind = config.device?.kind;
	return {
		kind: kind === "personal" || kind === "shared" ? kind : null,
		deviceName: text(config.device?.name),
		// An owner only exists for personal devices.
		ownerName: kind === "personal" ? text(config.device?.ownerName) : null,
		teamName: text(config.team?.name),
		teamId: text(config.teamId),
		deviceId: text(config.deviceId),
		hostedUrl,
		linkedAt: now.toISOString(),
	};
}

export function writePairingIdentity(
	cyrusHome: string,
	identity: PairingIdentity,
): void {
	const file = join(cyrusHome, "pairing.json");
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, file);
}
