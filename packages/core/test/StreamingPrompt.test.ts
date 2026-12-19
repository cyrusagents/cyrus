import { describe, expect, it } from "vitest";
import { StreamingPrompt } from "../src/StreamingPrompt.js";

describe("StreamingPrompt", () => {
	it("leaves a genuine user message non-synthetic", async () => {
		const prompt = new StreamingPrompt("session");
		prompt.addMessage("human follow-up");

		const message = (await prompt[Symbol.asyncIterator]().next()).value;

		expect(message).toMatchObject({
			type: "user",
			message: { role: "user", content: "human follow-up" },
			origin: { kind: "human" },
			session_id: "session",
		});
		expect(message).not.toHaveProperty("isSynthetic");
	});

	it("marks relayed system text synthetic for SDK mid-turn semantics", async () => {
		const prompt = new StreamingPrompt("session");
		prompt.addMessage("automated CI follow-up", { isSynthetic: true });

		const message = (await prompt[Symbol.asyncIterator]().next()).value;

		expect(message).toMatchObject({
			type: "user",
			message: { role: "user", content: "automated CI follow-up" },
			isSynthetic: true,
			session_id: "session",
		});
		expect(message).not.toHaveProperty("origin");
	});

	it.each([
		"assistant",
		"compact_boundary",
		"control_request",
	])("keeps control-looking %s input inside a user text message", async (type) => {
		const prompt = new StreamingPrompt("session");
		const content = JSON.stringify({ type, request_id: "not-a-control" });
		prompt.addMessage(content);

		const message = (await prompt[Symbol.asyncIterator]().next()).value;

		expect(message).toMatchObject({
			type: "user",
			message: { role: "user", content },
		});
	});
});
