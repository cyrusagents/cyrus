# Azure DevOps (Azure Repos) como git host — Design

**Data:** 2026-12-01
**Status:** aprovado em brainstorming, revisado (1ª rodada), aguardando revisão do usuário
**Escopo:** sub-projeto 1 de 2 da integração Azure DevOps

## Contexto

Cyrus hoje suporta dois git hosts: GitHub (`github-event-transport`) e GitLab (`gitlab-event-transport`). O objetivo final é um fluxo 100% Azure DevOps (ADO): work item no Azure Boards → código → Pull Request no Azure Repos. O trabalho foi dividido em dois sub-projetos, cada um com spec/plano/implementação próprios:

1. **Azure Repos como git host** (este documento) — Cyrus usa repos do ADO, abre/atualiza PRs e responde a comentários que mencionam o bot em PRs. Tarefas continuam vindo do Linear.
2. **Azure Boards como issue tracker** (spec futuro) — work items do ADO disparam sessões, no padrão `plane-event-transport`.

## Decisões

| Tema | Decisão |
|---|---|
| Instância | Apenas **Azure DevOps Services**. API sempre em `https://dev.azure.com/{org}`. URLs legadas `https://{org}.visualstudio.com/...` são aceitas na leitura (config e payload) e normalizadas para `{org}`. Azure DevOps Server (on-prem) fora de escopo. |
| Escopo funcional | Criar/atualizar PR **e** responder a comentários com menção ao bot no PR (paridade com GitLab). Reação a falha de pipeline fica fora. |
| Identidade | **PAT** de uma conta de serviço na v1, isolado atrás de `AzureDevOpsTokenProvider` para permitir service principal (Entra ID) depois sem mudar consumidores. |
| Ferramentas do agente | **MCP tools próprias**, portadas de [`microsoft/azure-devops-mcp`](https://github.com/microsoft/azure-devops-mcp) (MIT, v2.11.1) — apenas as tools de PR necessárias. Sem dependência de `@azure-devops/mcp` e sem CLI `az`. |
| Acesso à API | **Client REST próprio com `fetch`** (estilo `PlaneApiClient`), não o SDK `azure-devops-node-api`. |
| Marcador `<!-- generated-by-cyrus -->` | Aplicado **pela própria tool** `repo_pull_request_write` em `create`/`update`. `PrMarkerHook` não muda (YAGNI: o hook existe porque `gh`/`glab` são CLIs que o Cyrus não controla; aqui a tool é nossa). |
| Git auth (fetch/push) | **Credential helper** escopado a `https://dev.azure.com` que lê `AZURE_DEVOPS_PAT` do ambiente. PAT não é gravado em `.git/config`, URL de remote ou arquivo. |

## Arquitetura

### Pacote novo: `packages/azure-devops-event-transport`

Mesmo formato do `plane-event-transport` (client REST + servidor MCP stdio + transport de webhook).

| Arquivo | Responsabilidade |
|---|---|
| `src/AzureDevOpsTokenProvider.ts` | Interface `AzureDevOpsTokenProvider { getAuthHeader(): Promise<string> }`. Implementação v1: `PatTokenProvider(pat)` → `Basic base64(":" + pat)`. |
| `src/AzureDevOpsApiClient.ts` | `new AzureDevOpsApiClient({ org, tokenProvider, fetch? })`. Chamadas REST em `https://dev.azure.com/{org}/...`. Recusa qualquer URL cujo host não seja `dev.azure.com` antes de anexar auth. Redige o header em mensagens de erro. |
| `src/azure-devops-url.ts` | `parseAzureDevOpsUrl(url) → { org, project, repo } \| null`. Aceita `https://dev.azure.com/{org}/{project}/_git/{repo}`, `https://{user}@dev.azure.com/...`, `https://{org}.visualstudio.com/{project}/_git/{repo}`, com/sem `.git`. `sameAzureDevOpsRepo(a, b)` compara normalizado (case-insensitive). |
| `src/azure-devops-webhook-utils.ts` | Extratores puros do payload (lista abaixo). |
| `src/AzureDevOpsEventTransport.ts` | Registra `POST /azure-devops-webhook` no Fastify compartilhado, verifica secret, emite `event` com o payload tipado. |
| `src/AzureDevOpsCommentService.ts` | `likeComment(ref)` (ack) e `replyInThread(ref, content)`. `ref = { org, project, repoId, prId, threadId, commentId }`. Usa `AzureDevOpsApiClient`. |
| `src/mcp/AzureDevOpsToolsServer.ts` | `createAzureDevOpsToolsServer(api)` → `McpServer` com as 4 tools portadas. Cabeçalho com atribuição MIT à Microsoft. |
| `src/mcp/stdio.ts` | Entry stdio; lê `AZURE_DEVOPS_ORG` (da config do MCP) e `AZURE_DEVOPS_PAT` (herdado do ambiente da sessão; nunca gravado na config do MCP, pois o runner Gemini persiste o `env` de MCP em `<worktree>/.gemini/settings.json`). Logs vão para stderr. |
| `src/index.ts` | Exports públicos, incluindo `azureDevOpsToolsMcpServerConfig({ org })` (definida em `mcp/AzureDevOpsToolsServer.ts`, como `planeToolsMcpServerConfig`) → config de MCP server stdio. |
| `src/types.ts` | Tipos de payload e recursos. |

#### Extratores do webhook

Evento: `ms.vss-code.git-pullrequest-comment-event` (o campo `eventType` do payload é `ms.vss-code.git-pullrequest-comment-event`).

| Função | Fonte no payload |
|---|---|
| `isPullRequestComment(p)` | `p.eventType === "ms.vss-code.git-pullrequest-comment-event"` |
| `extractPrId(p)` | `p.resource.pullRequest.pullRequestId` |
| `extractRepoId(p)` / `extractProject(p)` | `p.resource.pullRequest.repository.id` / `.repository.project.name` |
| `extractRepoRemoteUrl(p)` | `p.resource.pullRequest.repository.remoteUrl` |
| `extractSourceBranch(p)` / `extractTargetBranch(p)` | `sourceRefName` / `targetRefName` sem `refs/heads/` |
| `extractPrTitle(p)` | `p.resource.pullRequest.title` |
| `extractCommentId(p)` | `p.resource.comment.id` |
| `extractThreadId(p)` | regex `/threads/(\d+)` em `p.resource.comment._links.threads.href`; fallback em `p.resource.comment._links.self.href` (`.../threads/{id}/comments/{cid}`). `null` se nenhum casar → evento ignorado com `warn`. |
| `extractCommentBody(p)` / `extractCommentType(p)` | `p.resource.comment.content` / `.commentType` |
| `extractCommentAuthorId(p)` | `p.resource.comment.author.id` |
| `stripMention(body, botId)` | remove `@<botId>` (case-insensitive) e normaliza espaços |

Fixtures de teste: payload real capturado do service hook (anonimizado). Se o campo `_links` não vier no payload real, o plano deve trocar a fonte do thread id e atualizar esta tabela.

#### Métodos do `AzureDevOpsApiClient`

Base `https://dev.azure.com/{org}`; `api-version=7.1` exceto onde indicado.

| Método | Endpoint |
|---|---|
| `getConnectionData()` | `GET _apis/connectionData?api-version=7.1-preview` → `{ id, displayName }` de `authenticatedUser` |
| `getPullRequest(project, repoId, prId)` | `GET {project}/_apis/git/repositories/{repoId}/pullrequests/{prId}` |
| `listPullRequests(project, repoId, { sourceRefName?, targetRefName?, status?, top? })` | `GET .../pullrequests?searchCriteria.*` |
| `createPullRequest(project, repoId, { sourceRefName, targetRefName, title, description, isDraft })` | `POST .../pullrequests` |
| `updatePullRequest(project, repoId, prId, patch)` | `PATCH .../pullrequests/{prId}` (title, description, targetRefName, isDraft) |
| `listThreads(project, repoId, prId)` | `GET .../pullrequests/{prId}/threads` |
| `listComments(project, repoId, prId, threadId)` | `GET .../threads/{threadId}/comments` |
| `createThread(project, repoId, prId, { content, status? })` | `POST .../threads` |
| `createComment(project, repoId, prId, threadId, { content, parentCommentId? })` | `POST .../threads/{threadId}/comments` |
| `updateThread(project, repoId, prId, threadId, { status })` | `PATCH .../threads/{threadId}` |
| `likeComment(project, repoId, prId, threadId, commentId)` | `POST .../threads/{threadId}/comments/{commentId}/likes` |

Erros: 401/403 → mensagem "PAT expirado ou sem escopo Code (Read & Write) / Pull Request Threads (Read & Write)"; 429/5xx → 1 retry respeitando `Retry-After` (fallback 1s), depois lança `AzureDevOpsApiError { status, message }`.

#### MCP tools portadas

Nomes e schemas zod seguem o upstream (`src/tools/repositories.ts`), reduzidos às actions abaixo:

| Tool | Actions | Uso |
|---|---|---|
| `repo_pull_request` | `get`, `list` (filtros: source branch, target branch, status) | achar o PR do branch atual |
| `repo_pull_request_write` | `create`, `update` (title, description, target branch, `isDraft`) | equivalente a `glab mr create/update`. Em ambos, a description final passa por `appendMarker()` (mesma regra idempotente de `PrMarkerHook.appendMarker`, reimplementada no pacote para não depender de `edge-worker`; as duas cópias ganham comentário apontando uma para a outra). Em `update` sem `description`, a tool não mexe na descrição. |
| `repo_pull_request_thread` | `list`, `list_comments` | ler o review |
| `repo_pull_request_thread_write` | `create`, `reply`, `update_status` (mesmos nomes do upstream) | responder ao reviewer e resolver threads |

Fora de escopo: reviewers, vote, labels, `update` de comentário, arquivos, commits, branches, PRs da org e qualquer tool `wit_*` (sub-projeto 2).

As tools recebem `project` e `repositoryId` (GUID ou nome); o prompt fornece ambos a partir do `azureDevOpsUrl`. O server é de **uma org** (`AZURE_DEVOPS_ORG`). Sessão multi-repo com repos ADO de orgs diferentes: v1 injeta o server da org do primeiro repo ADO e loga `warn`; orgs adicionais ficam fora.

### Mudanças em pacotes existentes

| Local | Mudança |
|---|---|
| `packages/core/src/config-schemas.ts` | Campo opcional `azureDevOpsUrl` em repositório, ao lado de `githubUrl`/`gitlabUrl`. |
| `packages/core/src/allowed-tools-defaults.ts` | Adicionar `"mcp__azure-devops"` em `LINEAR_DEFAULT_ALLOWED_TOOLS` (sessões do Linear que criam PR) **e** em `GITHUB_DEFAULT_ALLOWED_TOOLS` (sessões de webhook de PR, que usam esse default). O plano deve checar o efeito da "verbatim default migration" do cyrus-hosted descrita no próprio arquivo. |
| `packages/edge-worker/src/McpConfigService.ts` | Nova dependência opcional `getRepositoryMcpServers?(repositoryIds: string[]): Record<string, McpServerConfig>`, mesclada **nos dois ramos** (com e sem token Linear). `buildMcpConfig` ganha parâmetro opcional `repositoryIds` (default `[repoId]`); `RunnerConfigBuilder` (2 call sites) passa os ids de todos os repos da sessão (chaves de `workspace.repoPaths` em sessão multi-repo). Implementada no `EdgeWorker`: para os repos com `azureDevOpsUrl`, retorna `{ "azure-devops": azureDevOpsToolsMcpServerConfig({ org }) }` quando `AZURE_DEVOPS_PAT` existe; caso contrário `{}`. `getTrackerMcpServers` (Plane) não muda. |
| `packages/edge-worker/src/EdgeWorker.ts` | `registerAzureDevOpsEventTransport()`, `handleAzureDevOpsWebhook()`, `findRepositoryByAzureDevOpsUrl()`, `createAzureDevOpsWorkspace()`, resposta no fim da sessão — espelhando os equivalentes GitLab. `buildAgentRunnerConfig` ganha `"azure-devops"` no union `sessionPlatform`, com o mesmo tratamento de `"gitlab"` (allowed tools via `buildGithubAllowedTools`, override `githubMcpConfigs`, `linearWorkspaceId = undefined` como no GitLab). No boot, resolve e cacheia a identidade do bot (`getConnectionData`) e instala o credential helper (abaixo). |
| `packages/edge-worker/src/PromptBuilder.ts` | Emitir `<azure_devops_url>` (`"N/A"` quando ausente, igual a GitHub/GitLab), `<azure_devops_org>`, `<azure_devops_project>`, `<azure_devops_repo>`, e `<azure_devops_bot_name>` no `<agent_context>` quando conhecido. |
| `packages/edge-worker/src/RepositoryRouter.ts` | Match por tag de repo contra `azureDevOpsUrl` (linha ~430); `value` da opção (linha ~659) e match da resposta do usuário (linha ~751) também consideram `azureDevOpsUrl`. |
| Credential helper git | Se `AZURE_DEVOPS_PAT` existe, Cyrus garante (idempotente) `credential.https://dev.azure.com.helper` no **`.git/config` local de cada repo ADO** (`repositoryPath`; worktrees herdam), no boot e ao adicionar/atualizar repos. O helper imprime `username=pat` e `password=$AZURE_DEVOPS_PAT` — não contém segredo, só referencia a env var — e deve funcionar no shell do git em Linux, macOS e Windows. Local em vez de `--global`: não altera o `~/.gitconfig` do usuário e não depende de leitura do home sob sandbox (`denyRead: ["~/"]`). O plano deve verificar que `AZURE_DEVOPS_PAT` chega ao ambiente das sessões (env montado em `RunnerConfigBuilder`) e ao processo do Cyrus que roda `git fetch` em `GitService`. Observação de segurança explícita: qualquer mecanismo que permite ao agente fazer `git push` permite a ele obter o token (`git credential fill`); o objetivo é só não persistir o PAT em disco/URL/log. |
| `apps/cli/.../SelfAddRepoCommand.ts` e `packages/config-updater/src/handlers/repository.ts` | Detectar URL `dev.azure.com`/`visualstudio.com` e preencher `azureDevOpsUrl` (hoje só detectam `githubUrl`/`gitlabUrl`). |
| `skills/verify-and-ship/SKILL.md` | Ramo "Azure DevOps (quando `<azure_devops_url>` não é `N/A`)": `repo_pull_request` `list` pelo source branch; sem PR → `repo_pull_request_write` `create` com `isDraft: true` e target = base branch; no fim, `update` com descrição completa (a tool aplica o marcador). Dica de interação: mencionar `@<azure_devops_bot_name>` (no ADO a menção é feita pelo nome de exibição e vira `@<GUID>` no texto). |
| Prompts autodescritivos de roteamento (regra 8 do `CLAUDE.md`) | `PromptBuilder` (`<repository_routing_context>`), `SlackChatAdapter`, `ZulipChatAdapter`, `ActivityPoster`: onde citam `githubUrl`/`gitlabUrl` ou casam `[repo=...]` por URL, incluir `azureDevOpsUrl`. |
| `docs/GIT_AZURE_DEVOPS.md` | Doc de setup (PAT, escopos, service hook, env vars, config), no formato de `docs/GIT_GITLAB.md`. |
| `docs/CONFIG_FILE.md` | Documentar `azureDevOpsUrl`. |
| `CHANGELOG.md` | Entrada em `## [Unreleased]` → `### Added`. |

`azureDevOpsUrl` é campo **por repositório**, não top-level de `EdgeWorkerConfig`; as regras 9 e 11 do `CLAUDE.md` não se aplicam, mas o plano deve confirmar que hot reload de repositórios (`updateModifiedRepositories`) propaga o campo novo.

`dev.azure.com` e `visualstudio.com` já estão em `packages/core/src/trusted-domains.ts`; sandbox egress não precisa de mudança.

## Fluxos

### Criação de PR (sessão iniciada pelo Linear, repo ADO)

1. `GitService` faz `git fetch` + `git worktree add` (auth via credential helper).
2. Sessão recebe o MCP server `azure-devops` via `getRepositoryMcpServers`.
3. Agente implementa, commita e faz `git push`.
4. Skill `verify-and-ship`: `repo_pull_request` `list` (source = branch atual). Sem PR → `repo_pull_request_write` `create` (`isDraft: true`).
5. Ao final, `repo_pull_request_write` `update` com título/descrição completos; a tool garante o marcador.

### Comentário no PR → sessão → resposta

Setup no ADO: Project Settings → Service hooks → Web Hooks, evento **Pull request commented on**, URL `https://<host-publico>/azure-devops-webhook`, header `X-Cyrus-Webhook-Secret: <AZURE_DEVOPS_WEBHOOK_SECRET>`.

1. **Transport:** compara o header com o secret (timing-safe). Ausente/diferente → 401. JSON inválido → 400. `eventType` diferente → 200 e ignora. Válido → 200 e emite `event`.
2. **Identidade do bot:** cacheada do boot (`getConnectionData`). Se ausente, tenta resolver de novo agora; se falhar, ignora o evento (fail closed) com `warn`.
3. **Filtros (`handleAzureDevOpsWebhook`):** autor = bot → ignora; `commentType` ≠ `text` → ignora; conteúdo sem `@<botId>` → ignora; thread id não extraível → ignora com `warn`.
4. **Dedupe:** `commentId` já processado nos últimos 10 min (cache em memória) → ignora. Cobre reentrega do service hook e evento de edição de comentário.
5. **Roteamento:** `sameAzureDevOpsRepo(remoteUrl, repo.azureDevOpsUrl)` sobre os repos configurados. Sem match → `warn`, fim. A org usada pelo `AzureDevOpsApiClient` (ack e resposta) é a parseada do `azureDevOpsUrl` do repo casado; clients são cacheados por org.
5b. **Ack:** `likeComment`. Falha → `warn`, segue.
6. **Workspace:** branch = source, base = target. Reusa sub-worktree de sessão multi-repo ativa; senão cria worktree.
7. **Sessão sintética:** `identifier = {project}/{repo}!{prId}`, session key `azdo:{org}:{repoId}:{prId}`, `sessionPlatform = "azure-devops"` (sem stream para Linear). A sessão guarda `metadata.commentId` (como no GitLab); `org`, `project`, `repoId`, `prId` e `threadId` ficam na decisão do router, mantida pelo handler até a resposta. Prompt com a instrução (`stripMention`) e orientação para usar as MCP tools para ler PR/threads e `git diff` contra a base.
8. **Fim da sessão:** `AzureDevOpsCommentService.replyInThread` com `parentCommentId = commentId`.

## Configuração

### Env vars

| Var | Obrigatória | Uso |
|---|---|---|
| `AZURE_DEVOPS_PAT` | sim, se algum repo tem `azureDevOpsUrl` | API, MCP, credential helper |
| `AZURE_DEVOPS_WEBHOOK_SECRET` | sim, para registrar o webhook | header `X-Cyrus-Webhook-Secret` |

A org vem do `azureDevOpsUrl` de cada repo. Sem `AZURE_DEVOPS_PAT`: transport não registra, MCP não é injetado, credential helper não é instalado, `warn` no boot; GitHub/GitLab inalterados. Sem `AZURE_DEVOPS_WEBHOOK_SECRET`: criação de PR funciona, webhook não registra (`warn`).

Escopos mínimos do PAT: **Code (Read & Write)** e **Pull Request Threads (Read & Write)**. Conta de serviço com licença Basic recomendada.

### Repositório

```json
{ "azureDevOpsUrl": "https://dev.azure.com/org/proj/_git/repo" }
```

## Tratamento de erros

| Situação | Comportamento |
|---|---|
| Secret inválido/ausente | 401, corpo não é logado |
| JSON inválido / evento desconhecido | 400 / 200 ignorado, log `debug` |
| `connectionData` falha | `warn`; eventos recusados (fail closed) até resolver |
| Thread id não extraível | evento ignorado, `warn` |
| API 401/403 | erro com dica de PAT/escopo |
| API 429/5xx | 1 retry com `Retry-After`/1s, depois erro |
| Tool MCP falha | `isError: true` com mensagem |
| Resposta final falha | `error` no log; sessão não quebra |
| Host fora de `dev.azure.com` | client recusa antes de enviar token |

PAT nunca vai para log, URL de remote, `.git/config` ou prompt.

## Testes

Vitest, espelhando `gitlab-event-transport/test` e `edge-worker/test`.

| Alvo | Casos |
|---|---|
| `azure-devops-webhook-utils` | extração de cada campo a partir de fixture real anonimizada; thread id via `_links.threads` e via fallback `self`; `stripMention` |
| `azure-devops-url` | `dev.azure.com`, `user@dev.azure.com`, `{org}.visualstudio.com`, `.git`, inválidas; `sameAzureDevOpsRepo` case-insensitive |
| `AzureDevOpsEventTransport` | secret correto → 200 + evento; errado/ausente → 401; outro `eventType` → ignorado |
| `AzureDevOpsApiClient` | `fetch` mockado: URL, `api-version` (incl. `7.1-preview` no connectionData), header Basic, recusa de host, retry 429, mensagem 401/403, header redigido |
| `AzureDevOpsToolsServer` | cada tool/action → chamada certa do client; marcador aplicado em `create`/`update` com description e idempotente; `update` sem description não toca a descrição; `isError` em falha |
| `McpConfigService` | `getRepositoryMcpServers` mesclado nos ramos com e sem token Linear |
| `AzureDevOpsPrCommentRouter` (edge-worker) | decisão do handler extraída numa unidade pura: ignora bot; ignora sem menção; ignora `commentType` ≠ text; fail closed sem bot id; dedupe e `forget`; nível de log (warn para má configuração); decisão `start` com ref/branch/sessionKey corretos. O wiring no `EdgeWorker` (sessão + resposta) não tem teste unitário — igual ao handler GitLab — e é coberto pela validação manual. |
| `RepositoryRouter` | match por `azureDevOpsUrl` (tag, value, reply) sem regressão GitHub/GitLab |
| `prompt-assembly*.test.ts` | atualizar as asserções de prompt inteiro afetadas pelos novos campos `<azure_devops_*>` (regra do `CLAUDE.md`: sempre prompt completo) |

**F1:** a mudança em `RepositoryRouter` e em `PromptBuilder` toca roteamento/prompt; rodar o cenário F1 de roteamento existente como regressão. O fluxo ADO não é coberto pelo F1 — declarar no PR.

**Validação manual** (org ADO de teste, PAT de conta de serviço, service hook via ngrok):
1. Issue Linear roteada para repo ADO → push ok e PR draft criado com marcador.
2. Comentário mencionando o bot no PR → like + resposta na mesma thread.
3. Comentário sem menção → nada acontece.

## Fora de escopo

- Azure DevOps Server (on-prem).
- Service principal / Entra ID (apenas a interface `AzureDevOpsTokenProvider` fica pronta).
- Reação a falha de pipeline/build.
- Azure Boards / work items (sub-projeto 2).
- Modo proxy via host do Cyrus (CYHOST) para o webhook.
- Múltiplas orgs ADO numa mesma sessão.
