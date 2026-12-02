#!/usr/bin/env bash
# Adiciona um repo do Azure Repos ao config do Cyrus sem precisar do Linear
# (só para testar o fluxo de comentário em PR).
# Uso (dentro do container): ado-dev-add-repo <url-do-clone-ado> [base-branch]
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Uso: ado-dev-add-repo <url-do-clone-ado> [base-branch]" >&2
  exit 1
fi
: "${AZURE_DEVOPS_PAT:?AZURE_DEVOPS_PAT não está definido no .env}"

node --input-type=module - "$1" "${2:-}" "${CYRUS_HOME:-$HOME/.cyrus}" <<'EOF'
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	AZURE_DEVOPS_CREDENTIAL_HELPER,
	AZURE_DEVOPS_CREDENTIAL_KEYS,
	ensureAzureDevOpsCredentialHelper,
	formatAzureDevOpsUrl,
	parseAzureDevOpsUrl,
} from "/opt/cyrus-src/packages/azure-devops-event-transport/dist/index.js";

const [url, baseArg, home] = process.argv.slice(2);
const ref = parseAzureDevOpsUrl(url);
if (!ref) {
	console.error(`Não é uma URL do Azure DevOps: ${url}`);
	process.exit(1);
}

const reposDir = join(home, "repos");
const repositoryPath = join(reposDir, ref.repo);
mkdirSync(reposDir, { recursive: true });

if (!existsSync(repositoryPath)) {
	console.log(`Clonando ${formatAzureDevOpsUrl(ref)} ...`);
	execFileSync(
		"git",
		[
			...AZURE_DEVOPS_CREDENTIAL_KEYS.flatMap((key) => [
				"-c",
				`${key}=`,
				"-c",
				`${key}=${AZURE_DEVOPS_CREDENTIAL_HELPER}`,
			]),
			"clone",
			url,
			repositoryPath,
		],
		{ stdio: "inherit" },
	);
}
ensureAzureDevOpsCredentialHelper(repositoryPath);

let baseBranch = baseArg;
if (!baseBranch) {
	try {
		baseBranch = execFileSync(
			"git",
			["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
			{ cwd: repositoryPath, encoding: "utf8" },
		)
			.trim()
			.replace(/^origin\//, "");
	} catch {
		baseBranch = "main";
	}
}

const configPath = join(home, "config.json");
const config = existsSync(configPath)
	? JSON.parse(readFileSync(configPath, "utf8"))
	: { repositories: [] };
config.repositories ??= [];
const azureDevOpsUrl = formatAzureDevOpsUrl(ref);
if (config.repositories.some((r) => r.azureDevOpsUrl === azureDevOpsUrl)) {
	console.log("Repo já está no config.json.");
} else {
	config.repositories.push({
		id: randomUUID(),
		name: ref.repo,
		repositoryPath,
		baseBranch,
		workspaceBaseDir: join(home, "worktrees"),
		// Placeholder: o fluxo de PR exige o campo, mas não usa o Linear.
		linearWorkspaceId: "ado-dev-placeholder",
		isActive: true,
		routingLabels: [],
		azureDevOpsUrl,
	});
	writeFileSync(configPath, JSON.stringify(config, null, "\t"));
	console.log(`Adicionado: ${ref.repo} (base ${baseBranch})`);
}
console.log("Reinicie o container para o Cyrus carregar o repo.");
EOF
