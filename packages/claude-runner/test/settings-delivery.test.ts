import { describe, expect, it, vi } from "vitest";
import {
	MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_SETTINGS_DELIVERY,
	resolveSettingsDelivery,
	UnsupportedSettingsDeliveryError,
} from "../src/settings-delivery.js";

describe("resolveSettingsDelivery policy", () => {
	it("uses initialize for the bundled runtime", () => {
		expect(resolveSettingsDelivery({ hasSpawnOverride: false })).toEqual({
			delivery: "initialize",
			runtime: "bundled",
		});
	});

	it("requires Claude Code 2.1.327 for a custom executable", () => {
		expect(
			resolveSettingsDelivery({
				pathToClaudeCodeExecutable: "/claude/new",
				hasSpawnOverride: false,
				probeVersion: () =>
					MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_SETTINGS_DELIVERY,
			}),
		).toMatchObject({
			delivery: "initialize",
			runtime: "custom-executable",
			executableVersion: "2.1.327",
		});

		expect(
			resolveSettingsDelivery({
				pathToClaudeCodeExecutable: "/claude/old",
				hasSpawnOverride: false,
				probeVersion: () => "2.1.326",
			}),
		).toMatchObject({ delivery: "argv", executableVersion: "2.1.326" });
	});

	it("rejects explicit initialize for a known-old executable", () => {
		expect(() =>
			resolveSettingsDelivery({
				configured: "initialize",
				pathToClaudeCodeExecutable: "/claude/old",
				hasSpawnOverride: false,
				probeVersion: () => "2.1.326",
			}),
		).toThrow(UnsupportedSettingsDeliveryError);
	});

	it("keeps argv for an unverifiable spawn unless the operator opts in", () => {
		expect(resolveSettingsDelivery({ hasSpawnOverride: true }).delivery).toBe(
			"argv",
		);
		expect(
			resolveSettingsDelivery({
				configured: "initialize",
				hasSpawnOverride: true,
			}).delivery,
		).toBe("initialize");
	});

	it("treats a spawn override as authoritative over a path hint", () => {
		const probeVersion = vi.fn(() => "2.1.346");
		expect(
			resolveSettingsDelivery({
				pathToClaudeCodeExecutable: "/local/claude",
				hasSpawnOverride: true,
				probeVersion,
			}),
		).toEqual({ delivery: "argv", runtime: "custom-spawn" });
		expect(probeVersion).not.toHaveBeenCalled();
	});

	it.each([
		[{ "sdk-url": "wss://example.test" }, "--sdk-url"],
		[{ bg: null }, "--bg"],
		[{ settings: "operator.json" }, "--settings"],
		[{ worktree: null, tmux: null }, "--worktree --tmux"],
	] as const)("uses argv for incompatible launch args %j", (extraArgs, label) => {
		const decision = resolveSettingsDelivery({
			hasSpawnOverride: false,
			extraArgs,
		});
		expect(decision.delivery).toBe("argv");
		expect(decision.warning).toContain(label);
	});

	it("rejects explicit initialize with incompatible launch args", () => {
		expect(() =>
			resolveSettingsDelivery({
				configured: "initialize",
				hasSpawnOverride: false,
				extraArgs: { bg: null },
			}),
		).toThrow(/incompatible with --bg/);
	});

	it("does not probe when argv is explicit", () => {
		const probeVersion = vi.fn();
		expect(
			resolveSettingsDelivery({
				configured: "argv",
				pathToClaudeCodeExecutable: "/claude",
				hasSpawnOverride: false,
				probeVersion,
			}).delivery,
		).toBe("argv");
		expect(probeVersion).not.toHaveBeenCalled();
	});
});
