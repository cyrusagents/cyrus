import type {
	AgentRunnerConfig,
	AgentSessionInfo,
	SDKMessage,
} from "cyrus-core";

/** Operator settings (the `antigravity` block in config.json). */
export interface AntigravitySettings {
	/** Path to the official `agy` binary (default `agy` on PATH; `~/` expanded). */
	agyPath?: string;
	/** Pass `--sandbox` so agy runs commands in its OS sandbox. */
	sandbox?: boolean;
	/** Pass `--log-file <path>` for agy's own ACP log. */
	logFile?: string;
	/**
	 * Use agy's native prompt steering when the installed agy supports it
	 * (>= 1.5.0). Default true; false always queues follow-ups as next turns.
	 */
	promptSteering?: boolean;
}

export interface AntigravityRunnerConfig
	extends AgentRunnerConfig,
		AntigravitySettings {
	/** Extra args before `acp` (tests only, e.g. a fake agent script). */
	commandPrefixArgs?: string[];
	/** Grace period before SIGTERM / SIGKILL on stop (ms). */
	stopGraceMs?: number;
	/** Grace period for a normal shutdown after the last turn (ms). */
	endGraceMs?: number;
	/** Observe every JSON-RPC message (diagnostics / transcripts). */
	onProtocolTrace?: (direction: "in" | "out", message: unknown) => void;
}

export interface AntigravitySessionInfo extends AgentSessionInfo {
	sessionId: string | null;
}

export interface AntigravityRunnerEvents {
	message: (message: SDKMessage) => void;
	error: (error: Error) => void;
	complete: (messages: SDKMessage[]) => void;
}

/**
 * How one Cyrus input was delivered to agy, for attribution and the
 * streaming-input acceptance evidence.
 */
export interface TurnRecord {
	/** Cyrus input sequence number (1-based, in acceptance order). */
	seq: number;
	/** Epoch ms when Cyrus accepted the input (`addStreamMessage`). */
	receivedAt: number;
	/** Whether a prompt turn was active when this input arrived. */
	arrivedDuringTurn: boolean;
	/**
	 * `prompt`: started a turn. `steer`: sent while an earlier prompt of the
	 * same turn was still open (agy >= 1.5.0 only).
	 */
	deliveredAs: "prompt" | "steer";
	/**
	 * `sent`: written to agy, no answer yet. `accepted`: agy answered with a
	 * stop reason. `refused`: agy explicitly did not take it (re-sent later).
	 * `failed`: ambiguous error — never re-sent.
	 */
	status: "queued" | "sent" | "accepted" | "refused" | "failed";
	/** Epoch ms when the (latest) `session/prompt` was written to agy. */
	sentAt: number;
	/** Epoch ms when agy answered the (latest) `session/prompt`. */
	settledAt?: number;
	/** ACP stop reason from agy's answer. */
	stopReason?: string;
	/** Input whose open prompt this one steered over. */
	steeredOverSeq?: number;
	/** A later steer took over this prompt's turn; its answer did not finalize it. */
	superseded?: boolean;
	/** Times agy refused this input before accepting it. */
	refusals?: number;
	/** Internal prompt token (ownership). */
	promptToken?: number;
	error?: string;
}
