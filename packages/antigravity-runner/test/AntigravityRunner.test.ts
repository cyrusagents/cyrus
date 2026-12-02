import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SDKMessage } from "cyrus-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AntigravityRunner, resolveAgyPath } from "../src/AntigravityRunner.js";
import type { AntigravityRunnerConfig } from "../src/types.js";

const FAKE_AGENT = fileURLToPath(
	new URL("./fixtures/fake-acp-agent.mjs", import.meta.url),
);

let workdir: string;
let home: string;
let logPath: string;

interface LogEntry {
	t: number;
	event: string;
	[key: string]: any;
}

function agentLog(): LogEntry[] {
	if (!existsSync(logPath)) return [];
	return readFileSync(logPath, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
}

function received(method: string): LogEntry[] {
	return agentLog().filter((e) => e.event === "recv" && e.method === method);
}

function makeRunner(
	mode: string,
	overrides: Partial<AntigravityRunnerConfig> = {},
) {
	process.env.FAKE_ACP_MODE = mode;
	process.env.FAKE_ACP_LOG = logPath;
	const messages: SDKMessage[] = [];
	const errors: Error[] = [];
	const runner = new AntigravityRunner({
		cyrusHome: home,
		workingDirectory: workdir,
		// The fake agent is a Node script: `node fake-acp-agent.mjs acp ...`.
		agyPath: process.execPath,
		commandPrefixArgs: [FAKE_AGENT],
		allowedTools: ["Read", "Edit", "Bash(git:*)", "mcp__linear"],
		disallowedTools: ["Bash(rm:*)"],
		stopGraceMs: 200,
		endGraceMs: 500,
		onMessage: (m) => {
			messages.push(m);
		},
		onError: (e) => {
			errors.push(e);
		},
		...overrides,
	});
	return { runner, messages, errors };
}

async function waitFor(
	predicate: () => boolean,
	timeoutMs = 5000,
): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs)
			throw new Error("timed out waiting for condition");
		await new Promise((r) => setTimeout(r, 5));
	}
}

const results = (messages: SDKMessage[]) =>
	messages.filter((m) => m.type === "result") as any[];

beforeEach(() => {
	workdir = mkdtempSync(join(tmpdir(), "cyrus-acp-work-"));
	home = mkdtempSync(join(tmpdir(), "cyrus-acp-home-"));
	logPath = join(home, "agent-log.jsonl");
	writeFileSync(join(workdir, "note.txt"), "synthetic hello\n");
});

afterEach(() => {
	delete process.env.FAKE_ACP_MODE;
	delete process.env.FAKE_ACP_LOG;
	rmSync(workdir, { recursive: true, force: true });
	rmSync(home, { recursive: true, force: true });
	rmSync("/tmp/cyrus-acp-escape.txt", { force: true });
});

describe("AntigravityRunner over ACP", () => {
	it("handshakes as Cyrus and maps streamed agy output to Cyrus activity", async () => {
		const { runner, messages, errors } = makeRunner("normal");
		const info = await runner.start("hello");

		expect(errors).toEqual([]);
		expect(info.sessionId).toBe("fake-session-1");
		const init = received("initialize")[0]!.params;
		expect(init).toEqual({
			protocolVersion: 1,
			clientCapabilities: {
				fs: { readTextFile: true, writeTextFile: true },
				terminal: false,
			},
			clientInfo: {
				name: "cyrus",
				title: "Cyrus",
				version: expect.any(String),
			},
		});
		// Native login only: Cyrus never drives agy's authenticate flow.
		expect(received("authenticate")).toEqual([]);
		expect(received("session/new")[0]!.params).toMatchObject({ cwd: workdir });

		const kinds = messages.map((m: any) =>
			m.type === "system"
				? "init"
				: m.type === "result"
					? "result"
					: m.message.content[0].type,
		);
		expect(kinds).toEqual([
			"init",
			"tool_use",
			"tool_result",
			"text",
			"result",
		]);
		expect((messages[1] as any).message.content[0]).toMatchObject({
			name: "Read",
			input: { file_path: "note.txt" },
		});
		expect((messages[2] as any).message.content[0].content).toBe(
			"synthetic hello",
		);
		expect((messages[3] as any).message.content[0].text).toBe(
			"reply 1 to: hello",
		);
		expect(results(messages)[0]).toMatchObject({
			subtype: "success",
			result: "reply 1 to: hello",
		});
		expect(agentLog().find((e) => e.event === "permission")!.outcome).toEqual({
			outcome: "selected",
			optionId: "allow-once",
		});
		for (const m of messages)
			expect((m as any).session_id).toBe("fake-session-1");
	});

	describe("streaming input acceptance", () => {
		it("holds a follow-up sent mid-response at the Cyrus boundary and delivers it as the next turn, in order, on the same session", async () => {
			process.env.FAKE_ACP_CHUNK_DELAY_MS = "60";
			const { runner, messages } = makeRunner("normal");
			const done = runner.startStreaming("first");

			// Wait until agy is visibly streaming its reply to message 1.
			await waitFor(() =>
				agentLog().some((e) => e.event === "chunk_sent" && e.seq === 1),
			);
			runner.addStreamMessage("second");
			runner.addStreamMessage("third");

			// (a) Input buffering: while turn 1 streams, agy has received only
			// prompt 1 — the follow-ups are held at the Cyrus boundary.
			const receivedNow = agentLog().filter(
				(e) => e.event === "prompt_received",
			);
			expect(receivedNow.map((e) => e.seq)).toEqual([1]);
			expect(
				agentLog().some((e) => e.event === "turn_completed" && e.seq === 1),
			).toBe(false);

			await done;
			delete process.env.FAKE_ACP_CHUNK_DELAY_MS;
			const log = agentLog();
			const prompts = log.filter((e) => e.event === "prompt_received");
			const completions = log.filter((e) => e.event === "turn_completed");

			// (b) Queued next turns: each follow-up reaches agy only after the
			// previous turn's stop reason, in acceptance order.
			expect(prompts.map((p) => [p.seq, p.text])).toEqual([
				[1, "first"],
				[2, "second"],
				[3, "third"],
			]);
			expect(prompts[1]!.t).toBeGreaterThanOrEqual(completions[0]!.t);
			expect(prompts[2]!.t).toBeGreaterThanOrEqual(completions[1]!.t);

			// (c) No in-turn steering: no prompt ever arrived during an active turn.
			expect(prompts.map((p) => p.activeTurnAtReceipt)).toEqual([
				null,
				null,
				null,
			]);

			// (d) One persistent agy session for all three inputs.
			expect(new Set(prompts.map((p) => p.sessionId))).toEqual(
				new Set(["fake-session-1"]),
			);
			expect(received("session/new")).toHaveLength(1);

			// (e) Turn attribution, no drops or duplicates.
			expect(results(messages).map((r) => r.result)).toEqual([
				"reply 1 to: first",
				"reply 2 to: second",
				"reply 3 to: third",
			]);
			expect(
				runner
					.getTurnLog()
					.map((t) => [t.seq, t.stopReason, t.arrivedDuringTurn]),
			).toEqual([
				[1, "end_turn", false],
				[2, "end_turn", true],
				[3, "end_turn", true],
			]);
			expect(runner.getUndeliveredInputs()).toEqual([]);
		});

		it("rejects input after the session ends so the caller resumes instead of dropping it", async () => {
			const { runner } = makeRunner("normal");
			await runner.start("only");
			expect(runner.isStreaming()).toBe(false);
			expect(() => runner.addStreamMessage("late")).toThrow(
				/no active Antigravity session/,
			);
		});

		it("waits for the first message when streaming starts without a prompt", async () => {
			const { runner, messages } = makeRunner("normal");
			const done = runner.startStreaming();
			await waitFor(() => received("session/new").length === 1);
			expect(runner.isStreaming()).toBe(true);
			runner.addStreamMessage("arrives later");
			await done;
			expect(results(messages).map((r) => r.result)).toEqual([
				"reply 1 to: arrives later",
			]);
		});
	});

	it("interrupt() sends session/cancel and the cancelled turn yields no success result", async () => {
		const { runner, messages } = makeRunner("slow");
		const done = runner.start("long");
		await waitFor(() => agentLog().some((e) => e.event === "prompt_received"));
		await runner.interrupt();
		await done;

		expect(received("session/cancel")[0]!.params).toEqual({
			sessionId: "fake-session-1",
		});
		expect(runner.getTurnLog()[0]!.stopReason).toBe("cancelled");
		expect(results(messages)).toEqual([]);
	});

	it("stop() cancels the active turn, ends agy, and reports queued inputs it never sent", async () => {
		const { runner, errors } = makeRunner("slow");
		const done = runner.startStreaming("long");
		await waitFor(() => agentLog().some((e) => e.event === "prompt_received"));
		runner.addStreamMessage("queued but never sent");
		runner.stop();
		const info = await done;

		expect(info.isRunning).toBe(false);
		expect(errors).toEqual([]);
		expect(received("session/cancel")).toHaveLength(1);
		expect(runner.getUndeliveredInputs().map((i) => [i.seq, i.text])).toEqual([
			[2, "queued but never sent"],
		]);
		expect(
			agentLog().filter((e) => e.event === "prompt_received"),
		).toHaveLength(1);
	});

	it("resumes a saved session with session/resume", async () => {
		const { runner, messages } = makeRunner("normal", {
			resumeSessionId: "fake-session-1",
		});
		const info = await runner.start("continue");
		expect(received("session/new")).toEqual([]);
		expect(received("session/resume")[0]!.params).toMatchObject({
			sessionId: "fake-session-1",
			cwd: workdir,
		});
		expect(info.sessionId).toBe("fake-session-1");
		expect(results(messages)[0].result).toBe("reply 1 to: continue");
	});

	it("falls back to session/load without re-rendering the replayed history", async () => {
		const { runner, messages } = makeRunner("noresume", {
			resumeSessionId: "fake-session-1",
		});
		await runner.start("continue");
		expect(received("session/load")).toHaveLength(1);
		expect(JSON.stringify(messages)).not.toContain("old reply (replayed)");
		expect(results(messages)[0].result).toBe("reply 1 to: continue");
	});

	it("reports a missing native login with how to sign in, without calling authenticate", async () => {
		const { runner, messages, errors } = makeRunner("auth");
		await runner.start("hello");
		expect(received("authenticate")).toEqual([]);
		const result = results(messages)[0];
		expect(result.is_error).toBe(true);
		expect(result.errors[0]).toContain("Authentication required");
		expect(result.errors[0]).toContain("agy acp --login");
		expect(errors[0]?.message).toContain("auth_required");
	});

	it("explains how to install agy when the binary is missing", async () => {
		const { runner, messages } = makeRunner("normal", {
			agyPath: join(workdir, "no-such-agy"),
			commandPrefixArgs: [],
		});
		await runner.start("hello");
		expect(results(messages)[0].errors[0]).toMatch(
			/was not found[\s\S]*antigravity\.agyPath/,
		);
	});

	it("refuses an agent that does not speak ACP v1", async () => {
		const { runner, messages } = makeRunner("badproto");
		await runner.start("hello");
		expect(results(messages)[0].errors[0]).toContain("ACP protocol version 2");
	});

	it("surfaces an agent crash with its exit status", async () => {
		const { runner, messages } = makeRunner("crash");
		await runner.start("hello");
		expect(results(messages)[0].errors[0]).toMatch(/agy exited \(code 3\)/);
	});

	it("answers permission and fs requests from Cyrus's tool policy and workspace roots", async () => {
		const { runner, messages } = makeRunner("tools");
		await runner.start("go");
		const decisions = Object.fromEntries(
			agentLog()
				.filter((e) => e.event === "permission")
				.map((e) => [e.toolCallId, e.outcome.optionId ?? e.outcome.outcome]),
		);
		expect(decisions).toEqual({
			"t-git": "allow-once", // Bash(git:*)
			"t-rm": "reject-once", // explicit Bash(rm:*) deny
			"t-subst": "reject-once", // command substitution never pre-approved
			"t-edit-in": "allow-once", // inside the worktree
			"t-edit-out": "reject-once", // outside the worktree
			"t-mode": "reject-once", // agent may not switch its own mode
		});
		const log = agentLog();
		expect(log.find((e) => e.event === "fs_read_inside")!.result).toEqual({
			content: "synthetic hello\n",
		});
		expect(
			log.find((e) => e.event === "fs_read_outside")!.error.message,
		).toContain("Cyrus denied");
		expect(
			log.find((e) => e.event === "fs_write_outside")!.error.message,
		).toContain("Cyrus denied");
		expect(existsSync("/tmp/cyrus-acp-escape.txt")).toBe(false);
		expect(readFileSync(join(workdir, "out/made.txt"), "utf8")).toBe("made");
		expect(JSON.stringify(messages)).toContain(
			"Cyrus denied Bash (denied by Bash(rm:*))",
		);
		// No reply text this turn: the result says why instead of "completed".
		expect(results(messages)[0].result).toMatch(
			/^agy ended the turn without a reply\. Cyrus denied/,
		);
	});

	it("appends Cyrus's system prompt through agy's session meta when agy supports it", async () => {
		process.env.FAKE_ACP_SYSPROMPT = "1";
		try {
			const { runner } = makeRunner("normal", {
				appendSystemPrompt: "You are Cyrus.",
			});
			await runner.start("hello");
			expect(received("session/new")[0]!.params._meta).toEqual({
				antigravity: { systemPrompt: { append: "You are Cyrus." } },
			});
			expect(agentLog().find((e) => e.event === "prompt_received")!.text).toBe(
				"hello",
			);
		} finally {
			delete process.env.FAKE_ACP_SYSPROMPT;
		}
	});

	it("leads the first prompt with the system prompt when agy cannot append it", async () => {
		const { runner } = makeRunner("normal", {
			appendSystemPrompt: "You are Cyrus.",
		});
		const done = runner.startStreaming("first");
		await waitFor(() => agentLog().some((e) => e.event === "chunk_sent"));
		runner.addStreamMessage("second");
		await done;
		expect(received("session/new")[0]!.params._meta).toBeUndefined();
		const texts = agentLog()
			.filter((e) => e.event === "prompt_received")
			.map((e) => e.text);
		expect(texts).toEqual([
			"<system_instructions>\nYou are Cyrus.\n</system_instructions>first",
			"second",
		]);
	});

	it("switches a session that starts in agy's auto mode back to default (asking) mode", async () => {
		process.env.FAKE_ACP_START_MODE = "auto";
		try {
			const { runner, messages } = makeRunner("normal");
			await runner.start("hello");
			expect(received("session/set_mode")[0]!.params).toEqual({
				sessionId: "fake-session-1",
				modeId: "default",
			});
			// The switch happens before any prompt is sent.
			const log = agentLog();
			const setModeAt = log.findIndex(
				(e) => e.event === "recv" && e.method === "session/set_mode",
			);
			const firstPromptAt = log.findIndex(
				(e) => e.event === "recv" && e.method === "session/prompt",
			);
			expect(setModeAt).toBeLessThan(firstPromptAt);
			expect(results(messages)[0].subtype).toBe("success");
		} finally {
			delete process.env.FAKE_ACP_START_MODE;
		}
	});

	it("fails closed when agy's auto mode cannot be switched off", async () => {
		process.env.FAKE_ACP_START_MODE = "auto";
		process.env.FAKE_ACP_SET_MODE_FAILS = "1";
		try {
			const { runner, messages } = makeRunner("normal");
			await runner.start("hello");
			expect(received("session/prompt")).toEqual([]);
			expect(results(messages)[0].errors[0]).toContain(
				'started in "auto" mode',
			);
		} finally {
			delete process.env.FAKE_ACP_START_MODE;
			delete process.env.FAKE_ACP_SET_MODE_FAILS;
		}
	});

	it("puts agy in its auto mode when toolApprovalMode is auto", async () => {
		process.env.FAKE_ACP_START_MODE = "default";
		try {
			const { runner, messages } = makeRunner("normal", {
				toolApprovalMode: "auto",
			});
			await runner.start("hello");
			expect(received("session/set_mode")[0]!.params).toEqual({
				sessionId: "fake-session-1",
				modeId: "auto",
			});
			expect(results(messages)[0].subtype).toBe("success");
		} finally {
			delete process.env.FAKE_ACP_START_MODE;
		}
	});

	it("keeps a session that already runs in auto when toolApprovalMode is auto", async () => {
		process.env.FAKE_ACP_START_MODE = "auto";
		try {
			const { runner } = makeRunner("normal", { toolApprovalMode: "auto" });
			await runner.start("hello");
			expect(received("session/set_mode")).toEqual([]);
		} finally {
			delete process.env.FAKE_ACP_START_MODE;
		}
	});

	it("falls back to asking mode with a note when agy's auto mode can't be set", async () => {
		process.env.FAKE_ACP_START_MODE = "default";
		process.env.FAKE_ACP_SET_MODE_FAILS = "1";
		try {
			const { runner, messages } = makeRunner("normal", {
				toolApprovalMode: "auto",
			});
			await runner.start("hello");
			expect(JSON.stringify(messages)).toContain(
				"agy's auto mode is unavailable",
			);
			expect(results(messages)[0].subtype).toBe("success");
		} finally {
			delete process.env.FAKE_ACP_START_MODE;
			delete process.env.FAKE_ACP_SET_MODE_FAILS;
		}
	});

	it("leaves a session already in default mode untouched", async () => {
		process.env.FAKE_ACP_START_MODE = "default";
		try {
			const { runner } = makeRunner("normal");
			await runner.start("hello");
			expect(received("session/set_mode")).toEqual([]);
		} finally {
			delete process.env.FAKE_ACP_START_MODE;
		}
	});

	it("selects the configured model through agy's ACP model option", async () => {
		const { runner } = makeRunner("normal", { model: "gemini-3-flash" });
		await runner.start("hello");
		expect(received("session/set_config_option")[0]!.params).toEqual({
			sessionId: "fake-session-1",
			configId: "model",
			value: "gemini-3-flash",
		});
	});

	it("passes Cyrus MCP servers in ACP format and enables per-session processes for HTTP MCP", async () => {
		const { runner } = makeRunner("normal", {
			mcpConfig: {
				linear: {
					type: "http",
					url: "https://mcp.linear.app/mcp",
					headers: { Authorization: "Bearer t" },
				},
				local: { command: "/usr/bin/true", args: ["x"], env: { A: "1" } },
			} as never,
		});
		await runner.start("hello");
		expect(received("session/new")[0]!.params.mcpServers).toEqual([
			{
				type: "http",
				name: "linear",
				url: "https://mcp.linear.app/mcp",
				headers: [{ name: "Authorization", value: "Bearer t" }],
			},
			{
				name: "local",
				command: "/usr/bin/true",
				args: ["x"],
				env: [{ name: "A", value: "1" }],
			},
		]);
	});
});

describe("agy >= 1.5 native prompt steering", () => {
	afterEach(() => {
		delete process.env.FAKE_ACP_VERSION;
		delete process.env.FAKE_ACP_CHUNK_DELAY_MS;
	});

	const prompts = () => agentLog().filter((e) => e.event === "prompt_received");

	async function steerScenario(mode: string, delayMs = 60) {
		process.env.FAKE_ACP_VERSION = "1.5.0";
		process.env.FAKE_ACP_CHUNK_DELAY_MS = String(delayMs);
		const { runner, messages } = makeRunner(mode);
		const done = runner.startStreaming("first");
		await waitFor(() =>
			agentLog().some((e) => e.event === "chunk_sent" && e.seq === 1),
		);
		runner.addStreamMessage("second");
		await done;
		return { runner, messages };
	}

	it("sends a follow-up as a second session/prompt into the running turn (true steering, no cancel)", async () => {
		const { runner, messages } = await steerScenario("steer");
		expect(runner.getDeliveryMode()).toBe("steer");
		// agy received prompt 2 while prompt 1's turn was still running.
		expect(prompts().map((p) => [p.seq, p.activeTurnAtReceipt])).toEqual([
			[1, null],
			[2, 1],
		]);
		expect(received("session/cancel")).toEqual([]);
		expect(received("session/new")).toHaveLength(1);
		// One logical turn, one result, carrying the steered reply.
		expect(results(messages).map((r) => r.result)).toEqual([
			"reply 1 to: first | steered by #2: second",
		]);
		expect(
			runner
				.getTurnLog()
				.map((t) => [
					t.seq,
					t.deliveredAs,
					t.status,
					t.steeredOverSeq ?? null,
					Boolean(t.superseded),
				]),
		).toEqual([
			[1, "prompt", "accepted", null, true],
			[2, "steer", "accepted", 1, false],
		]);
		expect(runner.getUndeliveredInputs()).toEqual([]);
	});

	it("ignores the superseded prompt's late answer (settles after the steer) — no second finalize", async () => {
		const { messages } = await steerScenario("steer");
		const log = agentLog();
		const late = log.find((e) => e.event === "prompt_answered" && e.seq === 1);
		const owner = log.find((e) => e.event === "prompt_answered" && e.seq === 2);
		expect(late?.late).toBe(true);
		expect(late!.t).toBeGreaterThanOrEqual(owner!.t);
		expect(results(messages)).toHaveLength(1);
	});

	it("does not end the steered turn when the superseded prompt answers early", async () => {
		const { messages } = await steerScenario("steer-early");
		const log = agentLog();
		const early = log.find(
			(e) => e.event === "prompt_answered" && e.seq === 1,
		)!;
		const steeredChunk = log.find(
			(e) => e.event === "chunk_sent" && e.seq === 2,
		)!;
		expect(early.t).toBeLessThanOrEqual(steeredChunk.t);
		expect(results(messages).map((r) => r.result)).toEqual([
			"reply 1 to: first | steered by #2: second",
		]);
	});

	it("retries a steer agy refused while a permission/question answer was pending, delivering it once", async () => {
		const { runner, messages } = await steerScenario("steer-refuse", 150);
		const log = agentLog();
		expect(
			log.filter((e) => e.event === "steer_refused").map((e) => e.seq),
		).toEqual([2]);
		const second = runner.getTurnLog().find((t) => t.seq === 2)!;
		expect(second).toMatchObject({ refusals: 1, status: "accepted" });
		// Accepted exactly once (as a steer, or as the next prompt if turn 1 had ended).
		const acceptedTwice =
			log.filter((e) => e.event === "steer_accepted" && e.seq === 2).length +
			log.filter(
				(e) =>
					e.event === "prompt_received" &&
					e.seq === 2 &&
					e.activeTurnAtReceipt === null,
			).length;
		expect(acceptedTwice).toBe(1);
		expect(JSON.stringify(results(messages))).toContain("second");
	});

	it("never re-sends a steer after an ambiguous error", async () => {
		const { runner, messages } = await steerScenario("steer-ambiguous");
		expect(prompts().filter((p) => p.seq === 2)).toHaveLength(1);
		expect(runner.getTurnLog().find((t) => t.seq === 2)).toMatchObject({
			status: "failed",
		});
		expect(JSON.stringify(messages)).toContain(
			"input #2 failed and was not re-sent",
		);
		expect(results(messages).map((r) => r.result)).toEqual([
			"reply 1 to: first",
		]);
	});

	it.each([
		["an older agy (1.4.9)", "1.4.9", {}],
		["an agy that reports no version", "", {}],
		["promptSteering: false", "1.5.0", { promptSteering: false }],
	] as const)("falls back to ordered queued turns for %s", async (_label, version, overrides) => {
		process.env.FAKE_ACP_VERSION = version;
		process.env.FAKE_ACP_CHUNK_DELAY_MS = "60";
		const { runner, messages } = makeRunner("steer", overrides);
		const done = runner.startStreaming("first");
		await waitFor(() =>
			agentLog().some((e) => e.event === "chunk_sent" && e.seq === 1),
		);
		runner.addStreamMessage("second");
		await done;
		expect(runner.getDeliveryMode()).toBe("queue");
		expect(prompts().map((p) => [p.seq, p.activeTurnAtReceipt])).toEqual([
			[1, null],
			[2, null],
		]);
		expect(results(messages).map((r) => r.result)).toEqual([
			"reply 1 to: first",
			"reply 2 to: second",
		]);
	});
});

describe("resolveAgyPath", () => {
	it("uses config, then CYRUS_AGY_PATH, then agy on PATH, and expands ~/", () => {
		const home = process.env.HOME as string;
		expect(resolveAgyPath("~/.local/bin/agy", {})).toBe(
			join(home, ".local/bin/agy"),
		);
		expect(resolveAgyPath(undefined, { CYRUS_AGY_PATH: "/opt/agy" })).toBe(
			"/opt/agy",
		);
		expect(resolveAgyPath(undefined, {})).toBe("agy");
	});
});
