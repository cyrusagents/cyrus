import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeState } from "./RuntimeState.js";

const MODULE = fileURLToPath(new URL("./RuntimeState.ts", import.meta.url));
const lockSupported = ["darwin", "freebsd", "linux"].includes(process.platform);

const homes: string[] = [];
const states: RuntimeState[] = [];
afterEach(() => {
	for (const state of states.splice(0)) state.release();
	for (const home of homes.splice(0))
		rmSync(home, { recursive: true, force: true });
});
function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "cyrus-runtime-state-"));
	homes.push(dir);
	return dir;
}
function state(dir: string): RuntimeState {
	const s = new RuntimeState(dir);
	states.push(s);
	return s;
}

/**
 * Starts a separate process that calls acquire() on `dir`, prints the result
 * as one JSON line, then waits for `holdMs` (or forever) without releasing.
 */
function starter(dir: string, holdMs: number) {
	const script = `
		const { RuntimeState } = await import(${JSON.stringify(MODULE)});
		const result = await new RuntimeState(${JSON.stringify(dir)}).acquire("child");
		console.log(JSON.stringify({ pid: process.pid, acquired: result.acquired }));
		setTimeout(() => {}, ${holdMs});
	`;
	const child = spawn(
		process.execPath,
		[
			"--experimental-strip-types",
			"--no-warnings",
			"--input-type=module",
			"-e",
			script,
		],
		{ stdio: ["ignore", "pipe", "inherit"] },
	);
	const result = new Promise<{ pid: number; acquired: boolean }>(
		(resolve, reject) => {
			let out = "";
			child.stdout.on("data", (d) => {
				out += d;
				if (out.includes("\n")) resolve(JSON.parse(out.split("\n")[0]!));
			});
			child.once("exit", (code) =>
				reject(new Error(`starter exited (${code}) before reporting`)),
			);
		},
	);
	const exited = new Promise<void>((resolve) =>
		child.once("exit", () => resolve()),
	);
	return { child, result, exited };
}

describe.runIf(lockSupported)("RuntimeState mutual exclusion", () => {
	it("refuses a second runtime while the first holds the home", async () => {
		const dir = home();
		expect(await state(dir).acquire("1.0.0")).toEqual({ acquired: true });
		const second = await state(dir).acquire("1.0.0");
		expect(second.acquired).toBe(false);
	});

	it("never treats a holder that hasn't published its record yet as stale", async () => {
		const dir = home();
		// The holder has the lock, and runtime.json is empty (a write in
		// progress, or a crashed runtime's leftovers): still refused.
		expect(await state(dir).lockHome()).toEqual({ acquired: true });
		writeFileSync(join(dir, "runtime.json"), "");
		expect(await state(dir).acquire("1.0.0")).toEqual({
			acquired: false,
			holder: undefined,
		});
		// The empty file was not removed or replaced.
		expect(readFileSync(join(dir, "runtime.json"), "utf8")).toBe("");
	});

	it("overwrites a record left by a crashed runtime (no lock held)", async () => {
		const dir = home();
		writeFileSync(
			join(dir, "runtime.json"),
			JSON.stringify({ pid: 99_999_999, phase: "ready" }),
		);
		const s = state(dir);
		expect(await s.acquire("1.0.0")).toEqual({ acquired: true });
		expect(JSON.parse(readFileSync(s.filePath, "utf8"))).toMatchObject({
			pid: process.pid,
			phase: "starting",
		});
	});

	it("reports ready only after update; release removes the record and frees the home", async () => {
		const dir = home();
		const s = state(dir);
		await s.acquire("1.0.0");
		s.update({ phase: "ready", serverPort: 3456, tunnel: "none" });
		expect(JSON.parse(readFileSync(s.filePath, "utf8"))).toMatchObject({
			phase: "ready",
			serverPort: 3456,
		});
		s.release();
		expect(() => readFileSync(s.filePath)).toThrow();
		expect(await state(dir).acquire("1.0.0")).toEqual({ acquired: true });
	});

	it("lets exactly one of many simultaneous starts win", async () => {
		const dir = home();
		const starters = Array.from({ length: 8 }, () => starter(dir, 60_000));
		try {
			const results = await Promise.all(starters.map((s) => s.result));
			const winners = results.filter((r) => r.acquired);
			expect(winners).toHaveLength(1);
			expect(
				JSON.parse(readFileSync(join(dir, "runtime.json"), "utf8")).pid,
			).toBe(winners[0]!.pid);
		} finally {
			for (const s of starters) s.child.kill("SIGKILL");
			await Promise.all(starters.map((s) => s.exited));
		}
	}, 30_000);

	it("after a holder is killed, exactly one of many racing starts takes over", async () => {
		const dir = home();
		const crashed = starter(dir, 60_000);
		expect((await crashed.result).acquired).toBe(true);
		crashed.child.kill("SIGKILL"); // no release(): a crash
		await crashed.exited;
		// Its record is left behind, pointing at a dead pid.
		expect(
			JSON.parse(readFileSync(join(dir, "runtime.json"), "utf8")).pid,
		).toBe(crashed.child.pid);
		const racers = Array.from({ length: 8 }, () => starter(dir, 60_000));
		try {
			const results = await Promise.all(racers.map((s) => s.result));
			const winners = results.filter((r) => r.acquired);
			expect(winners).toHaveLength(1);
			expect(
				JSON.parse(readFileSync(join(dir, "runtime.json"), "utf8")).pid,
			).toBe(winners[0]!.pid);
		} finally {
			for (const s of racers) s.child.kill("SIGKILL");
			await Promise.all(racers.map((s) => s.exited));
		}
	}, 30_000);
});
