import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyScopedGitCredentialEnv,
	gitCredentialMode,
	gitCredentialResponse,
	selfInvocation,
} from "./managedGitHubAuth.js";

const homes: string[] = [];
afterEach(() => {
	for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

const future = new Date(Date.now() + 3_600_000).toISOString();
const past = new Date(Date.now() - 3_600_000).toISOString();

type Fixture = { store?: unknown; marker?: boolean };
function home({ store, marker }: Fixture): string {
	const dir = mkdtempSync(join(tmpdir(), "cyrus-git-cred-"));
	homes.push(dir);
	if (store !== undefined) {
		writeFileSync(
			join(dir, "github-tokens.json"),
			typeof store === "string" ? store : JSON.stringify(store),
		);
	}
	if (marker) writeFileSync(join(dir, "github-auth-managed"), "1\n");
	return dir;
}

const twoOrgs = {
	version: 1,
	tokens: [
		{ token: "ghs_acme", organization: "acme", expiresAt: future },
		{ token: "ghs_other", organization: "other-org", expiresAt: future },
		{ token: "ghs_old", organization: "stale", expiresAt: past },
	],
};

const cases: Array<{
	name: string;
	fixture: Fixture;
	op: string;
	input: string;
	expected: string;
}> = [
	{
		name: "matching org",
		fixture: { store: twoOrgs },
		op: "get",
		input: "protocol=https\nhost=github.com\npath=acme/repo.git\n",
		expected: "username=x-access-token\npassword=ghs_acme\n",
	},
	{
		name: "org match is case-insensitive",
		fixture: { store: twoOrgs },
		op: "get",
		input: "protocol=https\nhost=GitHub.com\npath=ACME/repo.git\n",
		expected: "username=x-access-token\npassword=ghs_acme\n",
	},
	{
		name: "managed miss stops Git (no keyring fallback)",
		fixture: { store: twoOrgs },
		op: "get",
		input: "protocol=https\nhost=github.com\npath=someone-else/repo.git\n",
		expected: "quit=true\n",
	},
	{
		name: "expired token is a miss",
		fixture: { store: twoOrgs },
		op: "get",
		input: "protocol=https\nhost=github.com\npath=stale/repo.git\n",
		expected: "quit=true\n",
	},
	{
		name: "malformed store is managed with no tokens",
		fixture: { store: "{not json" },
		op: "get",
		input: "protocol=https\nhost=github.com\npath=acme/repo.git\n",
		expected: "quit=true\n",
	},
	{
		name: "enrollment marker without a store still fails closed",
		fixture: { marker: true },
		op: "get",
		input: "protocol=https\nhost=github.com\npath=acme/repo.git\n",
		expected: "quit=true\n",
	},
	{
		name: "never-enrolled home prints nothing",
		fixture: {},
		op: "get",
		input: "protocol=https\nhost=github.com\npath=acme/repo.git\n",
		expected: "",
	},
	{
		name: "other hosts print nothing",
		fixture: { store: twoOrgs },
		op: "get",
		input: "protocol=https\nhost=gitlab.com\npath=acme/repo.git\n",
		expected: "",
	},
	{
		name: "store is a no-op",
		fixture: { store: twoOrgs },
		op: "store",
		input: "protocol=https\nhost=github.com\npath=acme/repo.git\n",
		expected: "",
	},
];

describe("gitCredentialResponse", () => {
	it.each(cases)("$name (parity with git-credential-cyrus.cjs)", ({
		fixture,
		op,
		input,
		expected,
	}) => {
		const dir = home(fixture);
		expect(gitCredentialResponse(op, input, dir)).toBe(expected);
		// The existing Node helper must agree byte-for-byte.
		const cjs = execFileSync(
			process.execPath.endsWith("node") ? process.execPath : "node",
			[join(__dirname, "..", "scripts", "git-credential-cyrus.cjs"), op],
			{ input, env: { ...process.env, CYRUS_HOME: dir }, encoding: "utf8" },
		);
		expect(cjs).toBe(expected);
	});
});

describe("applyScopedGitCredentialEnv", () => {
	it("appends the helper after existing GIT_CONFIG entries and is idempotent", () => {
		const env: NodeJS.ProcessEnv = {
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "core.autocrlf",
			GIT_CONFIG_VALUE_0: "false",
		};
		const invocation = [
			"/Applications/Cyrus.app/Contents/Resources/runtime/cyrus",
		];
		applyScopedGitCredentialEnv("/Users/a b/.cyrus", invocation, env);
		const helper = applyScopedGitCredentialEnv(
			"/Users/a b/.cyrus",
			invocation,
			env,
		);
		expect(env).toEqual({
			GIT_CONFIG_COUNT: "4",
			GIT_CONFIG_KEY_0: "core.autocrlf",
			GIT_CONFIG_VALUE_0: "false",
			GIT_CONFIG_KEY_1: "credential.https://github.com.useHttpPath",
			GIT_CONFIG_VALUE_1: "true",
			GIT_CONFIG_KEY_2: "credential.https://github.com.helper",
			GIT_CONFIG_VALUE_2: "",
			GIT_CONFIG_KEY_3: "credential.https://github.com.helper",
			GIT_CONFIG_VALUE_3: helper,
		});
		expect(helper).toBe(
			"!'/Applications/Cyrus.app/Contents/Resources/runtime/cyrus' '__git-credential' '--cyrus-home' '/Users/a b/.cyrus'",
		);
	});
});

describe("mode and self invocation", () => {
	it("defaults to global and accepts explicit scoped/personal", () => {
		expect(gitCredentialMode({})).toBe("global");
		expect(gitCredentialMode({ CYRUS_GIT_CREDENTIAL_HELPER: "Scoped" })).toBe(
			"scoped",
		);
		expect(gitCredentialMode({ CYRUS_GIT_CREDENTIAL_HELPER: "personal" })).toBe(
			"personal",
		);
		expect(gitCredentialMode({ CYRUS_GIT_CREDENTIAL_HELPER: "bogus" })).toBe(
			"global",
		);
	});

	it("re-invokes a compiled binary directly and a script through its runtime", () => {
		expect(selfInvocation("/app/cyrus", ["bun", "/$bunfs/root/cyrus"])).toEqual(
			["/app/cyrus"],
		);
		expect(
			selfInvocation("/usr/bin/node", ["/usr/bin/node", "/lib/cyrus/app.js"]),
		).toEqual(["/usr/bin/node", "/lib/cyrus/app.js"]);
	});
});
