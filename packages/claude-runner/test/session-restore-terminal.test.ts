import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));
vi.mock("../src/user-plugin-skills.js");
vi.mock("fs", () => ({
	mkdirSync: vi.fn(),
	existsSync: vi.fn(() => false),
	readFileSync: vi.fn(() => ""),
	createWriteStream: vi.fn(() => ({
		write: vi.fn(),
		end: vi.fn(),
		on: vi.fn(),
	})),
}));
vi.mock("os", () => ({ homedir: vi.fn(() => "/mock/home") }));

import { query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeRunner } from "../src/ClaudeRunner";
import { HttpSessionStore } from "../src/HttpSessionStore";
import { SessionStoreError } from "../src/session-store-errors";
import { FakePagedSessionServer } from "./fakePagedSessionServer";

const SESSION = "11111111-1111-4111-8111-111111111111";

/**
 * Simulates the SDK's resume hydration: load main transcript, list subkeys,
 * load each subkey, then (only if all succeeded) "spawn" and emit a result.
 */
function sdkResumeSimulation(record: {
	spawned: boolean;
	loaded?: unknown[] | null;
}) {
	return ({ options }: { options: Record<string, any> }) =>
		(async function* () {
			const store = options.sessionStore;
			const key = { projectKey: "proj", sessionId: options.resume };
			record.loaded = await store.load(key);
			for (const subpath of await store.listSubkeys(key)) {
				await store.load({ ...key, subpath });
			}
			record.spawned = true;
			yield {
				type: "result",
				subtype: "success",
				session_id: options.resume,
				result: "ok",
				total_cost_usd: 0,
				usage: {},
			};
		})();
}

function events(runner: ClaudeRunner) {
	const logger = (
		runner as unknown as { logger: { event: (...a: unknown[]) => void } }
	).logger;
	return vi.spyOn(logger, "event");
}

describe("ClaudeRunner session restore outcomes (CYPACK-1676)", () => {
	let server: FakePagedSessionServer;
	let record: { spawned: boolean; loaded?: unknown[] | null };

	beforeEach(() => {
		vi.clearAllMocks();
		server = new FakePagedSessionServer();
		server.seed("proj", SESSION, [{ type: "user", n: 1 }]);
		server.seed("proj", SESSION, [{ type: "user", n: 2 }], "subagents/agent-a");
		record = { spawned: false };
		vi.mocked(query).mockImplementation(sdkResumeSimulation(record) as never);
	});

	function runnerWith(
		fetchImpl: typeof fetch,
		opts: { timeoutMs?: number } = {},
	) {
		const sessionStore = new HttpSessionStore({
			baseUrl: "http://fake.invalid",
			apiKey: "k",
			teamId: "t",
			fetch: fetchImpl,
			timeoutMs: opts.timeoutMs ?? 100,
			maxRestoreAttempts: 1,
		});
		return new ClaudeRunner({
			workingDirectory: "/tmp/test",
			cyrusHome: "/tmp/test-cyrus-home",
			resumeSessionId: SESSION,
			sessionStore,
		});
	}

	/** Never resolves until aborted, like a stalled body after HTTP 200. */
	const stalled = (async (_url: unknown, init?: RequestInit) =>
		new Promise((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () =>
				reject(
					Object.assign(new Error("This operation was aborted"), {
						name: "AbortError",
					}),
				),
			);
		})) as unknown as typeof fetch;

	it("passes a run-scoped store and an SDK deadline above the restore budget", async () => {
		const runner = runnerWith(server.handle as unknown as typeof fetch);
		await runner.start("hi");
		const options = vi.mocked(query).mock.calls[0]![0].options!;
		expect(options.sessionStore).not.toBeInstanceOf(HttpSessionStore);
		expect(options.loadTimeoutMs).toBe(120_000 + 15_000);
	});

	it("a successful resume with subkeys loads full history and emits no error", async () => {
		const runner = runnerWith(server.handle as unknown as typeof fetch);
		const onError = vi.fn();
		const onComplete = vi.fn();
		runner.on("error", onError);
		runner.on("complete", onComplete);
		const spy = events(runner);
		await runner.start("hi");
		expect(record.loaded).toEqual([{ type: "user", n: 1 }]);
		expect(record.spawned).toBe(true);
		expect(onError).not.toHaveBeenCalled();
		expect(onComplete).toHaveBeenCalledTimes(1);
		expect(spy).toHaveBeenCalledWith(
			"session_restore_completed",
			expect.objectContaining({ protocol: "paged", entryCount: 1 }),
		);
	});

	it("a restore deadline emits one typed error and is never labelled user_abort", async () => {
		const runner = runnerWith(stalled);
		const onError = vi.fn();
		const onComplete = vi.fn();
		runner.on("error", onError);
		runner.on("complete", onComplete);
		const spy = events(runner);
		await runner.start("hi");
		expect(record.spawned).toBe(false);
		expect(onComplete).not.toHaveBeenCalled();
		expect(onError).toHaveBeenCalledTimes(1);
		const err = onError.mock.calls[0]![0] as SessionStoreError;
		expect(err).toBeInstanceOf(SessionStoreError);
		expect(err).toMatchObject({
			code: "timeout",
			operation: "restore-manifest",
			stage: "headers",
		});
		expect(spy).not.toHaveBeenCalledWith("session_stopped", expect.anything());
		expect(spy).toHaveBeenCalledWith(
			"session_restore_failed",
			expect.objectContaining({ code: "timeout" }),
		);
		expect(runner.isRunning()).toBe(false);
	});

	it("a genuine stop during a pending restore ends as stopped, cancels the request, and emits no error", async () => {
		let aborted = false;
		const fetchImpl = (async (url: unknown, init?: RequestInit) => {
			init?.signal?.addEventListener("abort", () => {
				aborted = true;
			});
			return stalled(url as string, init);
		}) as unknown as typeof fetch;
		const runner = runnerWith(fetchImpl, { timeoutMs: 5_000 });
		const onError = vi.fn();
		runner.on("error", onError);
		const spy = events(runner);
		const started = runner.start("hi");
		await new Promise((r) => setTimeout(r, 20));
		runner.stop("user_stop");
		await started;
		expect(aborted).toBe(true);
		expect(onError).not.toHaveBeenCalled();
		expect(spy).toHaveBeenCalledWith(
			"session_stopped",
			expect.objectContaining({ reason: "user_stop" }),
		);
	});

	it("shutdown and replacement stops are recorded with their own reason", async () => {
		for (const reason of ["shutdown", "replacement"] as const) {
			const runner = runnerWith(stalled, { timeoutMs: 5_000 });
			const spy = events(runner);
			const started = runner.start("hi");
			await new Promise((r) => setTimeout(r, 10));
			runner.stop(reason);
			await started;
			expect(spy).toHaveBeenCalledWith(
				"session_stopped",
				expect.objectContaining({ reason }),
			);
			expect(spy).not.toHaveBeenCalledWith(
				"session_stopped",
				expect.objectContaining({ reason: "user_stop" }),
			);
		}
	});

	it("race: restore timeout first, then stop -> exactly one terminal error", async () => {
		// The SDK awaits cleanup after a failed hydration; a stop can land there.
		vi.mocked(query).mockImplementation((({
			options,
		}: {
			options: Record<string, any>;
		}) =>
			(async function* () {
				try {
					await options.sessionStore.load({
						projectKey: "proj",
						sessionId: SESSION,
					});
				} catch (err) {
					await new Promise((r) => setTimeout(r, 20));
					throw err;
				}
				yield { type: "result" };
			})()) as never);
		const runner = runnerWith(stalled, { timeoutMs: 30 });
		const onError = vi.fn();
		runner.on("error", onError);
		const spy = events(runner);
		const started = runner.start("hi");
		await new Promise((r) => setTimeout(r, 40));
		runner.stop("user_stop");
		await started;
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError.mock.calls[0]![0]).toMatchObject({ code: "timeout" });
		expect(spy).not.toHaveBeenCalledWith("session_stopped", expect.anything());
	});

	it("race: stop first, then the restore deadline -> stopped, no error", async () => {
		// Store ignores the abort (worst case) and fails by deadline after stop.
		const ignoresAbort = (async () =>
			new Promise(() => {})) as unknown as typeof fetch;
		const runner = runnerWith(ignoresAbort, { timeoutMs: 40 });
		const onError = vi.fn();
		runner.on("error", onError);
		const spy = events(runner);
		const started = runner.start("hi");
		await new Promise((r) => setTimeout(r, 5));
		runner.stop("user_stop");
		await started;
		expect(onError).not.toHaveBeenCalled();
		expect(spy).toHaveBeenCalledWith(
			"session_stopped",
			expect.objectContaining({ reason: "user_stop" }),
		);
	});

	it("a response that completes just before the deadline resumes normally", async () => {
		const nearDeadline = (async (url: unknown, init?: RequestInit) => {
			await new Promise((r) => setTimeout(r, 70));
			return server.handle(url as string, init);
		}) as unknown as typeof fetch;
		const runner = runnerWith(nearDeadline, { timeoutMs: 100 });
		const onError = vi.fn();
		runner.on("error", onError);
		await runner.start("hi");
		expect(onError).not.toHaveBeenCalled();
		expect(record.spawned).toBe(true);
	});

	it("the SDK's own store deadline is reported as a restore failure", async () => {
		vi.mocked(query).mockImplementation((() =>
			(async function* () {
				throw new Error(
					`SessionStore.load() timed out after 60000ms for session ${SESSION}`,
				);
				// biome-ignore lint/correctness/noUnreachable: generator shape
				yield { type: "result" };
			})()) as never);
		const runner = runnerWith(server.handle as unknown as typeof fetch);
		const onError = vi.fn();
		runner.on("error", onError);
		await runner.start("hi");
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError.mock.calls[0]![0]).toMatchObject({
			name: "SessionStoreError",
			stage: "sdk_deadline",
		});
	});
});
