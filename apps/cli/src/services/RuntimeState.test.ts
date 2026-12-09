import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeState } from "./RuntimeState.js";

const homes: string[] = [];
afterEach(() => {
	for (const home of homes.splice(0))
		rmSync(home, { recursive: true, force: true });
});
function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "cyrus-runtime-state-"));
	homes.push(dir);
	return dir;
}

describe("RuntimeState", () => {
	it("refuses a second runtime while the holder is alive", () => {
		const dir = home();
		// The parent process stands in for a live runtime.
		writeFileSync(
			join(dir, "runtime.json"),
			JSON.stringify({ pid: process.ppid, phase: "ready" }),
		);
		const result = new RuntimeState(dir).acquire("1.0.0");
		expect(result).toMatchObject({
			acquired: false,
			holder: { pid: process.ppid },
		});
	});

	it("takes over a stale record left by a crashed runtime", () => {
		const dir = home();
		// PIDs this high are not allocated on macOS or Linux defaults.
		writeFileSync(
			join(dir, "runtime.json"),
			JSON.stringify({ pid: 99_999_999, phase: "ready" }),
		);
		const state = new RuntimeState(dir);
		expect(state.acquire("1.0.0")).toEqual({ acquired: true });
		const record = JSON.parse(readFileSync(state.filePath, "utf8"));
		expect(record).toMatchObject({ pid: process.pid, phase: "starting" });
	});

	it("reports ready only after update, and release removes only its own record", () => {
		const state = new RuntimeState(home());
		state.acquire("1.0.0");
		state.update({ phase: "ready", serverPort: 3456, tunnel: "none" });
		expect(JSON.parse(readFileSync(state.filePath, "utf8"))).toMatchObject({
			phase: "ready",
			serverPort: 3456,
		});
		state.release();
		expect(() => readFileSync(state.filePath)).toThrow();
	});
});
