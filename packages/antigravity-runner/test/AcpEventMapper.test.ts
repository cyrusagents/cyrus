import type { SDKMessage } from "cyrus-core";
import { describe, expect, it } from "vitest";
import { AcpEventMapper } from "../src/AcpEventMapper.js";

function mapper() {
	const messages: SDKMessage[] = [];
	const m = new AcpEventMapper({
		workingDirectory: "/work",
		getSessionId: () => "s",
		emitMessage: (msg) => messages.push(msg),
	});
	m.sessionReady({});
	const results = () =>
		messages.filter((x) => x.type === "result").map((x: any) => x.result);
	return { m, results };
}

const chunk = (text: string) => ({
	sessionUpdate: "agent_message_chunk",
	content: { type: "text", text },
});

describe("AcpEventMapper turn results", () => {
	it("never reuses an earlier turn's reply as a later turn's result", () => {
		const { m, results } = mapper();
		m.turnStarted();
		m.handleUpdate(chunk("first reply"));
		m.turnCompleted("end_turn");
		m.turnStarted(); // agy answers this turn without any text
		m.turnCompleted("end_turn");
		expect(results()).toEqual(["first reply", "Antigravity turn completed"]);
	});

	it("explains a reply-less turn that followed a denied permission", () => {
		const { m, results } = mapper();
		m.turnStarted();
		m.note("Cyrus denied Read (/x is outside the allowed directories).");
		m.turnCompleted("end_turn");
		expect(results()).toEqual([
			"agy ended the turn without a reply. Cyrus denied Read (/x is outside the allowed directories).",
		]);
	});
});
