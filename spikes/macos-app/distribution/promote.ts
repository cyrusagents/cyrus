#!/usr/bin/env bun
// Approve one Cyrus for Mac installer for a download URL, only after
// verification. The only writer of worker/channels.json.
//
//   bun promote.ts --channel staging|production --arch apple-silicon|intel --tag mac-v<version> \
//                  [--local <dir with dmg + manifest.json>] [--channels <path>]
//
// GitHub mode (default) checks the release in cyrusagents/cyrus: tag namespace
// mac-v*, prerelease state per channel, never marked repository "latest" (the
// CLI owns latest), manifest provenance commit == tag commit, clean tree for
// production; then downloads the assets and runs verify-artifact.sh.
// --local verifies local files (no GitHub release yet) for evidence/dry runs.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { $ } from "bun";

const REPO = "cyrusagents/cyrus";
const args = Object.fromEntries(
	process.argv
		.slice(2)
		.reduce<string[][]>(
			(acc, a, i, all) =>
				a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1] ?? ""]] : acc,
			[],
		),
);
const { channel, arch, tag } = args;
const here = import.meta.dir;
const channelsPath = args.channels || join(here, "worker/channels.json");
const fail = (msg: string): never => {
	console.error(`REFUSED: ${msg}`);
	process.exit(1);
};
if (channel !== "staging" && channel !== "production")
	fail("--channel staging|production");
if (arch !== "apple-silicon" && arch !== "intel")
	fail("--arch apple-silicon|intel");
if (!tag?.startsWith("mac-v"))
	fail("tags must be mac-v<version> (the CLI owns v*)");
const version = tag.slice("mac-v".length);
if (channel === "staging" && !version.includes("-staging"))
	fail("staging versions must contain -staging");
if (channel === "production" && version.includes("-"))
	fail("production versions cannot be prereleases");

let dir: string;
let gitCommit: string | null = null;
if (args.local) {
	dir = args.local;
	console.log(`local mode: ${dir} (no GitHub release checks)`);
} else {
	const release = JSON.parse(
		await $`gh api repos/${REPO}/releases/tags/${tag}`.text(),
	);
	if (release.draft) fail("release is a draft");
	if (channel === "staging" && !release.prerelease)
		fail("staging artifacts must be on a prerelease");
	if (channel === "production" && release.prerelease)
		fail("production artifacts cannot be on a prerelease");
	const latest = JSON.parse(
		await $`gh api repos/${REPO}/releases/latest`.text(),
	);
	if (latest.tag_name === tag)
		fail(
			"a Mac release must not be the repository's latest release (the CLI's)",
		);
	const ref = JSON.parse(
		await $`gh api repos/${REPO}/git/ref/tags/${tag}`.text(),
	);
	gitCommit =
		ref.object.type === "tag"
			? JSON.parse(
					await $`gh api repos/${REPO}/git/tags/${ref.object.sha}`.text(),
				).object.sha
			: ref.object.sha;
	dir = mkdtempSync(join(tmpdir(), "cyrus-promote-"));
	await $`gh release download ${tag} -R ${REPO} -D ${dir} -p ${`manifest-${arch}.json`} -p ${`*-${arch}.dmg`}`.quiet();
	await $`mv ${join(dir, `manifest-${arch}.json`)} ${join(dir, "manifest.json")}`;
}
const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
if (manifest.channel !== channel)
	fail(`manifest channel ${manifest.channel} != ${channel}`);
if (manifest.architecture !== arch)
	fail(`manifest architecture ${manifest.architecture} != ${arch}`);
if (manifest.version !== version)
	fail(`manifest version ${manifest.version} != tag ${version}`);
if (gitCommit && manifest.provenance?.gitCommit !== gitCommit)
	fail(
		`manifest commit ${manifest.provenance?.gitCommit} != tag commit ${gitCommit}`,
	);
if (channel === "production" && manifest.provenance?.gitDirty !== false)
	fail("production builds must come from a clean tree");
const dmg = join(dir, manifest.file);
const verify =
	await $`${join(here, "verify-artifact.sh")} ${dmg} ${join(dir, "manifest.json")}`
		.nothrow()
		.quiet();
process.stdout.write(verify.stdout.toString());
if (verify.exitCode !== 0) fail("verify-artifact.sh failed");

const entry = {
	version,
	tag,
	file: basename(dmg),
	size: manifest.size,
	sha256: manifest.sha256,
	url: `https://github.com/${REPO}/releases/download/${tag}/${manifest.file}`,
	gitCommit: manifest.provenance.gitCommit,
	verifiedAt: new Date().toISOString(),
};
const channels = JSON.parse(readFileSync(channelsPath, "utf8"));
if (channel === "production") channels.production[arch] = entry;
else
	channels.staging[version] = {
		...(channels.staging[version] ?? {}),
		[arch]: entry,
	};
writeFileSync(channelsPath, `${JSON.stringify(channels, null, 2)}\n`);
console.log(
	`APPROVED ${channel} ${arch} ${version} -> ${entry.url} (written to ${channelsPath}; deploy the worker to take effect)`,
);
