/**
 * Cyrus attribution marker for PR descriptions.
 *
 * Keep in sync with CYRUS_PR_MARKER / appendMarker in
 * packages/edge-worker/src/hooks/PrMarkerHook.ts. Duplicated so this package
 * does not depend on cyrus-edge-worker.
 */
export const CYRUS_PR_MARKER = "<!-- generated-by-cyrus -->";

/** Append the marker once, preserving the body. Idempotent. */
export function appendMarker(body: string | null | undefined): string {
	const current = body ?? "";
	if (current.includes(CYRUS_PR_MARKER)) {
		return current;
	}
	const trimmed = current.replace(/\s+$/, "");
	if (trimmed.length === 0) {
		return CYRUS_PR_MARKER;
	}
	return `${trimmed}\n\n${CYRUS_PR_MARKER}`;
}
