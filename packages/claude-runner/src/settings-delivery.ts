import { compareVersions, probeClaudeCodeVersion } from "./mcp-delivery.js";

/** How inline settings and sandbox configuration reach Claude Code. */
export type SettingsDelivery = "argv" | "initialize";

/** First Claude Code version that accepts initialize-delivered settings. */
export const MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_SETTINGS_DELIVERY =
	"2.1.327";

export type SettingsDeliveryRuntime =
	| "bundled"
	| "custom-executable"
	| "custom-spawn";

export interface SettingsDeliveryDecision {
	delivery: SettingsDelivery;
	runtime: SettingsDeliveryRuntime;
	executableVersion?: string;
	warning?: string;
}

export interface ResolveSettingsDeliveryOptions {
	configured?: SettingsDelivery;
	pathToClaudeCodeExecutable?: string;
	hasSpawnOverride: boolean;
	extraArgs?: Record<string, string | null>;
	/** Injectable for tests; defaults to running `<executable> --version`. */
	probeVersion?: (executablePath: string) => string | undefined;
}

/**
 * Raised when initialize delivery is explicitly requested for a runtime or
 * launch shape that is known not to support it.
 */
export class UnsupportedSettingsDeliveryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UnsupportedSettingsDeliveryError";
	}
}

function launchArgsIncompatibleWithInitialize(
	extraArgs: Record<string, string | null> | undefined,
): string[] {
	const keys = Object.keys(extraArgs ?? {});
	const has = (name: string) =>
		keys.some((key) => key === name || key.startsWith(`${name}=`));
	const incompatible: string[] = [];
	if (has("sdk-url")) incompatible.push("--sdk-url");
	if (has("bg")) incompatible.push("--bg");
	if (has("settings")) incompatible.push("--settings");
	if (has("worktree") && has("tmux")) {
		incompatible.push("--worktree --tmux");
	}
	return incompatible;
}

function runtimeFor(
	pathToClaudeCodeExecutable: string | undefined,
	hasSpawnOverride: boolean,
): SettingsDeliveryRuntime {
	if (hasSpawnOverride) return "custom-spawn";
	if (pathToClaudeCodeExecutable) return "custom-executable";
	return "bundled";
}

/**
 * Choose an explicit settings delivery policy for every Cyrus session.
 *
 * Bundled Claude Code receives settings over initialize. Custom executables
 * are version-probed and only use initialize at 2.1.327 or newer. A custom
 * spawn cannot be verified, so it keeps the compatible argv behavior unless
 * the operator explicitly opts into initialize. Launch flags documented by
 * the SDK as incompatible with initialize always use argv; forcing initialize
 * with one of them is rejected before the subprocess starts.
 */
export function resolveSettingsDelivery(
	options: ResolveSettingsDeliveryOptions,
): SettingsDeliveryDecision {
	const {
		configured,
		pathToClaudeCodeExecutable,
		hasSpawnOverride,
		extraArgs,
	} = options;
	const runtime = runtimeFor(pathToClaudeCodeExecutable, hasSpawnOverride);
	const incompatibleArgs = launchArgsIncompatibleWithInitialize(extraArgs);
	if (incompatibleArgs.length > 0) {
		if (configured === "initialize") {
			throw new UnsupportedSettingsDeliveryError(
				`settingsDelivery "initialize" is incompatible with ${incompatibleArgs.join(
					", ",
				)}. Remove those launch arguments or set settingsDelivery to "argv".`,
			);
		}
		return {
			delivery: "argv",
			runtime,
			warning: `Delivering inline settings and sandbox configuration via argv because this launch uses ${incompatibleArgs.join(
				", ",
			)}; Claude Code cannot confirm initialize-delivered settings for that launch shape.`,
		};
	}

	// A spawn override owns the actual runtime even when the SDK also receives
	// a path hint, so its Claude Code version cannot be verified locally.
	if (hasSpawnOverride) {
		return { delivery: configured ?? "argv", runtime };
	}

	if (pathToClaudeCodeExecutable) {
		if (configured === "argv") {
			return { delivery: "argv", runtime };
		}
		const probe = options.probeVersion ?? probeClaudeCodeVersion;
		const executableVersion = probe(pathToClaudeCodeExecutable);
		if (
			executableVersion &&
			compareVersions(
				executableVersion,
				MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_SETTINGS_DELIVERY,
			) >= 0
		) {
			return { delivery: "initialize", runtime, executableVersion };
		}
		if (executableVersion && configured === "initialize") {
			throw new UnsupportedSettingsDeliveryError(
				`Claude Code at ${pathToClaudeCodeExecutable} is version ${executableVersion}, but settingsDelivery "initialize" requires Claude Code >= ${MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_SETTINGS_DELIVERY}. Upgrade the executable, unset pathToClaudeCodeExecutable to use the bundled runtime, or set settingsDelivery to "argv".`,
			);
		}
		if (executableVersion) {
			return {
				delivery: "argv",
				runtime,
				executableVersion,
				warning: `Claude Code at ${pathToClaudeCodeExecutable} is version ${executableVersion} (< ${MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_SETTINGS_DELIVERY}); delivering inline settings and sandbox configuration via argv. Upgrade the executable to keep them off the command line.`,
			};
		}
		if (configured === "initialize") {
			return {
				delivery: "initialize",
				runtime,
				warning: `Could not determine the Claude Code version at ${pathToClaudeCodeExecutable}; honoring explicit settingsDelivery "initialize" (requires >= ${MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_SETTINGS_DELIVERY}).`,
			};
		}
		return {
			delivery: "argv",
			runtime,
			warning: `Could not determine the Claude Code version at ${pathToClaudeCodeExecutable}; delivering inline settings and sandbox configuration via argv for compatibility. Set settingsDelivery to "initialize" only if the executable is >= ${MIN_CLAUDE_CODE_VERSION_FOR_INITIALIZE_SETTINGS_DELIVERY}.`,
		};
	}

	return { delivery: configured ?? "initialize", runtime };
}
