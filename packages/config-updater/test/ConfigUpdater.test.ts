import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigUpdater } from "../src/ConfigUpdater.js";
import {
	handleRepository,
	handleRepositoryStatus,
} from "../src/handlers/repository.js";

vi.mock("../src/handlers/cyrusConfig.js", () => ({
	handleCyrusConfig: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock("../src/handlers/cyrusEnv.js", () => ({
	handleCyrusEnv: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock("../src/handlers/repository.js", () => ({
	handleRepository: vi.fn().mockResolvedValue({ success: true }),
	handleRepositoryDelete: vi.fn().mockResolvedValue({ success: true }),
	handleRepositoryStatus: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock("../src/handlers/testMcp.js", () => ({
	handleTestMcp: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock("../src/handlers/configureMcp.js", () => ({
	handleConfigureMcp: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock("../src/handlers/checkGh.js", () => ({
	handleCheckGh: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock("../src/handlers/checkGlab.js", () => ({
	handleCheckGlab: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock("../src/handlers/skills.js", () => ({
	handleUpdateSkill: vi.fn().mockResolvedValue({ success: true }),
	handleDeleteSkill: vi.fn().mockResolvedValue({ success: true }),
	handleListSkills: vi.fn().mockResolvedValue({ success: true }),
}));

describe("ConfigUpdater auth", () => {
	let fastify: FastifyInstance;

	beforeEach(() => {
		fastify = Fastify({ logger: false });
	});

	afterEach(async () => {
		await fastify.close();
	});

	it("re-reads the api key from the getter on every request", async () => {
		let currentKey = "first-key";
		const updater = new ConfigUpdater(
			fastify,
			"/tmp/cyrus-home",
			() => currentKey,
		);
		updater.register();

		const withFirst = await fastify.inject({
			method: "POST",
			url: "/api/update/cyrus-config",
			headers: { authorization: "Bearer first-key" },
			payload: { repositories: [] },
		});
		expect(withFirst.statusCode).toBe(200);

		currentKey = "rotated-key";

		const withOld = await fastify.inject({
			method: "POST",
			url: "/api/update/cyrus-config",
			headers: { authorization: "Bearer first-key" },
			payload: { repositories: [] },
		});
		expect(withOld.statusCode).toBe(401);

		const withRotated = await fastify.inject({
			method: "POST",
			url: "/api/update/cyrus-config",
			headers: { authorization: "Bearer rotated-key" },
			payload: { repositories: [] },
		});
		expect(withRotated.statusCode).toBe(200);
	});

	it("rejects requests when the getter returns an empty string", async () => {
		const updater = new ConfigUpdater(fastify, "/tmp/cyrus-home", () => "");
		updater.register();

		const withEmpty = await fastify.inject({
			method: "POST",
			url: "/api/update/cyrus-config",
			headers: { authorization: "Bearer anything" },
			payload: { repositories: [] },
		});
		expect(withEmpty.statusCode).toBe(401);

		const withBearerEmpty = await fastify.inject({
			method: "POST",
			url: "/api/update/cyrus-config",
			headers: { authorization: "Bearer " },
			payload: { repositories: [] },
		});
		expect(withBearerEmpty.statusCode).toBe(401);
	});

	it("enforces auth on DELETE and GET routes too", async () => {
		let currentKey = "k1";
		const updater = new ConfigUpdater(
			fastify,
			"/tmp/cyrus-home",
			() => currentKey,
		);
		updater.register();

		const delOk = await fastify.inject({
			method: "DELETE",
			url: "/api/update/repository",
			headers: { authorization: "Bearer k1" },
			payload: { repository_name: "x", linear_team_key: "T" },
		});
		expect(delOk.statusCode).toBe(200);

		currentKey = "k2";

		const delStale = await fastify.inject({
			method: "DELETE",
			url: "/api/update/repository",
			headers: { authorization: "Bearer k1" },
			payload: { repository_name: "x", linear_team_key: "T" },
		});
		expect(delStale.statusCode).toBe(401);

		const getStale = await fastify.inject({
			method: "GET",
			url: "/api/skills",
			headers: { authorization: "Bearer k1" },
		});
		expect(getStale.statusCode).toBe(401);

		const getFresh = await fastify.inject({
			method: "GET",
			url: "/api/skills",
			headers: { authorization: "Bearer k2" },
		});
		expect(getFresh.statusCode).toBe(200);
	});
});

describe("ConfigUpdater repository clone protocol routes", () => {
	let fastify: FastifyInstance;

	beforeEach(() => {
		fastify = Fastify({ logger: false });
		new ConfigUpdater(fastify, "/tmp/cyrus-home", () => "k").register();
	});

	afterEach(async () => {
		await fastify.close();
		vi.mocked(handleRepository).mockReset();
		vi.mocked(handleRepositoryStatus).mockReset();
	});

	const payload = {
		repository_url: "https://github.com/org/repo.git",
		repository_name: "repo",
		clone_mode: "ensure",
	};

	it("serves the read-only status probe with auth", async () => {
		vi.mocked(handleRepositoryStatus).mockResolvedValue({
			success: true,
			message: "Repository is not cloned",
			data: { action: "missing" },
		});
		const unauth = await fastify.inject({
			method: "POST",
			url: "/api/update/repository/status",
			payload,
		});
		expect(unauth.statusCode).toBe(401);

		const res = await fastify.inject({
			method: "POST",
			url: "/api/update/repository/status",
			headers: { authorization: "Bearer k" },
			payload,
		});
		expect(res.statusCode).toBe(200);
		expect(res.json().data.action).toBe("missing");
		expect(handleRepositoryStatus).toHaveBeenCalledTimes(1);
		expect(handleRepository).not.toHaveBeenCalled();
	});

	it("replies with the handler's error status and never leaks httpStatus", async () => {
		vi.mocked(handleRepository).mockResolvedValue({
			success: false,
			error: "destination_conflict",
			details: "x",
			httpStatus: 409,
		});
		const res = await fastify.inject({
			method: "POST",
			url: "/api/update/repository",
			headers: { authorization: "Bearer k" },
			payload,
		});
		expect(res.statusCode).toBe(409);
		expect(res.json()).toEqual({
			success: false,
			error: "destination_conflict",
			details: "x",
		});
	});

	it("never echoes exception messages in 500 responses", async () => {
		vi.mocked(handleRepository).mockRejectedValue(
			new Error("boom at /home/user/.cyrus/repos/secret https://x@host/r"),
		);
		const res = await fastify.inject({
			method: "POST",
			url: "/api/update/repository",
			headers: { authorization: "Bearer k" },
			payload,
		});
		expect(res.statusCode).toBe(500);
		expect(res.json()).toEqual({
			success: false,
			error: "Internal server error",
			category: "internal_error",
		});
	});

	it("keeps 400 for errors without an explicit status (legacy)", async () => {
		vi.mocked(handleRepository).mockResolvedValue({
			success: false,
			error: "Failed to clone repository",
		});
		const res = await fastify.inject({
			method: "POST",
			url: "/api/update/repository",
			headers: { authorization: "Bearer k" },
			payload: { repository_url: "u", repository_name: "r" },
		});
		expect(res.statusCode).toBe(400);
	});
});
