import type { QueuedInput, TurnQueue } from "./TurnQueue.js";
import type { TurnRecord } from "./types.js";

/**
 * How follow-up input reaches agy while a prompt is in flight.
 *
 * - `queue`: ACP v1's defined behavior. One `session/prompt` at a time; a
 *   follow-up waits at the Cyrus boundary and becomes the next turn.
 * - `steer`: agy-specific. `agy acp` >= 1.5.0 treats a second complete
 *   `session/prompt` sent to the same session while the first is still open
 *   as a steer of the running turn (no `session/cancel`). The 1.4 harness
 *   queues it instead, so steering is only used when the reported version
 *   says so (see {@link agySteersWithPrompt}).
 */
export type DeliveryMode = "queue" | "steer";

/** First `agy acp` release that steers a running turn with the next prompt. */
export const AGY_PROMPT_STEERING_RELEASE = [1, 5, 0] as const;

export function parseAgyVersion(
	version: string | null | undefined,
): number[] | undefined {
	const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/.exec(
		version?.trim() ?? "",
	);
	return match
		? [Number(match[1]), Number(match[2]), Number(match[3])]
		: undefined;
}

/** True only when agy reports a version known to steer with a prompt. */
export function agySteersWithPrompt(
	version: string | null | undefined,
): boolean {
	const parsed = parseAgyVersion(version);
	if (!parsed) return false;
	for (let i = 0; i < 3; i++) {
		const diff = (parsed[i] ?? 0) - (AGY_PROMPT_STEERING_RELEASE[i] ?? 0);
		if (diff !== 0) return diff > 0;
	}
	return true;
}

/**
 * A prompt agy explicitly did not accept, so re-sending it cannot duplicate
 * input: it is busy, or (agy >= 1.5) the running prompt is waiting for a
 * permission or question answer. Anything else is ambiguous and never replayed.
 */
export function isPromptRefusal(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error ?? "");
	return (
		message.startsWith("Agent is already processing") ||
		message.includes("is waiting for a permission or question answer")
	);
}

export interface PromptOutcome {
	stopReason: string;
}

export interface DispatcherDeps {
	queue: TurnQueue;
	mode: DeliveryMode;
	/** Write one `session/prompt` for this input; resolves with its response. */
	sendPrompt(
		item: QueuedInput,
		deliveredAs: TurnRecord["deliveredAs"],
	): Promise<PromptOutcome>;
	/** Whether agy is waiting on a client answer (permission, question, fs). */
	hasPendingAgentRequests(): boolean;
	isStopped(): boolean;
	onTurnStarted(): void;
	onTurnCompleted(stopReason: string): void;
	onTurnFailed(message: string): void;
	/** Note a delivery event in the session timeline. */
	onNote(text: string): void;
	/** Nothing running and nothing queued (after at least one turn). */
	onIdle(): void;
	/** A prompt failed because the connection is gone. */
	onFatal(error: unknown): void;
	isFatal(error: unknown): boolean;
	retryDelayMs?: number;
	maxRefusalRetries?: number;
}

interface InflightPrompt {
	token: number;
	item: QueuedInput;
	record: TurnRecord;
}

/**
 * Sends queued Cyrus inputs to one agy ACP session and finalizes turns.
 *
 * Ownership: within a logical turn every `session/prompt` gets a token; the
 * most recently sent prompt *owns* the turn. Only the owner's settlement
 * finalizes the turn. A superseded (steered-over) prompt may settle before
 * or after its steer — its response is recorded but can never finalize, so
 * an early response cannot end the superseding turn and a late one cannot
 * finalize a turn that has already moved on.
 */
export class PromptDispatcher {
	private readonly records: TurnRecord[] = [];
	private readonly inflight = new Map<number, InflightPrompt>();
	/** Superseded prompts still open after their turn finalized (record-only). */
	private readonly orphans = new Map<number, InflightPrompt>();
	private ownerToken: number | null = null;
	private nextToken = 1;
	private turnOpen = false;
	private retryTimer: NodeJS.Timeout | null = null;
	private refusals = new Map<number, number>();

	constructor(private readonly deps: DispatcherDeps) {}

	get mode(): DeliveryMode {
		return this.deps.mode;
	}

	/** True while a logical turn has an unsettled owning prompt. */
	get turnActive(): boolean {
		return this.turnOpen;
	}

	getRecords(): TurnRecord[] {
		return this.records.map((r) => ({ ...r }));
	}

	/** Re-evaluate what can be sent now. Call after any state change. */
	schedule(): void {
		if (this.deps.isStopped()) return;
		// After a refusal, hold everything until the retry backoff fires, so a
		// new arrival can't hammer a busy agy (and order stays: refused first).
		if (this.retryTimer) return;
		while (this.deps.queue.size > 0) {
			// agy refuses a prompt while it waits for a client answer
			// (permission / question); hold input and leave that request alone.
			if (this.deps.hasPendingAgentRequests()) return;
			if (!this.turnOpen) {
				this.send(this.deps.queue.shift() as QueuedInput, "prompt");
				continue;
			}
			if (this.deps.mode === "steer") {
				this.send(this.deps.queue.shift() as QueuedInput, "steer");
				continue;
			}
			return; // queue mode: wait for the owning prompt to settle
		}
		if (
			!this.turnOpen &&
			this.inflightOwnedCount() === 0 &&
			this.records.length > 0
		) {
			this.deps.onIdle();
		}
	}

	/** Cancel pending retry timers (session ending). */
	dispose(): void {
		if (this.retryTimer) clearTimeout(this.retryTimer);
		this.retryTimer = null;
	}

	private inflightOwnedCount(): number {
		return this.ownerToken !== null && this.inflight.has(this.ownerToken)
			? 1
			: 0;
	}

	private send(
		item: QueuedInput,
		deliveredAs: TurnRecord["deliveredAs"],
	): void {
		const startsTurn = !this.turnOpen;
		const token = this.nextToken++;
		const existing = this.records.find((r) => r.seq === item.seq);
		const record: TurnRecord =
			existing ??
			({
				seq: item.seq,
				receivedAt: item.receivedAt,
				arrivedDuringTurn: Boolean(
					(item as QueuedInput & { arrivedDuringTurn?: boolean })
						.arrivedDuringTurn,
				),
				sentAt: 0,
				deliveredAs,
				status: "queued",
				refusals: 0,
			} satisfies TurnRecord);
		if (!existing) this.records.push(record);
		record.deliveredAs = deliveredAs;
		record.sentAt = Date.now();
		record.status = "sent";
		record.promptToken = token;
		if (deliveredAs === "steer" && this.ownerToken !== null) {
			const owner = this.inflight.get(this.ownerToken);
			if (owner) record.steeredOverSeq = owner.item.seq;
		}

		this.inflight.set(token, { token, item, record });
		this.ownerToken = token;
		if (startsTurn) {
			this.turnOpen = true;
			this.deps.onTurnStarted();
		}

		this.deps.sendPrompt(item, deliveredAs).then(
			(outcome) => this.settle(token, outcome, null),
			(error) => this.settle(token, null, error),
		);
	}

	private settle(
		token: number,
		outcome: PromptOutcome | null,
		error: unknown,
	): void {
		const orphan = this.orphans.get(token);
		if (orphan) {
			// A late answer from a prompt whose turn already finalized: record it,
			// never finalize (it could otherwise end a superseding turn).
			this.orphans.delete(token);
			orphan.record.settledAt = Date.now();
			if (outcome) {
				orphan.record.status = "accepted";
				orphan.record.stopReason = outcome.stopReason;
			} else {
				orphan.record.error = errorMessage(error);
			}
			return;
		}
		const entry = this.inflight.get(token);
		if (!entry) return;
		this.inflight.delete(token);
		const { record, item } = entry;
		const isOwner = token === this.ownerToken;
		record.settledAt = Date.now();

		if (outcome) {
			record.status = "accepted";
			record.stopReason = outcome.stopReason;
			if (!isOwner) {
				// Superseded by a later steer: recorded, never finalizes.
				record.superseded = true;
				this.schedule();
				return;
			}
			this.finalizeTurn(outcome.stopReason);
			this.schedule();
			return;
		}

		if (this.deps.isFatal(error)) {
			record.status = "failed";
			record.error = errorMessage(error);
			this.deps.onFatal(error);
			return;
		}

		if (isPromptRefusal(error) && !this.deps.isStopped()) {
			// agy definitely did not take it: put it back at the front, in order.
			record.status = "refused";
			record.refusals = (record.refusals ?? 0) + 1;
			const attempts = (this.refusals.get(item.seq) ?? 0) + 1;
			this.refusals.set(item.seq, attempts);
			this.releaseOwnership(token);
			if (attempts > (this.deps.maxRefusalRetries ?? 40)) {
				record.status = "failed";
				record.error = errorMessage(error);
				this.deps.onNote(
					`input #${item.seq} was not accepted by agy after ${attempts} attempts: ${record.error}`,
				);
				this.afterOwnerLoss();
				return;
			}
			this.deps.queue.requeueFront(item);
			this.afterOwnerLoss();
			this.scheduleRetry();
			return;
		}

		// Ambiguous: agy may or may not have taken it. Never replay.
		record.status = "failed";
		record.error = errorMessage(error);
		this.deps.onNote(
			`input #${item.seq} failed and was not re-sent: ${record.error}`,
		);
		if (isOwner) {
			this.releaseOwnership(token);
			if (this.ownerToken === null) {
				this.turnOpen = false;
				this.deps.onTurnFailed(record.error);
			}
		}
		this.schedule();
	}

	/** Owner settled successfully: the logical turn is done. */
	private finalizeTurn(stopReason: string): void {
		// Older prompts still open are superseded; their late answers are ignored.
		for (const other of this.inflight.values()) {
			other.record.superseded = true;
			this.orphans.set(other.token, other);
		}
		this.inflight.clear();
		this.ownerToken = null;
		this.turnOpen = false;
		this.deps.onTurnCompleted(stopReason);
	}

	/** Ownership falls back to the newest still-open prompt, if any. */
	private releaseOwnership(token: number): void {
		if (this.ownerToken !== token) return;
		const remaining = [...this.inflight.keys()].sort((a, b) => b - a);
		this.ownerToken = remaining[0] ?? null;
	}

	private afterOwnerLoss(): void {
		if (this.ownerToken === null && this.turnOpen) {
			// Nothing of this turn is open any more; the requeued input starts it again.
			this.turnOpen = false;
		}
	}

	private scheduleRetry(): void {
		if (this.retryTimer) return;
		this.retryTimer = setTimeout(() => {
			this.retryTimer = null;
			this.schedule();
		}, this.deps.retryDelayMs ?? 250);
		this.retryTimer.unref?.();
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
