/**
 * Opt-in checks against the real, unmodified Antigravity CLI (`agy acp`).
 *
 *   AGY_LIVE=1 AGY_PATH=/absolute/path/to/agy \
 *   AGY_EVIDENCE=/tmp/agy-acp-evidence.json \
 *   pnpm --filter cyrus-antigravity-runner exec vitest run test/agy-acp.live.test.ts
 *
 * Tiers (kept separate in the evidence file):
 * 1. handshake — `initialize` + `session/new`; needs no login. Records the
 *    agent's protocol version, capabilities, auth methods, and whether
 *    `session/new` succeeds or reports `auth_required`.
 * 2. authenticated — only when `session/new` succeeds with the OS user's
 *    native agy login: ordered follow-up through the Cyrus runner, a raw
 *    steering probe (concurrent `session/prompt`), resume and cancellation.
 *
 * Uses a disposable temp directory with synthetic content only.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AntigravityRunner } from "../src/AntigravityRunner.js";
import { JsonRpcConnection } from "../src/acp/JsonRpcConnection.js";

const live = process.env.AGY_LIVE === "1";
const AGY = process.env.AGY_PATH || "agy";
const EVIDENCE = process.env.AGY_EVIDENCE;
const TIMEOUT = 300_000;
const evidence: Record<string, unknown> = { agyPath: AGY };
const save = () =>
	EVIDENCE && writeFileSync(EVIDENCE, JSON.stringify(evidence, null, 2));

function sandbox(): string {
	const dir = mkdtempSync(join(tmpdir(), "cyrus-agy-live-"));
	writeFileSync(join(dir, "note.txt"), "synthetic note: the sky is teal\n");
	return dir;
}

/** Raw ACP connection to a fresh `agy acp` process (no Cyrus runner). */
function rawAgent(cwd: string) {
	const child = spawn(AGY, ["acp"], { cwd, stdio: ["pipe", "pipe", "pipe"] });
	const updates: Array<{ t: number; update: any }> = [];
	const conn = new JsonRpcConnection({
		input: child.stdout,
		output: child.stdin,
		onRequest: async (method, params: any) => {
			if (method === "session/request_permission") {
				const reject = params.options.find(
					(o: any) => o.kind === "reject_once",
				);
				return { outcome: { outcome: "selected", optionId: reject?.optionId } };
			}
			throw new Error(`unexpected ${method}`);
		},
		onNotification: (method, params: any) => {
			if (method === "session/update")
				updates.push({ t: Date.now(), update: params.update });
		},
	});
	return { child, conn, updates };
}

const initParams = {
	protocolVersion: 1,
	clientCapabilities: {
		fs: { readTextFile: false, writeTextFile: false },
		terminal: false,
	},
	clientInfo: { name: "cyrus", title: "Cyrus", version: "live-check" },
};

let authenticated = false;

(live ? describe : describe.skip)("agy acp (real CLI)", () => {
	it(
		"tier 1: handshake and session/new",
		async () => {
			const cwd = sandbox();
			const { child, conn } = rawAgent(cwd);
			const init: any = await conn.request("initialize", initParams);
			evidence.handshake = {
				protocolVersion: init.protocolVersion,
				agentInfo: init.agentInfo,
				agentCapabilities: init.agentCapabilities,
				authMethods: init.authMethods?.map((m: any) => ({
					id: m.id,
					name: m.name,
					type: m.type,
				})),
			};
			expect(init.protocolVersion).toBe(1);
			try {
				const session: any = await conn.request("session/new", {
					cwd,
					mcpServers: [],
				});
				authenticated = typeof session.sessionId === "string";
				evidence.sessionNew = {
					ok: authenticated,
					configOptions: session.configOptions?.map((o: any) => ({
						id: o.id,
						category: o.category,
						currentValue: o.currentValue,
					})),
					modes: session.modes,
				};
			} catch (error: any) {
				evidence.sessionNew = {
					ok: false,
					code: error.code,
					message: error.message,
				};
			}
			child.kill();
			save();
		},
		TIMEOUT,
	);

	it(
		"tier 2: ordered follow-up through the Cyrus runner on one session",
		async (ctx) => {
			if (!authenticated) ctx.skip();
			const cwd = sandbox();
			const trace: Array<{
				t: number;
				dir: string;
				method?: string;
				seq?: number;
				stop?: string;
			}> = [];
			const runner = new AntigravityRunner({
				agyPath: AGY,
				workingDirectory: cwd,
				cyrusHome: cwd,
				allowedTools: ["Read"],
				onProtocolTrace: (dir, m: any) => {
					trace.push({
						t: Date.now(),
						dir,
						method: m?.method,
						seq: m?.params?._meta?.cyrus?.inputSeq,
						stop: m?.result?.stopReason,
					});
				},
			});
			const done = runner.startStreaming(
				"Count slowly from 1 to 40, one number per line.",
			);
			await waitFor(() =>
				trace.some((e) => e.dir === "in" && e.method === "session/update"),
			);
			runner.addStreamMessage("Now reply with exactly the word BETA.");
			const info = await done;
			const prompts = trace.filter(
				(e) => e.dir === "out" && e.method === "session/prompt",
			);
			const stops = trace.filter((e) => e.dir === "in" && e.stop);
			evidence.orderedFollowUp = {
				deliveryMode: runner.getDeliveryMode(),
				sessionId: info.sessionId,
				turnLog: runner.getTurnLog(),
				promptSentAt: prompts.map((p) => ({ seq: p.seq, t: p.t })),
				stopReasonAt: stops.map((s) => ({ stop: s.stop, t: s.t })),
				results: runner
					.getMessages()
					.filter((m: any) => m.type === "result")
					.map((m: any) =>
						String(m.result ?? m.errors?.join(" ") ?? "").slice(0, 200),
					),
			};
			save();
			expect(prompts.map((p) => p.seq)).toEqual([1, 2]);
			expect(runner.getTurnLog()[1]!.arrivedDuringTurn).toBe(true);
			if (runner.getDeliveryMode() === "steer") {
				// agy >= 1.5: the follow-up went in before turn 1's stop reason.
				expect(prompts[1]!.t).toBeLessThanOrEqual(stops[0]!.t);
				expect(runner.getTurnLog()[1]!.deliveredAs).toBe("steer");
			} else {
				// Queued fallback: only after turn 1's stop reason.
				expect(prompts[1]!.t).toBeGreaterThanOrEqual(stops[0]!.t);
			}
		},
		TIMEOUT,
	);

	it(
		"tier 2: steering probe — what agy does with a concurrent session/prompt",
		async (ctx) => {
			if (!authenticated) ctx.skip();
			const cwd = sandbox();
			const { child, conn, updates } = rawAgent(cwd);
			await conn.request("initialize", initParams);
			const { sessionId }: any = await conn.request("session/new", {
				cwd,
				mcpServers: [],
			});
			const marks: Record<string, number> = {};
			const first = conn
				.request("session/prompt", {
					sessionId,
					prompt: [
						{
							type: "text",
							text: "Count slowly from 1 to 60, one number per line.",
						},
					],
				})
				.then(stamp(marks, "firstDone"), stampError(marks, "firstDone"));
			await waitFor(() =>
				updates.some((u) => u.update.sessionUpdate === "agent_message_chunk"),
			);
			marks.secondSent = Date.now();
			const second = conn
				.request("session/prompt", {
					sessionId,
					prompt: [
						{
							type: "text",
							text: "Stop counting and reply with exactly STEERED.",
						},
					],
				})
				.then(stamp(marks, "secondDone"), stampError(marks, "secondDone"));
			const [r1, r2] = await Promise.all([first, second]);
			const textAfterSecond = updates
				.filter(
					(u) =>
						u.t >= marks.secondSent! &&
						u.update.sessionUpdate === "agent_message_chunk",
				)
				.map((u) => u.update.content?.text ?? "")
				.join("");
			evidence.steeringProbe = {
				firstResponse: r1,
				secondResponse: r2,
				firstDoneBeforeSecondSent: marks.firstDone! < marks.secondSent!,
				secondResolvedBeforeFirst: marks.secondDone! < marks.firstDone!,
				outputAfterSecondContainsSteered: /STEERED/.test(textAfterSecond),
				outputAfterSecond: textAfterSecond.slice(0, 600),
			};
			child.kill();
			save();
		},
		TIMEOUT,
	);

	it(
		"tier 2: resume in a new process and cancel a running turn",
		async (ctx) => {
			if (!authenticated) ctx.skip();
			const cwd = sandbox();
			const first = new AntigravityRunner({
				agyPath: AGY,
				workingDirectory: cwd,
				cyrusHome: cwd,
				allowedTools: [],
			});
			const info = await first.start(
				"Remember the codeword ZEBRA-42. Reply only OK.",
			);
			const second = new AntigravityRunner({
				agyPath: AGY,
				workingDirectory: cwd,
				cyrusHome: cwd,
				allowedTools: [],
				resumeSessionId: info.sessionId as string,
			});
			const resumed = await second.start(
				"What codeword did I give you? Reply with just it.",
			);
			const resumedResult: any = second
				.getMessages()
				.filter((m) => m.type === "result")
				.at(-1);

			const third = new AntigravityRunner({
				agyPath: AGY,
				workingDirectory: cwd,
				cyrusHome: cwd,
				allowedTools: [],
			});
			const running = third.start(
				"Count slowly from 1 to 500, one number per line.",
			);
			await waitFor(
				() => third.getMessages().length > 0 || third.getTurnLog().length > 0,
			);
			await new Promise((r) => setTimeout(r, 3000));
			const cancelAt = Date.now();
			await third.interrupt();
			await running;
			evidence.resumeAndCancel = {
				sessionId: info.sessionId,
				resumedSessionId: resumed.sessionId,
				resumedAnswer: resumedResult?.result ?? resumedResult?.errors,
				cancelStopReason: third.getTurnLog()[0]?.stopReason,
				cancelLatencyMs:
					(third.getTurnLog()[0]?.completedAt ?? Date.now()) - cancelAt,
			};
			save();
			expect(resumed.sessionId).toBe(info.sessionId);
			expect(third.getTurnLog()[0]?.stopReason).toBe("cancelled");
		},
		TIMEOUT,
	);
});

async function waitFor(predicate: () => boolean, timeoutMs = 120_000) {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 20));
	}
}

/** Record when a probe request settled, passing its value through. */
function stamp(marks: Record<string, number>, key: string) {
	return (value: unknown) => {
		marks[key] = Date.now();
		return value;
	};
}

function stampError(marks: Record<string, number>, key: string) {
	return (error: Error) => {
		marks[key] = Date.now();
		return { error: error.message };
	};
}
