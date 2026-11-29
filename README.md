# Konexa

SaaS multi-tenant (Brasil, LGPD) em que agentes de **Claude, OpenAI e Gemini** se comunicam pelo protocolo **A2A (Agent2Agent v1.0)** e compartilham memória via servidor **MCP**. O cliente traz a própria chave de API (**BYOK**). Públicos: desenvolvedores (API/SDK) e empresas não técnicas (painel).

**Status: Fase 0 em andamento.**

## Arquitetura

```mermaid
flowchart TD
  C[Clientes: SDK / API / Painel] --> G[Gateway Fastify + Auth]
  G --> O[Orquestrador A2A]
  O --> R[Registro de agentes + Agent Cards]
  O --> GR[Guardrails]
  GR --> AD[Adaptadores: Claude / OpenAI / Gemini]
  GR --> M[Memória compartilhada - servidor MCP]
  GR --> OB[Observabilidade e custos]
  AD --> P[Provedores de LLM]
  R --> DB[(Postgres + pgvector)]
  M --> DB
  OB --> DB
```

Detalhes em [docs/arquitetura.md](docs/arquitetura.md). Decisões pendentes em [docs/decisoes-abertas.md](docs/decisoes-abertas.md).

## Fases

- **Fase 0 - Fundação**: multi-tenancy com RLS, auth, cofre BYOK, adaptadores Claude + OpenAI, registro de agentes com Agent Card, uma tarefa A2A simples. Saída: 2 tenants isolados (teste de vazamento) + tarefa executada com custo registrado.
- **Fase 1**: orquestração com delegação entre agentes, filas, adaptador Gemini, SDK.
- **Fase 2**: memória compartilhada via MCP, painel para empresas.
- **Fase 3**: billing, créditos gerenciados, observabilidade avançada, conformidade LGPD completa.

## Como rodar localmente

```bash
pnpm install
cp .env.example .env        # defina KONEXA_KEK: openssl rand -base64 32
pnpm typecheck
pnpm test
pnpm dev                    # API em http://localhost:3000 (memória; com DATABASE_URL usa Postgres)
```

### Postgres (opcional)

```bash
MIGRATION_DATABASE_URL=postgres://postgres:<senha>@localhost:5432/konexa pnpm --filter @konexa/api migrate
psql "$MIGRATION_DATABASE_URL" -c "alter role konexa_app password '<senha-app>'"
# .env: DATABASE_URL=postgres://konexa_app:<senha-app>@localhost:5432/konexa
TEST_DATABASE_URL=postgres://postgres:<senha>@localhost:5432/postgres pnpm test   # inclui integração/RLS
```

A API conecta como `konexa_app` (sem BYPASSRLS; RLS forçada). O login por api key usa a função
`auth_tenant_by_api_key` (SECURITY DEFINER); só o sha256 da chave é armazenado. pgvector é opcional
na migration (sem a extensão, `memory_items.embedding` não é criada). Sem `TEST_DATABASE_URL` os
testes de integração são pulados.

Requer Node 22 e pnpm.

## Estrutura

- `packages/core`: tipos e schemas Zod
- `packages/vault`: cofre BYOK (AES-256-GCM, envelope)
- `packages/providers`: adaptadores Anthropic/OpenAI
- `apps/api`: API Fastify (A2A)
- `db/migrations`: SQL com RLS

<!-- Licença: a definir (repositório público, sem LICENSE = todos os direitos reservados). -->
