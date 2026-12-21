import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { checkoutLinearPullRequest } from "../src/linear-pr-worktree.js";

vi.mock("../src/linear-pull-request-session.js", () => ({
	matchesRemote: (remote: string) => remote.endsWith("/upstream"),
}));
it("checks out only the fetched PR head on a fresh clone and preserves local changes", async () => {
	const root = mkdtempSync(join(tmpdir(), "pr-checkout-"));
	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
	try {
		const source = join(root, "upstream"),
			repositoryPath = join(root, "clone");
		git(root, "init", "-b", "main", source);
		git(source, "config", "user.email", "test@example.com");
		git(source, "config", "user.name", "Test");
		git(source, "config", "commit.gpgsign", "false");
		git(source, "commit", "--allow-empty", "-m", "base");
		git(root, "clone", source, repositoryPath);
		git(source, "switch", "-c", "feature/test");
		git(source, "commit", "--allow-empty", "-m", "head");
		const pr = {
			provider: "github" as const,
			host: "github.com",
			headRef: "feature/test",
			headSha: git(source, "rev-parse", "HEAD"),
			fullName: "example/app",
			number: 10,
		};
		const repo = { repositoryPath, workspaceBaseDir: root };
		const workspace = await checkoutLinearPullRequest(repo, pr);
		expect(git(workspace.path, "rev-parse", "HEAD")).toBe(pr.headSha);
		expect(git(workspace.path, "branch", "--show-current")).toBe(pr.headRef);
		expect(git(repositoryPath, "branch", "--show-current")).toBe("main");
		expect(workspace.finishSetup).toBeDefined();
		// Simulate Stop between checkout and setup, then retry in a new session.
		const retry = await checkoutLinearPullRequest(repo, pr);
		expect(retry.finishSetup).toBeDefined();
		const invalidIndex = join(root, "invalid-index");
		writeFileSync(invalidIndex, "invalid");
		vi.stubEnv("GIT_INDEX_FILE", invalidIndex);
		try {
			await expect(retry.finishSetup?.()).rejects.toThrow("Git status failed");
		} finally {
			vi.unstubAllEnvs();
		}
		const generated = join(retry.path, "setup.log");
		writeFileSync(generated, "initialized");
		await retry.finishSetup?.(false);
		git(source, "commit", "--allow-empty", "-m", "advance during setup");
		const advanced = { ...pr, headSha: git(source, "rev-parse", "HEAD") };
		await expect(checkoutLinearPullRequest(repo, advanced)).rejects.toThrow(
			"Setup output blocks update",
		);
		expect(git(workspace.path, "rev-parse", "HEAD")).toBe(pr.headSha);
		rmSync(generated);
		pr.headSha = advanced.headSha;
		const recovered = await checkoutLinearPullRequest(repo, pr);
		writeFileSync(generated, "initialized");
		expect(recovered.finishSetup).toBeDefined();
		await recovered.finishSetup?.();
		expect(
			(await checkoutLinearPullRequest(repo, pr)).finishSetup,
		).toBeUndefined();
		writeFileSync(generated, "edited later");
		await expect(checkoutLinearPullRequest(repo, pr)).rejects.toThrow(
			"Worktree changed",
		);
		rmSync(generated);
		git(source, "commit", "--allow-empty", "-m", "advance");
		pr.headSha = git(source, "rev-parse", "HEAD");
		expect(
			(await checkoutLinearPullRequest(repo, pr, workspace.path)).finishSetup,
		).toBeUndefined();
		expect(git(workspace.path, "rev-parse", "HEAD")).toBe(pr.headSha);
		git(repositoryPath, "worktree", "remove", workspace.path);
		git(source, "commit", "--allow-empty", "-m", "advance again");
		pr.headSha = git(source, "rev-parse", "HEAD");
		expect(
			(await checkoutLinearPullRequest(repo, pr)).finishSetup,
		).toBeDefined();
		expect(git(workspace.path, "rev-parse", "HEAD")).toBe(pr.headSha);
		git(
			workspace.path,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.org",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			"local",
		);
		const local = git(workspace.path, "rev-parse", "HEAD");
		await expect(
			checkoutLinearPullRequest(repo, pr, workspace.path),
		).rejects.toThrow("Local branch diverged");
		git(source, "commit", "--allow-empty", "-m", "remote");
		pr.headSha = git(source, "rev-parse", "HEAD");
		await expect(
			checkoutLinearPullRequest(repo, pr, workspace.path),
		).rejects.toThrow("Local branch diverged");
		expect(git(workspace.path, "rev-parse", "HEAD")).toBe(local);
		writeFileSync(join(workspace.path, "keep.txt"), "pending");
		await expect(
			checkoutLinearPullRequest(repo, pr, workspace.path),
		).rejects.toThrow("Worktree changed");
		expect(git(workspace.path, "status", "--porcelain")).toContain("keep.txt");
		await expect(
			checkoutLinearPullRequest(repo, { ...pr, headSha: "0".repeat(40) }),
		).rejects.toThrow("PR head changed");
		git(repositoryPath, "remote", "set-url", "--push", "origin", "other");
		await expect(checkoutLinearPullRequest(repo, pr)).rejects.toThrow(
			"Unexpected origin",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
