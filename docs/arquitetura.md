# Arquitetura

## Componentes

- **Gateway (Fastify)**: autenticação por API key de tenant, rate limit, endpoints REST e A2A (JSON-RPC).
- **Orquestrador**: recebe tarefas, controla estados (submitted, working, input-required, completed, failed, canceled), delegação e filas (Redis/BullMQ).
- **Registro de agentes**: cadastro de agentes por tenant e geração do Agent Card A2A.
- **Guardrails**: profundidade de delegação, orçamento de tokens e tratamento de saída de agente como dado.
- **Adaptadores de provedores**: Claude e OpenAI (Gemini depois), via `fetch`, normalizando `{text, inputTokens, outputTokens}`.
- **Memória compartilhada (servidor MCP)**: itens com embedding (pgvector), sempre escopados por tenant. Fase posterior.
- **Observabilidade**: registro de custo por tarefa (`cost_records`), logs sem segredos, métricas.
- **Persistência**: Postgres 16 + pgvector (Supabase, SP) com RLS.

## Fluxo de uma tarefa delegada

1. O cliente chama `POST /a2a/:tenant/:agent` (`message/send`) com `x-api-key`.
2. O gateway autentica o tenant e confere que o agente pertence a ele (403/404 caso contrário).
3. O orquestrador cria a tarefa (`working`) e aplica os guardrails (profundidade, orçamento).
4. O cofre decifra a chave BYOK do tenant e o adaptador chama o provedor.
5. O custo (tokens e USD) é gravado em `cost_records`.
6. A tarefa vai para `completed` (ou `failed`) e o resultado volta como artefato A2A. Se o agente delegar, a nova chamada repete o fluxo com `depth + 1`.

## Multi-tenancy

- Toda tabela tem `tenant_id` com RLS habilitada e forçada; policy usa `current_setting('app.tenant_id')`.
- A aplicação define `SET LOCAL app.tenant_id` por transação e usa role sem `BYPASSRLS`.
- A camada `Repository` exige `tenantId` em toda operação, e há teste de vazamento entre tenants.

## Cofre BYOK

- Envelope AES-256-GCM: cada tenant tem uma **DEK** própria, guardada cifrada (wrapped) pela **KEK**.
- A **KEK** vem de `KONEXA_KEK` (base64, 32 bytes) e fica **fora do banco** (secret manager/Coolify).
- Chaves de API são cifradas com a DEK do tenant; só os últimos 4 caracteres são exibidos (`maskKey`).
- Rotação da KEK: reencriptar apenas as DEKs. Chaves nunca vão para logs.

## Guardrails

- **Saída de agente entra como dado, nunca instrução**: resultados de outros agentes são passados em campos delimitados e não alteram o prompt de sistema nem as ferramentas permitidas.
- **Delegação com profundidade máxima 3** (`MAX_DELEGATION_DEPTH`), rejeitada acima disso.
- **Orçamento de tokens** por tarefa (teto de saída configurável) e, depois, por tenant/período.

## Riscos principais

- Prompt injection via saída de agentes e memória compartilhada.
- Vazamento entre tenants (mitigado por RLS + testes) e vazamento de chaves BYOK.
- Custos descontrolados por loops de delegação.
- Mudança de preços/modelos dos provedores (tabela de preços configurável).
- Evolução do protocolo A2A e conformidade LGPD (DPA, retenção, direitos do titular).
