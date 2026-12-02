import { describe, expect, it } from "vitest";
import {
	azureDevOpsRepoMatchesTag,
	formatAzureDevOpsUrl,
	isAzureDevOpsUrl,
	parseAzureDevOpsUrl,
	sameAzureDevOpsRepo,
} from "../src/azure-devops-url.js";

describe("parseAzureDevOpsUrl", () => {
	it("parses a dev.azure.com clone URL", () => {
		expect(
			parseAzureDevOpsUrl("https://dev.azure.com/acme/Web/_git/frontend"),
		).toEqual({ org: "acme", project: "Web", repo: "frontend" });
	});

	it("parses the user@ form shown by the Clone button and strips .git", () => {
		expect(
			parseAzureDevOpsUrl(
				"https://acme@dev.azure.com/acme/Web/_git/frontend.git",
			),
		).toEqual({ org: "acme", project: "Web", repo: "frontend" });
	});

	it("decodes project names with spaces", () => {
		expect(
			parseAzureDevOpsUrl("https://dev.azure.com/acme/My%20Project/_git/api"),
		).toEqual({ org: "acme", project: "My Project", repo: "api" });
	});

	it("parses legacy visualstudio.com URLs, with and without DefaultCollection", () => {
		expect(
			parseAzureDevOpsUrl("https://acme.visualstudio.com/Web/_git/frontend"),
		).toEqual({ org: "acme", project: "Web", repo: "frontend" });
		expect(
			parseAzureDevOpsUrl(
				"https://acme.visualstudio.com/DefaultCollection/Web/_git/frontend",
			),
		).toEqual({ org: "acme", project: "Web", repo: "frontend" });
	});

	it("returns null for non Azure DevOps URLs", () => {
		expect(parseAzureDevOpsUrl("https://github.com/acme/frontend")).toBeNull();
		expect(parseAzureDevOpsUrl("https://dev.azure.com/acme/Web")).toBeNull();
		expect(parseAzureDevOpsUrl(undefined)).toBeNull();
		expect(isAzureDevOpsUrl("https://gitlab.com/a/b")).toBe(false);
		expect(
			parseAzureDevOpsUrl("https://dev.azure.com/acme/%E0/_git/r"),
		).toBeNull();
		// Host is evil.com; "dev.azure.com" only appears in the fragment
		expect(
			parseAzureDevOpsUrl("https://evil.com#@dev.azure.com/o/p/_git/r"),
		).toBeNull();
	});
});

describe("sameAzureDevOpsRepo", () => {
	it("matches the same repo across URL forms, case-insensitively", () => {
		expect(
			sameAzureDevOpsRepo(
				"https://acme@dev.azure.com/acme/web/_git/Frontend",
				"https://dev.azure.com/ACME/Web/_git/frontend",
			),
		).toBe(true);
		expect(
			sameAzureDevOpsRepo(
				"https://acme.visualstudio.com/Web/_git/frontend",
				"https://dev.azure.com/acme/Web/_git/frontend",
			),
		).toBe(true);
	});

	it("does not match different repos or unparseable URLs", () => {
		expect(
			sameAzureDevOpsRepo(
				"https://dev.azure.com/acme/Web/_git/frontend",
				"https://dev.azure.com/acme/Web/_git/backend",
			),
		).toBe(false);
		expect(sameAzureDevOpsRepo("nope", "nope")).toBe(false);
	});
});

describe("azureDevOpsRepoMatchesTag", () => {
	const url = "https://dev.azure.com/acme/Web/_git/frontend";
	it("matches repo, project/repo and org/project/repo tags", () => {
		expect(azureDevOpsRepoMatchesTag(url, "frontend")).toBe(true);
		expect(azureDevOpsRepoMatchesTag(url, "web/frontend")).toBe(true);
		expect(azureDevOpsRepoMatchesTag(url, "acme/Web/frontend")).toBe(true);
	});
	it("does not match partial names", () => {
		expect(azureDevOpsRepoMatchesTag(url, "front")).toBe(false);
		expect(azureDevOpsRepoMatchesTag(undefined, "frontend")).toBe(false);
	});
});

describe("formatAzureDevOpsUrl", () => {
	it("builds the canonical URL with encoded parts", () => {
		expect(
			formatAzureDevOpsUrl({ org: "acme", project: "My Project", repo: "web" }),
		).toBe("https://dev.azure.com/acme/My%20Project/_git/web");
	});

	it("drops embedded credentials from a parsed URL", () => {
		const ref = parseAzureDevOpsUrl(
			"https://user:secret@dev.azure.com/acme/Web/_git/frontend.git",
		);
		const out = formatAzureDevOpsUrl(ref!);
		expect(out).toBe("https://dev.azure.com/acme/Web/_git/frontend");
		expect(out).not.toContain("secret");
	});
});
