import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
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
	/** `holder` is absent when the owner hasn't published its record yet. */
	| { acquired: false; holder?: RuntimeStateRecord };

/** BSD/macOS `O_EXLOCK` (sys/fcntl.h); Node doesn't export the constant. */
const O_EXLOCK = 0x20;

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
 * An exclusive, kernel-held lock on a Cyrus home. The kernel releases it when
 * the owning process exits for any reason, so there is no stale state to
 * detect or take over, and no window in which a half-written file can be
 * mistaken for an abandoned one.
 *
 * - macOS/BSD: `open(<home>/runtime.lock, O_EXLOCK | O_NONBLOCK)` (flock).
 *   The lock file is never deleted; deleting it would break flock semantics.
 * - Linux: a listening abstract-namespace Unix socket named after the home's
 *   real path. Limitation: abstract sockets are per network namespace, so two
 *   containers with separate network namespaces sharing one home volume are
 *   not excluded.
 * - Elsewhere: no kernel lock is available; `tryLock` always succeeds.
 *
 * Node opens both with close-on-exec, so child processes (cloudflared, Claude)
 * never inherit the lock and can't keep it alive after Cyrus exits.
 */
class HomeLock {
	private fd?: number;
	private server?: Server;
	private readonly cyrusHome: string;

	constructor(cyrusHome: string) {
		this.cyrusHome = cyrusHome;
	}

	get held(): boolean {
		return this.fd !== undefined || this.server !== undefined;
	}

	async tryLock(): Promise<boolean> {
		if (this.held) return true;
		if (process.platform === "darwin" || process.platform === "freebsd") {
			try {
				this.fd = openSync(
					join(this.cyrusHome, "runtime.lock"),
					constants.O_RDWR |
						constants.O_CREAT |
						O_EXLOCK |
						constants.O_NONBLOCK,
					0o600,
				);
				return true;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "EAGAIN" || code === "EWOULDBLOCK") return false;
				throw error;
			}
		}
		if (process.platform === "linux") {
			const name = `\0cyrus-runtime-${createHash("sha256")
				.update(realpathSync(this.cyrusHome))
				.digest("hex")
				.slice(0, 40)}`;
			const server = createServer();
			const ok = await new Promise<boolean>((resolve, reject) => {
				server.once("error", (error: NodeJS.ErrnoException) =>
					error.code === "EADDRINUSE" ? resolve(false) : reject(error),
				);
				server.listen({ path: name, exclusive: true }, () => resolve(true));
			});
			if (!ok) return false;
			server.unref(); // the lock must not keep the process alive
			this.server = server;
			return true;
		}
		return true;
	}

	unlock(): void {
		if (this.fd !== undefined) {
			try {
				closeSync(this.fd);
			} catch {
				// Already closed.
			}
			this.fd = undefined;
		}
		if (this.server) {
			this.server.close();
			this.server = undefined;
		}
	}
}

/**
 * One runtime per Cyrus home, plus a truthful readiness record.
 *
 * Two runtimes on the same home would run two tunnel connectors with the
 * same token, splitting webhook traffic. Mutual exclusion is the kernel lock
 * above; `runtime.json` is only the readiness record for supervisors, written
 * atomically (temp file + rename) by the lock holder, so readers never see a
 * partial record. `phase` only becomes `ready` after startup has completed
 * (server listening and, if configured, the tunnel connected). A record left
 * by a crashed runtime is simply overwritten by the next lock holder.
 */
export class RuntimeState {
	readonly filePath: string;
	private readonly lock: HomeLock;
	private record?: RuntimeStateRecord;

	constructor(cyrusHome: string) {
		this.filePath = join(cyrusHome, "runtime.json");
		this.lock = new HomeLock(cyrusHome);
	}

	/** The published record, if its process is alive and isn't us. */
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
			// Missing or unreadable.
		}
		return undefined;
	}

	/**
	 * Take the home's lock without publishing a runtime record (for `cyrus
	 * auth`, so credentials are never rewritten under a live runtime). Keep it
	 * until `release()` or exit; `acquire()` reuses it.
	 */
	async lockHome(): Promise<AcquireResult> {
		if (await this.lock.tryLock()) return { acquired: true };
		return { acquired: false, holder: this.readLiveHolder() };
	}

	async acquire(version: string): Promise<AcquireResult> {
		const locked = await this.lockHome();
		if (!locked.acquired) return locked;
		const now = new Date().toISOString();
		this.record = {
			pid: process.pid,
			phase: "starting",
			version,
			startedAt: now,
			updatedAt: now,
		};
		this.write();
		return { acquired: true };
	}

	update(fields: Partial<Omit<RuntimeStateRecord, "pid" | "startedAt">>): void {
		if (!this.record) return;
		this.record = {
			...this.record,
			...fields,
			updatedAt: new Date().toISOString(),
		};
		this.write();
	}

	private write(): void {
		const tmp = `${this.filePath}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(this.record, null, 2), { mode: 0o600 });
		renameSync(tmp, this.filePath);
	}

	/** Remove our record (if it's still ours) and drop the lock. Sync-safe for `exit`. */
	release(): void {
		if (this.record) {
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
		this.lock.unlock();
	}
}
