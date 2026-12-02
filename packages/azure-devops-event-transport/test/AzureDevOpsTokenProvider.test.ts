import { describe, expect, it } from "vitest";
import { PatTokenProvider } from "../src/AzureDevOpsTokenProvider.js";

describe("PatTokenProvider", () => {
	it("builds a Basic header with an empty user and the PAT as password", async () => {
		const header = await new PatTokenProvider(" my-pat ").getAuthHeader();
		expect(header).toBe(`Basic ${Buffer.from(":my-pat").toString("base64")}`);
	});

	it("rejects an empty PAT", () => {
		expect(() => new PatTokenProvider("  ")).toThrow(
			"Azure DevOps PAT is empty",
		);
	});
});
