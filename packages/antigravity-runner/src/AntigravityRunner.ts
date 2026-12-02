import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import {
	type IAgentRunner,
	type IMessageFormatter,
	resolvePath,
	type SDKMessage,
} from "cyrus-core";
import { AcpEventMapper } from "./AcpEventMapper.js";
import {
	JSON_RPC_METHOD_NOT_FOUND,
	JsonRpcConnection,
	JsonRpcError,
} from "./acp/JsonRpcConnection.js";
import { AntigravityMessageFormatter } from "./formatter.js";
import { toAcpMcpServers, translateMcpServers } from "./mcp.js";
import {
	agySteersWithPrompt,
	type DeliveryMode,
	PromptDispatcher,
} from "./PromptDispatcher.js";
import { type AcpToolCallInfo, PermissionPolicy } from "./permissions.js";
import { type QueuedInput, TurnQueue } from "./TurnQueue.js";
import type {
	AntigravityRunnerConfig,
	AntigravityRunnerEvents,
	AntigravitySessionInfo,
	TurnRecord,
} from "./types.js";

/** ACP protocol version this runner speaks. */
export const ACP_PROTOCOL_VERSION = 1;
/** ACP `auth_required` error code. */
const ACP_AUTH_REQUIRED = -32000;
const STDERR_TAIL_BYTES = 4000;
const DEFAULT_STOP_GRACE_MS = 5000;
const DEFAULT_END_GRACE_MS = 15_000;
const CLIENT_INFO = { name: "cyrus", title: "Cyrus", version: "0.2.86" };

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

/** Resolve the agy executable: config > CYRUS_AGY_PATH > `agy`; expands `~/`. */
export function resolveAgyPath(
	agyPath: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const raw = agyPath?.trim() || env.CYRUS_AGY_PATH?.trim() || "agy";
	return raw === "~" || raw.startsWith("~/")
		? resolvePath(raw === "~" ? "~/" : raw)
		: raw;
}

class FatalError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

/**
 * Runs Cyrus sessions on Google's Antigravity CLI through the official,
 * unmodified `agy acp` (Agent Client Protocol v1 over stdio).
 *
 * Streamed input: every `addStreamMessage` is one complete user message. ACP
 * v1 accepts complete prompt turns only and processes one turn at a time, so
 * messages go through an ordered {@link TurnQueue}: a follow-up that arrives
 * while agy is responding is delivered as the *next* `session/prompt` on the
 * same session, immediately after the current turn's stop reason. Nothing is
 * steered into a running turn, merged, split, dropped or duplicated.
 *
 * Authentication is agy's native login for the OS user running Cyrus; the
 * runner never calls `authenticate`, reads tokens, or changes agy settings.
 * Tool calls agy asks about are decided by Cyrus's own allow/deny lists and
 * workspace roots ({@link PermissionPolicy}).
 */
export class AntigravityRunner extends EventEmitter implements IAgentRunner {
	readonly supportsStreamingInput = true;

	private readonly config: AntigravityRunnerConfig;
	private readonly formatter: IMessageFormatter;
	private readonly mapper: AcpEventMapper;
	private readonly policy: PermissionPolicy;

	private sessionInfo: AntigravitySessionInfo | null = null;
	private child: ChildProcess | null = null;
	private connection: JsonRpcConnection | null = null;
	private acpSessionId: string | null = null;
	private queue = new TurnQueue();
	private dispatcher: PromptDispatcher | null = null;
	private deliveryMode: DeliveryMode = "queue";
	private agentVersion: string | undefined;
	private pendingAgentRequests = 0;
	private sessionDone: {
		resolve: () => void;
		reject: (e: unknown) => void;
	} | null = null;
	private wasStopped = false;
	private cancelRequested = false;
	private undelivered: QueuedInput[] = [];
	private stderrTail = "";
	private killTimers: NodeJS.Timeout[] = [];
	private sessionCanClose = false;
	private mcpServerNames: string[] = [];
	/** System prompt still to deliver in the first prompt (agy without append support). */
	private pendingSystemPrompt: string | undefined;

	constructor(config: AntigravityRunnerConfig) {
		super();
		this.config = config;
		this.formatter = new AntigravityMessageFormatter();
		this.mapper = new AcpEventMapper({
			workingDirectory: config.workingDirectory,
			getSessionId: () => this.sessionInfo?.sessionId || "pending",
			getMcpServerNames: () => this.mcpServerNames,
			emitMessage: (message) => this.emit("message", message),
		});
		this.policy = new PermissionPolicy({
			allowedTools: config.allowedTools,
			disallowedTools: config.disallowedTools,
			workingDirectory: config.workingDirectory || process.cwd(),
			additionalDirectories: config.additionalDirectories,
			allowedDirectories: config.allowedDirectories,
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

	/**
	 * Accept one complete user message. While a turn is running it is queued
	 * and sent as the next prompt turn; throws once the session has ended so
	 * the caller resumes the session instead (nothing is dropped).
	 */
	addStreamMessage(content: string): void {
		if (!this.isStreaming()) {
			throw new Error("Cannot stream message: no active Antigravity session");
		}
		const item = this.queue.enqueue(content);
		const duringTurn = this.dispatcher?.turnActive ?? false;
		(item as QueuedInput & { arrivedDuringTurn?: boolean }).arrivedDuringTurn =
			duringTurn;
		this.config.logger?.debug(
			`[AntigravityRunner] Accepted input #${item.seq}${duringTurn ? ` during an active turn (${this.deliveryMode === "steer" ? "steers it" : "becomes the next turn"})` : ""}`,
		);
		this.dispatcher?.schedule();
	}

	completeStream(): void {
		// The session ends by itself once every queued message has run.
	}

	isStreaming(): boolean {
		return this.isRunning() && !this.queue.isClosed;
	}

	/** Cancel the active prompt turn (`session/cancel`); the session continues. */
	async interrupt(): Promise<void> {
		if (!this.dispatcher?.turnActive || !this.connection || !this.acpSessionId)
			return;
		this.cancelRequested = true;
		this.connection.notify("session/cancel", { sessionId: this.acpSessionId });
	}

	stop(): void {
		if (!this.child) return;
		this.wasStopped = true;
		this.undelivered.push(...this.queue.close());
		if (this.dispatcher?.turnActive && this.connection && this.acpSessionId) {
			this.cancelRequested = true;
			this.connection.notify("session/cancel", {
				sessionId: this.acpSessionId,
			});
		}
		if (!this.dispatcher?.turnActive) this.sessionDone?.resolve();
		this.scheduleKill(this.config.stopGraceMs ?? DEFAULT_STOP_GRACE_MS);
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

	/** Per-input delivery record (attribution / streaming-input evidence). */
	getTurnLog(): TurnRecord[] {
		return this.dispatcher?.getRecords() ?? [];
	}

	/** Inputs accepted but never sent (only possible after `stop()`). */
	getUndeliveredInputs(): QueuedInput[] {
		return [...this.undelivered];
	}

	// ---- lifecycle ----------------------------------------------------------

	private async run(prompt?: string | null): Promise<AntigravitySessionInfo> {
		if (this.isRunning())
			throw new Error("Antigravity session already running");
		this.sessionInfo = {
			sessionId: this.config.resumeSessionId ?? null,
			startedAt: new Date(),
			isRunning: true,
		};
		this.queue = new TurnQueue();
		this.dispatcher = null;
		this.pendingAgentRequests = 0;
		this.pendingSystemPrompt = undefined;
		this.undelivered = [];
		this.wasStopped = false;
		this.stderrTail = "";
		this.mapper.reset();
		if (prompt?.trim()) this.queue.enqueue(prompt.trim());

		let fatal: { code: string; message: string } | undefined;
		try {
			await this.openSession();
			await this.runDispatcher();
		} catch (error) {
			if (!this.wasStopped) {
				fatal =
					error instanceof FatalError
						? { code: error.code, message: error.message }
						: {
								code: "agent_error",
								message: error instanceof Error ? error.message : String(error),
							};
			}
		}

		this.undelivered.push(...this.queue.close());
		await this.shutdown();

		this.sessionInfo.isRunning = false;
		const messages = this.mapper.finalize({
			wasStopped: this.wasStopped,
			fatal,
		});
		if (fatal && this.listenerCount("error") > 0) {
			this.emit(
				"error",
				new Error(`Antigravity ${fatal.code}: ${fatal.message}`),
			);
		}
		this.emit("complete", messages);
		return this.sessionInfo;
	}

	private spawnAgent(): ChildProcess {
		const agy = resolveAgyPath(this.config.agyPath);
		const args = [...(this.config.commandPrefixArgs ?? []), "acp"];
		if (this.config.sandbox) args.push("--sandbox");
		if (this.config.logFile)
			args.push("--log-file", resolvePath(this.config.logFile));
		for (const dir of this.config.additionalDirectories ?? []) {
			args.push("--add-dir", dir);
		}
		const mcp = translateMcpServers({
			mcpConfig: this.config.mcpConfig,
			mcpConfigPath: this.config.mcpConfigPath,
		});
		// agy requires one process per session for client-configured HTTP MCP.
		if (mcp.servers.some((s) => s.type === "http"))
			args.push("--process-per-session");

		const child = spawn(agy, args, {
			cwd: this.config.workingDirectory || process.cwd(),
			env: { ...process.env, ...this.config.additionalEnv },
			stdio: ["pipe", "pipe", "pipe"],
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_BYTES);
			this.config.logger?.debug(`[AntigravityRunner][agy] ${text.trimEnd()}`);
		});
		child.stdin?.on("error", () => {
			// Process exit is reported through the connection close.
		});
		return child;
	}

	private async openSession(): Promise<void> {
		const child = this.spawnAgent();
		this.child = child;
		const spawnFailure = new Promise<never>((_, reject) => {
			child.once("error", (error: NodeJS.ErrnoException) => {
				reject(
					error.code === "ENOENT"
						? new FatalError(
								"agy_not_found",
								`The Antigravity CLI "${resolveAgyPath(this.config.agyPath)}" was not found.`,
							)
						: new FatalError(
								"agy_not_found",
								`Failed to start agy: ${error.message}`,
							),
				);
			});
		});
		spawnFailure.catch(() => {});

		const connection = new JsonRpcConnection({
			input: child.stdout!,
			output: child.stdin!,
			onRequest: (method, params) => this.handleAgentRequest(method, params),
			onNotification: (method, params) =>
				this.handleNotification(method, params),
			onTrace: this.config.onProtocolTrace,
			// agy refuses prompts while it waits on a client answer; release
			// held input only after the answer has actually been written.
			onResponded: () => {
				this.pendingAgentRequests = Math.max(0, this.pendingAgentRequests - 1);
				this.dispatcher?.schedule();
			},
			// The process exit handler closes the connection with the real
			// exit status / stderr tail.
			closeOnInputEnd: false,
		});
		this.connection = connection;
		child.once("exit", (code, signal) => {
			const tail = this.stderrTail.trim().split("\n").slice(-12).join("\n");
			connection.close(
				new FatalError(
					"agent_exited",
					`agy exited (${signal ? `signal ${signal}` : `code ${code}`}).${tail ? `\n${tail}` : ""}`,
				),
			);
			this.sessionDone?.reject(
				new FatalError(
					"agent_exited",
					`agy exited (${signal ? `signal ${signal}` : `code ${code}`}).${tail ? `\n${tail}` : ""}`,
				),
			);
		});

		const init = await Promise.race([
			connection.request<Record<string, any>>("initialize", {
				protocolVersion: ACP_PROTOCOL_VERSION,
				clientCapabilities: {
					fs: { readTextFile: true, writeTextFile: true },
					terminal: false,
				},
				clientInfo: CLIENT_INFO,
			}),
			spawnFailure,
		]);
		if (init?.protocolVersion !== ACP_PROTOCOL_VERSION) {
			throw new FatalError(
				"acp_unsupported",
				`agy answered with ACP protocol version ${init?.protocolVersion}; Cyrus speaks ${ACP_PROTOCOL_VERSION}.`,
			);
		}
		this.agentVersion =
			typeof init.agentInfo?.version === "string"
				? init.agentInfo.version
				: undefined;
		this.deliveryMode =
			this.config.promptSteering !== false &&
			agySteersWithPrompt(this.agentVersion)
				? "steer"
				: "queue";
		this.config.logger?.info(
			`[AntigravityRunner] agy ${this.agentVersion ?? "(unknown version)"}: follow-ups ${this.deliveryMode === "steer" ? "steer the running turn" : "queue as the next turn"}`,
		);
		const caps = (init.agentCapabilities ?? {}) as Record<string, any>;
		const sessionCaps = (caps.sessionCapabilities ?? {}) as Record<string, any>;
		this.sessionCanClose = Boolean(sessionCaps.close);

		const mcp = translateMcpServers({
			mcpConfig: this.config.mcpConfig,
			mcpConfigPath: this.config.mcpConfigPath,
		});
		const acpMcp = toAcpMcpServers(mcp.servers, {
			http: Boolean(caps.mcpCapabilities?.http),
		});
		for (const skipped of [...mcp.skipped, ...acpMcp.skipped]) {
			this.config.logger?.warn(
				`[AntigravityRunner] Skipping MCP server ${skipped.name}: ${skipped.reason}`,
			);
		}
		// agy names MCP tools `mcp_<server>_<tool>`; resolve them against these.
		this.mcpServerNames = acpMcp.servers.map((server) => server.name);
		this.policy.setMcpServerNames(this.mcpServerNames);
		const cwd = this.config.workingDirectory || process.cwd();
		const base = { cwd, mcpServers: acpMcp.servers };

		let session: Record<string, any>;
		try {
			if (this.config.resumeSessionId) {
				const sessionId = this.config.resumeSessionId;
				if (sessionCaps.resume) {
					session = await connection.request("session/resume", {
						...base,
						sessionId,
					});
				} else if (caps.loadSession) {
					// session/load replays history as updates; don't re-render it.
					this.mapper.replaying = true;
					try {
						session = await connection.request("session/load", {
							...base,
							sessionId,
						});
					} finally {
						this.mapper.replaying = false;
					}
				} else {
					throw new FatalError(
						"resume_failed",
						"agy does not support resuming ACP sessions.",
					);
				}
				this.acpSessionId = sessionId;
			} else {
				// agy >= 1.5 advertises `_meta.antigravity.systemPrompt.append`:
				// Cyrus's instructions are appended to agy's own system prompt.
				// Otherwise they lead the first prompt so they are never dropped.
				const systemPrompt = this.config.appendSystemPrompt?.trim();
				const appendsSystemPrompt =
					caps._meta?.antigravity?.systemPrompt?.append === true;
				session = await connection.request("session/new", {
					...base,
					...(systemPrompt && appendsSystemPrompt
						? {
								_meta: {
									antigravity: { systemPrompt: { append: systemPrompt } },
								},
							}
						: {}),
				});
				if (systemPrompt && !appendsSystemPrompt)
					this.pendingSystemPrompt = systemPrompt;
				if (typeof session?.sessionId !== "string") {
					throw new FatalError(
						"acp_unsupported",
						"agy did not return a session id.",
					);
				}
				this.acpSessionId = session.sessionId;
			}
		} catch (error) {
			if (error instanceof JsonRpcError && error.code === ACP_AUTH_REQUIRED) {
				throw new FatalError("auth_required", `agy reported: ${error.message}`);
			}
			if (error instanceof JsonRpcError && this.config.resumeSessionId) {
				throw new FatalError(
					"resume_failed",
					`agy could not resume the session: ${error.message}`,
				);
			}
			throw error;
		}
		if (this.sessionInfo) this.sessionInfo.sessionId = this.acpSessionId;
		await this.ensureApprovalMode(session ?? {});
		const model = await this.applyModel(session ?? {});
		this.mapper.sessionReady({
			model,
			mcpServers: acpMcp.servers.map((s) => s.name),
		});
	}

	/**
	 * Put agy in the mode matching Cyrus's `toolApprovalMode`:
	 * - `auto` → agy's `auto` mode. agy then approves edits and commands itself
	 *   without asking Cyrus, so Cyrus's allow/deny lists and workspace roots
	 *   do not apply to what agy approves (verified on agy 1.5.21).
	 * - otherwise → agy's `default` mode, so agy asks Cyrus before edits and
	 *   commands. If agy can't be put in `default` the session fails closed.
	 */
	private async ensureApprovalMode(
		session: Record<string, any>,
	): Promise<void> {
		const connection = this.connection;
		const sessionId = this.acpSessionId;
		if (!connection || !sessionId) return;
		const modeOption = (
			Array.isArray(session.configOptions) ? session.configOptions : []
		).find((o: any) => o?.category === "mode");
		const current: unknown =
			session.modes?.currentModeId ?? modeOption?.currentValue;
		if (!session.modes && !modeOption) return; // agy reports no modes
		const setMode = (modeId: string) =>
			session.modes
				? connection.request("session/set_mode", { sessionId, modeId })
				: connection.request("session/set_config_option", {
						sessionId,
						configId: modeOption.id,
						value: modeId,
					});
		const wantsAuto = this.config.toolApprovalMode === "auto";
		if (wantsAuto) {
			if (current === "auto") return;
			try {
				await setMode("auto");
				this.config.logger?.info(
					"[AntigravityRunner] agy set to auto mode (toolApprovalMode: auto)",
				);
				return;
			} catch (error) {
				this.mapper.note(
					`agy's auto mode is unavailable (${error instanceof Error ? error.message : String(error)}); agy will ask Cyrus before edits and commands instead.`,
				);
				// Fall through: make sure agy at least asks.
			}
		}
		if (current === "default") return;
		try {
			await setMode("default");
		} catch (error) {
			throw new FatalError(
				"unsafe_mode",
				`agy started in "${String(current)}" mode, which approves edits and commands without asking Cyrus, and could not be switched to "default" (${error instanceof Error ? error.message : String(error)}). Set agy's default mode back to "default" for the user running Cyrus, or use toolApprovalMode "auto".`,
			);
		}
	}

	/** Select the configured model through agy's ACP model config option, if offered. */
	private async applyModel(
		session: Record<string, any>,
	): Promise<string | undefined> {
		const wanted = this.config.model;
		const options: Array<Record<string, any>> = Array.isArray(
			session.configOptions,
		)
			? session.configOptions
			: [];
		const modelOption = options.find((o) => o.category === "model");
		const current =
			typeof modelOption?.currentValue === "string"
				? modelOption.currentValue
				: undefined;
		if (!wanted || !modelOption || !this.connection || !this.acpSessionId)
			return current;
		const values: string[] = Array.isArray(modelOption.options)
			? modelOption.options
					.map((o: any) => (typeof o === "string" ? o : (o?.value ?? o?.id)))
					.filter((v: unknown): v is string => typeof v === "string")
			: [];
		if (!values.includes(wanted)) {
			this.config.logger?.warn(
				`[AntigravityRunner] agy does not offer model "${wanted}"; keeping "${current ?? "default"}" (offered: ${values.join(", ") || "none"})`,
			);
			return current;
		}
		await this.connection.request("session/set_config_option", {
			sessionId: this.acpSessionId,
			configId: modelOption.id,
			value: wanted,
		});
		return wanted;
	}

	/** What this agy build does with a prompt sent while another is open. */
	getDeliveryMode(): DeliveryMode {
		return this.deliveryMode;
	}

	/** Drive queued inputs into the agy session until it goes idle. */
	private async runDispatcher(): Promise<void> {
		const connection = this.connection;
		const sessionId = this.acpSessionId;
		if (!connection || !sessionId) return;
		const done = new Promise<void>((resolve, reject) => {
			this.sessionDone = { resolve, reject };
		});
		const isFatal = (error: unknown) =>
			error instanceof FatalError || connection.isClosed;
		const dispatcher = new PromptDispatcher({
			queue: this.queue,
			mode: this.deliveryMode,
			sendPrompt: async (item, deliveredAs) => {
				const instructions = this.pendingSystemPrompt;
				this.pendingSystemPrompt = undefined;
				const prompt = instructions
					? [
							{
								type: "text",
								text: `<system_instructions>\n${instructions}\n</system_instructions>`,
							},
							{ type: "text", text: item.text },
						]
					: [{ type: "text", text: item.text }];
				const response = await connection.request<{ stopReason?: string }>(
					"session/prompt",
					{
						sessionId,
						prompt,
						_meta: { cyrus: { inputSeq: item.seq, delivery: deliveredAs } },
					},
				);
				return { stopReason: response?.stopReason ?? "end_turn" };
			},
			hasPendingAgentRequests: () => this.pendingAgentRequests > 0,
			isStopped: () => this.wasStopped,
			onTurnStarted: () => {
				this.cancelRequested = false;
				this.mapper.turnStarted();
			},
			onTurnCompleted: (stopReason) => {
				this.mapper.turnCompleted(stopReason);
				if (this.wasStopped) this.sessionDone?.resolve();
			},
			onTurnFailed: (message) => {
				this.mapper.turnFailed("agent_error", message);
				if (this.wasStopped) this.sessionDone?.resolve();
			},
			onNote: (text) => this.mapper.note(text),
			onIdle: () => {
				// Nothing running or queued: end the session. Closing the queue
				// synchronously means a later addStreamMessage throws and the
				// caller resumes the session instead.
				this.undelivered.push(...this.queue.close());
				this.sessionDone?.resolve();
			},
			onFatal: (error) => this.sessionDone?.reject(error),
			isFatal,
		});
		this.dispatcher = dispatcher;
		dispatcher.schedule();
		try {
			await done;
		} finally {
			dispatcher.dispose();
			this.sessionDone = null;
		}
	}

	private async shutdown(): Promise<void> {
		const child = this.child;
		const connection = this.connection;
		if (!child) return;
		if (
			connection &&
			!connection.isClosed &&
			this.acpSessionId &&
			this.sessionCanClose
		) {
			await Promise.race([
				connection
					.request("session/close", { sessionId: this.acpSessionId })
					.catch(() => {}),
				new Promise((resolve) => setTimeout(resolve, 2000)),
			]);
		}
		child.stdin?.end();
		this.scheduleKill(this.config.endGraceMs ?? DEFAULT_END_GRACE_MS);
		if (child.exitCode === null && child.signalCode === null) {
			await new Promise((resolve) => child.once("exit", resolve));
		}
		for (const timer of this.killTimers) clearTimeout(timer);
		this.killTimers = [];
		this.child = null;
		this.connection = null;
	}

	private scheduleKill(graceMs: number): void {
		const child = this.child;
		if (!child) return;
		const alive = () => child.exitCode === null && child.signalCode === null;
		const timers = [
			setTimeout(() => alive() && child.kill("SIGTERM"), graceMs),
			setTimeout(() => alive() && child.kill("SIGKILL"), graceMs * 2),
		];
		for (const timer of timers) timer.unref?.();
		this.killTimers.push(...timers);
	}

	// ---- agent → client -----------------------------------------------------

	private handleNotification(method: string, params: unknown): void {
		if (method !== "session/update") return;
		const record = (params ?? {}) as Record<string, unknown>;
		if (
			this.acpSessionId &&
			record.sessionId &&
			record.sessionId !== this.acpSessionId
		)
			return;
		const update = record.update;
		if (update && typeof update === "object") {
			this.mapper.handleUpdate(update as Record<string, unknown>);
		}
	}

	private async handleAgentRequest(
		method: string,
		params: unknown,
	): Promise<unknown> {
		// Counted until the answer is written (see onResponded).
		this.pendingAgentRequests += 1;
		return this.answerAgentRequest(method, params);
	}

	private async answerAgentRequest(
		method: string,
		params: unknown,
	): Promise<unknown> {
		const p = (params ?? {}) as Record<string, any>;
		switch (method) {
			case "session/request_permission":
				return this.decidePermission(p);
			case "fs/read_text_file": {
				const path = String(p.path ?? "");
				if (!isAbsolute(path) || !this.policy.canRead(path)) {
					throw new JsonRpcError({
						code: -32603,
						message: `Cyrus denied reading ${path}: outside the allowed directories`,
					});
				}
				const text = readFileSync(path, "utf8");
				if (typeof p.line !== "number" && typeof p.limit !== "number")
					return { content: text };
				const lines = text.split("\n");
				const start = Math.max(
					(typeof p.line === "number" ? p.line : 1) - 1,
					0,
				);
				const end = typeof p.limit === "number" ? start + p.limit : undefined;
				return { content: lines.slice(start, end).join("\n") };
			}
			case "fs/write_text_file": {
				const path = String(p.path ?? "");
				if (!isAbsolute(path) || !this.policy.canWrite(path)) {
					throw new JsonRpcError({
						code: -32603,
						message: `Cyrus denied writing ${path}: outside the writable directories`,
					});
				}
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, String(p.content ?? ""));
				return {};
			}
			default:
				throw new JsonRpcError({
					code: JSON_RPC_METHOD_NOT_FOUND,
					message: `Method not found: ${method}`,
				});
		}
	}

	private decidePermission(params: Record<string, any>): unknown {
		if (this.cancelRequested || this.wasStopped) {
			return { outcome: { outcome: "cancelled" } };
		}
		const call = (params.toolCall ?? {}) as AcpToolCallInfo;
		const decision = this.policy.decide(call);
		const options: Array<{ optionId: string; kind: string }> = Array.isArray(
			params.options,
		)
			? params.options
			: [];
		// Only one-shot choices: never let agy remember a broad grant.
		const pick = (kind: string) =>
			options.find((o) => o.kind === kind)?.optionId;
		const optionId = decision.allow
			? pick("allow_once")
			: (pick("reject_once") ?? pick("reject_always"));
		this.config.logger?.debug(
			`[AntigravityRunner] permission ${decision.allow ? "allow" : "deny"} ${decision.cyrusTool}: ${decision.reason}`,
		);
		if (!decision.allow) {
			this.mapper.note(
				`Cyrus denied ${decision.cyrusTool} (${decision.reason}).`,
			);
		}
		if (!optionId) {
			// No matching one-shot option: refuse rather than over-grant.
			return { outcome: { outcome: "cancelled" } };
		}
		return { outcome: { outcome: "selected", optionId } };
	}
}
