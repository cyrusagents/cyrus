import { vi } from "vitest";
import { AzureDevOpsApiClient } from "../src/AzureDevOpsApiClient.js";
import { PatTokenProvider } from "../src/AzureDevOpsTokenProvider.js";

export const ORG = "acme";
export const PAT = "test-pat";

type Route = unknown | Response | (() => Response);

/**
 * Fake Azure DevOps: routes "METHOD /path-after-org" to a JSON body, a
 * Response, or a function returning a Response; records every request.
 */
export function fakeAzureDevOps(routes: Record<string, Route>) {
	const calls: Array<{
		method: string;
		url: URL;
		headers: Record<string, string>;
		body?: unknown;
	}> = [];
	const fetchImpl = vi.fn(
		async (input: URL | string, init: RequestInit = {}) => {
			const url = new URL(String(input));
			const method = init.method ?? "GET";
			calls.push({
				method,
				url,
				headers: (init.headers ?? {}) as Record<string, string>,
				body: init.body ? JSON.parse(String(init.body)) : undefined,
			});
			const key = `${method} ${url.pathname.replace(`/${ORG}/`, "/")}`;
			if (!(key in routes)) {
				return new Response("not found", { status: 404 });
			}
			const route = routes[key];
			if (typeof route === "function") return (route as () => Response)();
			if (route instanceof Response) return route.clone();
			return new Response(JSON.stringify(route), { status: 200 });
		},
	);
	const api = new AzureDevOpsApiClient({
		org: ORG,
		tokenProvider: new PatTokenProvider(PAT),
		fetch: fetchImpl as unknown as typeof fetch,
		retryDelayMs: 0,
	});
	return { api, calls, fetchImpl };
}
