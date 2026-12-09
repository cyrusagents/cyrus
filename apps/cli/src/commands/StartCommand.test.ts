import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Application } from "../Application.js";
import {
	EXIT_PAIRING_REVOKED,
	RuntimeState,
} from "../services/RuntimeState.js";
import { StartCommand } from "./StartCommand.js";

const homes: string[] = [];
afterEach(() => {
	for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
	vi.restoreAllMocks();
});

function app(status: string) {
	const home = mkdtempSync(join(tmpdir(), "cyrus-start-"));
	homes.push(home);
	writeFileSync(
		join(home, "pairing.json"),
		JSON.stringify({
			schemaVersion: 1,
			status,
			source: "refresh",
			identity: null,
			teamId: "t",
			hostedUrl: "x",
			updatedAt: "2026-12-09T00:00:00Z",
		}),
	);
	const startEdgeWorker = vi.fn(async () => {
		throw new Error("stop here");
	});
	const fake = {
		cyrusHome: home,
		version: "test",
		logger: {
			error: vi.fn(),
			info: vi.fn(),
			raw: vi.fn(),
			divider: vi.fn(),
			success: vi.fn(),
		},
		runtimeState: new RuntimeState(home),
		config: { load: () => ({ repositories: [] }) },
		worker: { startEdgeWorker, getServerPort: () => 0 },
		shutdown: vi.fn(async () => {}),
		setupSignalHandlers: vi.fn(),
	} as unknown as Application;
	return { fake, startEdgeWorker, home };
}

describe("StartCommand and revoked pairings", () => {
	it("refuses to start on a confirmed-revoked pairing, before taking the lock", async () => {
		const { fake, startEdgeWorker } = app("revoked");
		const exit = vi.spyOn(process, "exit").mockImplementation((() => {
			throw new Error("exit");
		}) as never);
		await expect(new StartCommand(fake).execute([])).rejects.toThrow("exit");
		expect(exit).toHaveBeenCalledWith(EXIT_PAIRING_REVOKED);
		expect(startEdgeWorker).not.toHaveBeenCalled();
		expect(fake.runtimeState.readLiveHolder()).toBeUndefined();
	});

	it("still starts when the identity is only stale (temporary Hosted failure)", async () => {
		const { fake, startEdgeWorker } = app("stale");
		vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		await new StartCommand(fake).execute([]);
		expect(startEdgeWorker).toHaveBeenCalled();
	});
});
