# Azure DevOps (Azure Repos) como git host — Implementation Plan

> **For agentic workers:** REQUIRED: Use superpowers:subagent-driven-development (if subagents available) or superpowers:executing-plans to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cyrus passa a trabalhar com repositórios do Azure Repos (Azure DevOps Services): faz fetch/push, abre e atualiza PRs pelas MCP tools portadas do `microsoft/azure-devops-mcp`, e responde a comentários que mencionam o bot em PRs.

**Architecture:** Pacote novo `packages/azure-devops-event-transport` (client REST com `fetch`, MCP server stdio, transport de webhook, credential helper), no formato do `plane-event-transport`. O `edge-worker` injeta o MCP server por repositório, roteia comentários de PR via um `AzureDevOpsPrCommentRouter` puro e testável, e espelha o fluxo GitLab para sessão + resposta.

**Tech Stack:** TypeScript (tsgo), pnpm workspace, Vitest, Fastify, `@modelcontextprotocol/sdk`, zod 4, Azure DevOps REST API 7.1.

**Spec:** `docs/superpowers/specs/2026-12-01-azure-devops-repos-design.md`

---

## Regras para quem executa

- **NÃO COMMITAR.** O usuário proíbe commits automáticos. Onde o fluxo TDD diria "commit", este plano tem um passo **Checkpoint**: rodar `git status --short` e conferir que só os arquivos da task mudaram. Commits só quando o usuário pedir.
- Formatação: Biome com **tabs** (veja `biome.json`). Rode `pnpm biome check --write <arquivos>` ao fim de cada task.
- Imports relativos em pacotes usam sufixo `.js` (ESM NodeNext).
- Comentários de código em inglês, no estilo dos arquivos vizinhos.
- Comandos assumem o diretório raiz do repo: `C:\Users\atsouza\Desktop\fabricaTest\cyrus-src` (Git Bash).
- Antes da Task 1, rode `pnpm install` uma vez se `node_modules` não existir.

## Mapa de arquivos

**Criar — `packages/azure-devops-event-transport/`**

| Arquivo | Responsabilidade |
|---|---|
| `package.json`, `tsconfig.json` | scaffold (cópia do formato do `gitlab-event-transport`) |
| `src/azure-devops-url.ts` | parse/normalização de URLs de repo ADO, match de tag |
| `src/AzureDevOpsTokenProvider.ts` | interface de auth + `PatTokenProvider` |
| `src/AzureDevOpsApiClient.ts` | REST client (`fetch`), erros, retry |
| `src/types.ts` | tipos de recursos REST e do payload do webhook |
| `src/azure-devops-webhook-utils.ts` | extratores puros do payload |
| `src/AzureDevOpsEventTransport.ts` | `POST /azure-devops-webhook` + verificação do secret |
| `src/AzureDevOpsCommentService.ts` | like + reply em thread |
| `src/marker.ts` | `CYRUS_PR_MARKER` + `appendMarker` (cópia sincronizada com `PrMarkerHook`) |
| `src/git-credential-helper.ts` | instala credential helper local nos repos ADO |
| `src/mcp/AzureDevOpsToolsServer.ts` | 4 MCP tools portadas + `azureDevOpsToolsMcpServerConfig` |
| `src/mcp/stdio.ts` | entry stdio do MCP server |
| `src/index.ts` | exports públicos |
| `test/fakeAzureDevOps.ts` | fake de `fetch` para testes |
| `test/*.test.ts` | testes por unidade |

**Criar — `packages/edge-worker/`**

| Arquivo | Responsabilidade |
|---|---|
| `src/AzureDevOpsPrCommentRouter.ts` | decisão pura "ignorar vs iniciar sessão" para um comentário de PR, com dedupe |
| `test/AzureDevOpsPrCommentRouter.test.ts` | testes da decisão |
| `test/McpConfigService.azure-devops.test.ts` | injeção do MCP server |

**Modificar**

| Arquivo | Mudança |
|---|---|
| `packages/core/src/config-schemas.ts:366` | `azureDevOpsUrl` |
| `packages/core/src/allowed-tools-defaults.ts` | `mcp__azure-devops` nas listas Linear e GitHub |
| `packages/edge-worker/package.json`, `apps/cli/package.json` | dependência do pacote novo |
| `packages/edge-worker/src/McpConfigService.ts` | `getRepositoryMcpServers` + parâmetro `repositoryIds` |
| `packages/edge-worker/src/RunnerConfigBuilder.ts:33-38,447` | interface + passar ids da sessão |
| `packages/edge-worker/src/AgentSessionManager.ts:150-159` | `"azure-devops"` no union de platform |
| `packages/edge-worker/src/EdgeWorker.ts` | wiring completo (transport, handler, reply, contexto, helper) |
| `packages/edge-worker/src/hooks/PrMarkerHook.ts:34` | comentário de sincronização do `appendMarker` |
| `packages/edge-worker/src/RepositoryRouter.ts:425-432,659,750` | match por `azureDevOpsUrl` |
| `packages/edge-worker/src/PromptBuilder.ts:611-646` | `<azure_devops_url>` e identificador de repo |
| `packages/edge-worker/test/RepositoryRouter.test.ts` | builder `withAzureDevOpsUrl` + casos |
| `packages/edge-worker/test/prompt-assembly.routing-context.test.ts` | prompt completo com `<azure_devops_url>` |
| `apps/cli/src/commands/SelfAddRepoCommand.ts:238,266-271` | detectar URL ADO, clonar com helper |
| `skills/verify-and-ship/SKILL.md:82-108` | ramo Azure DevOps |
| `docs/GIT_AZURE_DEVOPS.md` (novo), `docs/CONFIG_FILE.md`, `CHANGELOG.md` | documentação |

**Verificado e sem mudança:** `SlackChatAdapter.ts:290`, `ZulipChatAdapter.ts:256` e `ActivityPoster.ts:126` falam de `[repo=repo-name]` de forma genérica, sem citar `githubUrl`/`gitlabUrl` — nada a alterar (regra 8 do `CLAUDE.md` atendida pelo `PromptBuilder`). `packages/core/src/trusted-domains.ts` já contém `dev.azure.com` e `visualstudio.com`. `packages/config-updater/src/handlers/repository.ts` é o caminho do cyrus-hosted (cloud), fora de escopo (spec: sem modo CYHOST).

---

## Chunk 1: Pacote base — URL, auth e REST client

### Task 1: Scaffold do pacote

**Files:**
- Create: `packages/azure-devops-event-transport/package.json`
- Create: `packages/azure-devops-event-transport/tsconfig.json`
- Create: `packages/azure-devops-event-transport/src/index.ts` (temporário, completado na Task 11)

- [ ] **Step 1: Criar `package.json`**

```json
{
	"name": "cyrus-azure-devops-event-transport",
	"version": "0.2.86",
	"description": "Azure DevOps (Azure Repos) webhook transport, REST client and MCP tools for Cyrus",
	"repository": {
		"type": "git",
		"url": "git+https://github.com/cyrusagents/cyrus.git",
		"directory": "packages/azure-devops-event-transport"
	},
	"type": "module",
	"main": "dist/index.js",
	"types": "dist/index.d.ts",
	"files": [
		"dist"
	],
	"scripts": {
		"build": "tsgo",
		"dev": "tsgo --watch",
		"typecheck": "tsgo --noEmit",
		"test": "vitest",
		"test:run": "vitest run --passWithNoTests"
	},
	"dependencies": {
		"@modelcontextprotocol/sdk": "^1.32.2",
		"cyrus-core": "workspace:*",
		"fastify": "^5.12.7",
		"zod": "^4.6.7"
	},
	"devDependencies": {
		"@types/node": "^20.0.0",
		"@typescript/native-preview": "7.0.0-dev.20260707.2",
		"vitest": "^4.1.12"
	},
	"publishConfig": {
		"access": "public"
	}
}
```

- [ ] **Step 2: Criar `tsconfig.json`**

```json
{
	"extends": "../../tsconfig.base.json",
	"compilerOptions": {
		"outDir": "./dist",
		"rootDir": "./src",
		"module": "NodeNext",
		"moduleResolution": "NodeNext"
	},
	"include": ["src/**/*"],
	"exclude": ["node_modules", "dist", "**/*.test.ts"]
}
```

- [ ] **Step 3: Criar `src/index.ts` provisório**

```ts
export {};
```

- [ ] **Step 4: Instalar e compilar**

Run: `pnpm install && pnpm --filter cyrus-azure-devops-event-transport build`
Expected: install sem erro; build gera `packages/azure-devops-event-transport/dist/index.js`.

- [ ] **Step 5: Checkpoint (sem commit)**

Run: `git status --short`
Expected: `packages/azure-devops-event-transport/` novo e `pnpm-lock.yaml` modificado.

### Task 2: Parser de URL

**Files:**
- Create: `packages/azure-devops-event-transport/src/azure-devops-url.ts`
- Test: `packages/azure-devops-event-transport/test/azure-devops-url.test.ts`

- [ ] **Step 1: Escrever o teste que falha**

```ts
import { describe, expect, it } from "vitest";
import {
	azureDevOpsRepoMatchesTag,
	isAzureDevOpsUrl,
	parseAzureDevOpsUrl,
	sameAzureDevOpsRepo,
} from "../src/azure-devops-url.js";

describe("parseAzureDevOpsUrl", () => {
	it("parses a dev.azure.com clone URL", () => {
		expect(
			parseAzureDevOpsUrl("https://dev.azure.com/acme/Web/_git/frontend"),
		).toEqual({ org: "acme", project: "Web", repo: "frontend" });
	});

	it("parses the user@ form shown by the Clone button and strips .git", () => {
		expect(
			parseAzureDevOpsUrl("https://acme@dev.azure.com/acme/Web/_git/frontend.git"),
		).toEqual({ org: "acme", project: "Web", repo: "frontend" });
	});

	it("decodes project names with spaces", () => {
		expect(
			parseAzureDevOpsUrl("https://dev.azure.com/acme/My%20Project/_git/api"),
		).toEqual({ org: "acme", project: "My Project", repo: "api" });
	});

	it("parses legacy visualstudio.com URLs, with and without DefaultCollection", () => {
		expect(
			parseAzureDevOpsUrl("https://acme.visualstudio.com/Web/_git/frontend"),
		).toEqual({ org: "acme", project: "Web", repo: "frontend" });
		expect(
			parseAzureDevOpsUrl(
				"https://acme.visualstudio.com/DefaultCollection/Web/_git/frontend",
			),
		).toEqual({ org: "acme", project: "Web", repo: "frontend" });
	});

	it("returns null for non Azure DevOps URLs", () => {
		expect(parseAzureDevOpsUrl("https://github.com/acme/frontend")).toBeNull();
		expect(parseAzureDevOpsUrl("https://dev.azure.com/acme/Web")).toBeNull();
		expect(parseAzureDevOpsUrl(undefined)).toBeNull();
		expect(isAzureDevOpsUrl("https://gitlab.com/a/b")).toBe(false);
		expect(parseAzureDevOpsUrl("https://dev.azure.com/acme/%E0/_git/r")).toBeNull();
	});
});

describe("sameAzureDevOpsRepo", () => {
	it("matches the same repo across URL forms, case-insensitively", () => {
		expect(
			sameAzureDevOpsRepo(
				"https://acme@dev.azure.com/acme/web/_git/Frontend",
				"https://dev.azure.com/ACME/Web/_git/frontend",
			),
		).toBe(true);
		expect(
			sameAzureDevOpsRepo(
				"https://acme.visualstudio.com/Web/_git/frontend",
				"https://dev.azure.com/acme/Web/_git/frontend",
			),
		).toBe(true);
	});

	it("does not match different repos or unparseable URLs", () => {
		expect(
			sameAzureDevOpsRepo(
				"https://dev.azure.com/acme/Web/_git/frontend",
				"https://dev.azure.com/acme/Web/_git/backend",
			),
		).toBe(false);
		expect(sameAzureDevOpsRepo("nope", "nope")).toBe(false);
	});
});

describe("azureDevOpsRepoMatchesTag", () => {
	const url = "https://dev.azure.com/acme/Web/_git/frontend";
	it("matches repo, project/repo and org/project/repo tags", () => {
		expect(azureDevOpsRepoMatchesTag(url, "frontend")).toBe(true);
		expect(azureDevOpsRepoMatchesTag(url, "web/frontend")).toBe(true);
		expect(azureDevOpsRepoMatchesTag(url, "acme/Web/frontend")).toBe(true);
	});
	it("does not match partial names", () => {
		expect(azureDevOpsRepoMatchesTag(url, "front")).toBe(false);
		expect(azureDevOpsRepoMatchesTag(undefined, "frontend")).toBe(false);
	});
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm --filter cyrus-azure-devops-event-transport test:run`
Expected: FAIL — `Cannot find module '../src/azure-devops-url.js'`.

- [ ] **Step 3: Implementar**

```ts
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
	/^https?:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/?#]+)/i;
const VISUALSTUDIO_URL =
	/^https?:\/\/(?:[^@/]+@)?([^./@]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\/([^/?#]+)/i;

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
```

- [ ] **Step 4: Rodar e ver passar**

Run: `pnpm --filter cyrus-azure-devops-event-transport test:run`
Expected: PASS (todos os casos de `azure-devops-url.test.ts`).

- [ ] **Step 5: Checkpoint (sem commit)** — `git status --short`.

### Task 3: Token provider

**Files:**
- Create: `packages/azure-devops-event-transport/src/AzureDevOpsTokenProvider.ts`
- Test: `packages/azure-devops-event-transport/test/AzureDevOpsTokenProvider.test.ts`

- [ ] **Step 1: Teste que falha**

```ts
import { describe, expect, it } from "vitest";
import { PatTokenProvider } from "../src/AzureDevOpsTokenProvider.js";

describe("PatTokenProvider", () => {
	it("builds a Basic header with an empty user and the PAT as password", async () => {
		const header = await new PatTokenProvider(" my-pat ").getAuthHeader();
		expect(header).toBe(`Basic ${Buffer.from(":my-pat").toString("base64")}`);
	});

	it("rejects an empty PAT", () => {
		expect(() => new PatTokenProvider("  ")).toThrow("Azure DevOps PAT is empty");
	});
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm --filter cyrus-azure-devops-event-transport exec vitest run AzureDevOpsTokenProvider`
Expected: FAIL — módulo não encontrado.

- [ ] **Step 3: Implementar**

```ts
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
```

- [ ] **Step 4: Rodar e ver passar** — mesmo comando, Expected: PASS.

- [ ] **Step 5: Checkpoint (sem commit)**

### Task 4: Tipos REST

**Files:**
- Create: `packages/azure-devops-event-transport/src/types.ts`

Só tipos; validados pelo typecheck das tasks seguintes.

- [ ] **Step 1: Criar `types.ts`**

```ts
import type { FastifyInstance } from "fastify";

// ============================================================================
// REST resources (subset of the Azure DevOps Git API 7.1 we use)
// ============================================================================

export interface AzureDevOpsIdentityRef {
	id: string;
	displayName?: string;
	uniqueName?: string;
}

export interface AzureDevOpsRepository {
	id: string;
	name: string;
	remoteUrl?: string;
	webUrl?: string;
	project: { id?: string; name: string };
}

export type AzureDevOpsPullRequestStatus =
	| "active"
	| "abandoned"
	| "completed"
	| "all";

export interface AzureDevOpsPullRequest {
	pullRequestId: number;
	title: string;
	description?: string;
	status: AzureDevOpsPullRequestStatus;
	isDraft?: boolean;
	sourceRefName: string;
	targetRefName: string;
	createdBy?: AzureDevOpsIdentityRef;
	repository: AzureDevOpsRepository;
	url?: string;
}

export type AzureDevOpsThreadStatus =
	| "active"
	| "fixed"
	| "wontFix"
	| "closed"
	| "byDesign"
	| "pending";

export interface AzureDevOpsComment {
	id: number;
	parentCommentId?: number;
	content?: string;
	commentType?: string;
	author?: AzureDevOpsIdentityRef;
	publishedDate?: string;
	isDeleted?: boolean;
}

export interface AzureDevOpsThread {
	id: number;
	status?: AzureDevOpsThreadStatus;
	comments: AzureDevOpsComment[];
	isDeleted?: boolean;
}

export interface AzureDevOpsIdentity {
	id: string;
	displayName: string;
}

export interface AzureDevOpsListResponse<T> {
	count: number;
	value: T[];
}

// ============================================================================
// Service hook payload: "Pull request commented on"
// ============================================================================

export const PR_COMMENT_EVENT_TYPE = "ms.vss-code.git-pullrequest-comment-event";

export interface AzureDevOpsPrCommentPayload {
	eventType: string;
	resource: {
		comment: AzureDevOpsComment & {
			_links?: {
				self?: { href: string };
				threads?: { href: string };
			};
		};
		pullRequest: {
			pullRequestId: number;
			title?: string;
			sourceRefName: string;
			targetRefName: string;
			repository: AzureDevOpsRepository;
		};
	};
}

// ============================================================================
// Transport
// ============================================================================

export interface AzureDevOpsEventTransportConfig {
	fastifyServer: FastifyInstance;
	/** Expected value of the X-Cyrus-Webhook-Secret header */
	secret: string;
}

export interface AzureDevOpsEventTransportEvents {
	event: (payload: AzureDevOpsPrCommentPayload) => void;
	error: (error: Error) => void;
}
```

- [ ] **Step 2: Typecheck**

Run: `pnpm --filter cyrus-azure-devops-event-transport typecheck`
Expected: sem erros.

- [ ] **Step 3: Checkpoint (sem commit)**

## Chunk 1b: REST client

### Task 5: REST client

**Files:**
- Create: `packages/azure-devops-event-transport/src/AzureDevOpsApiClient.ts`
- Create: `packages/azure-devops-event-transport/test/fakeAzureDevOps.ts`
- Test: `packages/azure-devops-event-transport/test/AzureDevOpsApiClient.test.ts`

- [ ] **Step 1: Criar o fake de `fetch`**

```ts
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
	const fetchImpl = vi.fn(async (input: URL | string, init: RequestInit = {}) => {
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
	});
	const api = new AzureDevOpsApiClient({
		org: ORG,
		tokenProvider: new PatTokenProvider(PAT),
		fetch: fetchImpl as unknown as typeof fetch,
		retryDelayMs: 0,
	});
	return { api, calls, fetchImpl };
}
```

- [ ] **Step 2: Escrever os testes que falham**

```ts
import { describe, expect, it } from "vitest";
import {
	AzureDevOpsApiClient,
	AzureDevOpsApiError,
} from "../src/AzureDevOpsApiClient.js";
import { PatTokenProvider } from "../src/AzureDevOpsTokenProvider.js";
import { fakeAzureDevOps, PAT } from "./fakeAzureDevOps.js";

const GIT = "/Web/_apis/git/repositories/repo-1";

describe("AzureDevOpsApiClient", () => {
	it("sends Basic auth and api-version 7.1 to dev.azure.com", async () => {
		const { api, calls } = fakeAzureDevOps({
			[`GET ${GIT}/pullrequests/7`]: { pullRequestId: 7, title: "T" },
		});
		const pr = await api.getPullRequest("Web", "repo-1", 7);
		expect(pr.pullRequestId).toBe(7);
		expect(calls[0]!.url.origin).toBe("https://dev.azure.com");
		expect(calls[0]!.url.searchParams.get("api-version")).toBe("7.1");
		expect(calls[0]!.headers.Authorization).toBe(
			`Basic ${Buffer.from(`:${PAT}`).toString("base64")}`,
		);
	});

	it("uses 7.1-preview for connectionData and maps the identity", async () => {
		const { api, calls } = fakeAzureDevOps({
			"GET /_apis/connectionData": {
				authenticatedUser: { id: "bot-guid", providerDisplayName: "Cyrus Bot" },
			},
		});
		expect(await api.getConnectionData()).toEqual({
			id: "bot-guid",
			displayName: "Cyrus Bot",
		});
		expect(calls[0]!.url.searchParams.get("api-version")).toBe("7.1-preview");
	});

	it("lists PRs by source branch and unwraps value", async () => {
		const { api, calls } = fakeAzureDevOps({
			[`GET ${GIT}/pullrequests`]: { count: 1, value: [{ pullRequestId: 3 }] },
		});
		const prs = await api.listPullRequests("Web", "repo-1", {
			sourceRefName: "refs/heads/feat/x",
			status: "active",
		});
		expect(prs).toEqual([{ pullRequestId: 3 }]);
		expect(calls[0]!.url.searchParams.get("searchCriteria.sourceRefName")).toBe(
			"refs/heads/feat/x",
		);
		expect(calls[0]!.url.searchParams.get("searchCriteria.status")).toBe("active");
	});

	it("creates a PR and a thread reply with the right bodies", async () => {
		const { api, calls } = fakeAzureDevOps({
			[`POST ${GIT}/pullrequests`]: { pullRequestId: 9 },
			[`POST ${GIT}/pullRequests/9/threads/4/comments`]: { id: 2 },
		});
		await api.createPullRequest("Web", "repo-1", {
			sourceRefName: "refs/heads/feat/x",
			targetRefName: "refs/heads/main",
			title: "Add x",
			description: "body",
			isDraft: true,
		});
		await api.createComment("Web", "repo-1", 9, 4, {
			content: "done",
			parentCommentId: 1,
		});
		expect(calls[0]!.body).toEqual({
			sourceRefName: "refs/heads/feat/x",
			targetRefName: "refs/heads/main",
			title: "Add x",
			description: "body",
			isDraft: true,
		});
		expect(calls[1]!.body).toEqual({
			content: "done",
			parentCommentId: 1,
			commentType: 1,
		});
	});

	it("keeps requests on dev.azure.com even for odd org names", async () => {
		const urls: URL[] = [];
		const api = new AzureDevOpsApiClient({
			org: "evil.com@x/..",
			tokenProvider: new PatTokenProvider(PAT),
			fetch: (async (input: URL | string) => {
				urls.push(new URL(String(input)));
				return new Response(JSON.stringify({ authenticatedUser: { id: "x" } }));
			}) as typeof fetch,
		});
		await api.getConnectionData();
		expect(urls[0]!.hostname).toBe("dev.azure.com");
	});

	it("retries once on 429 and then succeeds", async () => {
		let n = 0;
		const { api, fetchImpl } = fakeAzureDevOps({
			[`GET ${GIT}/pullrequests/7`]: () =>
				++n === 1
					? new Response("slow down", {
							status: 429,
							headers: { "Retry-After": "0" },
						})
					: new Response(JSON.stringify({ pullRequestId: 7 })),
		});
		await expect(api.getPullRequest("Web", "repo-1", 7)).resolves.toMatchObject({
			pullRequestId: 7,
		});
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("gives a PAT hint on 401 and never leaks the Authorization header", async () => {
		const { api } = fakeAzureDevOps({
			[`GET ${GIT}/pullrequests/7`]: new Response("nope", { status: 401 }),
		});
		const error = await api.getPullRequest("Web", "repo-1", 7).catch((e) => e);
		expect(error).toBeInstanceOf(AzureDevOpsApiError);
		expect(error.status).toBe(401);
		expect(error.message).toContain("PAT expired or missing");
		expect(error.message).not.toContain(Buffer.from(`:${PAT}`).toString("base64"));
		expect(error.message).not.toContain(PAT);
	});
});
```

Nota: a REST API aceita `pullrequests` e `pullRequests` (case-insensitive); o client usa `pullRequests` em sub-recursos (threads) e `pullrequests` na coleção, igual à documentação oficial. O fake compara o path exato, então os testes fixam essa grafia.

- [ ] **Step 3: Rodar e ver falhar**

Run: `pnpm --filter cyrus-azure-devops-event-transport exec vitest run AzureDevOpsApiClient`
Expected: FAIL — módulo não encontrado.

- [ ] **Step 4: Implementar o client**

```ts
import type { AzureDevOpsTokenProvider } from "./AzureDevOpsTokenProvider.js";
import type {
	AzureDevOpsComment,
	AzureDevOpsIdentity,
	AzureDevOpsListResponse,
	AzureDevOpsPullRequest,
	AzureDevOpsPullRequestStatus,
	AzureDevOpsThread,
	AzureDevOpsThreadStatus,
} from "./types.js";

const API_HOST = "dev.azure.com";
const API_VERSION = "7.1";
const MAX_RETRY_DELAY_MS = 10_000;

export class AzureDevOpsApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "AzureDevOpsApiError";
	}
}

export interface AzureDevOpsApiClientConfig {
	org: string;
	tokenProvider: AzureDevOpsTokenProvider;
	fetch?: typeof fetch;
	/** Delay before the single retry when the server sends no Retry-After. */
	retryDelayMs?: number;
}

export interface ListPullRequestsFilter {
	sourceRefName?: string;
	targetRefName?: string;
	status?: AzureDevOpsPullRequestStatus;
	top?: number;
}

export interface CreatePullRequestInput {
	sourceRefName: string;
	targetRefName: string;
	title: string;
	description: string;
	isDraft: boolean;
}

export interface UpdatePullRequestInput {
	title?: string;
	description?: string;
	targetRefName?: string;
	isDraft?: boolean;
}

interface RequestOptions {
	body?: unknown;
	query?: Record<string, string | number | undefined>;
	apiVersion?: string;
}

const enc = encodeURIComponent;

/**
 * Minimal Azure DevOps Services REST client for the Git pull request APIs
 * Cyrus needs. Every request goes to https://dev.azure.com/{org}; the
 * Authorization header is never sent anywhere else and never logged.
 */
export class AzureDevOpsApiClient {
	readonly org: string;
	private readonly tokenProvider: AzureDevOpsTokenProvider;
	private readonly fetchImpl: typeof fetch;
	private readonly retryDelayMs: number;

	constructor(config: AzureDevOpsApiClientConfig) {
		this.org = config.org;
		this.tokenProvider = config.tokenProvider;
		this.fetchImpl = config.fetch ?? fetch;
		this.retryDelayMs = config.retryDelayMs ?? 1000;
	}

	get baseUrl(): string {
		return `https://${API_HOST}/${enc(this.org)}`;
	}

	// ==========================================================================
	// Identity
	// ==========================================================================

	async getConnectionData(): Promise<AzureDevOpsIdentity> {
		const data = await this.request<{
			authenticatedUser: {
				id: string;
				providerDisplayName?: string;
				customDisplayName?: string;
			};
		}>("GET", "_apis/connectionData", { apiVersion: "7.1-preview" });
		const user = data.authenticatedUser;
		return {
			id: user.id,
			displayName: user.customDisplayName || user.providerDisplayName || "",
		};
	}

	// ==========================================================================
	// Pull requests
	// ==========================================================================

	getPullRequest(
		project: string,
		repoId: string,
		prId: number,
	): Promise<AzureDevOpsPullRequest> {
		return this.request("GET", this.git(project, repoId, `pullrequests/${prId}`));
	}

	async listPullRequests(
		project: string,
		repoId: string,
		filter: ListPullRequestsFilter = {},
	): Promise<AzureDevOpsPullRequest[]> {
		const res = await this.request<AzureDevOpsListResponse<AzureDevOpsPullRequest>>(
			"GET",
			this.git(project, repoId, "pullrequests"),
			{
				query: {
					"searchCriteria.sourceRefName": filter.sourceRefName,
					"searchCriteria.targetRefName": filter.targetRefName,
					"searchCriteria.status": filter.status,
					$top: filter.top,
				},
			},
		);
		return res.value;
	}

	createPullRequest(
		project: string,
		repoId: string,
		input: CreatePullRequestInput,
	): Promise<AzureDevOpsPullRequest> {
		return this.request("POST", this.git(project, repoId, "pullrequests"), {
			body: input,
		});
	}

	updatePullRequest(
		project: string,
		repoId: string,
		prId: number,
		patch: UpdatePullRequestInput,
	): Promise<AzureDevOpsPullRequest> {
		return this.request(
			"PATCH",
			this.git(project, repoId, `pullrequests/${prId}`),
			{ body: patch },
		);
	}

	// ==========================================================================
	// Threads and comments
	// ==========================================================================

	async listThreads(
		project: string,
		repoId: string,
		prId: number,
	): Promise<AzureDevOpsThread[]> {
		const res = await this.request<AzureDevOpsListResponse<AzureDevOpsThread>>(
			"GET",
			this.git(project, repoId, `pullRequests/${prId}/threads`),
		);
		return res.value;
	}

	async listComments(
		project: string,
		repoId: string,
		prId: number,
		threadId: number,
	): Promise<AzureDevOpsComment[]> {
		const res = await this.request<AzureDevOpsListResponse<AzureDevOpsComment>>(
			"GET",
			this.git(project, repoId, `pullRequests/${prId}/threads/${threadId}/comments`),
		);
		return res.value;
	}

	createThread(
		project: string,
		repoId: string,
		prId: number,
		input: { content: string; status?: AzureDevOpsThreadStatus },
	): Promise<AzureDevOpsThread> {
		return this.request(
			"POST",
			this.git(project, repoId, `pullRequests/${prId}/threads`),
			{
				body: {
					comments: [{ parentCommentId: 0, content: input.content, commentType: 1 }],
					status: input.status ?? "active",
				},
			},
		);
	}

	createComment(
		project: string,
		repoId: string,
		prId: number,
		threadId: number,
		input: { content: string; parentCommentId?: number },
	): Promise<AzureDevOpsComment> {
		return this.request(
			"POST",
			this.git(project, repoId, `pullRequests/${prId}/threads/${threadId}/comments`),
			{
				body: {
					content: input.content,
					parentCommentId: input.parentCommentId ?? 0,
					commentType: 1,
				},
			},
		);
	}

	updateThread(
		project: string,
		repoId: string,
		prId: number,
		threadId: number,
		input: { status: AzureDevOpsThreadStatus },
	): Promise<AzureDevOpsThread> {
		return this.request(
			"PATCH",
			this.git(project, repoId, `pullRequests/${prId}/threads/${threadId}`),
			{ body: input },
		);
	}

	async likeComment(
		project: string,
		repoId: string,
		prId: number,
		threadId: number,
		commentId: number,
	): Promise<void> {
		await this.request(
			"POST",
			this.git(
				project,
				repoId,
				`pullRequests/${prId}/threads/${threadId}/comments/${commentId}/likes`,
			),
		);
	}

	// ==========================================================================
	// Transport
	// ==========================================================================

	private git(project: string, repoId: string, rest: string): string {
		return `${enc(project)}/_apis/git/repositories/${enc(repoId)}/${rest}`;
	}

	private async request<T>(
		method: string,
		path: string,
		options: RequestOptions = {},
	): Promise<T> {
		const url = new URL(`${this.baseUrl}/${path}`);
		for (const [name, value] of Object.entries(options.query ?? {})) {
			if (value !== undefined) url.searchParams.set(name, String(value));
		}
		url.searchParams.set("api-version", options.apiVersion ?? API_VERSION);
		if (url.protocol !== "https:" || url.hostname !== API_HOST) {
			throw new Error(
				`Refusing to send Azure DevOps credentials to ${url.origin}`,
			);
		}

		const headers: Record<string, string> = {
			Authorization: await this.tokenProvider.getAuthHeader(),
			Accept: "application/json",
		};
		if (options.body !== undefined) {
			headers["Content-Type"] = "application/json";
		}
		const init: RequestInit = {
			method,
			headers,
			body: options.body === undefined ? undefined : JSON.stringify(options.body),
		};

		for (let attempt = 0; ; attempt++) {
			const res = await this.fetchImpl(url, init);
			if (res.ok) {
				const text = await res.text();
				return (text ? JSON.parse(text) : undefined) as T;
			}
			const retryable = res.status === 429 || res.status >= 500;
			if (retryable && attempt === 0) {
				await res.text().catch(() => undefined); // release the connection
				await sleep(this.retryDelay(res));
				continue;
			}
			throw await toError(method, url, res);
		}
	}

	private retryDelay(res: Response): number {
		const raw = res.headers.get("Retry-After");
		const seconds = raw === null ? Number.NaN : Number(raw);
		return Number.isFinite(seconds) && seconds >= 0
			? Math.min(seconds * 1000, MAX_RETRY_DELAY_MS)
			: this.retryDelayMs;
	}
}

async function toError(
	method: string,
	url: URL,
	res: Response,
): Promise<AzureDevOpsApiError> {
	const detail = (await res.text().catch(() => "")).slice(0, 500);
	const hint =
		res.status === 401 || res.status === 403
			? " (PAT expired or missing Code (Read & Write) / Pull Request Threads (Read & Write) scope)"
			: "";
	return new AzureDevOpsApiError(
		res.status,
		`Azure DevOps ${method} ${url.pathname} failed: ${res.status}${hint}${detail ? ` - ${detail}` : ""}`,
	);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
```

- [ ] **Step 5: Rodar e ver passar**

Run: `pnpm --filter cyrus-azure-devops-event-transport test:run`
Expected: PASS em todos os testes do pacote.

- [ ] **Step 6: Typecheck + lint**

Run: `pnpm --filter cyrus-azure-devops-event-transport typecheck && pnpm biome check --write packages/azure-devops-event-transport`
Expected: sem erros.

- [ ] **Step 7: Checkpoint (sem commit)**

---

## Chunk 2: Webhook — extratores, transport e comment service

### Task 6: Extratores do payload

**Files:**
- Create: `packages/azure-devops-event-transport/src/azure-devops-webhook-utils.ts`
- Create: `packages/azure-devops-event-transport/test/fixtures/pr-comment-event.json`
- Test: `packages/azure-devops-event-transport/test/azure-devops-webhook-utils.test.ts`

- [ ] **Step 1: Criar a fixture**

Formato do evento `ms.vss-code.git-pullrequest-comment-event` (documentação de service hooks do ADO), anonimizado. **Na validação manual (Task 24), capturar um payload real e substituir esta fixture** se algum campo divergir — em especial `_links`.

```json
{
	"subscriptionId": "00000000-0000-0000-0000-000000000001",
	"notificationId": 3,
	"id": "00000000-0000-0000-0000-000000000002",
	"eventType": "ms.vss-code.git-pullrequest-comment-event",
	"publisherId": "tfs",
	"resource": {
		"comment": {
			"id": 2,
			"parentCommentId": 1,
			"author": {
				"displayName": "Jamal Hartnett",
				"id": "54d125f7-69f7-4191-904f-c5b96b6261c8",
				"uniqueName": "jamal@acme.example"
			},
			"content": "@<6A3B1D2E-0000-4000-8000-0000000000BB> please add tests",
			"publishedDate": "2026-12-01T12:00:00Z",
			"commentType": "text",
			"_links": {
				"self": {
					"href": "https://dev.azure.com/acme/_apis/git/repositories/4bc14d40-c903-45e2-872e-0462c7748079/pullRequests/7/threads/11/comments/2"
				},
				"repository": {
					"href": "https://dev.azure.com/acme/_apis/git/repositories/4bc14d40-c903-45e2-872e-0462c7748079"
				},
				"threads": {
					"href": "https://dev.azure.com/acme/_apis/git/repositories/4bc14d40-c903-45e2-872e-0462c7748079/pullRequests/7/threads/11"
				}
			}
		},
		"pullRequest": {
			"repository": {
				"id": "4bc14d40-c903-45e2-872e-0462c7748079",
				"name": "frontend",
				"remoteUrl": "https://acme@dev.azure.com/acme/Web/_git/frontend",
				"project": {
					"id": "6ce954b1-ce1f-45d1-b94d-e6bf2464ba2c",
					"name": "Web"
				}
			},
			"pullRequestId": 7,
			"status": "active",
			"title": "Add login form",
			"sourceRefName": "refs/heads/feature/login",
			"targetRefName": "refs/heads/main"
		}
	}
}
```

- [ ] **Step 2: Teste que falha**

```ts
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	extractCommentAuthorId,
	extractCommentBody,
	extractCommentId,
	extractCommentType,
	extractPrId,
	extractPrTitle,
	extractProject,
	extractRepoId,
	extractRepoRemoteUrl,
	extractSourceBranch,
	extractTargetBranch,
	extractThreadId,
	isPullRequestComment,
	mentionsUser,
	stripMention,
} from "../src/azure-devops-webhook-utils.js";
import type { AzureDevOpsPrCommentPayload } from "../src/types.js";

function fixture(): AzureDevOpsPrCommentPayload {
	return JSON.parse(
		readFileSync(new URL("./fixtures/pr-comment-event.json", import.meta.url), "utf8"),
	);
}

const BOT = "6a3b1d2e-0000-4000-8000-0000000000bb";

describe("azure-devops-webhook-utils", () => {
	it("recognizes the PR comment event", () => {
		expect(isPullRequestComment(fixture())).toBe(true);
		expect(isPullRequestComment({ ...fixture(), eventType: "git.push" })).toBe(false);
		expect(isPullRequestComment({} as AzureDevOpsPrCommentPayload)).toBe(false);
	});

	it("extracts PR, repo and branch fields", () => {
		const p = fixture();
		expect(extractPrId(p)).toBe(7);
		expect(extractPrTitle(p)).toBe("Add login form");
		expect(extractRepoId(p)).toBe("4bc14d40-c903-45e2-872e-0462c7748079");
		expect(extractProject(p)).toBe("Web");
		expect(extractRepoRemoteUrl(p)).toBe(
			"https://acme@dev.azure.com/acme/Web/_git/frontend",
		);
		expect(extractSourceBranch(p)).toBe("feature/login");
		expect(extractTargetBranch(p)).toBe("main");
	});

	it("extracts comment fields", () => {
		const p = fixture();
		expect(extractCommentId(p)).toBe(2);
		expect(extractCommentType(p)).toBe("text");
		expect(extractCommentAuthorId(p)).toBe("54d125f7-69f7-4191-904f-c5b96b6261c8");
		expect(extractCommentBody(p)).toContain("please add tests");
	});

	it("reads the thread id from _links.threads, falling back to _links.self", () => {
		const p = fixture();
		expect(extractThreadId(p)).toBe(11);
		delete p.resource.comment._links!.threads;
		expect(extractThreadId(p)).toBe(11);
		delete p.resource.comment._links;
		expect(extractThreadId(p)).toBeNull();
	});

	it("detects and strips GUID mentions case-insensitively", () => {
		const body = extractCommentBody(fixture());
		expect(mentionsUser(body, BOT)).toBe(true);
		expect(mentionsUser(body, "someone-else")).toBe(false);
		expect(stripMention(body, BOT)).toBe("please add tests");
	});
});
```

- [ ] **Step 3: Rodar e ver falhar**

Run: `pnpm --filter cyrus-azure-devops-event-transport exec vitest run webhook-utils`
Expected: FAIL — módulo não encontrado.

- [ ] **Step 4: Implementar**

```ts
import {
	type AzureDevOpsPrCommentPayload,
	PR_COMMENT_EVENT_TYPE,
} from "./types.js";

const HEADS_PREFIX = "refs/heads/";

function stripHeads(ref: string | undefined): string {
	return ref?.startsWith(HEADS_PREFIX) ? ref.slice(HEADS_PREFIX.length) : (ref ?? "");
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Azure DevOps renders @mentions in comment text as `@<IDENTITY-GUID>`. */
function mentionPattern(userId: string): RegExp {
	return new RegExp(`@<${escapeRegExp(userId)}>`, "gi");
}

export function isPullRequestComment(
	payload: AzureDevOpsPrCommentPayload,
): boolean {
	return (
		payload?.eventType === PR_COMMENT_EVENT_TYPE &&
		payload.resource?.comment != null &&
		payload.resource?.pullRequest != null
	);
}

export function extractPrId(p: AzureDevOpsPrCommentPayload): number {
	return p.resource.pullRequest.pullRequestId;
}

export function extractPrTitle(p: AzureDevOpsPrCommentPayload): string {
	return p.resource.pullRequest.title ?? "";
}

export function extractRepoId(p: AzureDevOpsPrCommentPayload): string {
	return p.resource.pullRequest.repository.id;
}

export function extractProject(p: AzureDevOpsPrCommentPayload): string {
	return p.resource.pullRequest.repository.project.name;
}

export function extractRepoRemoteUrl(p: AzureDevOpsPrCommentPayload): string {
	return p.resource.pullRequest.repository.remoteUrl ?? "";
}

export function extractSourceBranch(p: AzureDevOpsPrCommentPayload): string {
	return stripHeads(p.resource.pullRequest.sourceRefName);
}

export function extractTargetBranch(p: AzureDevOpsPrCommentPayload): string {
	return stripHeads(p.resource.pullRequest.targetRefName);
}

export function extractCommentId(p: AzureDevOpsPrCommentPayload): number {
	return p.resource.comment.id;
}

export function extractCommentType(p: AzureDevOpsPrCommentPayload): string {
	return p.resource.comment.commentType ?? "text";
}

export function extractCommentBody(p: AzureDevOpsPrCommentPayload): string {
	return p.resource.comment.content ?? "";
}

export function extractCommentAuthorId(p: AzureDevOpsPrCommentPayload): string {
	return p.resource.comment.author?.id ?? "";
}

/**
 * The comment event carries no top-level thread id; it lives in the
 * `/threads/{id}` segment of the comment's links.
 */
export function extractThreadId(p: AzureDevOpsPrCommentPayload): number | null {
	const links = p.resource.comment._links;
	for (const href of [links?.threads?.href, links?.self?.href]) {
		const match = href?.match(/\/threads\/(\d+)/);
		if (match) return Number(match[1]);
	}
	return null;
}

export function mentionsUser(body: string, userId: string): boolean {
	return mentionPattern(userId).test(body);
}

export function stripMention(body: string, userId: string): string {
	return body.replace(mentionPattern(userId), " ").replace(/\s+/g, " ").trim();
}
```

- [ ] **Step 5: Rodar e ver passar** — mesmo comando, Expected: PASS.

- [ ] **Typecheck + lint:** `pnpm --filter cyrus-azure-devops-event-transport typecheck && pnpm biome check --write packages/azure-devops-event-transport` — Expected: sem erros.

- [ ] **Step 6: Checkpoint (sem commit)**

### Task 7: Event transport

**Files:**
- Create: `packages/azure-devops-event-transport/src/AzureDevOpsEventTransport.ts`
- Test: `packages/azure-devops-event-transport/test/AzureDevOpsEventTransport.test.ts`

- [ ] **Step 1: Teste que falha** (mesmo estilo de fake Fastify do `PlaneEventTransport.test.ts`)

```ts
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { AzureDevOpsEventTransport } from "../src/AzureDevOpsEventTransport.js";
import type { AzureDevOpsPrCommentPayload } from "../src/types.js";

const SECRET = "ado-secret";

function setup() {
	const routes: Record<string, (req: unknown, reply: unknown) => Promise<void>> = {};
	const fastify = {
		post: vi.fn((path: string, handler: never) => {
			routes[`POST ${path}`] = handler;
		}),
	};
	const transport = new AzureDevOpsEventTransport({
		fastifyServer: fastify as never,
		secret: SECRET,
	});
	transport.register();
	const events: AzureDevOpsPrCommentPayload[] = [];
	transport.on("event", (e) => events.push(e));
	return { routes, events };
}

function reply() {
	return { code: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() };
}

const payload = JSON.parse(
	readFileSync(new URL("./fixtures/pr-comment-event.json", import.meta.url), "utf8"),
);

async function post(
	routes: ReturnType<typeof setup>["routes"],
	body: unknown,
	secret?: string,
) {
	const r = reply();
	await routes["POST /azure-devops-webhook"]!(
		{ headers: secret ? { "x-cyrus-webhook-secret": secret } : {}, body },
		r,
	);
	return r;
}

describe("AzureDevOpsEventTransport", () => {
	it("accepts a PR comment with the right secret and emits it", async () => {
		const { routes, events } = setup();
		const r = await post(routes, payload, SECRET);
		expect(r.code).toHaveBeenCalledWith(200);
		expect(events).toHaveLength(1);
	});

	it("rejects a missing or wrong secret with 401", async () => {
		const { routes, events } = setup();
		expect((await post(routes, payload)).code).toHaveBeenCalledWith(401);
		expect((await post(routes, payload, "wrong")).code).toHaveBeenCalledWith(401);
		expect(events).toHaveLength(0);
	});

	it("rejects a non-object body with 400", async () => {
		const { routes } = setup();
		expect((await post(routes, "x", SECRET)).code).toHaveBeenCalledWith(400);
	});

	it("acknowledges other event types without emitting", async () => {
		const { routes, events } = setup();
		const r = await post(routes, { ...payload, eventType: "git.push" }, SECRET);
		expect(r.code).toHaveBeenCalledWith(200);
		expect(events).toHaveLength(0);
	});
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm --filter cyrus-azure-devops-event-transport exec vitest run EventTransport`
Expected: FAIL — módulo não encontrado.

- [ ] **Step 3: Implementar**

```ts
import { timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { createLogger, type ILogger } from "cyrus-core";
import type { FastifyReply, FastifyRequest } from "fastify";
import { isPullRequestComment } from "./azure-devops-webhook-utils.js";
import type {
	AzureDevOpsEventTransportConfig,
	AzureDevOpsEventTransportEvents,
	AzureDevOpsPrCommentPayload,
} from "./types.js";

export const AZURE_DEVOPS_WEBHOOK_PATH = "/azure-devops-webhook";
const SECRET_HEADER = "x-cyrus-webhook-secret";

export declare interface AzureDevOpsEventTransport {
	on<K extends keyof AzureDevOpsEventTransportEvents>(
		event: K,
		listener: AzureDevOpsEventTransportEvents[K],
	): this;
	emit<K extends keyof AzureDevOpsEventTransportEvents>(
		event: K,
		...args: Parameters<AzureDevOpsEventTransportEvents[K]>
	): boolean;
}

/**
 * Receives Azure DevOps service hook deliveries ("Pull request commented
 * on") on POST /azure-devops-webhook. The service hook must send the shared
 * secret in the X-Cyrus-Webhook-Secret header.
 */
export class AzureDevOpsEventTransport extends EventEmitter {
	private config: AzureDevOpsEventTransportConfig;
	private logger: ILogger;

	constructor(config: AzureDevOpsEventTransportConfig, logger?: ILogger) {
		super();
		this.config = config;
		this.logger =
			logger ?? createLogger({ component: "AzureDevOpsEventTransport" });
	}

	register(): void {
		this.config.fastifyServer.post(
			AZURE_DEVOPS_WEBHOOK_PATH,
			async (request: FastifyRequest, reply: FastifyReply) => {
				try {
					this.handle(request, reply);
				} catch (error) {
					const err = new Error("Azure DevOps webhook error");
					if (error instanceof Error) err.cause = error;
					this.logger.error("Azure DevOps webhook error", err);
					this.emit("error", err);
					reply.code(500).send({ error: "Internal server error" });
				}
			},
		);
		this.logger.info(`Registered POST ${AZURE_DEVOPS_WEBHOOK_PATH} endpoint`);
	}

	private handle(request: FastifyRequest, reply: FastifyReply): void {
		const header = request.headers[SECRET_HEADER];
		const provided = typeof header === "string" ? header : "";
		if (!provided || !secretsMatch(provided, this.config.secret)) {
			reply.code(401).send({ error: "Invalid webhook secret" });
			return;
		}

		const body = request.body;
		if (!body || typeof body !== "object") {
			reply.code(400).send({ error: "Invalid payload" });
			return;
		}

		reply.code(200).send({ success: true });

		const payload = body as AzureDevOpsPrCommentPayload;
		if (!isPullRequestComment(payload)) {
			this.logger.debug(
				`Ignoring Azure DevOps event type: ${String(payload.eventType)}`,
			);
			return;
		}
		this.emit("event", payload);
	}
}

function secretsMatch(provided: string, expected: string): boolean {
	const a = Buffer.from(provided);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}
```

- [ ] **Step 4: Rodar e ver passar** — Expected: PASS.

- [ ] **Typecheck + lint:** `pnpm --filter cyrus-azure-devops-event-transport typecheck && pnpm biome check --write packages/azure-devops-event-transport` — Expected: sem erros.

- [ ] **Step 5: Checkpoint (sem commit)**

### Task 8: Comment service

**Files:**
- Create: `packages/azure-devops-event-transport/src/AzureDevOpsCommentService.ts`
- Test: `packages/azure-devops-event-transport/test/AzureDevOpsCommentService.test.ts`

- [ ] **Step 1: Teste que falha**

```ts
import { describe, expect, it } from "vitest";
import { AzureDevOpsCommentService } from "../src/AzureDevOpsCommentService.js";
import { fakeAzureDevOps, ORG } from "./fakeAzureDevOps.js";

const THREAD = "/Web/_apis/git/repositories/repo-1/pullRequests/7/threads/11";
const ref = {
	org: ORG,
	project: "Web",
	repoId: "repo-1",
	prId: 7,
	threadId: 11,
	commentId: 2,
};

describe("AzureDevOpsCommentService", () => {
	it("likes the triggering comment", async () => {
		const { api, calls } = fakeAzureDevOps({
			[`POST ${THREAD}/comments/2/likes`]: new Response(null, { status: 204 }),
		});
		await new AzureDevOpsCommentService(() => api).likeComment(ref);
		expect(calls[0]!.method).toBe("POST");
	});

	it("replies in the same thread under the triggering comment", async () => {
		const { api, calls } = fakeAzureDevOps({
			[`POST ${THREAD}/comments`]: { id: 3 },
		});
		await new AzureDevOpsCommentService(() => api).replyInThread(ref, "Done.");
		expect(calls[0]!.body).toEqual({
			content: "Done.",
			parentCommentId: 2,
			commentType: 1,
		});
	});
});
```

- [ ] **Step 2: Rodar e ver falhar** — `pnpm --filter cyrus-azure-devops-event-transport exec vitest run CommentService` → FAIL.

- [ ] **Step 3: Implementar**

```ts
import type { AzureDevOpsApiClient } from "./AzureDevOpsApiClient.js";

/** Identifies one comment on an Azure DevOps pull request thread. */
export interface AzureDevOpsCommentRef {
	org: string;
	project: string;
	repoId: string;
	prId: number;
	threadId: number;
	commentId: number;
}

/** Acknowledges and answers PR comments that started a Cyrus session. */
export class AzureDevOpsCommentService {
	constructor(
		private readonly clientForOrg: (org: string) => AzureDevOpsApiClient,
	) {}

	// async so a missing client (no PAT) rejects instead of throwing synchronously
	async likeComment(ref: AzureDevOpsCommentRef): Promise<void> {
		await this.clientForOrg(ref.org).likeComment(
			ref.project,
			ref.repoId,
			ref.prId,
			ref.threadId,
			ref.commentId,
		);
	}

	async replyInThread(ref: AzureDevOpsCommentRef, content: string): Promise<void> {
		await this.clientForOrg(ref.org).createComment(
			ref.project,
			ref.repoId,
			ref.prId,
			ref.threadId,
			{ content, parentCommentId: ref.commentId },
		);
	}
}
```

- [ ] **Step 4: Rodar e ver passar** — Expected: PASS.

- [ ] **Typecheck + lint:** `pnpm --filter cyrus-azure-devops-event-transport typecheck && pnpm biome check --write packages/azure-devops-event-transport` — Expected: sem erros.

- [ ] **Step 5: Checkpoint (sem commit)**

---

## Chunk 3: MCP tools, marcador, credential helper e exports

### Task 9: Marcador + MCP tools server

**Files:**
- Create: `packages/azure-devops-event-transport/src/marker.ts`
- Create: `packages/azure-devops-event-transport/src/mcp/AzureDevOpsToolsServer.ts`
- Create: `packages/azure-devops-event-transport/src/mcp/stdio.ts`
- Modify: `packages/edge-worker/src/hooks/PrMarkerHook.ts:34` (só comentário)
- Test: `packages/azure-devops-event-transport/test/AzureDevOpsToolsServer.test.ts`

- [ ] **Step 1: Teste que falha**

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { CYRUS_PR_MARKER } from "../src/marker.js";
import { createAzureDevOpsToolsServer } from "../src/mcp/AzureDevOpsToolsServer.js";
import { fakeAzureDevOps } from "./fakeAzureDevOps.js";

const GIT = "/Web/_apis/git/repositories/repo-1";
const PR = { pullRequestId: 7, title: "T", status: "active", sourceRefName: "refs/heads/feat/x", targetRefName: "refs/heads/main", isDraft: true, repository: { id: "repo-1", name: "frontend", project: { name: "Web" } } };

async function connect(routes: Record<string, unknown>) {
	const fake = fakeAzureDevOps(routes);
	const server = createAzureDevOpsToolsServer(fake.api);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	const client = new Client({ name: "test", version: "1.0.0" });
	await client.connect(clientTransport);
	const call = async (name: string, args: Record<string, unknown>) => {
		const result = (await client.callTool({ name, arguments: args })) as {
			content: Array<{ text: string }>;
			isError?: boolean;
		};
		return { ...result, text: result.content[0]!.text };
	};
	return { ...fake, client, call };
}

const base = { project: "Web", repositoryId: "repo-1" };

describe("AzureDevOpsToolsServer", () => {
	it("exposes exactly the four ported tools", async () => {
		const { client } = await connect({});
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual([
			"repo_pull_request",
			"repo_pull_request_thread",
			"repo_pull_request_thread_write",
			"repo_pull_request_write",
		]);
	});

	it("repo_pull_request list filters by source branch ref", async () => {
		const { call, calls } = await connect({
			[`GET ${GIT}/pullrequests`]: { count: 1, value: [PR] },
		});
		const res = await call("repo_pull_request", {
			...base,
			action: "list",
			sourceBranch: "feat/x",
		});
		expect(res.isError).toBeFalsy();
		expect(calls[0]!.url.searchParams.get("searchCriteria.sourceRefName")).toBe(
			"refs/heads/feat/x",
		);
		expect(JSON.parse(res.text)[0].pullRequestId).toBe(7);
	});

	it("repo_pull_request_write create adds the Cyrus marker and draft flag", async () => {
		const { call, calls } = await connect({
			[`POST ${GIT}/pullrequests`]: PR,
		});
		await call("repo_pull_request_write", {
			...base,
			action: "create",
			sourceBranch: "feat/x",
			targetBranch: "main",
			title: "Add x",
			description: "Work in progress",
		});
		expect(calls[0]!.body).toEqual({
			sourceRefName: "refs/heads/feat/x",
			targetRefName: "refs/heads/main",
			title: "Add x",
			description: `Work in progress\n\n${CYRUS_PR_MARKER}`,
			isDraft: true,
		});
	});

	it("repo_pull_request_write update keeps the marker idempotent and skips untouched fields", async () => {
		const { call, calls } = await connect({
			[`PATCH ${GIT}/pullrequests/7`]: PR,
		});
		await call("repo_pull_request_write", {
			...base,
			action: "update",
			pullRequestId: 7,
			description: `Full body\n\n${CYRUS_PR_MARKER}`,
			isDraft: false,
		});
		await call("repo_pull_request_write", {
			...base,
			action: "update",
			pullRequestId: 7,
			title: "Better title",
		});
		expect(calls[0]!.body).toEqual({
			description: `Full body\n\n${CYRUS_PR_MARKER}`,
			isDraft: false,
		});
		expect(calls[1]!.body).toEqual({ title: "Better title" });
	});

	it("repo_pull_request_write create without required fields is an error", async () => {
		const { call } = await connect({});
		const res = await call("repo_pull_request_write", { ...base, action: "create" });
		expect(res.isError).toBe(true);
	});

	it("repo_pull_request_thread_write reply and update_status", async () => {
		const { call, calls } = await connect({
			[`POST ${GIT}/pullRequests/7/threads/11/comments`]: { id: 3 },
			[`PATCH ${GIT}/pullRequests/7/threads/11`]: { id: 11, status: "fixed", comments: [] },
		});
		await call("repo_pull_request_thread_write", {
			...base,
			action: "reply",
			pullRequestId: 7,
			threadId: 11,
			content: "Fixed",
			parentCommentId: 1,
		});
		await call("repo_pull_request_thread_write", {
			...base,
			action: "update_status",
			pullRequestId: 7,
			threadId: 11,
			status: "fixed",
		});
		expect(calls[0]!.body).toEqual({ content: "Fixed", parentCommentId: 1, commentType: 1 });
		expect(calls[1]!.body).toEqual({ status: "fixed" });
	});

	it("repo_pull_request_thread list drops system threads and deleted comments", async () => {
		const { call } = await connect({
			[`GET ${GIT}/pullRequests/7/threads`]: {
				count: 2,
				value: [
					{ id: 1, status: "active", comments: [{ id: 1, content: "hi", commentType: "text", author: { id: "u", displayName: "Ann" } }, { id: 2, isDeleted: true, commentType: "text" }] },
					{ id: 2, comments: [{ id: 1, content: "vote", commentType: "system" }] },
				],
			},
		});
		const res = await call("repo_pull_request_thread", { ...base, action: "list", pullRequestId: 7 });
		expect(JSON.parse(res.text)).toEqual([
			{ id: 1, status: "active", comments: [{ id: 1, parentCommentId: undefined, author: "Ann", content: "hi" }] },
		]);
	});

	it("returns isError with the API message on failure", async () => {
		const { call } = await connect({});
		const res = await call("repo_pull_request", { ...base, action: "get", pullRequestId: 99 });
		expect(res.isError).toBe(true);
		expect(res.text).toContain("404");
	});
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm --filter cyrus-azure-devops-event-transport exec vitest run ToolsServer`
Expected: FAIL — módulo não encontrado.

- [ ] **Step 3: Criar `src/marker.ts`**

```ts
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
```

- [ ] **Step 4: Comentário de sincronização no `PrMarkerHook.ts`**

Em `packages/edge-worker/src/hooks/PrMarkerHook.ts`, acima de `export function appendMarker` (linha ~34), acrescente ao JSDoc existente a linha:

```ts
 * Keep in sync with appendMarker in packages/azure-devops-event-transport/src/marker.ts.
```

- [ ] **Step 5: Criar `src/mcp/AzureDevOpsToolsServer.ts`**

```ts
/**
 * MCP tools for Azure Repos pull requests.
 *
 * Ported from microsoft/azure-devops-mcp (src/tools/repositories.ts, v2.11.1),
 * Copyright (c) Microsoft Corporation, MIT License. Reduced to the pull
 * request actions Cyrus needs and rewritten on AzureDevOpsApiClient.
 */
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type {
	AzureDevOpsApiClient,
	UpdatePullRequestInput,
} from "../AzureDevOpsApiClient.js";
import { appendMarker } from "../marker.js";
import type {
	AzureDevOpsComment,
	AzureDevOpsPullRequest,
	AzureDevOpsThread,
} from "../types.js";

type ToolResult = {
	content: Array<{ type: "text"; text: string }>;
	isError?: boolean;
};

function ok(data: unknown): ToolResult {
	return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(error: unknown): ToolResult {
	const message = error instanceof Error ? error.message : String(error);
	return { content: [{ type: "text", text: message }], isError: true };
}

const toRef = (branch: string) =>
	branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;
const fromRef = (ref: string) => ref.replace(/^refs\/heads\//, "");

function summarizePr(pr: AzureDevOpsPullRequest) {
	return {
		pullRequestId: pr.pullRequestId,
		title: pr.title,
		status: pr.status,
		isDraft: pr.isDraft ?? false,
		sourceBranch: fromRef(pr.sourceRefName),
		targetBranch: fromRef(pr.targetRefName),
		createdBy: pr.createdBy?.displayName,
		description: pr.description,
	};
}

function summarizeComment(c: AzureDevOpsComment) {
	return {
		id: c.id,
		parentCommentId: c.parentCommentId || undefined,
		author: c.author?.displayName,
		content: c.content,
	};
}

/** User-visible threads only: drops system threads and deleted comments. */
function summarizeThreads(threads: AzureDevOpsThread[]) {
	return threads
		.filter((t) => !t.isDeleted)
		.map((t) => ({
			id: t.id,
			status: t.status,
			comments: t.comments
				.filter((c) => !c.isDeleted && (c.commentType ?? "text") === "text")
				.map(summarizeComment),
		}))
		.filter((t) => t.comments.length > 0);
}

const repoArgs = {
	project: z.string().describe("Azure DevOps project name (from <azure_devops_project>)"),
	repositoryId: z
		.string()
		.describe("Repository name or GUID (from <azure_devops_repo>)"),
};

const threadStatus = z.enum(["active", "fixed", "wontFix", "closed", "byDesign", "pending"]);

export function createAzureDevOpsToolsServer(api: AzureDevOpsApiClient): McpServer {
	const server = new McpServer({ name: "azure-devops", version: "1.0.0" });

	server.registerTool(
		"repo_pull_request",
		{
			description:
				"Read Azure Repos pull requests. action=get returns one PR by id; action=list lists PRs, optionally filtered by source/target branch and status (default active).",
			inputSchema: {
				action: z.enum(["get", "list"]),
				...repoArgs,
				pullRequestId: z.number().int().positive().optional(),
				sourceBranch: z.string().optional(),
				targetBranch: z.string().optional(),
				status: z.enum(["active", "abandoned", "completed", "all"]).optional(),
				top: z.number().int().positive().max(100).optional(),
			},
		},
		async (args) => {
			try {
				if (args.action === "get") {
					if (!args.pullRequestId) throw new Error("pullRequestId is required for get");
					return ok(
						summarizePr(
							await api.getPullRequest(args.project, args.repositoryId, args.pullRequestId),
						),
					);
				}
				const prs = await api.listPullRequests(args.project, args.repositoryId, {
					sourceRefName: args.sourceBranch ? toRef(args.sourceBranch) : undefined,
					targetRefName: args.targetBranch ? toRef(args.targetBranch) : undefined,
					status: args.status ?? "active",
					top: args.top ?? 20,
				});
				return ok(prs.map(summarizePr));
			} catch (error) {
				return fail(error);
			}
		},
	);

	server.registerTool(
		"repo_pull_request_write",
		{
			description:
				"Create or update an Azure Repos pull request. action=create needs sourceBranch, targetBranch and title (created as draft unless isDraft=false). action=update needs pullRequestId and changes only the fields you pass; set isDraft=false to publish. The Cyrus attribution marker is added to the description automatically.",
			inputSchema: {
				action: z.enum(["create", "update"]),
				...repoArgs,
				pullRequestId: z.number().int().positive().optional(),
				sourceBranch: z.string().optional(),
				targetBranch: z.string().optional(),
				title: z.string().optional(),
				description: z.string().optional(),
				isDraft: z.boolean().optional(),
			},
		},
		async (args) => {
			try {
				if (args.action === "create") {
					if (!args.sourceBranch || !args.targetBranch || !args.title) {
						throw new Error("sourceBranch, targetBranch and title are required for create");
					}
					const pr = await api.createPullRequest(args.project, args.repositoryId, {
						sourceRefName: toRef(args.sourceBranch),
						targetRefName: toRef(args.targetBranch),
						title: args.title,
						description: appendMarker(args.description),
						isDraft: args.isDraft ?? true,
					});
					return ok(summarizePr(pr));
				}
				if (!args.pullRequestId) throw new Error("pullRequestId is required for update");
				const patch: UpdatePullRequestInput = {};
				if (args.title !== undefined) patch.title = args.title;
				if (args.description !== undefined) patch.description = appendMarker(args.description);
				if (args.targetBranch !== undefined) patch.targetRefName = toRef(args.targetBranch);
				if (args.isDraft !== undefined) patch.isDraft = args.isDraft;
				const pr = await api.updatePullRequest(
					args.project,
					args.repositoryId,
					args.pullRequestId,
					patch,
				);
				return ok(summarizePr(pr));
			} catch (error) {
				return fail(error);
			}
		},
	);

	server.registerTool(
		"repo_pull_request_thread",
		{
			description:
				"Read review comments on an Azure Repos pull request. action=list returns user comment threads; action=list_comments returns the comments of one thread (threadId).",
			inputSchema: {
				action: z.enum(["list", "list_comments"]),
				...repoArgs,
				pullRequestId: z.number().int().positive(),
				threadId: z.number().int().positive().optional(),
			},
		},
		async (args) => {
			try {
				if (args.action === "list") {
					return ok(
						summarizeThreads(
							await api.listThreads(args.project, args.repositoryId, args.pullRequestId),
						),
					);
				}
				if (!args.threadId) throw new Error("threadId is required for list_comments");
				const comments = await api.listComments(
					args.project,
					args.repositoryId,
					args.pullRequestId,
					args.threadId,
				);
				return ok(comments.filter((c) => !c.isDeleted).map(summarizeComment));
			} catch (error) {
				return fail(error);
			}
		},
	);

	server.registerTool(
		"repo_pull_request_thread_write",
		{
			description:
				"Write review comments on an Azure Repos pull request. action=create starts a new thread (content); action=reply answers in a thread (threadId, content, optional parentCommentId); action=update_status sets a thread status, e.g. fixed or closed (threadId, status).",
			inputSchema: {
				action: z.enum(["create", "reply", "update_status"]),
				...repoArgs,
				pullRequestId: z.number().int().positive(),
				threadId: z.number().int().positive().optional(),
				content: z.string().optional(),
				parentCommentId: z.number().int().nonnegative().optional(),
				status: threadStatus.optional(),
			},
		},
		async (args) => {
			try {
				const { project, repositoryId, pullRequestId } = args;
				if (args.action === "create") {
					if (!args.content) throw new Error("content is required for create");
					const thread = await api.createThread(project, repositoryId, pullRequestId, {
						content: args.content,
						status: args.status,
					});
					return ok({ threadId: thread.id });
				}
				if (!args.threadId) throw new Error(`threadId is required for ${args.action}`);
				if (args.action === "reply") {
					if (!args.content) throw new Error("content is required for reply");
					const comment = await api.createComment(
						project,
						repositoryId,
						pullRequestId,
						args.threadId,
						{ content: args.content, parentCommentId: args.parentCommentId },
					);
					return ok({ commentId: comment.id });
				}
				if (!args.status) throw new Error("status is required for update_status");
				const thread = await api.updateThread(
					project,
					repositoryId,
					pullRequestId,
					args.threadId,
					{ status: args.status },
				);
				return ok({ threadId: thread.id, status: thread.status });
			} catch (error) {
				return fail(error);
			}
		},
	);

	return server;
}

/** Stdio MCP server config the edge worker injects for Azure DevOps repos. */
export function azureDevOpsToolsMcpServerConfig(options: {
	org: string;
	pat: string;
}): {
	type: "stdio";
	command: string;
	args: string[];
	env: Record<string, string>;
} {
	return {
		type: "stdio",
		command: process.execPath,
		args: [fileURLToPath(new URL("./stdio.js", import.meta.url))],
		env: {
			AZURE_DEVOPS_ORG: options.org,
			AZURE_DEVOPS_PAT: options.pat,
		},
	};
}
```

Nota de teste: em `summarizeComment`, `parentCommentId: 0` vira `undefined` (o teste de `list` espera a chave com `undefined`; `toEqual` ignora chaves `undefined`, então passa).

- [ ] **Step 6: Criar `src/mcp/stdio.ts`**

```ts
#!/usr/bin/env node
/**
 * Stdio entry point for the Azure DevOps tools MCP server (see
 * AzureDevOpsToolsServer). Configured by the AZURE_DEVOPS_* variables that
 * azureDevOpsToolsMcpServerConfig sets.
 */

// Stdout carries the MCP protocol; send every log line to stderr.
console.log = console.error;
console.info = console.error;
console.debug = console.error;

const { StdioServerTransport } = await import(
	"@modelcontextprotocol/sdk/server/stdio.js"
);
const { AzureDevOpsApiClient } = await import("../AzureDevOpsApiClient.js");
const { PatTokenProvider } = await import("../AzureDevOpsTokenProvider.js");
const { createAzureDevOpsToolsServer } = await import(
	"./AzureDevOpsToolsServer.js"
);

function required(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) {
		console.error(`Azure DevOps tools MCP server: ${name} is not set`);
		process.exit(1);
	}
	return value;
}

const api = new AzureDevOpsApiClient({
	org: required("AZURE_DEVOPS_ORG"),
	tokenProvider: new PatTokenProvider(required("AZURE_DEVOPS_PAT")),
});

await createAzureDevOpsToolsServer(api).connect(new StdioServerTransport());
```

- [ ] **Step 7: Rodar e ver passar**

Run: `pnpm --filter cyrus-azure-devops-event-transport test:run`
Expected: PASS em todo o pacote.

- [ ] **Step 8: Checkpoint (sem commit)**

### Task 10: Credential helper

**Files:**
- Create: `packages/azure-devops-event-transport/src/git-credential-helper.ts`
- Test: `packages/azure-devops-event-transport/test/git-credential-helper.test.ts`

- [ ] **Step 1: Teste que falha** (usa `git` real num repo temporário)

```ts
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	AZURE_DEVOPS_CREDENTIAL_HELPER,
	AZURE_DEVOPS_CREDENTIAL_KEYS,
	ensureAzureDevOpsCredentialHelper,
} from "../src/git-credential-helper.js";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "ado-cred-"));
	tempDirs.push(dir);
	execFileSync("git", ["init", "-q"], { cwd: dir });
	return dir;
}

function helpers(dir: string, key: string): string[] {
	return execFileSync("git", ["config", "--local", "--get-all", key], {
		cwd: dir,
		encoding: "utf8",
	})
		.split("\n")
		.filter((line, i, all) => i < all.length - 1 || line !== "");
}

describe("ensureAzureDevOpsCredentialHelper", () => {
	it("installs a reset + env-backed helper for both hosts, idempotently", () => {
		const dir = tempRepo();
		expect(ensureAzureDevOpsCredentialHelper(dir)).toBe(true);
		expect(ensureAzureDevOpsCredentialHelper(dir)).toBe(false);
		for (const key of AZURE_DEVOPS_CREDENTIAL_KEYS) {
			expect(helpers(dir, key)).toEqual(["", AZURE_DEVOPS_CREDENTIAL_HELPER]);
		}
	});

	it("answers git credential fill from AZURE_DEVOPS_PAT without storing it", () => {
		const dir = tempRepo();
		ensureAzureDevOpsCredentialHelper(dir);
		const out = execFileSync("git", ["credential", "fill"], {
			cwd: dir,
			input: "protocol=https\nhost=dev.azure.com\npath=acme/Web/_git/frontend\n\n",
			env: { ...process.env, AZURE_DEVOPS_PAT: "secret-pat", GIT_TERMINAL_PROMPT: "0" },
			encoding: "utf8",
		});
		expect(out).toContain("username=pat");
		expect(out).toContain("password=secret-pat");
		const config = execFileSync("git", ["config", "--local", "--list"], {
			cwd: dir,
			encoding: "utf8",
		});
		expect(config).not.toContain("secret-pat");
	});
});
```

- [ ] **Step 2: Rodar e ver falhar** — `pnpm --filter cyrus-azure-devops-event-transport exec vitest run credential-helper` → FAIL.

- [ ] **Step 3: Implementar**

```ts
import { execFileSync } from "node:child_process";

/**
 * Git credential helper for Azure Repos. It holds no secret: it reads
 * AZURE_DEVOPS_PAT from the environment of whichever git process asks, so the
 * PAT is never written to .git/config or a remote URL. Runs through the sh
 * that ships with git on Linux, macOS and Git for Windows.
 */
export const AZURE_DEVOPS_CREDENTIAL_HELPER = `!f() { test "$1" = get && printf 'username=pat\\npassword=%s\\n' "$AZURE_DEVOPS_PAT"; }; f`;

/** Hosts covered: dev.azure.com and legacy {org}.visualstudio.com. */
export const AZURE_DEVOPS_CREDENTIAL_KEYS = [
	"credential.https://dev.azure.com.helper",
	"credential.https://*.visualstudio.com.helper",
] as const;

/**
 * Install the helper in the repository's local .git/config (worktrees share
 * it). The empty first value resets helpers inherited from global/system
 * config (e.g. Git Credential Manager) for these hosts only.
 *
 * @returns true when the config was changed.
 */
export function ensureAzureDevOpsCredentialHelper(repoPath: string): boolean {
	let changed = false;
	for (const key of AZURE_DEVOPS_CREDENTIAL_KEYS) {
		if (currentValues(repoPath, key).join("\n") === `\n${AZURE_DEVOPS_CREDENTIAL_HELPER}`) {
			continue;
		}
		try {
			git(repoPath, ["config", "--local", "--unset-all", key]);
		} catch {
			// Not set yet
		}
		git(repoPath, ["config", "--local", "--add", key, ""]);
		git(repoPath, ["config", "--local", "--add", key, AZURE_DEVOPS_CREDENTIAL_HELPER]);
		changed = true;
	}
	return changed;
}

function currentValues(repoPath: string, key: string): string[] {
	try {
		const out = git(repoPath, ["config", "--local", "--get-all", key]);
		return out.replace(/\n$/, "").split("\n");
	} catch {
		return [];
	}
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
```

- [ ] **Step 4: Rodar e ver passar** — Expected: PASS. Se o teste de `credential fill` falhar no Windows por causa do sh, rode `git --version` e confirme Git for Windows ≥ 2.40; não troque o helper sem rodar este teste.

- [ ] **Step 5: Checkpoint (sem commit)**

### Task 11: Exports públicos

**Files:**
- Modify: `packages/azure-devops-event-transport/src/index.ts`

- [ ] **Step 1: Substituir o `index.ts` provisório**

```ts
export {
	AzureDevOpsApiClient,
	type AzureDevOpsApiClientConfig,
	AzureDevOpsApiError,
	type CreatePullRequestInput,
	type ListPullRequestsFilter,
	type UpdatePullRequestInput,
} from "./AzureDevOpsApiClient.js";
export {
	type AzureDevOpsCommentRef,
	AzureDevOpsCommentService,
} from "./AzureDevOpsCommentService.js";
export {
	AZURE_DEVOPS_WEBHOOK_PATH,
	AzureDevOpsEventTransport,
} from "./AzureDevOpsEventTransport.js";
export {
	type AzureDevOpsTokenProvider,
	PatTokenProvider,
} from "./AzureDevOpsTokenProvider.js";
export {
	type AzureDevOpsRepoRef,
	azureDevOpsRepoMatchesTag,
	isAzureDevOpsUrl,
	parseAzureDevOpsUrl,
	sameAzureDevOpsRepo,
} from "./azure-devops-url.js";
export {
	extractCommentAuthorId,
	extractCommentBody,
	extractCommentId,
	extractCommentType,
	extractPrId,
	extractPrTitle,
	extractProject,
	extractRepoId,
	extractRepoRemoteUrl,
	extractSourceBranch,
	extractTargetBranch,
	extractThreadId,
	isPullRequestComment,
	mentionsUser,
	stripMention,
} from "./azure-devops-webhook-utils.js";
export {
	AZURE_DEVOPS_CREDENTIAL_HELPER,
	AZURE_DEVOPS_CREDENTIAL_KEYS,
	ensureAzureDevOpsCredentialHelper,
} from "./git-credential-helper.js";
export { appendMarker, CYRUS_PR_MARKER } from "./marker.js";
export {
	azureDevOpsToolsMcpServerConfig,
	createAzureDevOpsToolsServer,
} from "./mcp/AzureDevOpsToolsServer.js";
export type * from "./types.js";
export { PR_COMMENT_EVENT_TYPE } from "./types.js";
```

- [ ] **Step 2: Build, typecheck, testes e lint do pacote**

Run: `pnpm --filter cyrus-azure-devops-event-transport build && pnpm --filter cyrus-azure-devops-event-transport typecheck && pnpm --filter cyrus-azure-devops-event-transport test:run && pnpm biome check --write packages/azure-devops-event-transport`
Expected: tudo verde; `dist/mcp/stdio.js` existe.

- [ ] **Step 3: Smoke do stdio** (sem rede)

Run: `env -u AZURE_DEVOPS_PAT AZURE_DEVOPS_ORG=acme node packages/azure-devops-event-transport/dist/mcp/stdio.js; echo "exit=$?"`
Expected: stderr `Azure DevOps tools MCP server: AZURE_DEVOPS_PAT is not set` e `exit=1`.

- [ ] **Step 4: Checkpoint (sem commit)**

---

## Chunk 4: Core e injeção do MCP server

### Task 12: Schema e allowed tools

**Files:**
- Modify: `packages/core/src/config-schemas.ts:366`
- Modify: `packages/core/src/allowed-tools-defaults.ts` (lista Linear ~linha 88; lista GitHub ~linha 207)

- [ ] **Step 1: Schema** — logo após `gitlabUrl: z.string().optional(),`:

```ts
	azureDevOpsUrl: z.string().optional(),
```

- [ ] **Step 2: Allowed tools** — em `LINEAR_DEFAULT_ALLOWED_TOOLS`, depois de `"mcp__plane",`:

```ts
	"mcp__azure-devops",
```

Em `GITHUB_DEFAULT_ALLOWED_TOOLS`, depois de `"mcp__cyrus-docs",` (fim da lista, bloco "Workspace MCP servers GitHub sessions need"):

```ts
	"mcp__azure-devops",
```

O header do arquivo explica que times cujo valor salvo é igual ao default anterior são migrados para o novo default pelo cyrus-hosted; times com lista customizada precisam adicionar `mcp__azure-devops` à mão. Registrar isso em `docs/GIT_AZURE_DEVOPS.md` (Task 22).

- [ ] **Step 3: Testes de core**

Run: `pnpm --filter cyrus-core build && pnpm --filter cyrus-core test:run`
Expected: PASS. Se algum teste fizer snapshot das listas default, atualize o snapshot esperado acrescentando só `mcp__azure-devops` e confirme no diff que nada mais mudou.

- [ ] **Step 4: Checkpoint (sem commit)**

### Task 13: Dependências do pacote novo

**Files:**
- Modify: `packages/edge-worker/package.json`
- Modify: `apps/cli/package.json`

- [ ] **Step 1:** Em `packages/edge-worker/package.json`, em `dependencies`, antes de `"cyrus-claude-runner"` (ordem alfabética):

```json
		"cyrus-azure-devops-event-transport": "workspace:*",
```

- [ ] **Step 2:** Em `apps/cli/package.json`, a mesma linha em `dependencies`, mantendo a ordem alfabética.

- [ ] **Step 3:** Run: `pnpm install`
Expected: lockfile atualizado, sem erro.

- [ ] **Step 4: Checkpoint (sem commit)**

### Task 14: `McpConfigService.getRepositoryMcpServers`

**Files:**
- Modify: `packages/edge-worker/src/McpConfigService.ts:18-28,40-44,52-58,100-125`
- Modify: `packages/edge-worker/src/RunnerConfigBuilder.ts:33-38,447-451`
- Test: `packages/edge-worker/test/McpConfigService.azure-devops.test.ts`

- [ ] **Step 1: Teste que falha**

```ts
import { describe, expect, it, vi } from "vitest";
import { McpConfigService } from "../src/McpConfigService.js";

const ADO_SERVER = { type: "stdio" as const, command: "node", args: ["stdio.js"], env: {} };

function service(withLinear: boolean) {
	const getRepositoryMcpServers = vi.fn((ids: string[]) =>
		ids.includes("ado-repo") ? { "azure-devops": ADO_SERVER } : {},
	);
	const svc = new McpConfigService({
		getLinearTokenForWorkspace: () => (withLinear ? "lin_token" : null),
		getIssueTracker: () =>
			withLinear ? ({ getClient: () => ({}) } as never) : undefined,
		getCyrusToolsMcpUrl: () => "http://localhost/mcp/cyrus-tools",
		createCyrusToolsOptions: () => ({}) as never,
		getRepositoryMcpServers,
	});
	return { svc, getRepositoryMcpServers };
}

describe("McpConfigService repository MCP servers", () => {
	it("adds repository servers when there is no Linear token", () => {
		const { svc } = service(false);
		expect(svc.buildMcpConfig("ado-repo", "ws")["azure-devops"]).toEqual(ADO_SERVER);
	});

	it("adds repository servers alongside Linear servers", () => {
		const { svc } = service(true);
		const config = svc.buildMcpConfig("ado-repo", "ws");
		expect(config.linear).toBeDefined();
		expect(config["azure-devops"]).toEqual(ADO_SERVER);
	});

	it("passes every session repository id, defaulting to the routed repo", () => {
		const { svc, getRepositoryMcpServers } = service(true);
		svc.buildMcpConfig("gh-repo", "ws");
		svc.buildMcpConfig("gh-repo", "ws", undefined, ["gh-repo", "ado-repo"]);
		expect(getRepositoryMcpServers.mock.calls).toEqual([
			[["gh-repo"]],
			[["gh-repo", "ado-repo"]],
		]);
	});
});
```

Se `createCyrusToolsServer` exigir um `LinearClient` real e quebrar com `{}`, faça `vi.mock("cyrus-mcp-tools", () => ({ createCyrusToolsServer: () => ({}) }))` no topo do arquivo (mesmo recurso usado em `EdgeWorker.feedback-delivery.test.ts`; confira lá antes).

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm --filter cyrus-edge-worker exec vitest run McpConfigService.azure-devops`
Expected: FAIL — `azure-devops` ausente / dependência desconhecida.

- [ ] **Step 3: Implementar em `McpConfigService.ts`**

Em `McpConfigServiceDeps`, depois de `getTrackerMcpServers?`:

```ts
	/**
	 * MCP servers owned by the session's repositories (e.g. the Azure DevOps
	 * tools server for repos with `azureDevOpsUrl`). Merged for every session,
	 * with or without a Linear token.
	 */
	getRepositoryMcpServers?: (
		repositoryIds: string[],
	) => Record<string, McpServerConfig> | undefined;
```

Assinatura:

```ts
	buildMcpConfig(
		repoId: string,
		linearWorkspaceId: string,
		parentSessionId?: string,
		repositoryIds: string[] = [repoId],
	): Record<string, McpServerConfig> {
```

No ramo sem token, depois de `...this.deps.getTrackerMcpServers?.(linearWorkspaceId),`:

```ts
				...this.deps.getRepositoryMcpServers?.(repositoryIds),
```

No ramo com token, logo antes do bloco do Slack (`const slackBotToken = ...`):

```ts
		Object.assign(mcpConfig, this.deps.getRepositoryMcpServers?.(repositoryIds));
```

- [ ] **Step 4: `RunnerConfigBuilder.ts`**

Interface `IMcpConfigProvider.buildMcpConfig` ganha o mesmo 4º parâmetro opcional:

```ts
	buildMcpConfig(
		repoId: string,
		linearWorkspaceId: string,
		parentSessionId?: string,
		repositoryIds?: string[],
	): Record<string, McpServerConfig>;
```

No call site de sessão de issue (~linha 447):

```ts
		const sessionRepositoryIds = input.session.repositories.map(
			(r) => r.repositoryId,
		);
		const mcpConfig = this.mcpConfigProvider.buildMcpConfig(
			input.repository.id,
			resolvedWorkspaceId,
			input.sessionId,
			sessionRepositoryIds.length > 0 ? sessionRepositoryIds : undefined,
		);
```

O call site de chat (~linha 290) fica como está (default `[repoId]`).

`CyrusAgentSession.repositories` é a lista canônica de repos da sessão (sempre array; cada item tem `repositoryId`). Confira com `grep -n "repositories" packages/core/src/CyrusAgentSession.ts`.

- [ ] **Step 5: Rodar e ver passar**

Run: `pnpm --filter cyrus-edge-worker exec vitest run McpConfigService RunnerConfigBuilder`
Expected: PASS, inclusive testes existentes de `RunnerConfigBuilder` (mocks de `buildMcpConfig` com 3 args continuam válidos).

- [ ] **Step 6: Checkpoint (sem commit)**

---

## Chunk 5: EdgeWorker — roteamento de comentários, sessão e resposta

### Task 15: `AzureDevOpsPrCommentRouter` (decisão pura)

**Files:**
- Create: `packages/edge-worker/src/AzureDevOpsPrCommentRouter.ts`
- Test: `packages/edge-worker/test/AzureDevOpsPrCommentRouter.test.ts`

- [ ] **Step 1: Teste que falha**

```ts
import { readFileSync } from "node:fs";
import type { RepositoryConfig } from "cyrus-core";
import type { AzureDevOpsPrCommentPayload } from "cyrus-azure-devops-event-transport";
import { describe, expect, it } from "vitest";
import {
	AzureDevOpsPrCommentRouter,
	lastAssistantText,
} from "../src/AzureDevOpsPrCommentRouter.js";

const BOT = { id: "6a3b1d2e-0000-4000-8000-0000000000bb", displayName: "Cyrus Bot" };

function payload(): AzureDevOpsPrCommentPayload {
	return JSON.parse(
		readFileSync(
			new URL(
				"../../azure-devops-event-transport/test/fixtures/pr-comment-event.json",
				import.meta.url,
			),
			"utf8",
		),
	);
}

const repo = {
	id: "ado-repo",
	name: "frontend",
	repositoryPath: "/repos/frontend",
	baseBranch: "main",
	azureDevOpsUrl: "https://dev.azure.com/acme/Web/_git/frontend",
} as RepositoryConfig;

function router(opts: { bot?: typeof BOT | null; now?: () => number } = {}) {
	const requestedOrgs: string[] = [];
	const r = new AzureDevOpsPrCommentRouter({
		getBotIdentity: async (org) => {
			requestedOrgs.push(org);
			return opts.bot === undefined ? BOT : opts.bot;
		},
		getRepositories: () => [repo],
		now: opts.now,
	});
	return { r, requestedOrgs };
}

describe("AzureDevOpsPrCommentRouter", () => {
	it("starts a session for a bot mention on a configured repo", async () => {
		const { r, requestedOrgs } = router();
		const decision = await r.decide(payload());
		expect(requestedOrgs).toEqual(["acme"]);
		expect(decision).toEqual({
			kind: "start",
			repository: repo,
			ref: {
				org: "acme",
				project: "Web",
				repoId: "4bc14d40-c903-45e2-872e-0462c7748079",
				prId: 7,
				threadId: 11,
				commentId: 2,
			},
			branch: "feature/login",
			baseBranch: "main",
			instructions: "please add tests",
			identifier: "Web/frontend!7",
			sessionKey: "azdo:acme:4bc14d40-c903-45e2-872e-0462c7748079:7",
			prTitle: "Add login form",
			requestedBy: "Jamal Hartnett",
		});
	});

	it("fails closed when the bot identity is unknown", async () => {
		const { r } = router({ bot: null });
		expect(await r.decide(payload())).toMatchObject({ kind: "ignore" });
	});

	it("ignores the bot's own comments, system comments and comments without a mention", async () => {
		const own = payload();
		own.resource.comment.author!.id = BOT.id.toUpperCase();
		const system = payload();
		system.resource.comment.commentType = "system";
		const noMention = payload();
		noMention.resource.comment.content = "looks good";
		for (const p of [own, system, noMention]) {
			expect(await router().r.decide(p)).toMatchObject({ kind: "ignore" });
		}
	});

	it("ignores comments without a thread id or on unknown repos", async () => {
		const noThread = payload();
		delete noThread.resource.comment._links;
		const otherRepo = payload();
		otherRepo.resource.pullRequest.repository.remoteUrl =
			"https://dev.azure.com/acme/Web/_git/backend";
		for (const p of [noThread, otherRepo]) {
			expect(await router().r.decide(p)).toMatchObject({ kind: "ignore" });
		}
	});

	it("dedupes the same comment within the window", async () => {
		let t = 0;
		const { r } = router({ now: () => t });
		expect((await r.decide(payload())).kind).toBe("start");
		t = 5 * 60_000;
		expect((await r.decide(payload())).kind).toBe("ignore");
		t = 11 * 60_000;
		expect((await r.decide(payload())).kind).toBe("start");
	});

	it("handles a comment again after forget()", async () => {
		const { r } = router();
		const first = await r.decide(payload());
		if (first.kind !== "start") throw new Error("expected start");
		r.forget(first.ref);
		expect((await r.decide(payload())).kind).toBe("start");
	});

	it("logs misconfiguration at warn and routine noise at debug", async () => {
		const noMention = payload();
		noMention.resource.comment.content = "looks good";
		const otherRepo = payload();
		otherRepo.resource.pullRequest.repository.remoteUrl =
			"https://dev.azure.com/acme/Web/_git/backend";
		expect(await router().r.decide(noMention)).toMatchObject({ level: "debug" });
		expect(await router().r.decide(otherRepo)).toMatchObject({ level: "warn" });
		expect(await router({ bot: null }).r.decide(payload())).toMatchObject({
			level: "warn",
		});
	});
});

describe("lastAssistantText", () => {
	it("returns the first text block of the last assistant message", () => {
		expect(
			lastAssistantText([
				{ type: "assistant", message: { content: [{ type: "text", text: "first" }] } },
				{ type: "user" },
				{ type: "assistant", message: { content: [{ type: "tool_use" }, { type: "text", text: "final" }] } },
			]),
		).toBe("final");
		expect(lastAssistantText([])).toBeNull();
	});
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm --filter cyrus-azure-devops-event-transport build && pnpm --filter cyrus-edge-worker exec vitest run AzureDevOpsPrCommentRouter`
Expected: FAIL — módulo não encontrado.

- [ ] **Step 3: Implementar**

```ts
import {
	type AzureDevOpsCommentRef,
	type AzureDevOpsPrCommentPayload,
	extractCommentAuthorId,
	extractCommentBody,
	extractCommentId,
	extractCommentType,
	extractPrId,
	extractPrTitle,
	extractProject,
	extractRepoId,
	extractRepoRemoteUrl,
	extractSourceBranch,
	extractTargetBranch,
	extractThreadId,
	isPullRequestComment,
	mentionsUser,
	parseAzureDevOpsUrl,
	sameAzureDevOpsRepo,
	stripMention,
} from "cyrus-azure-devops-event-transport";
import type { RepositoryConfig } from "cyrus-core";

const DEFAULT_DEDUPE_WINDOW_MS = 10 * 60_000;

export interface AzureDevOpsBotIdentity {
	id: string;
	displayName: string;
}

export interface AzureDevOpsPrCommentRouterDeps {
	/** Cached identity of the PAT's user in `org`; null when it can't be resolved. */
	getBotIdentity: (org: string) => Promise<AzureDevOpsBotIdentity | null>;
	getRepositories: () => Iterable<RepositoryConfig>;
	now?: () => number;
	dedupeWindowMs?: number;
}

export type AzureDevOpsCommentDecision =
	| { kind: "ignore"; reason: string; level: "debug" | "warn" }
	| {
			kind: "start";
			repository: RepositoryConfig;
			ref: AzureDevOpsCommentRef;
			branch: string;
			baseBranch: string;
			instructions: string;
			identifier: string;
			sessionKey: string;
			prTitle: string;
			requestedBy: string;
	  };

/**
 * Decides whether an Azure DevOps "Pull request commented on" event should
 * start a Cyrus session. Pure apart from the identity lookup and an
 * in-memory dedupe of recently handled comments (service hook retries and
 * comment edits re-deliver the same comment id).
 */
export class AzureDevOpsPrCommentRouter {
	private readonly seen = new Map<string, number>();

	constructor(private readonly deps: AzureDevOpsPrCommentRouterDeps) {}

	async decide(
		payload: AzureDevOpsPrCommentPayload,
	): Promise<AzureDevOpsCommentDecision> {
		// Routine noise (other people's comments, no mention) logs at debug;
		// misconfiguration an operator must see logs at warn.
		const ignore = (reason: string, level: "debug" | "warn" = "debug") =>
			({ kind: "ignore", reason, level }) as const;

		if (!isPullRequestComment(payload)) return ignore("not a PR comment event");

		const remoteUrl = extractRepoRemoteUrl(payload);
		const remote = parseAzureDevOpsUrl(remoteUrl);
		if (!remote) return ignore(`unrecognized remote URL: ${remoteUrl}`, "warn");

		const bot = await this.deps.getBotIdentity(remote.org);
		if (!bot) return ignore(`bot identity unknown for org ${remote.org}`, "warn");

		if (extractCommentAuthorId(payload).toLowerCase() === bot.id.toLowerCase()) {
			return ignore("comment authored by the bot");
		}
		if (extractCommentType(payload) !== "text") return ignore("non-text comment");

		const body = extractCommentBody(payload);
		if (!mentionsUser(body, bot.id)) return ignore("bot not mentioned");

		const threadId = extractThreadId(payload);
		if (threadId === null) {
			return ignore("thread id not found in comment links", "warn");
		}

		const repoId = extractRepoId(payload);
		const prId = extractPrId(payload);
		const commentId = extractCommentId(payload);
		const dedupeKey = `${repoId}:${prId}:${commentId}`;
		const now = (this.deps.now ?? Date.now)();
		this.prune(now);
		if (this.seen.has(dedupeKey)) return ignore("comment already handled");

		const repository = [...this.deps.getRepositories()].find((repo) =>
			sameAzureDevOpsRepo(remoteUrl, repo.azureDevOpsUrl),
		);
		if (!repository) {
			return ignore(`no repository configured for ${remoteUrl}`, "warn");
		}

		const configured = parseAzureDevOpsUrl(repository.azureDevOpsUrl)!;
		this.seen.set(dedupeKey, now);

		const project = extractProject(payload);
		return {
			kind: "start",
			repository,
			ref: { org: configured.org, project, repoId, prId, threadId, commentId },
			branch: extractSourceBranch(payload),
			baseBranch: extractTargetBranch(payload) || repository.baseBranch,
			instructions: stripMention(body, bot.id),
			identifier: `${project}/${remote.repo}!${prId}`,
			sessionKey: `azdo:${configured.org}:${repoId}:${prId}`,
			prTitle: extractPrTitle(payload),
			requestedBy: payload.resource.comment.author?.displayName ?? "unknown",
		};
	}

	/** Let a comment be handled again, e.g. after its session failed to start. */
	forget(ref: AzureDevOpsCommentRef): void {
		this.seen.delete(`${ref.repoId}:${ref.prId}:${ref.commentId}`);
	}

	private prune(now: number): void {
		const windowMs = this.deps.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
		for (const [key, at] of this.seen) {
			if (now - at >= windowMs) this.seen.delete(key);
		}
	}
}

/** Text of the last assistant message in a runner transcript, if any. */
export function lastAssistantText(messages: ReadonlyArray<unknown>): string | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i] as {
			type?: string;
			message?: { content?: Array<{ type: string; text?: string }> };
		};
		if (message?.type !== "assistant") continue;
		const text = message.message?.content?.find(
			(block) => block.type === "text" && block.text,
		)?.text;
		return text ?? null;
	}
	return null;
}
```

- [ ] **Step 4: Rodar e ver passar** — mesmo comando, Expected: PASS.

- [ ] **Step 5: Checkpoint (sem commit)**

### Task 16: Platform `"azure-devops"` nos unions

**Files:**
- Modify: `packages/edge-worker/src/AgentSessionManager.ts:150,159`
- Modify: `packages/edge-worker/src/EdgeWorker.ts:7170`

- [ ] **Step 1:** Em `AgentSessionManager.createCyrusAgentSession`, troque o tipo do parâmetro:

```ts
		platform: "linear" | "github" | "gitlab" | "azure-devops" | "slack" = "linear",
```

e o JSDoc da linha 150 para `Source platform ("linear", "github", "gitlab", "azure-devops", "slack")`.

- [ ] **Step 2:** Em `EdgeWorker.buildAgentRunnerConfig`, o parâmetro:

```ts
		sessionPlatform: "linear" | "github" | "gitlab" | "azure-devops" = "linear",
```

Nada mais muda: o código já trata qualquer valor ≠ `"linear"` como `githubMcpConfigs` (linha ~7217) e só aplica regras Linear quando `=== "linear"`.

- [ ] **Step 3:** Run: `pnpm --filter cyrus-edge-worker typecheck` — Expected: sem erros.

- [ ] **Step 4: Checkpoint (sem commit)**

### Task 17: Wiring no `EdgeWorker`

**Files:**
- Modify: `packages/edge-worker/src/EdgeWorker.ts`

Esta task não tem teste unitário próprio (o handler GitLab equivalente também não tem); a lógica decisória está coberta na Task 15 e o fluxo é validado manualmente na Task 24. Siga os trechos GitLab citados para manter o estilo.

- [ ] **Step 1: Imports** — junto dos imports de `cyrus-gitlab-event-transport` (~linha 117-135):

```ts
import {
	AzureDevOpsApiClient,
	AzureDevOpsCommentService,
	AzureDevOpsEventTransport,
	type AzureDevOpsPrCommentPayload,
	azureDevOpsToolsMcpServerConfig,
	ensureAzureDevOpsCredentialHelper,
	PatTokenProvider,
	parseAzureDevOpsUrl,
} from "cyrus-azure-devops-event-transport";
import {
	type AzureDevOpsBotIdentity,
	type AzureDevOpsCommentDecision,
	AzureDevOpsPrCommentRouter,
	lastAssistantText,
} from "./AzureDevOpsPrCommentRouter.js";
```

- [ ] **Step 2: Campos** — perto de `private gitLabEventTransport` (~linha 247):

```ts
	private azureDevOpsEventTransport: AzureDevOpsEventTransport | null = null; // Azure DevOps PR comment webhooks (AZURE_DEVOPS_* env vars)
	private azureDevOpsClients = new Map<string, AzureDevOpsApiClient>(); // keyed by org
	private azureDevOpsIdentities = new Map<string, AzureDevOpsBotIdentity>(); // keyed by org
	private azureDevOpsCommentService = new AzureDevOpsCommentService((org) =>
		this.requireAzureDevOpsClient(org),
	);
	private azureDevOpsCommentRouter = new AzureDevOpsPrCommentRouter({
		getBotIdentity: (org) => this.getAzureDevOpsBotIdentity(org),
		getRepositories: () => this.repositories.values(),
	});
```

- [ ] **Step 3: Helpers de client, identidade e credential helper** — novos métodos privados, colocados logo após `registerGitLabEventTransport()`:

```ts
	private getAzureDevOpsPat(): string | null {
		return process.env.AZURE_DEVOPS_PAT?.trim() || null;
	}

	private requireAzureDevOpsClient(org: string): AzureDevOpsApiClient {
		const pat = this.getAzureDevOpsPat();
		if (!pat) throw new Error("AZURE_DEVOPS_PAT is not set");
		const key = org.toLowerCase(); // org names are case-insensitive
		let client = this.azureDevOpsClients.get(key);
		if (!client) {
			client = new AzureDevOpsApiClient({
				org,
				tokenProvider: new PatTokenProvider(pat),
			});
			this.azureDevOpsClients.set(key, client);
		}
		return client;
	}

	/**
	 * Identity of the PAT's user in `org`, cached after the first success.
	 * Returns null (callers fail closed) when it cannot be resolved.
	 */
	private async getAzureDevOpsBotIdentity(
		org: string,
	): Promise<AzureDevOpsBotIdentity | null> {
		const key = org.toLowerCase();
		const cached = this.azureDevOpsIdentities.get(key);
		if (cached) return cached;
		try {
			const identity = await this.requireAzureDevOpsClient(org).getConnectionData();
			this.azureDevOpsIdentities.set(key, identity);
			return identity;
		} catch (error) {
			this.logger.warn(
				`Could not resolve Azure DevOps bot identity for org ${org}: ${error instanceof Error ? error.message : error}`,
			);
			return null;
		}
	}

	/** Install the env-backed git credential helper in Azure DevOps repos. */
	private ensureAzureDevOpsGitAuth(repos: Iterable<RepositoryConfig>): void {
		if (!this.getAzureDevOpsPat()) return;
		for (const repo of repos) {
			if (!parseAzureDevOpsUrl(repo.azureDevOpsUrl)) continue;
			try {
				if (ensureAzureDevOpsCredentialHelper(repo.repositoryPath)) {
					this.logger.info(
						`Configured Azure DevOps git credential helper for ${repo.name}`,
					);
				}
			} catch (error) {
				this.logger.warn(
					`Failed to configure Azure DevOps git credential helper for ${repo.name}: ${error instanceof Error ? error.message : error}`,
				);
			}
		}
	}

	/**
	 * Tools MCP server for the session's Azure DevOps repos. One org per
	 * session: the first Azure DevOps repo wins.
	 */
	private getAzureDevOpsMcpServers(
		repositoryIds: string[],
	): Record<string, McpServerConfig> {
		const pat = this.getAzureDevOpsPat();
		if (!pat) return {};
		const orgs = repositoryIds
			.map((id) => parseAzureDevOpsUrl(this.repositories.get(id)?.azureDevOpsUrl)?.org)
			.filter((org): org is string => Boolean(org));
		const [org] = orgs;
		if (!org) return {};
		if (new Set(orgs.map((o) => o.toLowerCase())).size > 1) {
			this.logger.warn(
				`Session spans several Azure DevOps orgs (${orgs.join(", ")}); tools are available for ${org} only`,
			);
		}
		return { "azure-devops": azureDevOpsToolsMcpServerConfig({ org, pat }) };
	}
```

Confirme que `McpServerConfig` já é importado no `EdgeWorker.ts` (`grep -n "McpServerConfig" packages/edge-worker/src/EdgeWorker.ts`); se não, importe de `cyrus-claude-runner` como no `McpConfigService.ts`.

- [ ] **Step 4: Ligar no `McpConfigService`** — no `new McpConfigService({...})` (~linha 631), depois de `getTrackerMcpServers`:

```ts
			getRepositoryMcpServers: (repositoryIds) =>
				this.getAzureDevOpsMcpServers(repositoryIds),
```

- [ ] **Step 5: Credential helper no ciclo de vida dos repos**

- No fim do bloco do construtor que popula `this.repositories` (procure o loop que chama `resolvePath(...)` e faz `this.repositories.set(...)`), adicione: `this.ensureAzureDevOpsGitAuth(this.repositories.values());`
- No fim de `addNewRepositories(repos)` (~linha 3501) e no fim de `updateModifiedRepositories(repos)` (~linha 3539), use as cópias **já resolvidas** em `this.repositories` — o argumento `repos` traz `repositoryPath` cru (pode ser `~/...`, regra 11 do `CLAUDE.md`) e, em `addNewRepositories`, inclui repos inativos que não foram adicionados:

```ts
		this.ensureAzureDevOpsGitAuth(
			repos
				.map((r) => this.repositories.get(r.id))
				.filter((r): r is RepositoryConfig => r !== undefined),
		);
```

Confirme lendo os dois métodos que `resolvedRepo` é montado com spread do repo (`...repo`), então `azureDevOpsUrl` é propagado; se algum copiar campos um a um, inclua `azureDevOpsUrl`.

- [ ] **Step 6: Registrar o transport** — novo método, ao lado de `registerGitLabEventTransport()`:

```ts
	/**
	 * Register POST /azure-devops-webhook for Azure DevOps "Pull request
	 * commented on" service hooks. Requires AZURE_DEVOPS_PAT and
	 * AZURE_DEVOPS_WEBHOOK_SECRET.
	 */
	private registerAzureDevOpsEventTransport(): void {
		if (!this.getAzureDevOpsPat()) {
			this.logger.debug("Azure DevOps webhooks disabled: AZURE_DEVOPS_PAT not set");
			return;
		}
		const secret = process.env.AZURE_DEVOPS_WEBHOOK_SECRET?.trim();
		if (!secret) {
			this.logger.warn(
				"Azure DevOps webhooks disabled: AZURE_DEVOPS_WEBHOOK_SECRET not set (PR creation still works)",
			);
			return;
		}

		this.azureDevOpsEventTransport = new AzureDevOpsEventTransport({
			fastifyServer: this.sharedApplicationServer.getFastifyInstance(),
			secret,
		});
		this.azureDevOpsEventTransport.on("event", (payload) => {
			this.handleAzureDevOpsWebhook(payload).catch((error) => {
				this.logger.error(
					"Failed to handle Azure DevOps webhook",
					error instanceof Error ? error : new Error(String(error)),
				);
			});
		});
		this.azureDevOpsEventTransport.on("error", (error: Error) => {
			this.handleError(error);
		});
		this.azureDevOpsEventTransport.register();
		this.logger.info("Webhook endpoint: POST /azure-devops-webhook");
	}
```

E em `start()` (~linha 903), depois de `this.registerGitLabEventTransport();`:

```ts
		this.registerAzureDevOpsEventTransport();
```

Sem PAT, `registerAzureDevOpsEventTransport` só loga em debug; o aviso de "PAT ausente com repo ADO configurado" vem do passo seguinte.

- [ ] **Step 7: Aviso de boot** — no mesmo ponto de `start()`, logo depois do registro:

```ts
		const adoRepos = [...this.repositories.values()].filter((r) => r.azureDevOpsUrl);
		if (adoRepos.length > 0 && !this.getAzureDevOpsPat()) {
			this.logger.warn(
				`AZURE_DEVOPS_PAT is not set: Azure DevOps repos (${adoRepos.map((r) => r.name).join(", ")}) cannot push, open PRs or receive PR comments`,
			);
		}
```

- [ ] **Step 8: Extrair o criador de worktree compartilhado** — renomeie o corpo de `createGitLabWorkspace` (~linha 2779) para um método genérico e mantenha o GitLab como wrapper fino, sem mudar comportamento:

```ts
	private async createGitLabWorkspace(
		repository: RepositoryConfig,
		branchRef: string,
		mrIid: number,
	): Promise<{ path: string; isGitWorktree: boolean } | null> {
		return this.createPullRequestWorkspace(repository, branchRef, {
			id: `gitlab-mr-${mrIid}`,
			identifier: `MR-${mrIid}`,
			title: `MR !${mrIid}`,
		});
	}

	/**
	 * Create (or reuse) a git worktree checked out on a pull/merge request
	 * branch, for sessions started from a forge comment.
	 */
	private async createPullRequestWorkspace(
		repository: RepositoryConfig,
		branchRef: string,
		synthetic: { id: string; identifier: string; title: string },
	): Promise<{ path: string; isGitWorktree: boolean } | null> {
		try {
			const syntheticIssue = {
				id: synthetic.id,
				identifier: synthetic.identifier,
				title: synthetic.title,
				description: null,
				url: "",
				branchName: branchRef,
				assigneeId: null,
				stateId: null,
				teamId: null,
				labelIds: [],
				priority: 0,
				createdAt: new Date(),
				updatedAt: new Date(),
				archivedAt: null,
				state: Promise.resolve(undefined),
				assignee: Promise.resolve(undefined),
				team: Promise.resolve(undefined),
				parent: Promise.resolve(undefined),
				project: Promise.resolve(undefined),
				labels: () => Promise.resolve({ nodes: [] }),
				comments: () => Promise.resolve({ nodes: [] }),
				attachments: () => Promise.resolve({ nodes: [] }),
				children: () => Promise.resolve({ nodes: [] }),
				inverseRelations: () => Promise.resolve({ nodes: [] }),
				update: () =>
					Promise.resolve({
						success: true,
						issue: undefined,
						lastSyncId: 0,
					}),
			} as unknown as Issue;

			return await this.gitService.createGitWorktree(syntheticIssue, [repository]);
		} catch (error) {
			this.logger.error(
				`Failed to create workspace for ${synthetic.identifier}`,
				error instanceof Error ? error : new Error(String(error)),
			);
			return null;
		}
	}
```

Os campos de `description` a `update` são cópia literal de `createGitLabWorkspace` (EdgeWorker.ts ~2790-2816); confira com `git diff` que só `id`/`identifier`/`title` viraram parâmetros. A única mudança observável para GitLab é o texto do log de erro.

- [ ] **Step 9: Handler** — novo método, depois de `findRepositoryByGitLabUrl`:

```ts
	/**
	 * Handle an Azure DevOps "Pull request commented on" event that mentions
	 * the bot: start a session on the PR branch and reply in the same thread.
	 * Mirrors handleGitLabWebhook.
	 */
	private async handleAzureDevOpsWebhook(
		payload: AzureDevOpsPrCommentPayload,
	): Promise<void> {
		this.activeWebhookCount++;
		try {
			const decision = await this.azureDevOpsCommentRouter.decide(payload);
			if (decision.kind === "ignore") {
				const message = `Ignoring Azure DevOps comment: ${decision.reason}`;
				if (decision.level === "warn") this.logger.warn(message);
				else this.logger.debug(message);
				return;
			}
			const { repository, ref, branch, baseBranch, identifier, sessionKey } =
				decision;
			this.logger.info(`Processing Azure DevOps comment on ${identifier}`);

			this.azureDevOpsCommentService.likeComment(ref).catch((err: unknown) => {
				this.logger.warn(
					`Failed to like Azure DevOps comment: ${err instanceof Error ? err.message : err}`,
				);
			});

			const agentSessionManager = this.agentSessionManager;
			let workspace: { path: string; isGitWorktree: boolean } | null = null;
			const multiRepoSession =
				agentSessionManager.getActiveMultiRepoSessionForRepository(repository.id);
			if (multiRepoSession) {
				workspace = {
					path:
						multiRepoSession.workspace.repoPaths?.[repository.id] ??
						multiRepoSession.workspace.path,
					isGitWorktree: true,
				};
			} else {
				workspace = await this.createPullRequestWorkspace(repository, branch, {
					id: `azure-devops-pr-${ref.prId}`,
					identifier: `PR-${ref.prId}`,
					title: `PR !${ref.prId}`,
				});
			}
			if (!workspace) {
				this.logger.error(`Failed to create workspace for ${identifier}`);
				this.azureDevOpsCommentRouter.forget(ref); // let a re-post retry
				return;
			}

			if (agentSessionManager.getActiveSessionsByBranchName(branch)[0]) {
				this.logger.warn(
					`Reusing workspace of an active session on ${branch} — concurrent writes possible`,
				);
			}

			const issueMinimal: IssueMinimal = {
				id: sessionKey,
				identifier,
				title: decision.prTitle || `PR !${ref.prId}`,
				branchName: branch,
			};
			const sessionId = `azure-devops-${Date.now()}`;
			agentSessionManager.createCyrusAgentSession(
				sessionId,
				sessionKey,
				issueMinimal,
				workspace,
				"azure-devops", // Don't stream activities to Linear
				[
					{
						repositoryId: repository.id,
						branchName: branch,
						baseBranchName: baseBranch,
					},
				],
			);
			this.sessionRepositories.set(sessionId, repository.id);
			const activitySink = this.getActivitySinkForRepo(repository.id);
			if (activitySink) {
				agentSessionManager.setActivitySink(sessionId, activitySink);
			}
			const session = agentSessionManager.getSession(sessionId);
			if (!session) {
				this.logger.error(`Failed to create session for ${identifier}`);
				this.azureDevOpsCommentRouter.forget(ref);
				return;
			}
			if (!session.metadata) session.metadata = {};
			session.metadata.commentId = String(ref.commentId);

			const { config: runnerConfig, runnerType } =
				await this.buildAgentRunnerConfig(
					session,
					repository,
					sessionId,
					this.buildAzureDevOpsSystemPrompt(decision),
					this.toolPermissionResolver.buildGithubAllowedTools(repository),
					[repository.repositoryPath],
					this.buildDisallowedTools(repository),
					undefined, // resumeSessionId
					undefined, // labels
					undefined, // issueDescription
					200, // maxTurns
					undefined, // linearWorkspaceId
					this.buildSkillSessionContext(repository, undefined, session),
					"azure-devops", // sessionPlatform → uses githubMcpConfigs override
				);
			const runner = this.createRunnerForType(runnerType, runnerConfig);
			agentSessionManager.addAgentRunner(sessionId, runner);
			await this.savePersistedState();
			this.emit(
				"session:started",
				sessionKey,
				issueMinimal as unknown as Issue,
				repository.id,
			);

			try {
				const sessionInfo = await runner.start(decision.instructions);
				this.logger.info(`Azure DevOps session started: ${sessionInfo.sessionId}`);
				await this.postAzureDevOpsReply(decision, runner);
			} catch (error) {
				this.logger.error(
					`Azure DevOps session error for ${identifier}`,
					error instanceof Error ? error : new Error(String(error)),
				);
			} finally {
				await this.savePersistedState();
			}
		} catch (error) {
			this.logger.error(
				"Failed to process Azure DevOps webhook",
				error instanceof Error ? error : new Error(String(error)),
			);
		} finally {
			this.activeWebhookCount--;
		}
	}

	private buildAzureDevOpsSystemPrompt(
		decision: Extract<AzureDevOpsCommentDecision, { kind: "start" }>,
	): string {
		const { ref, branch, baseBranch, prTitle, requestedBy, instructions } = decision;
		return `You are working on an Azure DevOps (Azure Repos) pull request.

## Context
- **Organization**: ${ref.org}
- **Project**: ${ref.project}
- **Repository id**: ${ref.repoId}
- **Pull request**: !${ref.prId} - ${prTitle || "Untitled"}
- **Branch**: ${branch} (target: ${baseBranch})
- **Requested by**: ${requestedBy}

## Task
${instructions}

## Instructions
- You are already checked out on the PR branch \`${branch}\`
- Use the \`azure-devops\` MCP tools to read the pull request and its review threads (\`repo_pull_request\`, \`repo_pull_request_thread\`); use \`git diff origin/${baseBranch}...HEAD\` for the code changes
- Make changes directly on this branch, then commit and push them
- Your final message is posted as a reply in the comment thread, so keep it concise`;
	}

	private async postAzureDevOpsReply(
		decision: Extract<AzureDevOpsCommentDecision, { kind: "start" }>,
		runner: IAgentRunner,
	): Promise<void> {
		try {
			const summary =
				lastAssistantText(runner.getMessages()) ??
				"Task completed. Please review the changes on this branch.";
			await this.azureDevOpsCommentService.replyInThread(decision.ref, summary);
			this.logger.info(`Posted Azure DevOps reply to ${decision.identifier}`);
		} catch (error) {
			this.logger.error(
				"Failed to post Azure DevOps reply",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}
```

- [ ] **Step 10: `<agent_context>` com dados do repo ADO** — substitua `buildAgentContextBlock()` (~linha 7006) por uma versão que recebe o repositório, e atualize o único call site (~linha 6932) para `this.buildAgentContextBlock(repositories[0])`:

```ts
	private buildAgentContextBlock(repository?: RepositoryConfig): string {
		const githubBot = process.env.GITHUB_BOT_USERNAME || "";
		const gitlabBot = process.env.GITLAB_BOT_USERNAME || "";
		const ado = parseAzureDevOpsUrl(repository?.azureDevOpsUrl);
		const adoBot = ado
			? this.azureDevOpsIdentities.get(ado.org.toLowerCase())?.displayName
			: undefined;

		if (!githubBot && !gitlabBot && !ado) {
			return "";
		}

		const lines: string[] = ["\n\n<agent_context>"];
		if (githubBot) {
			lines.push(`  <github_bot_username>${githubBot}</github_bot_username>`);
		}
		if (gitlabBot) {
			lines.push(`  <gitlab_bot_username>${gitlabBot}</gitlab_bot_username>`);
		}
		if (ado) {
			lines.push(`  <azure_devops_url>${repository!.azureDevOpsUrl}</azure_devops_url>`);
			lines.push(`  <azure_devops_org>${ado.org}</azure_devops_org>`);
			lines.push(`  <azure_devops_project>${ado.project}</azure_devops_project>`);
			lines.push(`  <azure_devops_repo>${ado.repo}</azure_devops_repo>`);
			if (adoBot) {
				lines.push(`  <azure_devops_bot_name>${adoBot}</azure_devops_bot_name>`);
			}
		}
		lines.push("</agent_context>");

		return lines.join("\n");
	}
```

Para o nome do bot já estar em cache na primeira sessão, aqueça a identidade no `start()`, depois do aviso do Step 7:

```ts
		for (const org of new Set(
			adoRepos
				.map((r) => parseAzureDevOpsUrl(r.azureDevOpsUrl)?.org)
				.filter((o): o is string => Boolean(o)),
		)) {
			void this.getAzureDevOpsBotIdentity(org);
		}
```

(Só roda se houver PAT? `getAzureDevOpsBotIdentity` lança e loga warn sem PAT — envolva o loop em `if (this.getAzureDevOpsPat())`.)

- [ ] **Step 11: Typecheck, testes, lint**

Run: `pnpm --filter cyrus-edge-worker typecheck && pnpm --filter cyrus-edge-worker test:run && pnpm biome check --write packages/edge-worker/src`
Expected: tudo verde. Testes de prompt-assembly de sessão single-repo não mudam (o bloco ADO só aparece com `azureDevOpsUrl`).

- [ ] **Step 12: Conferir env das sessões**

Run: `grep -n "process.env" packages/claude-runner/src/ClaudeRunner.ts | head`
Expected: o env do processo filho espalha `process.env` (linha ~183/691), então `AZURE_DEVOPS_PAT` chega ao `git push` do agente. Para outros runners (codex, cursor, gemini, opencode), rode o mesmo grep em `packages/<runner>/src` e anote no PR se algum filtra o env (o push falharia só nesses runners).

- [ ] **Step 13: Checkpoint (sem commit)**

---

## Chunk 6: Roteamento, prompts, CLI, skill, docs e verificação

### Task 18: `RepositoryRouter`

**Files:**
- Modify: `packages/edge-worker/src/RepositoryRouter.ts:425-432,659,750`
- Modify: `packages/edge-worker/test/RepositoryRouter.test.ts` (builder ~linha 62; casos após ~linha 555)

- [ ] **Step 1: Teste que falha** — no builder de repositório do teste, junto de `withGithubUrl`:

```ts
	withAzureDevOpsUrl(url: string): this {
		this.config.azureDevOpsUrl = url;
		return this;
	}
```

E um caso novo dentro de `describe("when issue description contains [repo=...] tag", ...)`, copiando a estrutura de `"should route to repository when tag matches GitHub URL"`:

```ts
			it("should route to repository when tag matches an Azure DevOps project/repo", async () => {
				const adoRepo = env
					.repository("repo-ado", "Frontend")
					.inWorkspace("default-workspace")
					.withAzureDevOpsUrl("https://dev.azure.com/acme/Web/_git/frontend")
					.build();
				const otherRepo = env
					.repository("repo-2", "Other Repo")
					.inWorkspace("default-workspace")
					.withGithubUrl("https://github.com/org/other-repo")
					.build();
				env.issueHasDescription("issue-1", "Fix it [repo=Web/frontend]");
				const webhook = env
					.webhook()
					.inWorkspace("default-workspace")
					.forIssue("issue-1", "TEST-123")
					.build();

				const result = await env.router.determineRepositoryForWebhook(webhook, [
					otherRepo,
					adoRepo,
				]);

				expectRouting(result).shouldSelectRepositoryVia(adoRepo, "description-tag");
			});
```

Se existir teste do fluxo de seleção (elicitation) que confere `value` das opções ou a resposta por URL (procure `workspaceRepos.find` / `value:` no arquivo de teste), adicione um caso com `azureDevOpsUrl` no mesmo formato.

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm --filter cyrus-edge-worker exec vitest run RepositoryRouter`
Expected: FAIL no caso novo.

- [ ] **Step 3: Implementar**

Import no topo: `import { azureDevOpsRepoMatchesTag } from "cyrus-azure-devops-event-transport";`

Match por tag (~linha 427), acrescente à condição:

```ts
						repo.gitlabUrl?.endsWith(`/${repoTag.repo}.git`) ||
						azureDevOpsRepoMatchesTag(repo.azureDevOpsUrl, repoTag.repo)
```

Atualize o comentário logo acima para `// Match by GitHub/GitLab/Azure DevOps URL path segment ...`.

`value` (~linha 659):

```ts
			value: repo.githubUrl || repo.gitlabUrl || repo.azureDevOpsUrl || repo.name,
```

Resposta (~linha 750):

```ts
				repo.githubUrl === reply ||
				repo.gitlabUrl === reply ||
				repo.azureDevOpsUrl === reply ||
				repo.name === reply,
```

- [ ] **Step 4: Rodar e ver passar** — mesmo comando, Expected: PASS (casos novos e antigos).

- [ ] **Step 5: Checkpoint (sem commit)**

### Task 19: `PromptBuilder` routing context

**Files:**
- Modify: `packages/edge-worker/src/PromptBuilder.ts:611-646`
- Modify: `packages/edge-worker/test/prompt-assembly.routing-context.test.ts:196-212`

- [ ] **Step 1: Atualizar o teste (prompt inteiro, regra do `CLAUDE.md`)** — no expected de `prompt-assembly.routing-context.test.ts`, depois de cada `<gitlab_url>N/A</gitlab_url>` (linhas ~199 e ~208) adicione:

```
    <azure_devops_url>N/A</azure_devops_url>
```

Adicione também um cenário novo (copie o cenário multi-repo existente do arquivo) em que um dos repositórios tem só `azureDevOpsUrl: "https://dev.azure.com/acme/Web/_git/frontend"` (sem `githubUrl`/`gitlabUrl`). O expected integral deve conter, para esse repo, `<github_url>N/A</github_url>`, `<gitlab_url>N/A</gitlab_url>`, `<azure_devops_url>https://dev.azure.com/acme/Web/_git/frontend</azure_devops_url>` e o tag `` `[repo=Web/frontend]` ``. Use `.expectSystemPrompt(...)` com o texto integral, nunca `.toContain()`.

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm --filter cyrus-edge-worker exec vitest run prompt-assembly.routing-context`
Expected: FAIL (linha `<azure_devops_url>` ausente).

- [ ] **Step 3: Implementar** — import `parseAzureDevOpsUrl` de `cyrus-azure-devops-event-transport`. Troque o cálculo de `repoIdentifier`:

```ts
			const ado = parseAzureDevOpsUrl(repo.azureDevOpsUrl);
			const repoIdentifier = repo.githubUrl
				? repo.githubUrl.replace("https://github.com/", "")
				: repo.gitlabUrl
					? repo.gitlabUrl.replace(/https?:\/\/[^/]+\//, "")
					: ado
						? `${ado.project}/${ado.repo}`
						: repo.name;
```

E no template, depois de `<gitlab_url>`:

```ts
    <azure_devops_url>${repo.azureDevOpsUrl || "N/A"}</azure_devops_url>
```

- [ ] **Step 4: Rodar e ver passar** — Run: `pnpm --filter cyrus-edge-worker exec vitest run prompt-assembly` — Expected: PASS em todos os `prompt-assembly*`.

- [ ] **Step 5: Checkpoint (sem commit)**

### Task 20: `SelfAddRepoCommand`

**Files:**
- Modify: `apps/cli/src/commands/SelfAddRepoCommand.ts:238,266-271`

- [ ] **Step 1: Teste** — procure teste existente: `ls apps/cli/src/commands/*.test.ts apps/cli/test 2>/dev/null | grep -i selfadd`. Se existir e cobrir detecção de `githubUrl`/`gitlabUrl`, acrescente um caso com `https://acme@dev.azure.com/acme/Web/_git/frontend` esperando `azureDevOpsUrl: "https://dev.azure.com/acme/Web/_git/frontend"` e nenhum `githubUrl`/`gitlabUrl`. Se não existir, não crie scaffolding novo (política de verificação proporcional do `CLAUDE.md`); a validação é o Step 4.

- [ ] **Step 2: Implementar** — imports:

```ts
import { execFileSync } from "node:child_process";
import {
	AZURE_DEVOPS_CREDENTIAL_HELPER,
	AZURE_DEVOPS_CREDENTIAL_KEYS,
	ensureAzureDevOpsCredentialHelper,
	parseAzureDevOpsUrl,
} from "cyrus-azure-devops-event-transport";
```

(Se `execSync` já vem de `node:child_process`, acrescente `execFileSync` no mesmo import.)

Clone (~linha 238) — troque o `try` por:

```ts
				try {
					if (parseAzureDevOpsUrl(url)) {
						// Use the env-backed helper for the clone itself; it is
						// persisted in the repo's local config right after.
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
						ensureAzureDevOpsCredentialHelper(repositoryPath);
					} else {
						execSync(`git clone ${url} ${repositoryPath}`, { stdio: "inherit" });
					}
				} catch {
```

Detecção (~linha 266):

```ts
			const ado = parseAzureDevOpsUrl(url);
			if (ado) {
				repoConfig.azureDevOpsUrl = `https://dev.azure.com/${encodeURIComponent(ado.org)}/${encodeURIComponent(ado.project)}/_git/${encodeURIComponent(ado.repo)}`;
			} else if (url.includes("gitlab.com") || url.includes("gitlab.")) {
				repoConfig.gitlabUrl = url.replace(/\.git$/, "");
			} else if (url.includes("github.com")) {
				repoConfig.githubUrl = url.replace(/\.git$/, "");
			}
```

- [ ] **Step 3: Typecheck** — Run: `pnpm --filter cyrus-azure-devops-event-transport build && pnpm --filter cyrus-ai typecheck` (confira o nome do pacote em `apps/cli/package.json`; ajuste o filtro).
Expected: sem erros.

- [ ] **Step 4: Validação** — coberta pela validação manual (Task 24, passo de `cyrus self-add-repo` com URL ADO).

- [ ] **Step 5: Checkpoint (sem commit)**

### Task 21: Skill `verify-and-ship`

**Files:**
- Modify: `skills/verify-and-ship/SKILL.md:82-108`

Mudança de instrução de agente: sem teste automatizado; revisão direta.

- [ ] **Step 1:** Troque a linha 82 por:

```markdown
Determine the platform from the repository context: `<github_url>` / `<gitlab_url>` in the issue context, `<azure_devops_url>` in the `<agent_context>` block of the system prompt, or `git remote get-url origin` (a `dev.azure.com` or `visualstudio.com` remote means Azure DevOps). Use the appropriate tool for the platform.
```

- [ ] **Step 2:** Depois da seção `### GitLab ...` (linha ~96), adicione:

````markdown
### Azure DevOps (when `<azure_devops_url>` is present and not `N/A`)

Azure DevOps has no CLI here; use the `azure-devops` MCP tools with `project` = `<azure_devops_project>` and `repositoryId` = `<azure_devops_repo>`.

```bash
git push -u origin HEAD
```

1. `repo_pull_request` with `action: "list"` and `sourceBranch` = the current branch.
2. If no PR is returned, `repo_pull_request_write` with `action: "create"`, `sourceBranch` = the current branch, `targetBranch` = base_branch from context, a descriptive `title` and `description: "Work in progress"` (created as a draft).
3. For the final description below, use `repo_pull_request_write` with `action: "update"`, the `pullRequestId`, `title` and `description`; pass `isDraft: false` only when marking ready. The tool appends the Cyrus marker itself.
````

- [ ] **Step 3:** Na bullet **Interaction tip** (~linha 105), troque o trecho do nome do bot por:

```markdown
- **Interaction tip**: Add this at the end (before the marker), using the bot username from `<github_bot_username>` or `<gitlab_bot_username>` in the `<agent_context>` block of the system prompt — for Azure DevOps use `<azure_devops_bot_name>` (reviewers mention it by display name). If `<agent_context>` is not present, default to `cyrusagent`:
```

- [ ] **Step 4:** Os symlinks de harness (`.claude/skills`, `packages/edge-worker/cyrus-skills-plugin/skills`) apontam para este arquivo; não edite cópias. Confira: `git ls-files -s packages/edge-worker/cyrus-skills-plugin/skills/verify-and-ship` mostra modo `120000`. Neste checkout Windows `core.symlinks=false`, então esses links são arquivos-texto com o caminho do alvo — não os edite nem "conserte"; `git status` não deve listá-los.

- [ ] **Step 5: Checkpoint (sem commit)**

### Task 22: Documentação e changelog

**Files:**
- Create: `docs/GIT_AZURE_DEVOPS.md`
- Modify: `docs/CONFIG_FILE.md`
- Modify: `CHANGELOG.md`

- [ ] **Step 1:** Leia `docs/GIT_GITLAB.md` e escreva `docs/GIT_AZURE_DEVOPS.md` com a mesma estrutura de seções, cobrindo:
  1. **Requisitos:** Azure DevOps Services (`dev.azure.com`); Server on-prem não suportado.
  2. **Conta de serviço e PAT:** licença Basic; escopos **Code (Read & Write)** e **Pull Request Threads (Read & Write)**; validade e rotação.
  3. **Env vars:** `AZURE_DEVOPS_PAT`, `AZURE_DEVOPS_WEBHOOK_SECRET` (tabela da spec).
  4. **Config do repo:** `"azureDevOpsUrl": "https://dev.azure.com/org/proj/_git/repo"`; `cyrus self-add-repo <url ADO>` preenche sozinho.
  5. **Git auth:** credential helper local em `.git/config` (sem segredo; lê `AZURE_DEVOPS_PAT`); sobrescreve helpers globais (ex. Git Credential Manager) só para `dev.azure.com` / `*.visualstudio.com` nesses repos.
  6. **Service hook:** Project Settings → Service hooks → Web Hooks → "Pull request commented on"; URL `https://<público>/azure-devops-webhook`; HTTP header `X-Cyrus-Webhook-Secret: <segredo>`; filtro opcional por repositório.
  7. **Uso:** mencione a conta de serviço no PR; Cyrus dá like no comentário e responde na mesma thread.
  8. **Allowed tools:** `mcp__azure-devops` faz parte dos defaults; times com lista customizada precisam incluí-lo.
  9. **Limitações:** uma org por sessão; sem reação a pipeline; sem Azure Boards (ainda).
  10. **Troubleshooting:** 401/403 (PAT/escopos), sem resposta (secret, menção, repo não casado — ver logs `Ignoring Azure DevOps comment:`), push falhando (env do runner).

- [ ] **Step 2:** Em `docs/CONFIG_FILE.md`, na tabela/lista de campos de repositório ao lado de `gitlabUrl`, adicione `azureDevOpsUrl` — "URL do repositório no Azure Repos (`https://dev.azure.com/{org}/{project}/_git/{repo}`). Ver `GIT_AZURE_DEVOPS.md`."

- [ ] **Step 3:** Em `CHANGELOG.md`, sob `## [Unreleased]` → `### Added` (crie a subseção se não existir):

```markdown
- Azure DevOps (Azure Repos) support: Cyrus can push to Azure Repos, open and update pull requests, and answer pull request comments that mention its account. See `docs/GIT_AZURE_DEVOPS.md`.
```

O link do PR é adicionado quando o PR existir (regra do `CLAUDE.md`).

- [ ] **Step 4: Checkpoint (sem commit)**

### Task 23: Verificação completa

- [ ] **Step 1:** Run: `pnpm install && pnpm build`
Expected: build de todos os pacotes sem erro.

- [ ] **Step 2:** Run: `pnpm typecheck`
Expected: sem erros.

- [ ] **Step 3:** Run: `pnpm lint`
Expected: sem erros (rode `pnpm biome check --write` nos arquivos tocados se houver só formatação).

- [ ] **Step 4:** Run: `pnpm test:packages:run`
Expected: todos passam. Qualquer falha fora dos arquivos tocados: investigar com @superpowers:systematic-debugging antes de mexer.

- [ ] **Step 5:** Run: `pnpm audit`
Expected: nenhum advisory novo (política do `CLAUDE.md`; o pacote novo só usa deps já presentes no workspace).

- [ ] **Step 6: F1** — seguir `skills/f1-test-drive/SKILL.md` e rodar o cenário de roteamento por `[repo=...]` existente como regressão (mudanças em `RepositoryRouter` e `PromptBuilder`). Registrar no PR que o fluxo Azure DevOps em si não é coberto pelo F1.

- [ ] **Step 7: Checkpoint (sem commit)** — `git status --short` e revisar o diff completo com `git diff --stat`.

### Task 24: Validação manual (org ADO de teste)

Feita com o usuário; requer PAT de conta de serviço, um repo de teste e o túnel público (ngrok do `docker-compose.yml` do usuário).

- [ ] **Step 1:** `cyrus self-add-repo https://<org>@dev.azure.com/<org>/<proj>/_git/<repo>` com `AZURE_DEVOPS_PAT` setado → clone ok; `config.json` com `azureDevOpsUrl`; `git -C <repo> config --local --get-all credential.https://dev.azure.com.helper` mostra a linha vazia + helper; o PAT não aparece em `.git/config`.
- [ ] **Step 2:** Configurar o service hook; capturar o primeiro payload real (log debug ou `ngrok` inspector em `:4040`) e comparar com `test/fixtures/pr-comment-event.json`. Se divergir (em especial `_links`), atualizar a fixture e os extratores, rodar os testes de novo.
- [ ] **Step 3:** Issue Linear roteada para o repo ADO → branch pushado, PR draft criado com `<!-- generated-by-cyrus -->` na descrição, depois atualizado com a descrição completa.
- [ ] **Step 4:** Comentário no PR mencionando a conta de serviço → like no comentário + resposta na mesma thread.
- [ ] **Step 5:** Comentário sem menção → nada acontece (log `Ignoring Azure DevOps comment: bot not mentioned`).
- [ ] **Step 6:** Editar o comentário do Step 4 → nenhuma sessão nova (dedupe).
- [ ] **Step 7:** Header de secret errado (curl manual) → 401.
