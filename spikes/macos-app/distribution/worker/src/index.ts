// Stable download URLs for Cyrus for Mac.
//   /mac/apple-silicon, /mac/intel          production (approved, notarized)
//   /staging/mac/<version>/<arch>           explicit staging versions only (no "latest")
//   /mac/releases.json                      approved production metadata (size, sha256)
// Redirects go only to entries in channels.json, which promote.ts writes after
// verifying the artifact. Nothing approved -> 404 "not available yet".
import channels from "../channels.json";

export type Arch = "apple-silicon" | "intel";
export interface Entry {
	version: string;
	tag: string;
	file: string;
	size: number;
	sha256: string;
	url: string;
	gitCommit: string;
	verifiedAt: string;
}
export interface Channels {
	production: Record<Arch, Entry | null>;
	staging: Record<string, Partial<Record<Arch, Entry>>>;
}

const ARCHES: Arch[] = ["apple-silicon", "intel"];
const LABEL: Record<Arch, string> = {
	"apple-silicon": "Apple Silicon",
	intel: "Intel",
};
const ALLOWED_HOST = "https://github.com/cyrusagents/cyrus/releases/download/";

function redirect(entry: Entry, channel: string): Response {
	// Defense in depth: never redirect anywhere but this repository's releases.
	if (!entry.url.startsWith(ALLOWED_HOST))
		return text(500, "Misconfigured download.");
	return new Response(null, {
		status: 302,
		headers: {
			Location: entry.url,
			"Cache-Control": "no-store",
			"X-Cyrus-Channel": channel,
			"X-Cyrus-Version": entry.version,
			"X-Cyrus-Sha256": entry.sha256,
			...(channel === "staging" ? { "X-Robots-Tag": "noindex" } : {}),
		},
	});
}

function text(status: number, body: string): Response {
	return new Response(`${body}\n`, {
		status,
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});
}

export function handle(request: Request, config: Channels): Response {
	if (request.method !== "GET" && request.method !== "HEAD")
		return text(405, "Method not allowed.");
	const path = new URL(request.url).pathname.replace(/\/+$/, "");

	if (path === "/mac/releases.json") {
		const body = Object.fromEntries(
			ARCHES.map((a) => {
				const e = config.production[a];
				return [
					a,
					e
						? {
								version: e.version,
								file: e.file,
								size: e.size,
								sha256: e.sha256,
							}
						: null,
				];
			}),
		);
		return new Response(JSON.stringify(body, null, 2), {
			headers: {
				"Content-Type": "application/json",
				"Cache-Control": "no-store",
			},
		});
	}

	const prod = path.match(/^\/mac\/(apple-silicon|intel)$/);
	if (prod) {
		const arch = prod[1] as Arch;
		const entry = config.production[arch];
		return entry
			? redirect(entry, "production")
			: text(404, `Cyrus for Mac (${LABEL[arch]}) is not available yet.`);
	}

	const staging = path.match(
		/^\/staging\/mac\/([0-9A-Za-z.-]+)\/(apple-silicon|intel)$/,
	);
	if (staging) {
		const entry = config.staging[staging[1]!]?.[staging[2] as Arch];
		return entry
			? redirect(entry, "staging")
			: text(404, "No such staging build.");
	}

	return text(404, "Not found.");
}

export default {
	fetch(request: Request): Response {
		return handle(request, channels as Channels);
	},
};
