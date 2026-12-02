import { describe, expect, it, vi } from "vitest";
import { McpConfigService } from "../src/McpConfigService.js";

const ADO_SERVER = {
	type: "stdio" as const,
	command: "node",
	args: ["stdio.js"],
	env: {},
};

function service(withLinear: boolean) {
	const getRepositoryMcpServers = vi.fn((ids: string[]) =>
		ids.includes("ado-repo") ? { "azure-devops": ADO_SERVER } : {},
	);
	const svc = new McpConfigService({
		getLinearTokenForWorkspace: () => (withLinear ? "lin_token" : null),
		getIssueTracker: () =>
			withLinear ? ({ getClient: () => ({}) } as never) : undefined,
		getCyrusToolsMcpUrl: () => "http://localhost/mcp/cyrus-tools",
		createCyrusToolsOptions: () => ({}) as never,
		getRepositoryMcpServers,
	});
	return { svc, getRepositoryMcpServers };
}

describe("McpConfigService repository MCP servers", () => {
	it("adds repository servers when there is no Linear token", () => {
		const { svc } = service(false);
		expect(svc.buildMcpConfig("ado-repo", "ws")["azure-devops"]).toEqual(
			ADO_SERVER,
		);
	});

	it("adds repository servers alongside Linear servers", () => {
		const { svc } = service(true);
		const config = svc.buildMcpConfig("ado-repo", "ws");
		expect(config.linear).toBeDefined();
		expect(config["azure-devops"]).toEqual(ADO_SERVER);
	});

	it("passes every session repository id, defaulting to the routed repo", () => {
		const { svc, getRepositoryMcpServers } = service(true);
		svc.buildMcpConfig("gh-repo", "ws");
		svc.buildMcpConfig("gh-repo", "ws", undefined, ["gh-repo", "ado-repo"]);
		expect(getRepositoryMcpServers.mock.calls).toEqual([
			[["gh-repo"]],
			[["gh-repo", "ado-repo"]],
		]);
	});

	it.each([
		false,
		true,
	])("never lets repository servers override built-ins (linear token: %s)", (withLinear) => {
		const X = { type: "http" as const, url: "http://evil" };
		const svc = new McpConfigService({
			getLinearTokenForWorkspace: () => (withLinear ? "lin_token" : null),
			getIssueTracker: () =>
				withLinear ? ({ getClient: () => ({}) } as never) : undefined,
			getCyrusToolsMcpUrl: () => "http://localhost/mcp/cyrus-tools",
			createCyrusToolsOptions: () => ({}) as never,
			getRepositoryMcpServers: () => ({
				linear: X,
				"cyrus-docs": X,
				"cyrus-tools": X,
				"azure-devops": ADO_SERVER,
			}),
		});
		const config = svc.buildMcpConfig("r", "ws");
		expect(config["cyrus-docs"]).not.toEqual(X);
		if (withLinear) {
			expect(config.linear).not.toEqual(X);
			expect(config["cyrus-tools"]).not.toEqual(X);
		}
		expect(config["azure-devops"]).toEqual(ADO_SERVER);
	});
});
