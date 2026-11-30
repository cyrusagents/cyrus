import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
	type IAgentRunner,
	type IMessageFormatter,
	resolvePath,
	type SDKMessage,
} from "cyrus-core";
import { AntigravityEventMapper } from "./AntigravityEventMapper.js";
import { AntigravityMessageFormatter } from "./formatter.js";
import { translateMcpServers } from "./mcp.js";
import {
	AUTO_UNAVAILABLE_REASON,
	buildAntigravityToolPolicy,
} from "./toolPolicy.js";
import type {
	AntigravityProvider,
	AntigravityRunnerConfig,
	AntigravityRunnerEvents,
	AntigravitySessionInfo,
	BridgeEvent,
	BridgeStartConfig,
} from "./types.js";

export const ANTIGRAVITY_BRIDGE_PROTOCOL = 1;
const STDERR_TAIL_BYTES = 4000;
const DEFAULT_STOP_GRACE_MS = 5000;
const DEFAULT_END_GRACE_MS = 30_000;

export declare interface AntigravityRunner {
	on<K extends keyof AntigravityRunnerEvents>(
		event: K,
		listener: AntigravityRunnerEvents[K],
	): this;
	emit<K extends keyof AntigravityRunnerEvents>(
		event: K,
		...args: Parameters<AntigravityRunnerEvents[K]>
	): boolean;
}

/** Absolute path of the bundled Python bridge script. */
export function defaultBridgeScriptPath(): string {
	return fileURLToPath(
		new URL("../python/cyrus_antigravity_bridge.py", import.meta.url),
	);
}

function isTruthyEnv(value: string | undefined): boolean {
	return Boolean(value && /^(1|true|yes)$/i.test(value.trim()));
}

/**
 * Resolve the Python interpreter to spawn. Node's `spawn` does not expand `~`,
 * so a leading `~/` (as written in config.json) is expanded with the repo's
 * `resolvePath` home convention. Bare command names (the `python3` default)
 * and other paths are passed through untouched so `PATH` lookup still works.
 */
export function resolvePythonInterpreter(
	pythonPath: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const raw =
		pythonPath?.trim() || env.CYRUS_ANTIGRAVITY_PYTHON?.trim() || "python3";
	return raw === "~" || raw.startsWith("~/")
		? resolvePath(raw === "~" ? "~/" : raw)
		: raw;
}

/** Resolve the provider: explicit config > baseUrl > Vertex env > Gemini API. */
export function resolveAntigravityProvider(
	config: Pick<AntigravityRunnerConfig, "provider" | "baseUrl">,
	env: NodeJS.ProcessEnv = process.env,
): AntigravityProvider {
	if (config.provider) return config.provider;
	if (config.baseUrl) return "openai-compatible";
	if (
		isTruthyEnv(env.GOOGLE_GENAI_USE_VERTEXAI) ||
		isTruthyEnv(env.GOOGLE_GENAI_USE_ENTERPRISE)
	) {
		return "vertex";
	}
	return "gemini-api";
}

/**
 * Runs Cyrus sessions on Google's Antigravity agent harness through the
 * official `google-antigravity` Python SDK.
 *
 * The SDK is Python-only and ships its own compiled harness runtime, so the
 * runner spawns a small bundled bridge script (`python/cyrus_antigravity_bridge.py`)
 * with an operator-configured interpreter and talks NDJSON over stdio. The
 * bridge owns one SDK `Agent`; this class owns session lifecycle, tool-policy
 * translation and message mapping.
 *
 * - Streaming input: follow-up prompts are queued and run as subsequent turns
 *   of the same Antigravity conversation.
 * - Continuity: the Cyrus session id is the Antigravity `conversation_id`,
 *   persisted under `<cyrusHome>/antigravity/conversations` and resumed with
 *   `SessionContinuationMode.RESUME`.
 * - Cancellation: `interrupt()` cancels the active turn; `stop()` cancels and
 *   shuts the harness down (SIGTERM/SIGKILL after a grace period).
 */
export class AntigravityRunner extends EventEmitter implements IAgentRunner {
	readonly supportsStreamingInput = true;

	private readonly config: AntigravityRunnerConfig;
	private readonly formatter: IMessageFormatter;
	private readonly mapper: AntigravityEventMapper;

	private sessionInfo: AntigravitySessionInfo | null = null;
	private child: ChildProcess | null = null;
	private wasStopped = false;
	private endSent = false;
	private turnFinished = false;
	private promptsSent = 0;
	private turnsCompleted = 0;
	private stderrTail = "";
	private killTimers: NodeJS.Timeout[] = [];

	constructor(config: AntigravityRunnerConfig) {
		super();
		this.config = config;
		this.formatter = new AntigravityMessageFormatter();
		this.mapper = new AntigravityEventMapper({
			workingDirectory: config.workingDirectory,
			model: config.model,
			getSessionId: () => this.sessionInfo?.sessionId || "pending",
			emitMessage: (message) => this.emit("message", message),
		});
		if (config.onMessage) this.on("message", config.onMessage);
		if (config.onError) this.on("error", config.onError);
		if (config.onComplete) this.on("complete", config.onComplete);
	}

	async start(prompt: string): Promise<AntigravitySessionInfo> {
		return this.run(prompt);
	}

	async startStreaming(
		initialPrompt?: string,
	): Promise<AntigravitySessionInfo> {
		return this.run(initialPrompt);
	}

	/** Queue a follow-up turn in the live conversation. */
	addStreamMessage(content: string): void {
		if (!this.isStreaming()) {
			throw new Error("Cannot stream message: no active Antigravity session");
		}
		this.sendPrompt(content);
	}

	completeStream(): void {
		// The session ends on its own once every queued prompt has completed.
	}

	isStreaming(): boolean {
		return this.isRunning() && !this.turnFinished && !this.endSent;
	}

	/** Cancel the active turn without ending the session. */
	async interrupt(): Promise<void> {
		this.send({ type: "cancel" });
	}

	stop(): void {
		if (!this.child) return;
		this.wasStopped = true;
		this.endSent = true;
		this.send({ type: "end", force: true });
		this.child.stdin?.end();
		this.scheduleKill(this.config.stopGraceMs ?? DEFAULT_STOP_GRACE_MS);
	}

	/** Escalate to SIGTERM, then SIGKILL, if the bridge has not exited. */
	private scheduleKill(graceMs: number): void {
		const child = this.child;
		if (!child) return;
		const timers = [
			setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) {
					this.config.logger?.warn(
						"[AntigravityRunner] Bridge did not exit in time; sending SIGTERM",
					);
					child.kill("SIGTERM");
				}
			}, graceMs),
			setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) {
					child.kill("SIGKILL");
				}
			}, graceMs * 2),
		];
		for (const timer of timers) timer.unref?.();
		this.killTimers.push(...timers);
	}

	isRunning(): boolean {
		return this.sessionInfo?.isRunning ?? false;
	}

	getMessages(): SDKMessage[] {
		return this.mapper.getMessages();
	}

	getFormatter(): IMessageFormatter {
		return this.formatter;
	}

	/** Build the bridge `start` config (exposed for tests). */
	buildStartConfig(conversationId: string): BridgeStartConfig {
		const workingDirectory = this.config.workingDirectory || process.cwd();
		const provider = resolveAntigravityProvider(this.config);
		const policy = buildAntigravityToolPolicy({
			allowedTools: this.config.allowedTools,
			disallowedTools: this.config.disallowedTools,
			workingDirectory,
			additionalDirectories: this.config.additionalDirectories,
			allowedDirectories: this.config.allowedDirectories,
			approvalMode:
				this.config.toolApprovalMode === "auto" ? "auto" : "allowlist",
			// Verified on google-antigravity 0.1.24: with an OpenAI-compatible
			// endpoint the auto-policy safety model cannot be resolved and the
			// harness falls back to the session's own (local) model, whose
			// verdicts are not trustworthy. Gemini API / Vertex use the SDK's
			// default Gemini safety evaluator.
			autoEvaluatorAvailable: provider !== "openai-compatible",
		});
		if (policy.approvalMode === "auto" && !policy.autoAssessment) {
			this.config.logger?.warn(
				`[AntigravityRunner] ${AUTO_UNAVAILABLE_REASON}`,
			);
		}
		if (policy.unmapped.length > 0) {
			this.config.logger?.debug(
				`[AntigravityRunner] Tool entries without an Antigravity equivalent (not granted): ${policy.unmapped.join(", ")}`,
			);
		}
		const mcp = translateMcpServers({
			mcpConfig: this.config.mcpConfig,
			mcpConfigPath: this.config.mcpConfigPath,
		});
		for (const skipped of mcp.skipped) {
			this.config.logger?.warn(
				`[AntigravityRunner] Skipping MCP server ${skipped.name}: ${skipped.reason}`,
			);
		}
		const stateRoot = join(this.config.cyrusHome, "antigravity");
		return {
			provider,
			model: this.config.model,
			baseUrl: this.config.baseUrl,
			vertexProject: this.config.vertexProject,
			vertexLocation: this.config.vertexLocation,
			workspaces: policy.workspaces,
			conversationId,
			resume: Boolean(this.config.resumeSessionId),
			saveDir: join(stateRoot, "conversations"),
			appDataDir: join(stateRoot, "app-data"),
			systemInstructions: this.config.appendSystemPrompt,
			enabledTools: policy.enabledTools,
			rules: policy.rules,
			approvalMode: policy.approvalMode,
			autoAssessment: policy.autoAssessment,
			mcpServers: mcp.servers,
			lightweight: this.config.lightweight,
			commandSandbox: this.config.commandSandbox,
			commandTimeoutSeconds: this.config.commandTimeoutSeconds,
		};
	}

	// ---- internals ----------------------------------------------------------

	private async run(prompt?: string | null): Promise<AntigravitySessionInfo> {
		if (this.isRunning()) {
			throw new Error("Antigravity session already running");
		}
		const conversationId = this.config.resumeSessionId || crypto.randomUUID();
		this.sessionInfo = {
			sessionId: conversationId,
			startedAt: new Date(),
			isRunning: true,
		};
		this.wasStopped = false;
		this.endSent = false;
		this.turnFinished = false;
		this.promptsSent = 0;
		this.turnsCompleted = 0;
		this.stderrTail = "";
		this.mapper.reset();

		let processError: string | undefined;
		try {
			const startConfig = this.buildStartConfig(conversationId);
			processError = await this.runBridge(startConfig, prompt);
		} catch (error) {
			processError = error instanceof Error ? error.message : String(error);
		}

		this.sessionInfo.isRunning = false;
		this.turnFinished = true;
		for (const timer of this.killTimers) clearTimeout(timer);
		this.killTimers = [];
		this.child = null;
		const messages = this.mapper.finalize({
			wasStopped: this.wasStopped,
			processError,
		});
		const fatal = this.mapper.getFatalError();
		// The error result already carries the message; only emit "error" when
		// someone listens (an unhandled EventEmitter "error" would throw).
		if (
			!this.wasStopped &&
			(fatal || processError) &&
			this.listenerCount("error") > 0
		) {
			this.emit(
				"error",
				new Error(
					fatal
						? `Antigravity ${fatal.code}: ${fatal.message}`
						: (processError as string),
				),
			);
		}
		this.emit("complete", messages);
		return this.sessionInfo;
	}

	/** Spawn the bridge and resolve with a process-level error (if any). */
	private runBridge(
		startConfig: BridgeStartConfig,
		prompt?: string | null,
	): Promise<string | undefined> {
		const python = resolvePythonInterpreter(this.config.pythonPath);
		const script = this.config.bridgeScriptPath || defaultBridgeScriptPath();
		const workingDirectory = this.config.workingDirectory || process.cwd();

		return new Promise((resolvePromise) => {
			let settled = false;
			let sawExitEvent = false;
			const finish = (error?: string) => {
				if (settled) return;
				settled = true;
				resolvePromise(error);
			};

			const child = spawn(python, ["-I", "-u", script], {
				cwd: workingDirectory,
				env: {
					...process.env,
					...this.config.additionalEnv,
					PYTHONUNBUFFERED: "1",
				},
				stdio: ["pipe", "pipe", "pipe"],
			});
			this.child = child;

			child.on("error", (error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") {
					finish(
						`Python interpreter "${python}" was not found. Install Python 3.10+ with the google-antigravity SDK and set antigravity.pythonPath in config.json (or CYRUS_ANTIGRAVITY_PYTHON).`,
					);
				} else {
					finish(`Failed to start the Antigravity bridge: ${error.message}`);
				}
			});

			child.stdin?.on("error", () => {
				// The bridge exited; the close handler reports why.
			});

			child.stderr?.on("data", (chunk: Buffer) => {
				const text = chunk.toString("utf8");
				this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_BYTES);
				this.config.logger?.debug(
					`[AntigravityRunner][bridge] ${text.trimEnd()}`,
				);
			});

			const lines = createInterface({ input: child.stdout! });
			lines.on("line", (line) => {
				const trimmed = line.trim();
				if (!trimmed) return;
				let event: BridgeEvent;
				try {
					event = JSON.parse(trimmed) as BridgeEvent;
				} catch {
					this.config.logger?.debug(
						`[AntigravityRunner] Ignoring non-protocol output: ${trimmed.slice(0, 200)}`,
					);
					return;
				}
				if (event.type === "exit") sawExitEvent = true;
				this.handleBridgeEvent(event);
			});

			child.on("close", (code, signal) => {
				if (this.wasStopped || this.mapper.getFatalError()) {
					finish();
					return;
				}
				if (code === 0 && sawExitEvent) {
					finish();
					return;
				}
				if (
					this.endSent &&
					this.turnsCompleted > 0 &&
					this.turnsCompleted >= this.promptsSent
				) {
					// Every turn finished; only the harness shutdown misbehaved.
					this.config.logger?.warn(
						`[AntigravityRunner] Bridge ended with ${signal ?? `exit code ${code}`} after all turns completed`,
					);
					finish();
					return;
				}
				const tail = this.stderrTail.trim().split("\n").slice(-15).join("\n");
				finish(
					`Antigravity bridge exited unexpectedly (${signal ? `signal ${signal}` : `exit code ${code}`}).${tail ? `\n${tail}` : ""}`,
				);
			});

			this.send({
				type: "start",
				protocol: ANTIGRAVITY_BRIDGE_PROTOCOL,
				config: startConfig,
			});
			if (prompt?.trim()) {
				this.sendPrompt(prompt.trim());
			}
		});
	}

	private handleBridgeEvent(event: BridgeEvent): void {
		if (event.type === "turn_complete") {
			this.turnsCompleted += 1;
		}
		if (
			event.type === "idle" &&
			!this.endSent &&
			this.turnsCompleted >= this.promptsSent
		) {
			// Everything queued has run: close the session. Prompts written before
			// this `end` are still processed by the bridge first (stdin is ordered).
			this.turnFinished = true;
			this.endSent = true;
			this.send({ type: "end", force: false });
			// Harness shutdown should take seconds; never let it pin the session.
			this.scheduleKill(this.config.endGraceMs ?? DEFAULT_END_GRACE_MS);
		}
		this.mapper.handle(event);
	}

	private sendPrompt(text: string): void {
		this.promptsSent += 1;
		this.send({ type: "prompt", text });
	}

	private send(message: Record<string, unknown>): void {
		const stdin = this.child?.stdin;
		if (!stdin || stdin.destroyed || !stdin.writable) return;
		stdin.write(`${JSON.stringify(message)}\n`);
	}
}
