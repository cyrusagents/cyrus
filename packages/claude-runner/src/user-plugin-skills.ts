import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function userPluginSkillsEnabled(): boolean {
	return process.env.CYRUS_ENABLE_USER_PLUGIN_SKILLS === "1";
}

/**
 * Claude Code owns plugin installation and enablement. Ask it for the
 * effective installations in this workspace instead of reading its cache index.
 * The SDK loads the plugins natively. We only add qualified skill names.
 */
export interface UserPluginSkills {
	/** Qualified skill names (`plugin:skill`). */
	skills: string[];
	/**
	 * Absolute root folders of the plugins that contributed skills. Sessions
	 * need Read access here so skills can open their own supporting files.
	 */
	roots: string[];
}

export async function discoverUserPluginSkills(options: {
	cwd?: string;
	configDir?: string;
}): Promise<UserPluginSkills> {
	const { stdout } = await execFileAsync(
		"claude",
		["plugin", "list", "--json"],
		{
			cwd: options.cwd,
			env: { ...process.env, CLAUDE_CONFIG_DIR: options.configDir },
			timeout: 3000,
			maxBuffer: 1024 * 1024,
		},
	);
	return readUserPlugins(JSON.parse(stdout));
}

export async function readUserPluginSkills(
	installed: unknown,
): Promise<string[]> {
	return (await readUserPlugins(installed)).skills;
}

export async function readUserPlugins(
	installed: unknown,
): Promise<UserPluginSkills> {
	if (!Array.isArray(installed)) {
		throw new Error("Unexpected Claude Code plugin list");
	}
	const found = await Promise.all(
		installed.map(async (plugin: unknown): Promise<[string, string[]]> => {
			const none: [string, string[]] = ["", []];
			if (!plugin || typeof plugin !== "object") return none;
			if (
				!("scope" in plugin) ||
				plugin.scope !== "user" ||
				!("enabled" in plugin) ||
				plugin.enabled !== true ||
				!("installPath" in plugin) ||
				typeof plugin.installPath !== "string" ||
				!isAbsolute(plugin.installPath) ||
				!("id" in plugin) ||
				typeof plugin.id !== "string"
			) {
				return none;
			}
			const root =
				"readFromFolder" in plugin &&
				typeof plugin.readFromFolder === "string" &&
				isAbsolute(plugin.readFromFolder)
					? plugin.readFromFolder
					: plugin.installPath;
			const name = plugin.id.split("@")[0];
			// These namespaces belong to Cyrus and may contain scoped skills.
			if (
				!name ||
				name.includes(":") ||
				name === "cyrus-skills" ||
				name === "user-skills"
			) {
				return none;
			}

			try {
				const skillsDir = join(root, "skills");
				const entries = await readdir(skillsDir, { withFileTypes: true });
				const skills = (
					await Promise.all(
						entries.map(async (entry) => {
							if (
								entry.name.includes(":") ||
								(!entry.isDirectory() && !entry.isSymbolicLink())
							) {
								return null;
							}
							const file = await stat(
								join(skillsDir, entry.name, "SKILL.md"),
							).catch(() => null);
							return file?.isFile() ? `${name}:${entry.name}` : null;
						}),
					)
				).filter((skill): skill is string => skill !== null);
				return [skills.length > 0 ? root : "", skills];
			} catch {
				return none;
			}
		}),
	);
	return {
		skills: [...new Set(found.flatMap(([, skills]) => skills))].sort(),
		roots: [...new Set(found.map(([root]) => root).filter(Boolean))].sort(),
	};
}
