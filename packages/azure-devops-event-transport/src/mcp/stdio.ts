#!/usr/bin/env node
/**
 * Stdio entry point for the Azure DevOps tools MCP server (see
 * AzureDevOpsToolsServer). AZURE_DEVOPS_ORG comes from the config that
 * azureDevOpsToolsMcpServerConfig sets; AZURE_DEVOPS_PAT is inherited from the
 * Cyrus session environment (never written into MCP config).
 */

// Stdout carries the MCP protocol; send every log line to stderr.
console.log = console.error;
console.info = console.error;
console.debug = console.error;

const { StdioServerTransport } = await import(
	"@modelcontextprotocol/sdk/server/stdio.js"
);
const { AzureDevOpsApiClient } = await import("../AzureDevOpsApiClient.js");
const { PatTokenProvider } = await import("../AzureDevOpsTokenProvider.js");
const { createAzureDevOpsToolsServer } = await import(
	"./AzureDevOpsToolsServer.js"
);

function required(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) {
		console.error(
			`Azure DevOps tools MCP server: ${name} is not set in the Cyrus environment`,
		);
		process.exit(1);
	}
	return value;
}

const api = new AzureDevOpsApiClient({
	org: required("AZURE_DEVOPS_ORG"),
	tokenProvider: new PatTokenProvider(required("AZURE_DEVOPS_PAT")),
});

await createAzureDevOpsToolsServer(api).connect(new StdioServerTransport());
