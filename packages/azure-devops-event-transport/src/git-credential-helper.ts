import { execFileSync } from "node:child_process";

/**
 * Git credential helper for Azure Repos. It holds no secret: it reads
 * AZURE_DEVOPS_PAT from the environment of whichever git process asks, so the
 * PAT is never written to .git/config or a remote URL. Runs through the sh
 * that ships with git on Linux, macOS and Git for Windows.
 */
export const AZURE_DEVOPS_CREDENTIAL_HELPER = `!f() { test "$1" = get && test -n "$AZURE_DEVOPS_PAT" && printf 'username=pat\\npassword=%s\\n' "$AZURE_DEVOPS_PAT"; }; f`;

/** Hosts covered: dev.azure.com and legacy {org}.visualstudio.com. */
export const AZURE_DEVOPS_CREDENTIAL_KEYS = [
	"credential.https://dev.azure.com.helper",
	"credential.https://*.visualstudio.com.helper",
] as const;

/**
 * Install the helper in the repository's local .git/config (worktrees share
 * it). The empty first value resets helpers inherited from global/system
 * config (e.g. Git Credential Manager) for these hosts only.
 *
 * @returns true when the config was changed.
 */
export function ensureAzureDevOpsCredentialHelper(repoPath: string): boolean {
	let changed = false;
	for (const key of AZURE_DEVOPS_CREDENTIAL_KEYS) {
		if (
			currentValues(repoPath, key).join("\n") ===
			`\n${AZURE_DEVOPS_CREDENTIAL_HELPER}`
		) {
			continue;
		}
		try {
			git(repoPath, ["config", "--local", "--unset-all", key]);
		} catch {
			// Not set yet
		}
		git(repoPath, ["config", "--local", "--add", key, ""]);
		git(repoPath, [
			"config",
			"--local",
			"--add",
			key,
			AZURE_DEVOPS_CREDENTIAL_HELPER,
		]);
		changed = true;
	}
	return changed;
}

function currentValues(repoPath: string, key: string): string[] {
	try {
		const out = git(repoPath, ["config", "--local", "--get-all", key]);
		return out.replace(/\n$/, "").split("\n");
	} catch {
		return [];
	}
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}
