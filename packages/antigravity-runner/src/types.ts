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
 * How one queued Cyrus input was delivered to agy, for attribution and the
 * streaming-input acceptance evidence.
 */
export interface TurnRecord {
	/** Cyrus input sequence number (1-based, in acceptance order). */
	seq: number;
	/** Epoch ms when Cyrus accepted the input (`addStreamMessage`). */
	receivedAt: number;
	/** Epoch ms when the `session/prompt` request was sent to agy. */
	sentAt: number;
	/** Epoch ms when agy answered with a stop reason. */
	completedAt?: number;
	/** ACP stop reason (`end_turn`, `cancelled`, …) or `error`. */
	stopReason?: string;
	/** Whether another prompt turn was active when this input arrived. */
	arrivedDuringTurn: boolean;
}
