import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import {
	REQUIRED_PROVENANCE,
	sha256File,
	validateRuntimeProvenance,
} from "../../../scripts/verify-runner-provenance.mjs";

const treeSha256 = "a".repeat(64);
const commit = "b".repeat(40);
const featureCommit = "52b9b676575ea0437b61b85b12607d643bf98f71";
const prHead = "c".repeat(40);
const testRelease = {
	channel: "test",
	repository: "https://github.com/cyrusagents/cyrus",
	schemaVersion: 1,
	sourceSha: commit,
	version: "0.2.87-test.4",
};
const expectedProvenance = () => ({
	artifacts: {
		consumerLock: {
			sha256: "d".repeat(64),
		},
		core: {
			path: "packages/cyrus-core-0.2.87-test.4.tgz",
			sha256: "e".repeat(64),
			treeSha256,
		},
		runner: {
			path: "packages/cyrus-claude-runner-0.2.87-test.4.tgz",
			sha256: "f".repeat(64),
			treeSha256,
		},
	},
	configuration: {
		configDir: "/Users/agentops",
		sandbox: {
			allowUnsandboxedCommands: false,
			autoAllowBashIfSandboxed: true,
			enabled: true,
			filesystem: {
				allowRead: ["."],
				allowWrite: ["."],
			},
		},
		secureStorageConfigDir: "",
	},
	identity: {
		accountEmailSha256:
			"d3f063f14875fb814af753daad734c68f131c5680ca5f190dc18e0a2fded380a",
		apiProvider: "firstParty",
		authMethod: "claude.ai",
		loggedIn: true,
		osUser: "agentops",
		subscriptionType: "max",
	},
	installed: {
		agentSdk: { name: "@anthropic-ai/claude-agent-sdk", version: "0.3.335" },
		apiSdk: { name: "@anthropic-ai/sdk", version: "1.16.0" },
		core: { name: "cyrus-core", version: "0.2.87-test.4" },
		native: {
			claudeCodeVersion: "2.1.335",
			executableSha256:
				"b76fab0438c7eecafb5461d11bec1fa038268f393795bed932f3b124bb12d27c",
			name: "@anthropic-ai/claude-agent-sdk-darwin-arm64",
			version: "0.3.335",
		},
		runner: { name: "cyrus-claude-runner", version: "0.2.87-test.4" },
	},
	schemaVersion: 1,
	source: {
		commit,
		featureCommit,
		pullRequest: 1642,
		repository: "cyrusagents/cyrus",
	},
});

const observedProvenance = (expected) => ({
	artifacts: {
		consumerLock: { sha256: expected.artifacts.consumerLock.sha256 },
		core: {
			sha256: expected.artifacts.core.sha256,
			treeSha256: expected.artifacts.core.treeSha256,
		},
		runner: {
			sha256: expected.artifacts.runner.sha256,
			treeSha256: expected.artifacts.runner.treeSha256,
		},
	},
	configuration: structuredClone(expected.configuration),
	identity: structuredClone(expected.identity),
	installed: {
		agentSdk: structuredClone(expected.installed.agentSdk),
		apiSdk: structuredClone(expected.installed.apiSdk),
		core: {
			...expected.installed.core,
			cyrusTestRelease: structuredClone(testRelease),
			treeSha256,
		},
		native: structuredClone(expected.installed.native),
		runner: {
			...expected.installed.runner,
			cyrusTestRelease: structuredClone(testRelease),
			treeSha256,
		},
	},
	schemaVersion: 1,
	source: {
		commit,
		featureCommitInCandidate: true,
		featureCommitInPrHead: true,
		prHead,
		pullRequest: 1642,
		repository: "cyrusagents/cyrus",
		trackedClean: true,
	},
});

test("accepts the exact reviewed source, artifacts, runtime, and identity", () => {
	const expected = expectedProvenance();
	expect(
		validateRuntimeProvenance(expected, observedProvenance(expected)),
	).toBeDefined();
});

test.each([
	[
		"feature source outside final PR head",
		(observed) => (observed.source.featureCommitInPrHead = false),
	],
	[
		"installed runner tree",
		(observed) => (observed.installed.runner.treeSha256 = "c".repeat(64)),
	],
	[
		"Agent SDK version",
		(observed) => (observed.installed.agentSdk.version = "0.3.317"),
	],
	[
		"native Claude version",
		(observed) => (observed.installed.native.claudeCodeVersion = "2.1.317"),
	],
	[
		"Claude provider",
		(observed) => (observed.identity.apiProvider = "bedrock"),
	],
	[
		"Claude account",
		(observed) => (observed.identity.accountEmailSha256 = "c".repeat(64)),
	],
	[
		"sandbox configuration",
		(observed) => (observed.configuration.sandbox.enabled = false),
	],
	[
		"candidate provenance stamp",
		(observed) =>
			(observed.installed.runner.cyrusTestRelease.sourceSha = prHead),
	],
])("rejects a different %s", (_name, mutate) => {
	const expected = expectedProvenance();
	const observed = observedProvenance(expected);
	mutate(observed);
	expect(() => validateRuntimeProvenance(expected, observed)).toThrow();
});

test("rejects a provenance record that names a different artifact", () => {
	const expected = expectedProvenance();
	const observed = observedProvenance(expected);
	expected.artifacts.runner.sha256 = "c".repeat(64);
	expect(() => validateRuntimeProvenance(expected, observed)).toThrow(
		/sha256 did not match provenance/,
	);
});

test("rejects a provenance record that names a different account", () => {
	const expected = expectedProvenance();
	expected.identity.accountEmailSha256 = "c".repeat(64);
	expect(() =>
		validateRuntimeProvenance(expected, observedProvenance(expected)),
	).toThrow(/intended Claude account/);
});

// The fixture tests above reuse the REQUIRED_PROVENANCE constants, so they
// cannot catch a stale constant. Bind the pinned native package, Claude Code
// version, and executable digest to the artifact pnpm actually installed.
const [nativeName, nativeVersion] = REQUIRED_PROVENANCE.installed.native;
const nativeRoot = (() => {
	const sdkLink = join(
		dirname(fileURLToPath(import.meta.url)),
		"../node_modules/@anthropic-ai/claude-agent-sdk",
	);
	if (!existsSync(sdkLink)) return undefined;
	// The native package is an optional dependency of the SDK, so it lives
	// beside the SDK inside the pnpm virtual store.
	const candidate = join(
		realpathSync(sdkLink),
		"..",
		...nativeName.split("/").slice(1),
	);
	return existsSync(join(candidate, "package.json")) ? candidate : undefined;
})();

test("pins the agent SDK version the workspace installs", () => {
	const sdkRoot = realpathSync(
		join(
			dirname(fileURLToPath(import.meta.url)),
			"../node_modules/@anthropic-ai/claude-agent-sdk",
		),
	);
	const manifest = JSON.parse(
		readFileSync(join(sdkRoot, "package.json"), "utf8"),
	);
	expect([manifest.name, manifest.version]).toEqual(
		REQUIRED_PROVENANCE.installed.agentSdk,
	);
	expect(manifest.claudeCodeVersion).toBe(
		REQUIRED_PROVENANCE.installed.nativeClaudeCodeVersion,
	);
});

test.skipIf(!nativeRoot)(
	"pins the digest of the installed native Claude Code executable",
	() => {
		const manifest = JSON.parse(
			readFileSync(join(nativeRoot, "package.json"), "utf8"),
		);
		expect([manifest.name, manifest.version]).toEqual([
			nativeName,
			nativeVersion,
		]);
		expect(sha256File(join(nativeRoot, "claude"))).toBe(
			REQUIRED_PROVENANCE.installed.nativeExecutableSha256,
		);
	},
);
