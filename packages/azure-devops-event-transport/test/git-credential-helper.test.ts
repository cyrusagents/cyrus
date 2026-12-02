import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AZURE_DEVOPS_CREDENTIAL_HELPER,
	AZURE_DEVOPS_CREDENTIAL_KEYS,
	ensureAzureDevOpsCredentialHelper,
} from "../src/git-credential-helper.js";

const tempDirs: string[] = [];
let globalConfig = "";
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];

beforeEach(() => {
	// Isolate from the developer's system/global git config and plant a
	// competing inherited helper that the empty-value reset must beat.
	const dir = mkdtempSync(join(tmpdir(), "ado-cred-global-"));
	tempDirs.push(dir);
	globalConfig = join(dir, "gitconfig");
	writeFileSync(
		globalConfig,
		"[credential]\n\thelper = !f() { echo username=wrong; echo password=wrong; }; f\n",
	);
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	process.env.GIT_CONFIG_NOSYSTEM = "1";
	process.env.GIT_CONFIG_GLOBAL = globalConfig;
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	for (const dir of tempDirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function isolatedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
	return {
		...process.env,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: globalConfig,
		...extra,
	};
}

function tempRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "ado-cred-"));
	tempDirs.push(dir);
	execFileSync("git", ["init", "-q"], { cwd: dir, env: isolatedEnv() });
	return dir;
}

function helpers(dir: string, key: string): string[] {
	return execFileSync("git", ["config", "--local", "--get-all", key], {
		cwd: dir,
		encoding: "utf8",
		env: isolatedEnv(),
	})
		.split("\n")
		.filter((line, i, all) => i < all.length - 1 || line !== "");
}

const FILL_INPUT =
	"protocol=https\nhost=dev.azure.com\npath=acme/Web/_git/frontend\n\n";

describe("ensureAzureDevOpsCredentialHelper", () => {
	it("installs a reset + env-backed helper for both hosts, idempotently", () => {
		const dir = tempRepo();
		expect(ensureAzureDevOpsCredentialHelper(dir)).toBe(true);
		expect(ensureAzureDevOpsCredentialHelper(dir)).toBe(false);
		for (const key of AZURE_DEVOPS_CREDENTIAL_KEYS) {
			expect(helpers(dir, key)).toEqual(["", AZURE_DEVOPS_CREDENTIAL_HELPER]);
		}
	});

	it("answers git credential fill from AZURE_DEVOPS_PAT, beating inherited helpers, without storing it", () => {
		const dir = tempRepo();
		ensureAzureDevOpsCredentialHelper(dir);
		const out = execFileSync("git", ["credential", "fill"], {
			cwd: dir,
			input: FILL_INPUT,
			env: isolatedEnv({
				AZURE_DEVOPS_PAT: "secret-pat",
				GIT_TERMINAL_PROMPT: "0",
			}),
			encoding: "utf8",
		});
		expect(out).toContain("username=pat");
		expect(out).toContain("password=secret-pat");
		expect(out).not.toContain("wrong");
		const config = execFileSync("git", ["config", "--local", "--list"], {
			cwd: dir,
			encoding: "utf8",
			env: isolatedEnv(),
		});
		expect(config).not.toContain("secret-pat");
	});

	it("falls through when AZURE_DEVOPS_PAT is unset", () => {
		const dir = tempRepo();
		ensureAzureDevOpsCredentialHelper(dir);
		// No other helper: drop the planted global one for this case.
		writeFileSync(globalConfig, "");
		const env = isolatedEnv({
			GIT_TERMINAL_PROMPT: "0",
			GCM_INTERACTIVE: "never",
		});
		delete env.AZURE_DEVOPS_PAT;
		let stdout = "";
		try {
			stdout = execFileSync("git", ["credential", "fill"], {
				cwd: dir,
				input: FILL_INPUT,
				env,
				encoding: "utf8",
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch (error) {
			stdout = String((error as { stdout?: unknown }).stdout ?? "");
		}
		expect(stdout).not.toContain("password=");
	});
});
