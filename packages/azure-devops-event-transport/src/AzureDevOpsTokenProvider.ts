/**
 * Source of the Authorization header for Azure DevOps REST calls. v1 ships a
 * PAT implementation; an Entra ID service principal can implement the same
 * interface later without touching callers.
 */
export interface AzureDevOpsTokenProvider {
	getAuthHeader(): Promise<string>;
}

/** Personal Access Token auth: HTTP Basic with an empty user name. */
export class PatTokenProvider implements AzureDevOpsTokenProvider {
	private readonly header: string;

	constructor(pat: string) {
		const trimmed = pat.trim();
		if (!trimmed) {
			throw new Error("Azure DevOps PAT is empty");
		}
		this.header = `Basic ${Buffer.from(`:${trimmed}`).toString("base64")}`;
	}

	async getAuthHeader(): Promise<string> {
		return this.header;
	}
}
