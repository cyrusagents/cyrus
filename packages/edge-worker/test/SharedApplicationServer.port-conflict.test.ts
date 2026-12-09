import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	PortInUseError,
	SharedApplicationServer,
} from "../src/SharedApplicationServer.js";

it("PortInUseError carries EADDRINUSE and the held addresses", () => {
	const error = new PortInUseError(3456, ["127.0.0.1"]);
	expect(error.code).toBe("EADDRINUSE");
	expect(error.message).toContain("Port 3456 is already in use on 127.0.0.1");
});

const holders: Server[] = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(
		holders.splice(0).map((s) => new Promise((r) => s.close(() => r(null)))),
	);
});

function hold(host: string, port: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen({ host, port, ipv6Only: host === "::1" }, () => {
			holders.push(server);
			resolve();
		});
	});
}

async function freePort(): Promise<number> {
	const probe = createServer();
	await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
	const port = (probe.address() as { port: number }).port;
	await new Promise((r) => probe.close(() => r(null)));
	return port;
}

describe("SharedApplicationServer port conflicts fail closed", () => {
	it.each([
		"127.0.0.1",
		"::1",
	])("refuses a partial localhost bind when %s is held, before any tunnel", async (held) => {
		const port = await freePort();
		await hold(held, port);
		// A tunnel token is set, so a successful start would launch cloudflared.
		vi.stubEnv("CLOUDFLARE_TOKEN", "synthetic-token");
		const server = new SharedApplicationServer(port, "localhost");
		const tunnel = vi
			.spyOn(server, "startCloudflareTunnel")
			.mockResolvedValue(undefined);
		// Depending on which loopback address the runtime binds first, this is
		// either our PortInUseError (partial bind) or listen's EADDRINUSE.
		await expect(server.start()).rejects.toMatchObject({
			code: "EADDRINUSE",
		});
		expect(tunnel).not.toHaveBeenCalled();
	});
});
