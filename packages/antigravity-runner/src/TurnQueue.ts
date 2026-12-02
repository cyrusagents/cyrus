/**
 * Ordered input queue at the Cyrus ⇄ ACP boundary.
 *
 * Cyrus's streamed-input API (`startStreaming` / `addStreamMessage`) delivers
 * complete user messages: one Linear comment, Slack message or issue update
 * per call. ACP v1 only accepts complete prompt turns (`session/prompt`), and
 * an agent processes one turn at a time per session. This queue therefore:
 *
 * - keeps every message as one indivisible unit (never split, never merged),
 *   tagged with a monotonically increasing sequence number for attribution;
 * - releases exactly one message at a time, so a follow-up that arrives while
 *   a turn is streaming waits here and becomes the *next* prompt turn on the
 *   same session — it is queued, not steered into the running turn;
 * - dequeues each entry exactly once (no duplicates), and reports anything
 *   still queued when the session ends so nothing is silently dropped.
 */
export interface QueuedInput {
	/** 1-based order in which Cyrus accepted the message. */
	seq: number;
	text: string;
	/** Epoch ms when Cyrus accepted the message. */
	receivedAt: number;
}

export class TurnQueue {
	private readonly items: QueuedInput[] = [];
	private nextSeq = 1;
	private closed = false;

	/** Accept one complete user message. Throws once the queue is closed. */
	enqueue(text: string): QueuedInput {
		if (this.closed) {
			throw new Error("Cannot queue input: the Antigravity session has ended");
		}
		const item: QueuedInput = {
			seq: this.nextSeq++,
			text,
			receivedAt: Date.now(),
		};
		this.items.push(item);
		return item;
	}

	/**
	 * Put back a message agy explicitly refused (it never accepted it), ahead
	 * of everything queued after it, so order is preserved on retry.
	 */
	requeueFront(item: QueuedInput): void {
		if (this.closed) return;
		this.items.unshift(item);
	}

	/** Remove and return the oldest queued message, if any. */
	shift(): QueuedInput | undefined {
		return this.items.shift();
	}

	get size(): number {
		return this.items.length;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	/** Stop accepting input; returns messages that were never sent. */
	close(): QueuedInput[] {
		this.closed = true;
		return this.items.splice(0, this.items.length);
	}
}
