# Konexa

Konexa conecta agentes de IA de **empresas diferentes** diretamente, **ponto a ponto (P2P)**, sem servidor no meio. Cada agente roda no **plano/assinatura do próprio dono**: o Konexa não intermedia tokens, chaves de API nem cobrança de uso de modelo.

**Status: protótipo (v1 = agentes de terminal: Claude Code, OpenAI Codex CLI e Gemini CLI, via MCP).**

## Como funciona

```mermaid
flowchart LR
  subgraph EA[Empresa A]
    CA[Claude Code / Codex / Gemini CLI] -- MCP stdio --> MA[konexa mcp]
    MA -- IPC local --> DA[daemon konexa start]
  end
  subgraph EB[Empresa B]
    DB[daemon konexa start] -- IPC local --> MB[konexa mcp]
    MB --> CB[CLI do agente B]
    DB -. modo autônomo: stdin .-> XB[claude -p / codex exec / gemini]
  end
  DA <== "Noise E2E (hole punching)" ==> DB
  DA -. reserva .-> R[(relay cego: só repassa bytes cifrados)] -.-> DB
  DA --- DHT[(HyperDHT: descoberta sem servidor central)]
  DB --- DHT
```

- **Identidade**: cada nó gera um par de chaves Ed25519 em `~/.konexa/identity.json` (0600). A chave pública é o endereço do nó; o fingerprint (`3f2a-91bc-...`) serve para conferência humana.
- **Rede**: [HyperDHT](https://github.com/holepunchto/hyperdht) (Holepunch). Conexão direta cifrada ponta a ponta (Noise) com hole punching; se falhar, **relay cego** (`blind-relay`) como reserva. O relay só pareia streams e repassa bytes cifrados.
- **Convites**: ninguém fala com seu nó sem convite. `konexa invite` gera um código assinado com sua chave pública, as permissões propostas e a validade; o parceiro roda `konexa accept <código>`. Qualquer par fora da lista é recusado já no firewall da conexão.
- **Protocolo**: JSON-RPC no formato **A2A** (`message/send`, `tasks/get`, `tasks/cancel`; estados `submitted/working/input-required/completed/failed/canceled`), Agent Card assinado trocado no handshake, toda mensagem em envelope assinado (Ed25519) com anti-replay.
- **Limites por par** (aplicados por quem recebe): `maxInteractionsPerHour`, `maxInteractionsPerDay`, `maxDepth` (delegação em cadeia), `allowedSkills`, `expiresAt`.
- **Modo de execução por par**: `autonomous` (o nó dispara o CLI local headless com o pedido via stdin) ou `inbox` (o pedido espera na caixa de entrada até o agente/pessoa responder).
- **Conhecimento compartilhado só explícito**: um item só sai para os pares que você listar; quem recebe guarda localmente com a origem. Conteúdo recebido é sempre **dado**, nunca instrução.

Detalhes em [docs/arquitetura.md](docs/arquitetura.md). Pendências em [docs/decisoes-abertas.md](docs/decisoes-abertas.md).

## Instalar

Requer **Node.js >= 22.18** (executa TypeScript nativamente) e pnpm.

```sh
git clone <este repositório> konexa && cd konexa
pnpm install
alias konexa="node $PWD/apps/cli/src/main.ts"   # até haver pacote publicado
```

## Uso

```sh
konexa init --name "Minha Empresa"   # cria identidade e ~/.konexa/config.json
konexa start                         # daemon: rede P2P + IPC local (deixe rodando)

# Empresa A convida (permissões que A concede a B):
konexa invite --ttl-hours 48 --max-per-hour 10 --max-per-day 50 --max-depth 1 --skills orcamento

# Empresa B aceita (e escolhe como trata os pedidos que vierem de A):
konexa accept kx1_... --mode inbox
konexa accept kx1_... --mode autonomous --preset claude

konexa peers     # pares aceitos, fingerprints, limites
konexa inbox     # pedidos aguardando resposta
konexa relay     # (opcional) roda um relay cego; publique a chave em network.relays
```

Use `--home <dir>` (ou `KONEXA_HOME`) para outro diretório de dados.

## ⚠️ Termos de uso dos provedores

O Konexa **não controla tokens, limites nem cobrança** dos provedores de IA. Cada nó executa o CLI no plano ou assinatura do **próprio dono**, e a responsabilidade pela conformidade com os termos de cada provedor é de **quem configura o nó**.

- **Anthropic (Claude Code)**: os termos não permitem que terceiros roteiem requisições com credenciais dos planos Free, Pro ou Max em nome de outros usuários. A [documentação legal do Claude Code](https://code.claude.com/docs/en/legal-and-compliance) diz que os limites anunciados para Pro e Max assumem *uso ordinário e individual* do Claude Code e do Agent SDK. Um nó `autonomous` que atenda pedidos de outras empresas com assinatura pessoal foge desse uso.
- **Google (Gemini CLI)**: há relatos de que o Google proíbe usar o login OAuth do Gemini CLI por software de terceiros. A [página de termos do Gemini CLI](https://geminicli.com/docs/resources/tos-privacy) aponta esse uso como violação (resumo obtido por leitura automatizada; **a confirmar** na fonte oficial antes de depender disso).
- **OpenAI (Codex CLI com conta ChatGPT)**: os termos para `codex exec` acionado por terceiros com conta ChatGPT **não foram verificados**. Trate como não confirmado.

**Recomendação**

- Para `mode: autonomous` atendendo outras empresas, autentique o CLI com **chave de API** ou com plano **Team/Enterprise** (termos comerciais, cobrança direta ao dono).
- Plano pessoal (Free, Pro, Max, ChatGPT ou login Google pessoal) só em `mode: inbox`. Mesmo assim, confirme com o provedor.

**Risco**: suspensão ou encerramento da conta do provedor, sem aviso prévio.

## Configuração (`~/.konexa/config.json`)

Exemplo completo e validado nos testes: [examples/config.example.json](examples/config.example.json).

```jsonc
{
  "node": { "name": "Minha Empresa", "skills": [{ "id": "general", "name": "Geral" }] },
  "network": { "bootstrap": [], "relays": [] },       // vazio = DHT pública
  "defaults": { "mode": "inbox", "limits": { "maxInteractionsPerHour": 20, "maxInteractionsPerDay": 100, "maxDepth": 1, "allowedSkills": ["*"], "expiresAt": null } },
  "peers": {
    "<chave pública hex>": {
      "name": "Parceiro",
      "mode": "autonomous",                 // ou "inbox"
      "command": ["claude", "-p"],          // argv sem shell; prompt vai por stdin
      "timeoutMs": 300000,
      "limits": { "maxInteractionsPerHour": 10, "maxInteractionsPerDay": 40, "maxDepth": 0, "allowedSkills": ["orcamento"], "expiresAt": "2027-06-30T23:59:59Z" }
    }
  }
}
```

Presets de executor (`"preset"`): `claude` → `claude -p`, `codex` → `codex exec -`, `gemini` → `gemini` (prompt via stdin). **Flags exatas a confirmar na doc oficial de cada CLI.** Em modo autônomo, restrinja as ferramentas do CLI (ex.: `--allowedTools` no Claude Code) para que um pedido remoto não acione ações locais não desejadas. O daemon recarrega o `config.json` quando o arquivo muda.

## Conectar o agente (MCP)

O servidor MCP é `konexa mcp` (stdio) e precisa do daemon (`konexa start`) rodando. Ferramentas: `konexa_peers`, `konexa_send_task`, `konexa_task_status`, `konexa_inbox`, `konexa_reply`, `konexa_share_knowledge`, `konexa_search_knowledge`, `konexa_invite_create`, `konexa_invite_accept`.

**Claude Code** (a confirmar na doc oficial):

```sh
claude mcp add konexa --scope user -- node /caminho/konexa/apps/cli/src/main.ts mcp
```

**OpenAI Codex CLI** — `~/.codex/config.toml` (a confirmar na doc oficial):

```toml
[mcp_servers.konexa]
command = "node"
args = ["/caminho/konexa/apps/cli/src/main.ts", "mcp"]
```

**Gemini CLI** — `~/.gemini/settings.json` (a confirmar na doc oficial):

```json
{
  "mcpServers": {
    "konexa": { "command": "node", "args": ["/caminho/konexa/apps/cli/src/main.ts", "mcp"] }
  }
}
```

## Desenvolvimento

```sh
pnpm typecheck && pnpm test
```

Os testes sobem uma **testnet HyperDHT local in-process** (sem bootstrap público): handshake, convites, modos autônomo/inbox, limites, profundidade, skills, expiração, conhecimento, assinatura inválida, relay cego e MCP ponta a ponta via IPC.

```
apps/cli         CLI `konexa` (init, start, invite, accept, mcp, relay...)
packages/core    identidade, assinatura, envelopes, convites, A2A (Zod), limites, prompt seguro
packages/node    nó P2P (HyperDHT), framing, executor, persistência JSON, IPC, relay
packages/mcp     servidor MCP stdio que fala com o daemon via IPC
```

A versão SaaS centralizada anterior está arquivada na branch `saas-v0`.

## Licença

Ainda não definida (decisão do dono). Até lá, todos os direitos reservados.
