import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Reliable repository cloning for `/api/update/repository`.
 *
 * Every clone runs into a private staging directory inside the repos
 * directory and is published with a single `rename` only after git exits 0
 * and the checkout validates (correct origin, usable HEAD or a legitimately
 * empty repository). The destination is never written in place, so a crash,
 * timeout or cancellation can never leave a half-cloned repository where the
 * runtime (or a legacy runtime) would later report it as present.
 *
 * One clone per repository name runs at a time in this process; Cyrus already
 * holds a single-instance lock per Cyrus home, so in-process deduplication is
 * sufficient. Staging leftovers from a previous process are removed when the
 * next clone for that name starts.
 */

/** Version of the clone protocol, reported in every new-mode response. */
export const CLONE_PROTOCOL_VERSION = 1;

/** Directory (inside the repos dir) holding staging clones and quarantined partial checkouts. */
export const CLONE_STAGING_DIRNAME = ".cyrus-clone-staging";

/** Local git config key written into a staged clone once git has exited 0. */
const COMPLETE_MARKER_KEY = "cyrus.clonecomplete";

const DEFAULT_CLONE_TIMEOUT_MS = 20 * 60 * 1000;
const DEFAULT_KILL_GRACE_MS = 5000;
const GIT_READ_TIMEOUT_MS = 30_000;
const STDERR_TAIL_BYTES = 16 * 1024;

export type CloneErrorCategory =
	| "invalid_request"
	| "invalid_repository_url"
	| "invalid_repository_name"
	| "invalid_clone_mode"
	| "destination_conflict"
	| "clone_cancelled"
	| "repository_unavailable"
	| "clone_timeout"
	| "clone_failed"
	| "clone_verification_failed"
	| "clone_tool_unavailable"
	| "internal_error";

export type CloneAction = "pending" | "missing" | "verified" | "cloned";

export type CloneResult =
	| {
			ok: true;
			action: CloneAction;
			reason?: "absent" | "incomplete";
			startedAt?: string;
	  }
	| { ok: false; category: CloneErrorCategory };

export const CLONE_ERROR_DETAILS: Record<CloneErrorCategory, string> = {
	invalid_request: "The request payload is invalid.",
	invalid_repository_url:
		"The repository URL is missing or not a supported Git URL.",
	invalid_repository_name:
		"The repository name must be a single path segment that does not start with a dot.",
	invalid_clone_mode: 'clone_mode must be "ensure" or "status".',
	destination_conflict:
		"The destination already holds something other than a checkout of this repository. It was left untouched.",
	clone_cancelled:
		"The clone was cancelled because the repository was removed.",
	repository_unavailable:
		"The repository could not be accessed. Check that it exists and that the runtime's Git credentials can read it.",
	clone_timeout: "The clone did not finish within the time limit.",
	clone_failed: "Git could not clone the repository.",
	clone_verification_failed:
		"The clone finished but did not produce a usable checkout of the requested repository.",
	clone_tool_unavailable:
		"The Git tool needed to clone this repository is not installed.",
	internal_error: "The runtime hit an unexpected error.",
};

export const CLONE_ERROR_HTTP_STATUS: Record<CloneErrorCategory, number> = {
	invalid_request: 400,
	invalid_repository_url: 400,
	invalid_repository_name: 400,
	invalid_clone_mode: 400,
	destination_conflict: 409,
	clone_cancelled: 409,
	repository_unavailable: 422,
	clone_timeout: 422,
	clone_failed: 422,
	clone_verification_failed: 422,
	clone_tool_unavailable: 422,
	internal_error: 500,
};

// ---------------------------------------------------------------------------
// Input validation and URL handling
// ---------------------------------------------------------------------------

/**
 * A repository name becomes a directory directly under the repos dir, so it
 * must be one path segment. Leading dots are reserved (staging directory).
 */
export function isValidRepositoryName(name: unknown): name is string {
	return (
		typeof name === "string" &&
		name.length > 0 &&
		name.length <= 255 &&
		!name.startsWith(".") &&
		!/[/\\\0\r\n]/.test(name)
	);
}

export interface NormalizedRepoUrl {
	scheme: string;
	host: string;
	path: string;
}

const ALLOWED_SCHEMES = new Set(["https", "http", "ssh", "git", "file"]);

/**
 * Parse a clone URL into a comparable form, or null when it is not a
 * supported Git URL. Rejects option-like values and control characters so the
 * URL can never be read as a flag.
 */
export function normalizeRepoUrl(raw: unknown): NormalizedRepoUrl | null {
	if (typeof raw !== "string") return null;
	const url = raw.trim();
	if (!url || url.startsWith("-") || /[\s\0]/.test(url)) return null;

	const cleanPath = (p: string, lower: boolean) => {
		let out = p.replace(/^\/+/, "").replace(/\/+$/, "");
		out = out.replace(/\.git$/i, "").replace(/\/+$/, "");
		return lower ? out.toLowerCase() : out;
	};

	if (url.includes("://")) {
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			return null;
		}
		const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
		if (!ALLOWED_SCHEMES.has(scheme)) return null;
		if (scheme === "file") {
			const path = cleanPath(decodeURIComponent(parsed.pathname), false);
			return path ? { scheme, host: "", path } : null;
		}
		const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
		const path = cleanPath(decodeURIComponent(parsed.pathname), true);
		return host && path ? { scheme, host, path } : null;
	}

	// scp-like syntax: [user@]host:path
	const scp = url.match(/^(?:[^@/:]+@)?([^@/:]+):(.+)$/);
	if (scp?.[1] && scp[2]) {
		const path = cleanPath(scp[2], true);
		return path ? { scheme: "ssh", host: scp[1].toLowerCase(), path } : null;
	}
	return null;
}

/** Strip credentials from a URL before it is logged or returned. */
export function redactRepoUrl(raw: string): string {
	if (!raw.includes("://")) return raw;
	try {
		const parsed = new URL(raw);
		parsed.username = "";
		parsed.password = "";
		return parsed.toString();
	} catch {
		return raw.replace(/\/\/[^/@]*@/, "//");
	}
}

/**
 * Whether two clone URLs name the same repository. Hosts must match unless
 * one side is an SSH host alias (no dot, e.g. `github-work`), in which case
 * the repository path decides.
 */
export function repoUrlsMatch(
	a: NormalizedRepoUrl | null,
	b: NormalizedRepoUrl | null,
): boolean {
	if (!a || !b) return false;
	if ((a.scheme === "file") !== (b.scheme === "file")) return false;
	if (a.path !== b.path) return false;
	if (a.host === b.host) return true;
	const isAlias = (h: string) => h.length > 0 && !h.includes(".");
	return isAlias(a.host) || isAlias(b.host);
}

// ---------------------------------------------------------------------------
// Checkout validation (read-only)
// ---------------------------------------------------------------------------

export type CheckoutState =
	| { kind: "absent" }
	| { kind: "empty_dir" }
	| { kind: "complete" }
	| { kind: "incomplete" }
	| { kind: "conflict"; reason: string };

function readOnlyGitEnv(): NodeJS.ProcessEnv {
	return {
		...process.env,
		GIT_OPTIONAL_LOCKS: "0",
		GIT_TERMINAL_PROMPT: "0",
	};
}

async function gitRead(
	cwd: string,
	args: string[],
): Promise<{ ok: boolean; stdout: string }> {
	try {
		const { stdout } = await execFileAsync(
			"git",
			["-c", "core.fsmonitor=false", ...args],
			{
				cwd,
				env: readOnlyGitEnv(),
				timeout: GIT_READ_TIMEOUT_MS,
				maxBuffer: 1024 * 1024,
			},
		);
		return { ok: true, stdout: String(stdout).trim() };
	} catch {
		return { ok: false, stdout: "" };
	}
}

function safeRealpath(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

/**
 * Inspect `path` without modifying it.
 *
 * - complete: a checkout root whose origin is `expected` and which has a HEAD
 *   commit and an index, or — for a legitimately empty repository — the
 *   completion marker this runtime writes before publishing.
 * - incomplete: only `.git` (origin `expected`, no commits, no refs) — the
 *   residue of a clone interrupted during fetch. Safe to set aside.
 * - conflict: anything else that is not absent or an empty directory,
 *   including every case we cannot verify.
 */
export async function inspectCheckout(
	path: string,
	expected: NormalizedRepoUrl,
): Promise<CheckoutState> {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			try {
				lstatSync(path);
				return { kind: "conflict", reason: "dangling symlink" };
			} catch {
				return { kind: "absent" };
			}
		}
		return { kind: "conflict", reason: `unreadable (${code ?? "unknown"})` };
	}
	if (!st.isDirectory()) return { kind: "conflict", reason: "not a directory" };

	let entries: string[];
	try {
		entries = readdirSync(path);
	} catch {
		return { kind: "conflict", reason: "unreadable directory" };
	}
	if (entries.length === 0) return { kind: "empty_dir" };
	if (!entries.includes(".git")) {
		return { kind: "conflict", reason: "not a git repository" };
	}

	const top = await gitRead(path, ["rev-parse", "--show-toplevel"]);
	if (!top.ok) {
		// git cannot read it: we cannot tell whose it is, so never touch it.
		return { kind: "conflict", reason: "unreadable git repository" };
	}
	if (safeRealpath(top.stdout) !== safeRealpath(path)) {
		return { kind: "conflict", reason: "not a checkout root" };
	}

	const origin = await gitRead(path, ["config", "--get", "remote.origin.url"]);
	if (!origin.ok) return { kind: "conflict", reason: "no origin remote" };
	if (!repoUrlsMatch(normalizeRepoUrl(origin.stdout), expected)) {
		return { kind: "conflict", reason: "origin is a different repository" };
	}

	const head = await gitRead(path, [
		"rev-parse",
		"--verify",
		"-q",
		"HEAD^{commit}",
	]);
	if (head.ok) {
		const tree = await gitRead(path, ["cat-file", "-e", "HEAD^{tree}"]);
		const indexPath = await gitRead(path, [
			"rev-parse",
			"--path-format=absolute",
			"--git-path",
			"index",
		]);
		let hasIndex = false;
		try {
			hasIndex = indexPath.ok && statSync(indexPath.stdout).isFile();
		} catch {
			hasIndex = false;
		}
		// A commit without an index (interrupted checkout) may sit next to
		// partially written files: too uncertain to move, so report conflict.
		return tree.ok && hasIndex
			? { kind: "complete" }
			: { kind: "conflict", reason: "checkout without index" };
	}

	// Unborn HEAD: an empty repository (or a remote whose HEAD names a missing
	// branch) is only trusted when this runtime published it.
	const marker = await gitRead(path, ["config", "--get", COMPLETE_MARKER_KEY]);
	if (marker.ok && marker.stdout === "true") return { kind: "complete" };

	// The only state treated as an interrupted clone (safe to set aside and
	// replace): nothing but `.git`, no commits and no refs at all — what a
	// clone killed during fetch leaves behind. Anything else may hold user
	// work and is reported as a conflict.
	const refs = await gitRead(path, ["for-each-ref", "--count=1"]);
	if (entries.length === 1 && refs.ok && refs.stdout === "") {
		return { kind: "incomplete" };
	}
	return { kind: "conflict", reason: "unverifiable checkout" };
}

// ---------------------------------------------------------------------------
// Clone process
// ---------------------------------------------------------------------------

const activeChildren = new Set<ChildProcess>();
let exitHookInstalled = false;

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.exitCode !== null || child.signalCode !== null) return;
	try {
		if (process.platform !== "win32" && child.pid) {
			process.kill(-child.pid, signal);
			return;
		}
	} catch {
		// fall through to killing the direct child
	}
	try {
		child.kill(signal);
	} catch {
		// already gone
	}
}

function installExitHook(): void {
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	// Clones run in their own process group so they can be killed as a tree;
	// make sure they do not outlive a normal runtime exit.
	process.once("exit", () => {
		for (const child of activeChildren) killTree(child, "SIGKILL");
	});
}

/**
 * Environment for the clone: inherits everything (including the scoped
 * `GIT_CONFIG_*` credential helper entries and gh auth), forbids interactive
 * prompts, and appends stall detection without disturbing existing entries.
 */
export function buildCloneEnv(
	base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		...base,
		GIT_TERMINAL_PROMPT: "0",
		GH_PROMPT_DISABLED: "1",
		GCM_INTERACTIVE: "never",
	};
	const count = Number.parseInt(base.GIT_CONFIG_COUNT ?? "0", 10) || 0;
	const extra: Array<[string, string]> = [
		// Abort transfers slower than 1 KiB/s for 2 minutes (stalled network).
		["http.lowSpeedLimit", "1024"],
		["http.lowSpeedTime", "120"],
	];
	extra.forEach(([key, value], i) => {
		env[`GIT_CONFIG_KEY_${count + i}`] = key;
		env[`GIT_CONFIG_VALUE_${count + i}`] = value;
	});
	env.GIT_CONFIG_COUNT = String(count + extra.length);
	return env;
}

function categorizeCloneFailure(stderr: string): CloneErrorCategory {
	const s = stderr.toLowerCase();
	if (
		/authentication failed|could not read (username|password)|terminal prompts disabled|permission denied|repository not found|not found|access denied|returned error: 40[134]|does not appear to be a git repository|does not exist|could not find repository|http 40[134]/.test(
			s,
		)
	) {
		return "repository_unavailable";
	}
	return "clone_failed";
}

interface SpawnOutcome {
	code: number | null;
	timedOut: boolean;
	cancelled: boolean;
	spawnError?: NodeJS.ErrnoException;
	stderrTail: string;
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export interface CloneRequest {
	name: string;
	url: string;
	normalized: NormalizedRepoUrl;
	/** true: `git clone` (pushed tokens via credential helper); false: `gh repo clone` (self-host gh auth). */
	useGit: boolean;
}

export interface RepositoryCloneManagerOptions {
	/** Overall clone deadline. Defaults to CYRUS_REPOSITORY_CLONE_TIMEOUT_MS or 20 minutes. */
	timeoutMs?: number;
	killGraceMs?: number;
	/** Test hook, awaited after the staged clone validates and before publication. */
	beforePublish?: (name: string) => Promise<void>;
}

interface CloneJob {
	name: string;
	url: string;
	normalized: NormalizedRepoUrl;
	startedAt: Date;
	cancelled: boolean;
	child?: ChildProcess;
	promise: Promise<CloneResult>;
}

interface FinishedRecord {
	normalized: NormalizedRepoUrl;
	result: CloneResult;
}

export class RepositoryCloneManager {
	private readonly jobs = new Map<string, CloneJob>();
	private readonly finished = new Map<string, FinishedRecord>();
	private readonly stagingRoot: string;

	constructor(
		readonly reposDir: string,
		private readonly options: RepositoryCloneManagerOptions = {},
	) {
		this.stagingRoot = join(reposDir, CLONE_STAGING_DIRNAME);
	}

	destinationFor(name: string): string {
		return join(this.reposDir, name);
	}

	/** Number of clones currently running (for tests and diagnostics). */
	get activeCount(): number {
		return this.jobs.size;
	}

	private timeoutMs(): number {
		if (this.options.timeoutMs) return this.options.timeoutMs;
		const fromEnv = Number.parseInt(
			process.env.CYRUS_REPOSITORY_CLONE_TIMEOUT_MS ?? "",
			10,
		);
		return Number.isFinite(fromEnv) && fromEnv > 0
			? fromEnv
			: DEFAULT_CLONE_TIMEOUT_MS;
	}

	/** Read-only: never creates, removes or starts anything. */
	async status(req: CloneRequest): Promise<CloneResult> {
		const job = this.jobs.get(req.name);
		if (job) {
			return repoUrlsMatch(job.normalized, req.normalized)
				? {
						ok: true,
						action: "pending",
						startedAt: job.startedAt.toISOString(),
					}
				: { ok: false, category: "destination_conflict" };
		}
		const state = await inspectCheckout(
			this.destinationFor(req.name),
			req.normalized,
		);
		// A job may have started while we were inspecting.
		const raced = this.jobs.get(req.name);
		if (raced && repoUrlsMatch(raced.normalized, req.normalized)) {
			return {
				ok: true,
				action: "pending",
				startedAt: raced.startedAt.toISOString(),
			};
		}
		const record = this.finished.get(req.name);
		const sameRepo =
			record !== undefined && repoUrlsMatch(record.normalized, req.normalized);
		switch (state.kind) {
			case "complete":
				return {
					ok: true,
					action:
						sameRepo && record.result.ok && record.result.action === "cloned"
							? "cloned"
							: "verified",
				};
			case "conflict":
				return { ok: false, category: "destination_conflict" };
			default:
				if (sameRepo && !record.result.ok) return record.result;
				return {
					ok: true,
					action: "missing",
					reason: state.kind === "incomplete" ? "incomplete" : "absent",
				};
		}
	}

	/**
	 * Start (or join) a clone and return without waiting for it. Returns the
	 * job promise when a clone is running so the legacy path can await it.
	 */
	async ensure(
		req: CloneRequest,
	): Promise<{ result: CloneResult; job?: Promise<CloneResult> }> {
		const existing = this.jobs.get(req.name);
		if (existing) return this.joinResult(existing, req);

		const state = await inspectCheckout(
			this.destinationFor(req.name),
			req.normalized,
		);

		// Re-check after the await: another request may have started a job.
		const raced = this.jobs.get(req.name);
		if (raced) return this.joinResult(raced, req);

		if (state.kind === "complete") {
			return { result: await this.status(req) };
		}
		if (state.kind === "conflict") {
			return { result: { ok: false, category: "destination_conflict" } };
		}

		// absent / empty_dir / incomplete: an explicit ensure is a new attempt.
		this.finished.delete(req.name);
		const job = this.startJob(req);
		return {
			result: {
				ok: true,
				action: "pending",
				startedAt: job.startedAt.toISOString(),
			},
			job: job.promise,
		};
	}

	private joinResult(
		job: CloneJob,
		req: CloneRequest,
	): { result: CloneResult; job?: Promise<CloneResult> } {
		if (!repoUrlsMatch(job.normalized, req.normalized)) {
			return { result: { ok: false, category: "destination_conflict" } };
		}
		return {
			result: {
				ok: true,
				action: "pending",
				startedAt: job.startedAt.toISOString(),
			},
			job: job.promise,
		};
	}

	/**
	 * Cancel any running clone for `name`, wait for it to stop, and forget its
	 * outcome. Used before a repository is deleted so a clone that is still
	 * running can never publish after the deletion.
	 */
	async cancel(name: string): Promise<boolean> {
		const job = this.jobs.get(name);
		this.finished.delete(name);
		if (!job) return false;
		job.cancelled = true;
		if (job.child) killTree(job.child, "SIGTERM");
		await job.promise;
		this.finished.delete(name);
		return true;
	}

	/** Remove staging clones and quarantined partial checkouts for `name`. */
	removeStaging(name: string): void {
		rmSync(join(this.stagingRoot, name), {
			recursive: true,
			force: true,
			maxRetries: 3,
		});
	}

	private startJob(req: CloneRequest): CloneJob {
		const job: CloneJob = {
			name: req.name,
			url: req.url,
			normalized: req.normalized,
			startedAt: new Date(),
			cancelled: false,
			promise: Promise.resolve({ ok: false, category: "internal_error" }),
		};
		this.jobs.set(req.name, job);
		job.promise = this.runJob(job, req)
			.catch((error): CloneResult => {
				console.error(
					`[RepositoryClone] ${req.name}: unexpected error: ${error instanceof Error ? error.message : String(error)}`,
				);
				return { ok: false, category: "internal_error" };
			})
			.then((result) => {
				if (this.jobs.get(req.name) === job) this.jobs.delete(req.name);
				if (!job.cancelled) {
					this.finished.set(req.name, { normalized: req.normalized, result });
				}
				return result;
			});
		return job;
	}

	private async runJob(job: CloneJob, req: CloneRequest): Promise<CloneResult> {
		const nameStaging = join(this.stagingRoot, req.name);
		mkdirSync(nameStaging, { recursive: true });
		// Leftovers from an interrupted clone (crash/restart) are never reused.
		for (const entry of readdirSync(nameStaging)) {
			if (entry.startsWith("clone-")) {
				rmSync(join(nameStaging, entry), {
					recursive: true,
					force: true,
					maxRetries: 3,
				});
			}
		}
		const staging = join(
			nameStaging,
			`clone-${process.pid}-${randomBytes(4).toString("hex")}`,
		);
		const cleanup = () => {
			try {
				rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
			} catch (error) {
				console.warn(
					`[RepositoryClone] ${req.name}: could not remove staging clone: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		};

		const outcome = await this.spawnClone(job, req, staging);
		if (outcome.cancelled || job.cancelled) {
			cleanup();
			return { ok: false, category: "clone_cancelled" };
		}
		if (outcome.spawnError) {
			cleanup();
			const category: CloneErrorCategory =
				outcome.spawnError.code === "ENOENT"
					? "clone_tool_unavailable"
					: "clone_failed";
			this.logFailure(req, category, outcome.spawnError.message);
			return { ok: false, category };
		}
		if (outcome.timedOut) {
			cleanup();
			this.logFailure(req, "clone_timeout", outcome.stderrTail);
			return { ok: false, category: "clone_timeout" };
		}
		if (outcome.code !== 0) {
			cleanup();
			const category = categorizeCloneFailure(outcome.stderrTail);
			this.logFailure(req, category, outcome.stderrTail);
			return { ok: false, category };
		}

		// git exited 0: mark the staged clone complete (this is what lets a
		// legitimately empty repository validate), then validate it.
		const marked = await gitWrite(staging, [
			"config",
			"--local",
			COMPLETE_MARKER_KEY,
			"true",
		]);
		const stagedState = marked
			? await inspectCheckout(staging, req.normalized)
			: ({ kind: "conflict", reason: "marker" } as CheckoutState);
		if (stagedState.kind !== "complete") {
			cleanup();
			this.logFailure(
				req,
				"clone_verification_failed",
				stagedState.kind === "conflict" ? stagedState.reason : stagedState.kind,
			);
			return { ok: false, category: "clone_verification_failed" };
		}

		if (this.options.beforePublish) await this.options.beforePublish(req.name);

		const dest = this.destinationFor(req.name);
		const destState = await inspectCheckout(dest, req.normalized);
		if (job.cancelled) {
			cleanup();
			return { ok: false, category: "clone_cancelled" };
		}
		if (destState.kind === "complete") {
			// Someone else produced a usable checkout meanwhile; keep theirs.
			cleanup();
			return { ok: true, action: "verified" };
		}
		if (destState.kind === "conflict") {
			cleanup();
			this.logFailure(req, "destination_conflict", destState.reason);
			return { ok: false, category: "destination_conflict" };
		}

		// Publication: synchronous from here on, so a cancellation (which only
		// runs between awaits) is either seen above or happens after publish.
		try {
			this.publish(staging, dest, destState, nameStaging);
		} catch (error) {
			cleanup();
			const code = (error as NodeJS.ErrnoException).code;
			const category: CloneErrorCategory =
				code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOTDIR"
					? "destination_conflict"
					: "clone_failed";
			this.logFailure(
				req,
				category,
				error instanceof Error ? error.message : String(error),
			);
			return { ok: false, category };
		}
		console.log(
			`[RepositoryClone] ${req.name}: cloned ${redactRepoUrl(req.url)} into ${dest}`,
		);
		return { ok: true, action: "cloned" };
	}

	private publish(
		staging: string,
		dest: string,
		destState: CheckoutState,
		nameStaging: string,
	): void {
		// Re-check synchronously: the destination must still be what we
		// inspected. Never replace anything that is not empty or ours.
		let current: CheckoutState["kind"] = "absent";
		try {
			const st = lstatSync(dest);
			if (st.isDirectory()) {
				const names = readdirSync(dest);
				current =
					names.length === 0
						? "empty_dir"
						: names.length === 1 && names[0] === ".git"
							? "incomplete"
							: "conflict";
			} else {
				current = "conflict";
			}
		} catch {
			current = "absent";
		}
		if (current === "empty_dir") {
			rmdirSync(dest);
		} else if (current === "incomplete") {
			if (destState.kind !== "incomplete") {
				const err = new Error("destination changed") as NodeJS.ErrnoException;
				err.code = "EEXIST";
				throw err;
			}
			// Keep the partial checkout (never delete user data); it is removed
			// with the repository.
			const quarantine = join(
				nameStaging,
				`incomplete-${Date.now()}-${randomBytes(3).toString("hex")}`,
			);
			renameSync(dest, quarantine);
			console.warn(
				`[RepositoryClone] moved incomplete checkout at ${dest} to ${quarantine}`,
			);
		} else if (current === "conflict") {
			const err = new Error(
				"destination changed or is not a directory",
			) as NodeJS.ErrnoException;
			err.code = "ENOTDIR";
			throw err;
		}
		renameSync(staging, dest);
	}

	private logFailure(req: CloneRequest, category: string, detail: string) {
		const scrubbed = detail
			.replace(/\/\/[^/@\s]*@/g, "//")
			.trim()
			.split("\n")
			.slice(-5)
			.join(" | ");
		console.error(
			`[RepositoryClone] ${req.name}: ${category} cloning ${redactRepoUrl(req.url)}${scrubbed ? `: ${scrubbed}` : ""}`,
		);
	}

	private spawnClone(
		job: CloneJob,
		req: CloneRequest,
		staging: string,
	): Promise<SpawnOutcome> {
		installExitHook();
		const [command, args] = req.useGit
			? ["git", ["clone", "--", req.url, staging]]
			: ["gh", ["repo", "clone", req.url, staging]];

		return new Promise<SpawnOutcome>((resolve) => {
			let stderrTail = "";
			let timedOut = false;
			let spawnError: NodeJS.ErrnoException | undefined;
			let killTimer: NodeJS.Timeout | undefined;
			let settled = false;

			const child = spawn(command, args, {
				cwd: this.reposDir,
				env: buildCloneEnv(),
				stdio: ["ignore", "ignore", "pipe"],
				detached: process.platform !== "win32",
				windowsHide: true,
			});
			job.child = child;
			activeChildren.add(child);

			const escalate = () => {
				killTree(child, "SIGTERM");
				killTimer ??= setTimeout(
					() => killTree(child, "SIGKILL"),
					this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
				);
			};
			const deadline = setTimeout(() => {
				timedOut = true;
				escalate();
			}, this.timeoutMs());
			// A cancel() may have landed before the child existed.
			if (job.cancelled) escalate();
			const cancelPoll = setInterval(() => {
				if (job.cancelled) escalate();
			}, 100);

			child.stderr?.on("data", (chunk: Buffer) => {
				stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_BYTES);
			});
			const finish = (code: number | null) => {
				if (settled) return;
				settled = true;
				clearTimeout(deadline);
				clearInterval(cancelPoll);
				if (killTimer) clearTimeout(killTimer);
				activeChildren.delete(child);
				job.child = undefined;
				// Make sure nothing in the group keeps writing to staging.
				killTree(child, "SIGKILL");
				resolve({
					code,
					timedOut,
					cancelled: job.cancelled,
					spawnError,
					stderrTail,
				});
			};
			child.on("error", (error: NodeJS.ErrnoException) => {
				spawnError = error;
				finish(null);
			});
			child.on("close", (code) => finish(code));
		});
	}
}

async function gitWrite(cwd: string, args: string[]): Promise<boolean> {
	try {
		await execFileAsync("git", args, {
			cwd,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			timeout: GIT_READ_TIMEOUT_MS,
		});
		return true;
	} catch {
		return false;
	}
}

const managers = new Map<string, RepositoryCloneManager>();

/** One manager per repos directory, shared by every ConfigUpdater in the process. */
export function getRepositoryCloneManager(
	reposDir: string,
): RepositoryCloneManager {
	let manager = managers.get(reposDir);
	if (!manager) {
		manager = new RepositoryCloneManager(reposDir);
		managers.set(reposDir, manager);
	}
	return manager;
}
