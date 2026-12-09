import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Environment variable that points at a directory containing the edge-worker
 * runtime assets (`prompts/`, `label-prompt-template.md`,
 * `cyrus-skills-plugin/`).
 *
 * Needed when Cyrus runs as a `bun build --compile` single binary: every
 * bundled module then reports `import.meta.url` inside Bun's virtual
 * `/$bunfs/root` filesystem, so module-relative asset paths no longer point at
 * real files. A host (for example the macOS app) ships the assets next to the
 * binary and sets this variable.
 */
export const RUNTIME_ASSETS_DIR_ENV = "CYRUS_RUNTIME_ASSETS_DIR";

/** Returns the override directory, if one is configured. */
export function getRuntimeAssetsOverride(): string | undefined {
	const value = process.env[RUNTIME_ASSETS_DIR_ENV]?.trim();
	return value ? value : undefined;
}

/**
 * Root that contains `prompts/` and `label-prompt-template.md`.
 * Defaults to the edge-worker package root (this file compiles to `dist/`).
 */
export function getEdgeWorkerAssetsRoot(): string {
	return (
		getRuntimeAssetsOverride() ??
		join(dirname(fileURLToPath(import.meta.url)), "..")
	);
}
