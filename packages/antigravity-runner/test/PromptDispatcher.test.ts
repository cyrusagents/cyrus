import { describe, expect, it } from "vitest";
import {
	agySteersWithPrompt,
	type DeliveryMode,
	isPromptRefusal,
	PromptDispatcher,
	type PromptOutcome,
} from "../src/PromptDispatcher.js";
import { TurnQueue } from "../src/TurnQueue.js";

/** A dispatcher whose session/prompt calls are resolved by hand. */
function harness(mode: DeliveryMode) {
	const queue = new TurnQueue();
	const sent: Array<{
		seq: number;
		deliveredAs: string;
		resolve: (o: PromptOutcome) => void;
		reject: (e: unknown) => void;
	}> = [];
	const events: string[] = [];
	let pending = false;
	let idle = false;
	const dispatcher = new PromptDispatcher({
		queue,
		mode,
		retryDelayMs: 5,
		sendPrompt: (item, deliveredAs) =>
			new Promise<PromptOutcome>((resolve, reject) => {
				sent.push({ seq: item.seq, deliveredAs, resolve, reject });
				events.push(`send:${item.seq}:${deliveredAs}`);
			}),
		hasPendingAgentRequests: () => pending,
		isStopped: () => false,
		onTurnStarted: () => events.push("turn-started"),
		onTurnCompleted: (stop) => events.push(`turn-completed:${stop}`),
		onTurnFailed: (msg) => events.push(`turn-failed:${msg}`),
		onNote: (text) => events.push(`note:${text}`),
		onIdle: () => {
			idle = true;
			events.push("idle");
		},
		onFatal: (e) => events.push(`fatal:${String(e)}`),
		isFatal: () => false,
	});
	const add = (text: string) => {
		const item = queue.enqueue(text);
		(item as { arrivedDuringTurn?: boolean }).arrivedDuringTurn =
			dispatcher.turnActive;
		dispatcher.schedule();
	};
	const tick = () => new Promise((r) => setTimeout(r, 0));
	return {
		dispatcher,
		sent,
		events,
		add,
		tick,
		setPending: (value: boolean) => {
			pending = value;
			dispatcher.schedule();
		},
		get idle() {
			return idle;
		},
	};
}

describe("PromptDispatcher queue fallback (ACP v1 / agy < 1.5)", () => {
	it("never overlaps prompts: a follow-up waits for the previous stop reason", async () => {
		const h = harness("queue");
		h.add("one");
		h.add("two");
		expect(h.sent.map((s) => s.seq)).toEqual([1]);
		h.sent[0]!.resolve({ stopReason: "end_turn" });
		await h.tick();
		expect(h.sent.map((s) => [s.seq, s.deliveredAs])).toEqual([
			[1, "prompt"],
			[2, "prompt"],
		]);
		h.sent[1]!.resolve({ stopReason: "end_turn" });
		await h.tick();
		expect(h.events.filter((e) => e.startsWith("turn-completed"))).toHaveLength(
			2,
		);
		expect(h.idle).toBe(true);
	});
});

describe("PromptDispatcher steering (agy >= 1.5)", () => {
	it("sends a follow-up as a second prompt while the first is open, without cancelling", async () => {
		const h = harness("steer");
		h.add("one");
		h.add("two");
		expect(h.sent.map((s) => [s.seq, s.deliveredAs])).toEqual([
			[1, "prompt"],
			[2, "steer"],
		]);
		expect(h.events).toEqual(["turn-started", "send:1:prompt", "send:2:steer"]);
		expect(h.events.some((e) => e.includes("cancel"))).toBe(false);
		const rec = h.dispatcher.getRecords();
		expect(rec[1]).toMatchObject({
			seq: 2,
			deliveredAs: "steer",
			steeredOverSeq: 1,
			status: "sent",
		});
	});

	it("finalizes once on the owning prompt even when the superseded prompt answers later", async () => {
		const h = harness("steer");
		h.add("one");
		h.add("two");
		h.sent[1]!.resolve({ stopReason: "end_turn" }); // owner (steer) settles first
		await h.tick();
		h.sent[0]!.resolve({ stopReason: "end_turn" }); // late superseded answer
		await h.tick();
		expect(h.events.filter((e) => e.startsWith("turn-completed"))).toEqual([
			"turn-completed:end_turn",
		]);
		const rec = h.dispatcher.getRecords();
		expect(rec[0]).toMatchObject({ seq: 1, superseded: true });
		expect(rec[1]).toMatchObject({ seq: 2, status: "accepted" });
	});

	it("does not let an early answer from the superseded prompt end the steered turn", async () => {
		const h = harness("steer");
		h.add("one");
		h.add("two");
		h.sent[0]!.resolve({ stopReason: "end_turn" }); // superseded answers first
		await h.tick();
		expect(h.events.some((e) => e.startsWith("turn-completed"))).toBe(false);
		expect(h.dispatcher.turnActive).toBe(true);
		expect(h.idle).toBe(false);
		h.sent[1]!.resolve({ stopReason: "end_turn" });
		await h.tick();
		expect(h.events.filter((e) => e.startsWith("turn-completed"))).toHaveLength(
			1,
		);
		expect(h.idle).toBe(true);
	});

	it("holds input while agy waits on a client answer and keeps that request untouched", async () => {
		const h = harness("steer");
		h.add("one");
		h.setPending(true); // e.g. a permission request is being answered
		h.add("two");
		expect(h.sent.map((s) => s.seq)).toEqual([1]);
		h.setPending(false); // answer written → held input goes out
		expect(h.sent.map((s) => [s.seq, s.deliveredAs])).toEqual([
			[1, "prompt"],
			[2, "steer"],
		]);
	});

	it("re-sends an explicitly refused steer once agy can take it, ahead of later input", async () => {
		const h = harness("steer");
		h.add("one");
		h.add("two");
		h.sent[1]!.reject(
			new Error(
				"Can't add this prompt to session s: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again",
			),
		);
		await h.tick();
		h.add("three"); // arrives while #2 waits to be re-sent
		expect(h.sent.map((s) => s.seq)).toEqual([1, 2]);
		await new Promise((r) => setTimeout(r, 20));
		expect(h.sent.map((s) => [s.seq, s.deliveredAs])).toEqual([
			[1, "prompt"],
			[2, "steer"],
			[2, "steer"],
			[3, "steer"],
		]);
		const rec = h.dispatcher.getRecords();
		expect(rec.find((r) => r.seq === 2)).toMatchObject({
			refusals: 1,
			status: "sent",
		});
	});

	it("never replays a prompt after an ambiguous error; the open prompt still owns the turn", async () => {
		const h = harness("steer");
		h.add("one");
		h.add("two");
		h.sent[1]!.reject(new Error("socket hang up"));
		await new Promise((r) => setTimeout(r, 20));
		expect(h.sent.map((s) => s.seq)).toEqual([1, 2]);
		expect(h.events).toContain(
			"note:input #2 failed and was not re-sent: socket hang up",
		);
		expect(h.dispatcher.getRecords()[1]).toMatchObject({ status: "failed" });
		h.sent[0]!.resolve({ stopReason: "end_turn" });
		await h.tick();
		expect(h.events.filter((e) => e.startsWith("turn-completed"))).toEqual([
			"turn-completed:end_turn",
		]);
	});
});

describe("agy version gate and refusal detection", () => {
	it("steers only for agy >= 1.5.0", () => {
		expect(agySteersWithPrompt("1.5.0")).toBe(true);
		expect(agySteersWithPrompt("v1.6.2")).toBe(true);
		expect(agySteersWithPrompt("agy_acp_server_1.5.17")).toBe(true);
		expect(agySteersWithPrompt("1.4.9")).toBe(false);
		expect(agySteersWithPrompt("dev")).toBe(false);
		expect(agySteersWithPrompt(undefined)).toBe(false);
	});

	it("treats only explicit non-acceptance as safe to re-send", () => {
		expect(
			isPromptRefusal(new Error("Agent is already processing a prompt")),
		).toBe(true);
		expect(
			isPromptRefusal(
				new Error(
					"the running prompt is waiting for a permission or question answer",
				),
			),
		).toBe(true);
		expect(isPromptRefusal(new Error("Internal error"))).toBe(false);
		expect(
			isPromptRefusal(new Error("ACP agent closed its output stream")),
		).toBe(false);
	});
});
