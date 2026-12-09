import { readFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { gitCredentialResponse } from "cyrus-config-updater";

/**
 * `cyrus __git-credential [--cyrus-home <path>] <get|store|erase>`
 *
 * Private subcommand that Git invokes as a credential helper (standard Git
 * credential protocol on stdin/stdout). Registered only for Git processes
 * Cyrus launches (see `applyScopedGitCredentialEnv`). Runs before any worker,
 * env-file, Sentry or commander setup, and prints only credential lines.
 * Fully synchronous: async stdout writes to a pipe could be cut off by exit.
 */
export function runGitCredentialHelper(args: string[]): number {
	let cyrusHome = process.env.CYRUS_HOME || join(homedir(), ".cyrus");
	const rest: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--cyrus-home" && args[i + 1]) {
			cyrusHome = resolve(args[++i]!);
		} else {
			rest.push(args[i]!);
		}
	}
	const operation = rest[0];
	let output: string;
	try {
		const input = operation === "get" ? readFileSync(0, "utf8") : "";
		output = gitCredentialResponse(operation, input, cyrusHome);
	} catch {
		// Fail closed: never let Git fall back to keyrings or prompts.
		output = operation === "get" ? "quit=true\n" : "";
	}
	if (output) writeSync(1, output);
	return 0;
}
