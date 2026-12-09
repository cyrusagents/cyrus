import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * TypeScript port of `scripts/managed-github-auth.cjs` (same policy, same
 * file formats), so the compiled Cyrus binary can resolve tokens without an
 * external Node.js. `managedGitHubAuth.test.ts` checks parity with the .cjs.
 *
 * A present token store is authoritative, even when empty or broken. The
 * enrollment marker keeps accidental deletion from silently restoring
 * unmanaged (personal) authentication.
 */
export interface ManagedToken {
	token: string;
	organization: string | null;
	expiresAt: string;
}

export interface ManagedAuth {
	managed: boolean;
	tokens: ManagedToken[];
}

function present(file: string): boolean {
	try {
		lstatSync(file);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
}

function isValidToken(t: unknown): t is ManagedToken {
	if (!t || typeof t !== "object") return false;
	const r = t as Record<string, unknown>;
	return (
		typeof r.token === "string" &&
		r.token.length > 0 &&
		!/[\s\0]/.test(r.token) &&
		(r.organization === null ||
			(typeof r.organization === "string" &&
				/^[a-z0-9-]+$/i.test(r.organization))) &&
		typeof r.expiresAt === "string" &&
		Number.isFinite(Date.parse(r.expiresAt))
	);
}

export function loadManagedAuth(
	cyrusHome: string,
	now: number = Date.now(),
): ManagedAuth {
	const file = join(cyrusHome, "github-tokens.json");
	const managed =
		present(file) || present(join(cyrusHome, "github-auth-managed"));
	if (!managed) return { managed: false, tokens: [] };
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		if (parsed.version !== 1 || !Array.isArray(parsed.tokens)) {
			throw new Error("malformed");
		}
		// Refuse the entire malformed snapshot; never reinterpret it as unmanaged.
		if (!parsed.tokens.every(isValidToken)) throw new Error("malformed");
		return {
			managed: true,
			tokens: (parsed.tokens as ManagedToken[]).filter(
				(t) => Date.parse(t.expiresAt) > now,
			),
		};
	} catch {
		return { managed: true, tokens: [] };
	}
}

export function resolveManagedToken(
	tokens: ManagedToken[],
	owner: string,
	sessionToken?: string,
): string | undefined {
	// An explicit owner must never borrow a different installation's credential.
	if (owner) {
		return tokens.find(
			(t) => t.organization?.toLowerCase() === owner.toLowerCase(),
		)?.token;
	}
	// Session snapshots are only hints, not an independent source of authority.
	if (sessionToken) return tokens.find((t) => t.token === sessionToken)?.token;
	return tokens.length === 1 ? tokens[0]!.token : undefined;
}

/**
 * Git credential protocol handler (same behavior as
 * `scripts/git-credential-cyrus.cjs`). Returns what to print on stdout.
 *
 * - Only `get` produces output; `store`/`erase` are no-ops.
 * - Non-github.com hosts and never-enrolled homes print nothing, so Git falls
 *   through to the next helper.
 * - A managed miss prints `quit=true`, so Git stops instead of falling back to
 *   keyrings or prompts.
 */
export function gitCredentialResponse(
	operation: string | undefined,
	input: string,
	cyrusHome: string,
	now: number = Date.now(),
): string {
	if (operation !== "get") return "";
	const attrs: Record<string, string> = {};
	for (const line of input.split("\n")) {
		const idx = line.indexOf("=");
		if (idx > 0) attrs[line.slice(0, idx)] = line.slice(idx + 1);
	}
	if ((attrs.host ?? "").toLowerCase() !== "github.com") return "";
	// With credential.useHttpPath=true git sends e.g. path=owner/repo.git
	const org = (attrs.path ?? "").split("/")[0] ?? "";
	const auth = loadManagedAuth(cyrusHome, now);
	if (!auth.managed) return "";
	const token = resolveManagedToken(auth.tokens, org);
	if (!token) return "quit=true\n";
	return `username=x-access-token\npassword=${token}\n`;
}

/** Private CLI subcommand that Git invokes as a credential helper. */
export const GIT_CREDENTIAL_SUBCOMMAND = "__git-credential";

/**
 * How Cyrus wires Git credentials, chosen by the host via
 * `CYRUS_GIT_CREDENTIAL_HELPER`:
 * - unset/`global` (default, droplets): today's global git config rewrite to
 *   `!node <helper.cjs>`.
 * - `scoped` (macOS app): `GIT_CONFIG_*` env on the Cyrus process, so only Git
 *   processes Cyrus launches use the helper; the user's ~/.gitconfig is never
 *   touched. The helper is this binary's `__git-credential` subcommand.
 * - `personal`: install nothing; Cyrus-launched Git uses the user's own
 *   credentials. An explicit opt-in.
 */
export type GitCredentialMode = "global" | "scoped" | "personal";

export function gitCredentialMode(
	env: NodeJS.ProcessEnv = process.env,
): GitCredentialMode {
	const value = env.CYRUS_GIT_CREDENTIAL_HELPER?.trim().toLowerCase();
	return value === "scoped" || value === "personal" ? value : "global";
}

/** argv that re-invokes this Cyrus binary (compiled) or script (Node/Bun). */
export function selfInvocation(
	execPath: string = process.execPath,
	argv: readonly string[] = process.argv,
): string[] {
	const script = argv[1];
	// Bun-compiled binaries report their entry inside the virtual /$bunfs.
	if (!script || script.startsWith("/$bunfs/")) return [execPath];
	return [execPath, script];
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

const SCOPED_KEYS = [
	"credential.https://github.com.useHttpPath",
	"credential.https://github.com.helper",
] as const;

/**
 * Scope the Cyrus helper to Git processes Cyrus launches, via `GIT_CONFIG_*`
 * (command-scope config, git >= 2.31). Agent sessions inherit it because
 * session env overlays process.env. Idempotent; preserves any GIT_CONFIG_*
 * entries the user already had.
 */
export function applyScopedGitCredentialEnv(
	cyrusHome: string,
	invocation: string[] = selfInvocation(),
	env: NodeJS.ProcessEnv = process.env,
): string {
	const helper = `!${[...invocation, GIT_CREDENTIAL_SUBCOMMAND, "--cyrus-home", cyrusHome].map(shellQuote).join(" ")}`;
	// Keep entries that are not ours (from the user's environment or a
	// previous call), then append ours.
	const existing: Array<[string, string]> = [];
	const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
	for (let i = 0; i < count; i++) {
		const key = env[`GIT_CONFIG_KEY_${i}`];
		const value = env[`GIT_CONFIG_VALUE_${i}`] ?? "";
		if (key && !(SCOPED_KEYS as readonly string[]).includes(key)) {
			existing.push([key, value]);
		}
		delete env[`GIT_CONFIG_KEY_${i}`];
		delete env[`GIT_CONFIG_VALUE_${i}`];
	}
	const entries: Array<[string, string]> = [
		...existing,
		["credential.https://github.com.useHttpPath", "true"],
		// An empty value resets helpers inherited from system/global config.
		["credential.https://github.com.helper", ""],
		["credential.https://github.com.helper", helper],
	];
	entries.forEach(([key, value], i) => {
		env[`GIT_CONFIG_KEY_${i}`] = key;
		env[`GIT_CONFIG_VALUE_${i}`] = value;
	});
	env.GIT_CONFIG_COUNT = String(entries.length);
	return helper;
}
