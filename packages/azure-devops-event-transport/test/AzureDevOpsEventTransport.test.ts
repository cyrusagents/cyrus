import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { AzureDevOpsEventTransport } from "../src/AzureDevOpsEventTransport.js";
import type { AzureDevOpsPrCommentPayload } from "../src/types.js";

const SECRET = "ado-secret";

function setup() {
	const routes: Record<
		string,
		(req: unknown, reply: unknown) => Promise<void>
	> = {};
	const fastify = {
		post: vi.fn((path: string, handler: never) => {
			routes[`POST ${path}`] = handler;
		}),
	};
	const transport = new AzureDevOpsEventTransport({
		fastifyServer: fastify as never,
		secret: SECRET,
	});
	transport.register();
	const events: AzureDevOpsPrCommentPayload[] = [];
	transport.on("event", (e) => events.push(e));
	return { routes, events };
}

function reply() {
	return { code: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() };
}

const payload = JSON.parse(
	readFileSync(
		new URL("./fixtures/pr-comment-event.json", import.meta.url),
		"utf8",
	),
);

async function post(
	routes: ReturnType<typeof setup>["routes"],
	body: unknown,
	secret?: string,
) {
	const r = reply();
	await routes["POST /azure-devops-webhook"]!(
		{ headers: secret ? { "x-cyrus-webhook-secret": secret } : {}, body },
		r,
	);
	return r;
}

describe("AzureDevOpsEventTransport", () => {
	it("accepts a PR comment with the right secret and emits it", async () => {
		const { routes, events } = setup();
		const r = await post(routes, payload, SECRET);
		expect(r.code).toHaveBeenCalledWith(200);
		expect(events).toHaveLength(1);
	});

	it("rejects a missing or wrong secret with 401", async () => {
		const { routes, events } = setup();
		expect((await post(routes, payload)).code).toHaveBeenCalledWith(401);
		expect((await post(routes, payload, "wrong")).code).toHaveBeenCalledWith(
			401,
		);
		expect(events).toHaveLength(0);
	});

	it("rejects a non-object body with 400", async () => {
		const { routes } = setup();
		expect((await post(routes, "x", SECRET)).code).toHaveBeenCalledWith(400);
	});

	it("acknowledges other event types without emitting", async () => {
		const { routes, events } = setup();
		const r = await post(routes, { ...payload, eventType: "git.push" }, SECRET);
		expect(r.code).toHaveBeenCalledWith(200);
		expect(events).toHaveLength(0);
	});

	it("rejects an array-valued secret header with 401", async () => {
		const { routes, events } = setup();
		const r = reply();
		await routes["POST /azure-devops-webhook"]?.(
			{
				headers: { "x-cyrus-webhook-secret": [SECRET, SECRET] },
				body: payload,
			},
			r,
		);
		expect(r.code).toHaveBeenCalledWith(401);
		expect(events).toHaveLength(0);
	});

	it("rejects a null body with 400", async () => {
		const { routes } = setup();
		expect((await post(routes, null, SECRET)).code).toHaveBeenCalledWith(400);
	});

	it("rejects an array body with 400", async () => {
		const { routes, events } = setup();
		expect((await post(routes, [payload], SECRET)).code).toHaveBeenCalledWith(
			400,
		);
		expect(events).toHaveLength(0);
	});
});
