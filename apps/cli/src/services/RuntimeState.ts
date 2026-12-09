import {
	closeSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";

/**
 * Exit code when another live runtime already owns this Cyrus home.
 * Supervisors (the macOS app) treat it as non-retryable.
 */
export const EXIT_ALREADY_RUNNING = 75;

/**
 * Exit code when the server port (on any localhost address) is held by
 * another process. Startup stops before any tunnel connects. Not retryable.
 */
export const EXIT_PORT_IN_USE = 73;

/**
 * Exit code when Hosted has confirmed this pairing is revoked
 * (`<home>/pairing.json` status "revoked"). Not retryable; link again.
 */
export const EXIT_PAIRING_REVOKED = 77;

export type RuntimePhase = "starting" | "ready" | "stopping";

/** Contents of `<cyrusHome>/runtime.json`. */
export interface RuntimeStateRecord {
	pid: number;
	phase: RuntimePhase;
	version: string;
	startedAt: string;
	updatedAt: string;
	serverPort?: number;
	/** Whether startup connected a Cloudflare tunnel (only with CLOUDFLARE_TOKEN). */
	tunnel?: "connected" | "none";
}

export type AcquireResult =
	| { acquired: true }
	| { acquired: false; holder: RuntimeStateRecord };

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists but belongs to someone else.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * One runtime per Cyrus home, plus a truthful readiness record.
 *
 * Two runtimes on the same home would run two tunnel connectors with the
 * same token, splitting webhook traffic. The record is also the readiness
 * signal for supervisors: `phase` only becomes `ready` after startup has
 * completed (server listening and, if configured, the tunnel connected).
 */
export class RuntimeState {
	readonly filePath: string;
	private record?: RuntimeStateRecord;

	constructor(cyrusHome: string) {
		this.filePath = join(cyrusHome, "runtime.json");
	}

	/** Returns the current holder if it is a live process other than us. */
	readLiveHolder(): RuntimeStateRecord | undefined {
		try {
			const holder = JSON.parse(
				readFileSync(this.filePath, "utf8"),
			) as RuntimeStateRecord;
			if (
				typeof holder.pid === "number" &&
				holder.pid !== process.pid &&
				isAlive(holder.pid)
			) {
				return holder;
			}
		} catch {
			// Missing or unreadable: no live holder.
		}
		return undefined;
	}

	acquire(version: string): AcquireResult {
		const now = new Date().toISOString();
		const record: RuntimeStateRecord = {
			pid: process.pid,
			phase: "starting",
			version,
			startedAt: now,
			updatedAt: now,
		};
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				// O_EXCL: exactly one creator wins a race between two starts.
				const fd = openSync(this.filePath, "wx", 0o600);
				writeSync(fd, JSON.stringify(record, null, 2));
				closeSync(fd);
				this.record = record;
				return { acquired: true };
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const holder = this.readLiveHolder();
				if (holder) return { acquired: false, holder };
				// Stale record from a crashed runtime: remove and retry once.
				try {
					unlinkSync(this.filePath);
				} catch {
					// Another starter may have removed it first.
				}
			}
		}
		const holder = this.readLiveHolder();
		if (holder) return { acquired: false, holder };
		throw new Error(`Could not acquire ${this.filePath}`);
	}

	update(fields: Partial<Omit<RuntimeStateRecord, "pid" | "startedAt">>): void {
		if (!this.record) return;
		this.record = {
			...this.record,
			...fields,
			updatedAt: new Date().toISOString(),
		};
		const tmp = `${this.filePath}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(this.record, null, 2), { mode: 0o600 });
		renameSync(tmp, this.filePath);
	}

	/** Remove the record if (and only if) this process owns it. Sync-safe for `exit`. */
	release(): void {
		if (!this.record) return;
		this.record = undefined;
		try {
			const current = JSON.parse(
				readFileSync(this.filePath, "utf8"),
			) as RuntimeStateRecord;
			if (current.pid === process.pid) unlinkSync(this.filePath);
		} catch {
			// Already gone.
		}
	}
}
