import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
} from "node:fs";
import { basename, join, relative } from "node:path";

/**
 * Reliable repository cloning for `/api/update/repository`.
 *
 * Each clone runs in its own private job directory under
 * `<repos>/.cyrus-clone-staging/` and is published with a single `rename`
 * only after git exits 0 and the checkout validates. The destination is never
 * written in place, so a crash, timeout or cancellation cannot leave a
 * half-cloned repository that would later be reported as present.
 *
 * Safety rules:
 * - A job only ever removes the exact directory it created. Leftovers from a
 *   crashed process are never reused or swept; quarantined residue is never
 *   deleted by the runtime.
 * - Symlinks are never followed: a symlinked destination, `.git` or staging
 *   root is a conflict.
 * - Logs carry a category and a random job id only — never repository names,
 *   URLs, paths, git output or exception messages.
 *
 * One clone per repository name runs at a time in this process; Cyrus holds
 * a single-instance lock per Cyrus home, so in-process deduplication is
 * sufficient.
 */

/** Version of the clone protocol, reported in every new-mode response. */
export const CLONE_PROTOCOL_VERSION = 1;

/** Directory (inside the repos dir) holding job directories and quarantined residue. */
export const CLONE_STAGING_DIRNAME = ".cyrus-clone-staging";

/** Local git config key written into a staged clone once git has exited 0. */
const EMPTY_MARKER_KEY = "cyrus.clonecomplete";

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
		"The repository name must be a single path segment and not a reserved name.",
	invalid_clone_mode: 'clone_mode must be "ensure" or "status".',
	destination_conflict:
		"The destination holds something other than a usable checkout of this repository. It was left untouched.",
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

function log(jobId: string, outcome: string): void {
	console.log(`[RepositoryClone] job ${jobId}: ${outcome}`);
}

// ---------------------------------------------------------------------------
// Input validation and URL handling
// ---------------------------------------------------------------------------

const RESERVED_NAMES = new Set([".", "..", ".git", CLONE_STAGING_DIRNAME]);

/**
 * A repository name (or Linear team key) becomes one directory, so it must be
 * a single path segment. Dot-names such as `.github` are valid; `.`, `..`,
 * `.git` and the staging directory are reserved.
 */
export function isValidRepositoryName(name: unknown): name is string {
	return (
		typeof name === "string" &&
		name.length > 0 &&
		name.length <= 255 &&
		!RESERVED_NAMES.has(name.toLowerCase()) &&
		// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters
		!/[/\\\x00-\x1f\x7f]/.test(name)
	);
}

export type NormalizedRepoUrl = string;

const ALLOWED_SCHEMES = new Set(["https", "http", "ssh", "git", "file"]);

// Apply the same ceiling after Git URL rewrites, including Git invoked by gh.
// Preserve any tighter transport restrictions inherited from the operator.
function allowedProtocols(
	base: NodeJS.ProcessEnv,
	policies: Map<string, string>,
): string {
	const inherited = base.GIT_ALLOW_PROTOCOL?.split(":");
	return [...ALLOWED_SCHEMES]
		.filter((scheme) => {
			if (inherited && !inherited.includes(scheme)) return false;
			const policy =
				policies.get(`protocol.${scheme}.allow`) ??
				policies.get("protocol.allow") ??
				(scheme === "file" ? "user" : "always");
			if (policy === "always") return true;
			return (
				policy === "user" &&
				/^(1|yes|true|on)$/i.test(base.GIT_PROTOCOL_FROM_USER ?? "1")
			);
		})
		.join(":");
}

/** Only GitHub.com has known-equivalent clone spellings. Elsewhere even
 * the SSH user, a leading slash or the .git suffix can change the repo.
 * Keep an exact digest rather than retaining credentials in the job history. */
function parseRepoUrl(url: string): NormalizedRepoUrl | null {
	let githubPath: string | undefined;
	// Git interprets a double colon before the path as a remote helper.
	if (/^[^/:]+::/.test(url)) return null;
	if (url.includes("://")) {
		if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return null;
		const parsed = new URL(url);
		const scheme = parsed.protocol.slice(0, -1).toLowerCase();
		if (
			!ALLOWED_SCHEMES.has(scheme) ||
			!parsed.pathname ||
			(!parsed.host && scheme !== "file")
		)
			return null;
		const decoded = decodeURIComponent(parsed.pathname);
		if (
			parsed.host.toLowerCase() === "github.com" &&
			(scheme === "https" || (scheme === "ssh" && parsed.username === "git")) &&
			!parsed.search &&
			!parsed.hash
		)
			githubPath = decoded.slice(1);
	} else {
		const scp = url.match(/^(?:([^@/:]+)@)?([^@/:]+):(.+)$/);
		if (!scp?.[2] || !scp[3]) return null;
		if (scp[1] === "git" && scp[2].toLowerCase() === "github.com")
			githubPath = scp[3];
	}
	if (githubPath && /^[a-z0-9_.-]+\/[a-z0-9_.-]+\/?$/i.test(githubPath)) {
		return (
			"github:" +
			githubPath
				.replace(/\/$/, "")
				.replace(/\.git$/i, "")
				.toLowerCase()
		);
	}
	return `exact:${createHash("sha256").update(url).digest("hex")}`;
}

/**
 * Parse a clone URL into a comparable form, or null when it is not a
 * supported Git URL (including malformed percent-encoding). Rejects
 * option-like values and whitespace so the URL can never be read as a flag.
 */
export function normalizeRepoUrl(raw: unknown): NormalizedRepoUrl | null {
	if (typeof raw !== "string") return null;
	const url = raw.trim();
	if (!url || url.startsWith("-") || /[\s\0]/.test(url)) return null;
	try {
		return parseRepoUrl(url);
	} catch {
		return null;
	}
}

/** Strip credentials from a URL before it is returned to the caller. */
export function redactRepoUrl(raw: string): string {
	if (!raw.includes("://")) return raw;
	try {
		const parsed = new URL(raw);
		parsed.username = "";
		parsed.password = "";
		parsed.search = "";
		parsed.hash = "";
		return parsed.toString();
	} catch {
		return raw.replace(/\/\/[^/@]*@/, "//");
	}
}

/** Unresolved SSH aliases cannot prove two origins are the same. */
export function repoUrlsMatch(
	a: NormalizedRepoUrl | null,
	b: NormalizedRepoUrl | null,
): boolean {
	return a !== null && a === b;
}

// ---------------------------------------------------------------------------
// git helpers
// ---------------------------------------------------------------------------

interface RunResult {
	code: number | null;
	stdout: string;
}

/**
 * Run git without a shell. stdout is captured (bounded) only when asked, so
 * commands with large output (e.g. reading the whole index) stay cheap.
 */
function runGit(
	cwd: string,
	args: string[],
	capture = true,
): Promise<RunResult> {
	return new Promise((resolve) => {
		let stdout = "";
		const child = spawn("git", ["-c", "core.fsmonitor=false", ...args], {
			cwd,
			env: {
				...process.env,
				// Inspection must never fetch objects.
				GIT_ALLOW_PROTOCOL: "",
				GIT_OPTIONAL_LOCKS: "0",
				GIT_TERMINAL_PROMPT: "0",
			},
			stdio: ["ignore", capture ? "pipe" : "ignore", "ignore"],
			timeout: GIT_READ_TIMEOUT_MS,
			windowsHide: true,
		});
		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdout.length <= 64 * 1024) stdout += chunk.toString();
		});
		child.on("error", () => resolve({ code: null, stdout: "" }));
		child.on("close", (code) => resolve({ code, stdout: stdout.trim() }));
	});
}

// GIT_ALLOW_PROTOCOL overrides protocol.*.allow. Read the effective config
// in the clone cwd first, including system, user and command-scope settings.
async function clonePolicies(cwd: string): Promise<Map<string, string> | null> {
	const result = await runGit(cwd, [
		"config",
		"--null",
		"--get-regexp",
		"^protocol(\\.[^.]+)?\\.allow$",
	]);
	const policies = new Map<string, string>();
	if (result.code === 1 && !result.stdout) return policies; // No matching keys.
	if (
		result.code !== 0 ||
		result.stdout.length > 64 * 1024 ||
		!result.stdout.endsWith("\0")
	)
		return null;
	for (const entry of result.stdout.slice(0, -1).split("\0")) {
		const split = entry.indexOf("\n");
		if (split < 1) return null;
		policies.set(entry.slice(0, split), entry.slice(split + 1).toLowerCase());
	}
	return policies;
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
	return (await runGit(cwd, args, false)).code === 0;
}

async function gitOut(cwd: string, args: string[]): Promise<string | null> {
	const r = await runGit(cwd, args);
	return r.code === 0 ? r.stdout : null;
}

function lstatOrNull(p: string): ReturnType<typeof lstatSync> | null {
	try {
		return lstatSync(p);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

// ---------------------------------------------------------------------------
// Checkout validation (read-only)
// ---------------------------------------------------------------------------

export type CheckoutState =
	| { kind: "absent" }
	| { kind: "empty_dir" }
	| { kind: "complete" }
	| { kind: "incomplete" }
	| { kind: "conflict" };

/**
 * Inspect `path` without modifying it or following symlinks.
 *
 * - complete: a checkout root (real `.git` directory) whose origin is
 *   `expected` and that either has a HEAD commit with its tree and a readable
 *   index, or is a genuinely empty repository this runtime published (HEAD
 *   names an unborn branch, no refs, nothing but `.git`, completion marker).
 * - incomplete: the same empty shape without the marker — the residue of a
 *   clone interrupted during fetch. Safe to set aside.
 * - conflict: everything else, including anything broken or unverifiable.
 */
export async function inspectCheckout(
	path: string,
	expected: NormalizedRepoUrl,
): Promise<CheckoutState> {
	const conflict: CheckoutState = { kind: "conflict" };
	let st: ReturnType<typeof lstatSync> | null;
	let entries: string[];
	let realPath: string;
	try {
		st = lstatOrNull(path);
		if (!st) return { kind: "absent" };
		if (!st.isDirectory()) return conflict; // includes symlinks
		entries = readdirSync(path);
		if (entries.length === 0) return { kind: "empty_dir" };
		const dotGit = lstatOrNull(join(path, ".git"));
		if (!dotGit?.isDirectory()) return conflict; // missing, file or symlink
		realPath = realpathSync(path);
	} catch {
		return conflict;
	}

	const top = await gitOut(path, ["rev-parse", "--show-toplevel"]);
	if (!top || relative(realPath, top) !== "") return conflict;

	const origin = await gitOut(path, ["config", "--get", "remote.origin.url"]);
	if (origin === null || !repoUrlsMatch(normalizeRepoUrl(origin), expected)) {
		return conflict;
	}

	if (await gitOk(path, ["rev-parse", "--verify", "-q", "HEAD^{commit}"])) {
		const indexPath = await gitOut(path, [
			"rev-parse",
			"--path-format=absolute",
			"--git-path",
			"index",
		]);
		const usable =
			(await gitOk(path, ["cat-file", "-e", "HEAD^{tree}"])) &&
			indexPath !== null &&
			lstatOrNullSafe(indexPath)?.isFile() === true &&
			// Fails on a corrupt or unreadable index.
			(await gitOk(path, ["ls-files", "--stage"]));
		return usable ? { kind: "complete" } : conflict;
	}

	// No HEAD commit: only the exact shape of an empty repository qualifies.
	const emptyShape =
		entries.length === 1 &&
		(await gitOk(path, ["symbolic-ref", "-q", "HEAD"])) &&
		(await gitOut(path, ["for-each-ref", "--count=1"])) === "";
	if (!emptyShape) return conflict; // e.g. dangling default branch
	const marker = await gitOut(path, ["config", "--get", EMPTY_MARKER_KEY]);
	return marker === "true" ? { kind: "complete" } : { kind: "incomplete" };
}

function lstatOrNullSafe(p: string): ReturnType<typeof lstatSync> | null {
	try {
		return lstatOrNull(p);
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Clone process
// ---------------------------------------------------------------------------

const activeChildren = new Set<ChildProcess>();
let exitHookInstalled = false;

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
	// A descendant may keep stderr open after the group leader exits.
	try {
		if (process.platform !== "win32" && child.pid) {
			process.kill(-child.pid, signal);
			return;
		}
	} catch {
		// fall through to killing the direct child
	}
	if (child.exitCode !== null || child.signalCode !== null) return;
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
	policies = new Map<string, string>(),
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		...base,
		GIT_ALLOW_PROTOCOL: allowedProtocols(base, policies),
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

/** Map git/gh stderr to a category. The text itself is never logged or returned. */
function categorizeCloneFailure(stderr: string): CloneErrorCategory {
	return /authentication failed|could not read (username|password)|terminal prompts disabled|permission denied \(publickey|repository (?:'[^'\n]+' )?(?:not found|does not exist)|remote: .*access denied|returned error: 40[134]|does not appear to be a git repository|could not find repository|http 40[134]/i.test(
		stderr,
	)
		? "repository_unavailable"
		: "clone_failed";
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
	beforePublish?: () => Promise<void>;
	/** Test hook, awaited inside ensure() after inspecting the destination. */
	afterEnsureInspect?: () => Promise<void>;
}

interface CloneJob {
	name: string;
	id: string;
	normalized: NormalizedRepoUrl;
	startedAt: Date;
	cancelled: boolean;
	child?: ChildProcess;
	promise: Promise<CloneResult>;
}

export class RepositoryCloneManager {
	private readonly jobs = new Map<string, CloneJob>();
	private readonly finished = new Map<
		string,
		{ normalized: NormalizedRepoUrl; result: CloneResult }
	>();
	/** Bumped on every delete start/end, so an ensure that raced a delete can tell. */
	private readonly generations = new Map<string, number>();
	private readonly deleting = new Set<string>();
	readonly stagingRoot: string;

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

	// Only fold the lock key. Reject a different spelling while busy, since
	// case-sensitive filesystems have distinct destinations and case-insensitive ones map `Repo` and `repo` to one directory.
	private key(name: string): string {
		return name.toLowerCase();
	}

	private generation(key: string): number {
		return this.generations.get(key) ?? 0;
	}

	private pending(job: CloneJob): CloneResult {
		return {
			ok: true,
			action: "pending",
			startedAt: job.startedAt.toISOString(),
		};
	}

	/** Read-only: never creates, removes or starts anything. */
	async status(req: CloneRequest): Promise<CloneResult> {
		const key = this.key(req.name);
		const job = this.jobs.get(key);
		if (job) {
			return job.name === req.name &&
				repoUrlsMatch(job.normalized, req.normalized)
				? this.pending(job)
				: { ok: false, category: "destination_conflict" };
		}
		const state = await inspectCheckout(
			this.destinationFor(req.name),
			req.normalized,
		);
		const raced = this.jobs.get(key);
		if (raced) {
			return this.join(raced, req).result;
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
		const key = this.key(req.name);
		if (this.deleting.has(key)) {
			return { result: { ok: false, category: "clone_cancelled" } };
		}
		const existing = this.jobs.get(key);
		if (existing) return this.join(existing, req);

		const generation = this.generation(key);
		const state = await inspectCheckout(
			this.destinationFor(req.name),
			req.normalized,
		);
		if (this.options.afterEnsureInspect)
			await this.options.afterEnsureInspect();

		// Re-check after the awaits: a delete or another ensure may have run.
		if (this.deleting.has(key) || this.generation(key) !== generation) {
			return { result: { ok: false, category: "clone_cancelled" } };
		}
		const raced = this.jobs.get(key);
		if (raced) return this.join(raced, req);

		// The inspection just verified this checkout. Don't yield after the
		// generation check: deletion could invalidate a second status read.
		if (state.kind === "complete")
			return { result: { ok: true, action: "verified" } };
		if (state.kind === "conflict") {
			return { result: { ok: false, category: "destination_conflict" } };
		}
		// absent / empty_dir / incomplete: an explicit ensure is a new attempt.
		this.finished.delete(req.name);
		const job = this.startJob(key, req);
		return { result: this.pending(job), job: job.promise };
	}

	private join(
		job: CloneJob,
		req: CloneRequest,
	): { result: CloneResult; job?: Promise<CloneResult> } {
		return job.name === req.name &&
			repoUrlsMatch(job.normalized, req.normalized)
			? { result: this.pending(job), job: job.promise }
			: { result: { ok: false, category: "destination_conflict" } };
	}

	/**
	 * Start deleting `name`: new ensures are refused, and a running clone is
	 * cancelled and awaited so it can never publish after the deletion.
	 * Always pair with endDelete().
	 */
	async beginDelete(name: string): Promise<boolean | "busy"> {
		const key = this.key(name);
		const job = this.jobs.get(key);
		if (this.deleting.has(key) || (job && job.name !== name)) return "busy";
		this.deleting.add(key);
		this.generations.set(key, this.generation(key) + 1);
		this.finished.delete(name);
		if (!job) return false;
		job.cancelled = true;
		if (job.child) killTree(job.child, "SIGTERM");
		await job.promise;
		return true;
	}

	endDelete(name: string): void {
		const key = this.key(name);
		this.deleting.delete(key);
		this.generations.set(key, this.generation(key) + 1);
		this.finished.delete(name);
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

	private startJob(key: string, req: CloneRequest): CloneJob {
		const job: CloneJob = {
			name: req.name,
			id: randomBytes(4).toString("hex"),
			normalized: req.normalized,
			startedAt: new Date(),
			cancelled: false,
			promise: Promise.resolve({ ok: false, category: "internal_error" }),
		};
		this.jobs.set(key, job);
		job.promise = this.runJob(job, req)
			.catch((): CloneResult => ({ ok: false, category: "internal_error" }))
			.then((result) => {
				log(job.id, result.ok ? result.action : result.category);
				if (this.jobs.get(key) === job) this.jobs.delete(key);
				if (!job.cancelled) {
					this.finished.set(req.name, { normalized: req.normalized, result });
				}
				return result;
			});
		return job;
	}

	/** Create (or accept) the staging root; refuse anything but a real directory. */
	private prepareStagingRoot(): void {
		mkdirSync(this.reposDir, { recursive: true });
		try {
			mkdirSync(this.stagingRoot, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const st = lstatSync(this.stagingRoot);
		if (!st.isDirectory()) throw new Error("staging root is not a directory");
	}

	private async runJob(job: CloneJob, req: CloneRequest): Promise<CloneResult> {
		this.prepareStagingRoot();
		// Private to this job (mode 0700, unique name). Only this directory is
		// ever removed by this job; nothing else in the staging root is touched.
		const jobDir = mkdtempSync(join(this.stagingRoot, "job-"));
		const checkout = join(jobDir, "checkout");
		const discard = () => {
			const st = lstatOrNullSafe(jobDir);
			if (st?.isDirectory()) {
				rmSync(jobDir, { recursive: true, force: true, maxRetries: 3 });
			}
		};
		const fail = (category: CloneErrorCategory): CloneResult => {
			try {
				discard();
			} catch {
				log(job.id, "staging cleanup failed");
			}
			return { ok: false, category };
		};

		const policies = await clonePolicies(jobDir);
		if (job.cancelled) return fail("clone_cancelled");
		if (!policies) return fail("clone_failed");
		const outcome = await this.spawnClone(job, req, jobDir, checkout, policies);
		if (job.cancelled) return fail("clone_cancelled");
		if (outcome.spawnErrorCode) {
			return fail(
				outcome.spawnErrorCode === "ENOENT"
					? "clone_tool_unavailable"
					: "clone_failed",
			);
		}
		if (outcome.timedOut) return fail("clone_timeout");
		if (outcome.code !== 0) return fail(categorizeCloneFailure(outcome.stderr));

		// git exited 0. The marker only matters for a genuinely empty
		// repository; inspectCheckout ignores it for anything else.
		const marked = await gitOk(checkout, [
			"config",
			"--local",
			EMPTY_MARKER_KEY,
			"true",
		]);
		if (!marked) return fail("clone_verification_failed");
		const staged = await inspectCheckout(checkout, req.normalized);
		if (staged.kind !== "complete") return fail("clone_verification_failed");

		if (this.options.beforePublish) await this.options.beforePublish();

		const dest = this.destinationFor(req.name);
		const destState = await inspectCheckout(dest, req.normalized);
		if (job.cancelled) return fail("clone_cancelled");
		if (destState.kind === "complete") {
			// A usable checkout appeared meanwhile; keep it.
			discard();
			return { ok: true, action: "verified" };
		}
		if (destState.kind === "conflict") return fail("destination_conflict");

		// Publication is synchronous from here, so a cancellation (which can
		// only run between awaits) was either seen above or comes after.
		try {
			this.publish(jobDir, checkout, dest, destState);
		} catch {
			return fail("destination_conflict");
		}
		try {
			rmdirSync(jobDir); // now empty; never recursive on success
		} catch {
			log(job.id, "staging cleanup failed");
		}
		return { ok: true, action: "cloned" };
	}

	private publish(
		jobDir: string,
		checkout: string,
		dest: string,
		inspected: CheckoutState,
	): void {
		// Re-check synchronously that the destination is still what we
		// inspected; never replace anything else.
		const st = lstatOrNull(dest);
		if (st) {
			if (!st.isDirectory()) throw new Error("conflict");
			const names = readdirSync(dest);
			if (names.length === 0) {
				rmdirSync(dest);
			} else if (
				inspected.kind === "incomplete" &&
				names.length === 1 &&
				names[0] === ".git"
			) {
				// Interrupted-clone residue: set aside, never deleted.
				renameSync(
					dest,
					join(this.stagingRoot, `quarantine-${basename(jobDir).slice(4)}`),
				);
			} else {
				throw new Error("conflict");
			}
		} else if (inspected.kind === "incomplete") {
			throw new Error("conflict");
		}
		renameSync(checkout, dest);
	}

	private spawnClone(
		job: CloneJob,
		req: CloneRequest,
		jobDir: string,
		checkout: string,
		policies: Map<string, string>,
	): Promise<{
		code: number | null;
		timedOut: boolean;
		spawnErrorCode?: string;
		stderr: string;
	}> {
		installExitHook();
		const [command, args] = req.useGit
			? ["git", ["clone", "--", req.url, checkout]]
			: ["gh", ["repo", "clone", req.url, checkout]];

		return new Promise((resolve) => {
			let stderr = "";
			let timedOut = false;
			let spawnErrorCode: string | undefined;
			let killTimer: NodeJS.Timeout | undefined;
			let settled = false;

			const child = spawn(command, args, {
				cwd: jobDir,
				env: buildCloneEnv(process.env, policies),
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
			// Catches a cancellation that landed before the child existed.
			const cancelPoll = setInterval(() => {
				if (job.cancelled) escalate();
			}, 100);

			child.stderr?.on("data", (chunk: Buffer) => {
				stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_BYTES);
			});
			const finish = (code: number | null) => {
				if (settled) return;
				settled = true;
				clearTimeout(deadline);
				clearInterval(cancelPoll);
				if (killTimer) clearTimeout(killTimer);
				activeChildren.delete(child);
				job.child = undefined;
				// Make sure nothing left in the group keeps writing.
				killTree(child, "SIGKILL");
				resolve({ code, timedOut, spawnErrorCode, stderr });
			};
			child.on("error", (error: NodeJS.ErrnoException) => {
				spawnErrorCode = error.code ?? "unknown";
				finish(null);
			});
			child.on("close", (code) => finish(code));
		});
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
