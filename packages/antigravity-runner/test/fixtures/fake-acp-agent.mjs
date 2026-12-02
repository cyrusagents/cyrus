#!/usr/bin/env node
/**
 * Protocol-level fake of `agy acp` (ACP v1, NDJSON JSON-RPC over stdio).
 *
 * Every inbound message and every agent decision is appended to
 * FAKE_ACP_LOG as JSON lines. For each `session/prompt` the fake records
 * `activeTurnAtReceipt`: the input seq of a turn still running when the
 * prompt arrived (non-null would mean the client tried in-turn steering).
 *
 * FAKE_ACP_MODE:
 *   normal     each prompt: tool call (+permission) and a reply streamed in chunks
 *   slow       each prompt streams chunks until session/cancel
 *   auth       session/new fails with auth_required (-32000)
 *   noresume   no resume support; session/load replays history
 *   badproto   answers initialize with protocolVersion 2
 *   crash      exits with status 3 after initialize
 *   tools      asks permission for an execute, an out-of-root edit, and fs calls
 *   steer*     like normal, but a prompt sent during a running turn steers it
 *              (agy >= 1.5 behavior; set FAKE_ACP_VERSION=1.5.0):
 *     steer            the steering prompt is answered first, then the
 *                      superseded prompt answers late
 *     steer-early      the superseded prompt answers as soon as it is steered
 *     steer-refuse     the first steer is refused like agy does while a
 *                      permission/question answer is pending (#44729)
 *     steer-ambiguous  the steer fails with a non-refusal error
 */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const MODE = process.env.FAKE_ACP_MODE || "normal";
const LOG = process.env.FAKE_ACP_LOG;
const CHUNK_DELAY_MS = Number(process.env.FAKE_ACP_CHUNK_DELAY_MS || 40);

const log = (entry) => {
	if (LOG)
		appendFileSync(LOG, `${JSON.stringify({ t: Date.now(), ...entry })}\n`);
};
const send = (msg) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let nextId = 1000;
const pendingClientCalls = new Map();
const callClient = (method, params) =>
	new Promise((resolve) => {
		const id = nextId++;
		pendingClientCalls.set(id, resolve);
		send({ id, method, params });
	});

const SESSION_ID = "fake-session-1";
let activeTurn = null; // { seq, cancelled }
let turnCounter = 0;
let refusedOnce = false;

const update = (sessionUpdate, fields) =>
	send({
		method: "session/update",
		params: { sessionId: SESSION_ID, update: { sessionUpdate, ...fields } },
	});

async function runPrompt(id, params) {
	const seq = params?._meta?.cyrus?.inputSeq ?? null;
	const text = params.prompt?.map((b) => b.text).join("") ?? "";
	log({
		event: "prompt_received",
		seq,
		text,
		sessionId: params.sessionId,
		activeTurnAtReceipt: activeTurn?.seq ?? null,
	});
	if (activeTurn) {
		if (!MODE.startsWith("steer")) {
			// ACP v1 does not define this; the fake rejects it so a test fails loudly.
			send({ id, error: { code: -32600, message: "turn already active" } });
			return;
		}
		if (MODE === "steer-refuse" && !refusedOnce) {
			refusedOnce = true;
			log({ event: "steer_refused", seq });
			send({
				id,
				error: {
					code: -32600,
					message: `Can't add this prompt to session ${SESSION_ID}: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again`,
				},
			});
			return;
		}
		if (MODE === "steer-ambiguous") {
			log({ event: "steer_failed", seq });
			send({ id, error: { code: -32603, message: "Internal error" } });
			return;
		}
		log({ event: "steer_accepted", seq, steeredOverSeq: activeTurn.seq });
		activeTurn.steers.push({ id, seq, text });
		if (MODE === "steer-early") {
			// The superseded prompt answers right away; the turn goes on.
			log({
				event: "prompt_answered",
				seq: activeTurn.seq,
				stopReason: "end_turn",
			});
			send({ id: activeTurn.id, result: { stopReason: "end_turn" } });
			activeTurn.answered = true;
		}
		return;
	}
	const turn = { id, seq, cancelled: false, steers: [], answered: false };
	activeTurn = turn;
	turnCounter += 1;
	const n = turnCounter;

	if (MODE === "slow") {
		while (!turn.cancelled) {
			update("agent_message_chunk", { content: { type: "text", text: "." } });
			await sleep(CHUNK_DELAY_MS);
		}
		activeTurn = null;
		log({ event: "turn_completed", seq, stopReason: "cancelled" });
		send({ id, result: { stopReason: "cancelled" } });
		return;
	}

	if (MODE === "tools") {
		const ask = async (toolCall) => {
			update("tool_call", { ...toolCall, status: "pending" });
			const res = await callClient("session/request_permission", {
				sessionId: SESSION_ID,
				toolCall,
				options: [
					{ optionId: "allow-once", name: "Allow", kind: "allow_once" },
					{
						optionId: "allow-always",
						name: "Always allow",
						kind: "allow_always",
					},
					{ optionId: "reject-once", name: "Deny", kind: "reject_once" },
				],
			});
			log({
				event: "permission",
				toolCallId: toolCall.toolCallId,
				outcome: res.result?.outcome ?? res.error,
			});
			update("tool_call_update", {
				toolCallId: toolCall.toolCallId,
				status:
					res.result?.outcome?.optionId === "allow-once"
						? "completed"
						: "failed",
			});
		};
		const cwd = process.cwd();
		await ask({
			toolCallId: "t-git",
			title: "git status",
			kind: "execute",
			rawInput: { command: "git status" },
		});
		await ask({
			toolCallId: "t-rm",
			title: "rm",
			kind: "execute",
			rawInput: { command: "rm -rf build" },
		});
		await ask({
			toolCallId: "t-subst",
			title: "git",
			kind: "execute",
			rawInput: { command: "git log $(whoami)" },
		});
		await ask({
			toolCallId: "t-edit-in",
			title: "edit",
			kind: "edit",
			locations: [{ path: `${cwd}/src/a.ts` }],
		});
		await ask({
			toolCallId: "t-edit-out",
			title: "edit",
			kind: "edit",
			locations: [{ path: "/etc/hosts" }],
		});
		await ask({ toolCallId: "t-mode", title: "switch", kind: "switch_mode" });
		const readIn = await callClient("fs/read_text_file", {
			sessionId: SESSION_ID,
			path: `${cwd}/note.txt`,
		});
		log({
			event: "fs_read_inside",
			result: readIn.result ?? null,
			error: readIn.error ?? null,
		});
		const readOut = await callClient("fs/read_text_file", {
			sessionId: SESSION_ID,
			path: "/etc/hosts",
		});
		log({
			event: "fs_read_outside",
			result: readOut.result ?? null,
			error: readOut.error ?? null,
		});
		const writeOut = await callClient("fs/write_text_file", {
			sessionId: SESSION_ID,
			path: "/tmp/cyrus-acp-escape.txt",
			content: "x",
		});
		log({
			event: "fs_write_outside",
			result: writeOut.result ?? null,
			error: writeOut.error ?? null,
		});
		const writeIn = await callClient("fs/write_text_file", {
			sessionId: SESSION_ID,
			path: `${cwd}/out/made.txt`,
			content: "made",
		});
		log({
			event: "fs_write_inside",
			result: writeIn.result ?? null,
			error: writeIn.error ?? null,
		});
		activeTurn = null;
		log({ event: "turn_completed", seq, stopReason: "end_turn" });
		send({ id, result: { stopReason: "end_turn" } });
		return;
	}

	// normal: a read tool call with a permission round-trip, then a chunked reply.
	const toolCallId = `read-${n}`;
	update("tool_call", {
		toolCallId,
		title: "Read note.txt",
		kind: "read",
		status: "pending",
		locations: [{ path: `${process.cwd()}/note.txt` }],
	});
	const perm = await callClient("session/request_permission", {
		sessionId: SESSION_ID,
		toolCall: {
			toolCallId,
			title: "Read note.txt",
			kind: "read",
			locations: [{ path: `${process.cwd()}/note.txt` }],
		},
		options: [
			{ optionId: "allow-once", name: "Allow", kind: "allow_once" },
			{ optionId: "reject-once", name: "Deny", kind: "reject_once" },
		],
	});
	log({
		event: "permission",
		toolCallId,
		outcome: perm.result?.outcome ?? null,
	});
	update("tool_call_update", {
		toolCallId,
		status: "completed",
		content: [
			{ type: "content", content: { type: "text", text: "synthetic hello" } },
		],
	});
	for (const piece of [`reply ${n}`, ` to: `, text]) {
		if (turn.cancelled) break;
		log({ event: "chunk_sent", seq, piece });
		update("agent_message_chunk", { content: { type: "text", text: piece } });
		await sleep(CHUNK_DELAY_MS);
	}
	// Steers fold into this running turn: the reply continues with them.
	for (const steer of turn.steers) {
		const piece = ` | steered by #${steer.seq}: ${steer.text}`;
		log({ event: "chunk_sent", seq: steer.seq, piece });
		update("agent_message_chunk", { content: { type: "text", text: piece } });
		await sleep(CHUNK_DELAY_MS);
	}
	activeTurn = null;
	const stopReason = turn.cancelled ? "cancelled" : "end_turn";
	const last = turn.steers.at(-1);
	if (last) {
		// The latest prompt answers first; the superseded one answers late.
		log({ event: "turn_completed", seq: last.seq, stopReason });
		for (const steer of [...turn.steers].reverse()) {
			log({ event: "prompt_answered", seq: steer.seq, stopReason });
			send({ id: steer.id, result: { stopReason } });
		}
		if (!turn.answered) {
			await sleep(CHUNK_DELAY_MS);
			log({ event: "prompt_answered", seq, stopReason, late: true });
			send({ id, result: { stopReason } });
		}
		return;
	}
	log({ event: "turn_completed", seq, stopReason });
	send({ id, result: { stopReason } });
}

createInterface({ input: process.stdin }).on("line", async (line) => {
	if (!line.trim()) return;
	const msg = JSON.parse(line);
	if (msg.method)
		log({
			event: "recv",
			method: msg.method,
			id: msg.id ?? null,
			params: msg.params ?? null,
		});
	if (msg.id !== undefined && !msg.method) {
		pendingClientCalls.get(msg.id)?.(msg);
		pendingClientCalls.delete(msg.id);
		return;
	}
	switch (msg.method) {
		case "initialize":
			send({
				id: msg.id,
				result: {
					protocolVersion: MODE === "badproto" ? 2 : 1,
					agentCapabilities: {
						loadSession: true,
						mcpCapabilities: { http: true },
						sessionCapabilities:
							MODE === "noresume"
								? { close: true }
								: { resume: true, close: true },
					},
					...(process.env.FAKE_ACP_SYSPROMPT === "1" && {
						agentCapabilities: {
							loadSession: true,
							mcpCapabilities: { http: true },
							sessionCapabilities: { resume: true, close: true },
							_meta: { antigravity: { systemPrompt: { append: true } } },
						},
					}),
					agentInfo: {
						name: "fake-agy",
						version: process.env.FAKE_ACP_VERSION || "0.0.0",
					},
					authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
				},
			});
			if (MODE === "crash") setTimeout(() => process.exit(3), 20);
			break;
		case "session/new":
			if (MODE === "auth") {
				send({
					id: msg.id,
					error: { code: -32000, message: "Authentication required" },
				});
				break;
			}
			send({
				id: msg.id,
				result: {
					sessionId: SESSION_ID,
					...(process.env.FAKE_ACP_START_MODE && {
						modes: {
							currentModeId: process.env.FAKE_ACP_START_MODE,
							availableModes: [
								{ id: "default", name: "Default" },
								{ id: "auto", name: "Auto" },
							],
						},
					}),
					configOptions: [
						{
							id: "model",
							name: "Model",
							category: "model",
							type: "select",
							currentValue: "gemini-default",
							options: [
								{ value: "gemini-default" },
								{ value: "gemini-3-flash" },
							],
						},
					],
				},
			});
			break;
		case "session/resume":
			send({ id: msg.id, result: {} });
			break;
		case "session/load":
			update("user_message_chunk", {
				content: { type: "text", text: "old prompt" },
			});
			update("agent_message_chunk", {
				content: { type: "text", text: "old reply (replayed)" },
			});
			send({ id: msg.id, result: {} });
			break;
		case "session/set_mode":
			if (process.env.FAKE_ACP_SET_MODE_FAILS === "1") {
				send({ id: msg.id, error: { code: -32603, message: "mode locked" } });
			} else {
				send({ id: msg.id, result: {} });
			}
			break;
		case "session/set_config_option":
			send({ id: msg.id, result: { configOptions: [] } });
			break;
		case "session/prompt":
			runPrompt(msg.id, msg.params);
			break;
		case "session/cancel":
			if (activeTurn) activeTurn.cancelled = true;
			break;
		case "session/close":
			send({ id: msg.id, result: {} });
			break;
		default:
			if (msg.id !== undefined)
				send({
					id: msg.id,
					error: { code: -32601, message: "Method not found" },
				});
	}
});
