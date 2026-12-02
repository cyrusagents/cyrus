/**
 * Parsing helpers for Azure DevOps (Azure Repos) repository URLs.
 *
 * Accepts the forms Azure DevOps shows or sends:
 *   https://dev.azure.com/{org}/{project}/_git/{repo}
 *   https://{user}@dev.azure.com/{org}/{project}/_git/{repo}(.git)
 *   https://{org}.visualstudio.com/(DefaultCollection/){project}/_git/{repo}
 */

export interface AzureDevOpsRepoRef {
	org: string;
	project: string;
	repo: string;
}

const DEV_AZURE_URL =
	/^https?:\/\/(?:[^@/?#]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/?#]+)/i;
const VISUALSTUDIO_URL =
	/^https?:\/\/(?:[^@/?#]+@)?([^./@]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/([^/?#]+)/i;

export function parseAzureDevOpsUrl(
	url: string | null | undefined,
): AzureDevOpsRepoRef | null {
	if (!url) return null;
	const trimmed = url.trim();
	const match = trimmed.match(DEV_AZURE_URL) ?? trimmed.match(VISUALSTUDIO_URL);
	if (!match) return null;
	const [, org, project, repo] = match;
	try {
		return {
			org: decodeURIComponent(org!),
			project: decodeURIComponent(project!),
			repo: decodeURIComponent(repo!).replace(/\.git$/i, ""),
		};
	} catch {
		// Malformed percent-escape
		return null;
	}
}

export function isAzureDevOpsUrl(url: string | null | undefined): boolean {
	return parseAzureDevOpsUrl(url) !== null;
}

function key(ref: AzureDevOpsRepoRef): string {
	return `${ref.org}/${ref.project}/${ref.repo}`.toLowerCase();
}

/** True when both URLs point at the same Azure DevOps repository. */
export function sameAzureDevOpsRepo(
	a: string | null | undefined,
	b: string | null | undefined,
): boolean {
	const left = parseAzureDevOpsUrl(a);
	const right = parseAzureDevOpsUrl(b);
	return left !== null && right !== null && key(left) === key(right);
}

/**
 * Match a `[repo=...]` description tag against an Azure DevOps URL. The tag
 * may be `repo`, `project/repo` or `org/project/repo` (case-insensitive).
 */
export function azureDevOpsRepoMatchesTag(
	url: string | null | undefined,
	tag: string,
): boolean {
	const ref = parseAzureDevOpsUrl(url);
	if (!ref) return false;
	const wanted = tag.toLowerCase();
	return [
		ref.repo,
		`${ref.project}/${ref.repo}`,
		`${ref.org}/${ref.project}/${ref.repo}`,
	].some((candidate) => candidate.toLowerCase() === wanted);
}

/**
 * Canonical https://dev.azure.com URL for a repository, rebuilt from its
 * parsed parts. Use this instead of echoing a configured URL, which may embed
 * credentials (`user:secret@`).
 */
export function formatAzureDevOpsUrl(ref: AzureDevOpsRepoRef): string {
	return `https://dev.azure.com/${encodeURIComponent(ref.org)}/${encodeURIComponent(ref.project)}/_git/${encodeURIComponent(ref.repo)}`;
}
