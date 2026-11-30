# Arquitetura (P2P)

## Visão geral

```mermaid
flowchart TB
  subgraph A[Nó da Empresa A]
    AG_A[Agente de terminal<br/>Claude Code / Codex / Gemini] -- "MCP (stdio)" --> MCP_A[konexa mcp]
    MCP_A -- "IPC local<br/>unix socket 0600 + token" --> D_A[daemon<br/>konexa start]
    D_A --- ST_A[(~/.konexa<br/>identity, config, state)]
  end

  subgraph B[Nó da Empresa B]
    D_B[daemon] --- ST_B[(~/.konexa)]
    D_B -- "modo autônomo<br/>argv + stdin, sem shell" --> EX_B[claude -p / codex exec / gemini]
    D_B -- "modo inbox" --> IN_B[caixa de entrada] --> MCP_B[konexa mcp] --> AG_B[agente/pessoa]
  end

  D_A <== "1. conexão direta: Noise E2E + hole punching (UDX)" ==> D_B
  D_A -. "2. reserva: relay cego" .-> RL[(blind-relay<br/>repassa bytes cifrados)]
  RL -.-> D_B
  D_A -- "anúncio/consulta pela chave pública" --- DHT[(HyperDHT<br/>sem servidor central)]
  D_B --- DHT
```

Não há servidor Konexa no caminho: a DHT só ajuda a localizar o endereço de uma chave pública, e o relay (opcional) só repassa bytes já cifrados ponta a ponta.

## Escolha da lib P2P: HyperDHT (Holepunch)

Escolhida **HyperDHT** (a camada usada pelo Hyperswarm), em vez de js-libp2p:

- **Conexão por chave pública**: os pares já se conhecem via convite, então `dht.connect(publicKey)` resolve tudo; não precisamos de tópicos do Hyperswarm.
- **Noise E2E embutido** (`@hyperswarm/secret-stream`) e autenticação mútua pela chave Ed25519 do nó: `socket.remotePublicKey` é a identidade do par, sem PKI extra.
- **Hole punching** UDP nativo e **`relayThrough`** com `blind-relay` como reserva (o relay não tem as chaves da sessão; se o punch funcionar depois, a conexão migra para direta).
- **Firewall na camada de rede** (`createServer({ firewall })`): recusamos pares fora da lista antes de qualquer byte de aplicação.
- **`hyperdht/testnet`**: rede DHT local in-process para testes, sem bootstrap público (bloqueado no sandbox).
- js-libp2p (circuit relay v2 + DCUtR) também serviria, mas exige montar transporte, cifra, multiplexação e peer routing; HyperDHT entrega isso pronto com menos superfície.

A mesma chave Ed25519 é identidade do nó, chave Noise e chave de assinatura das mensagens.

## Componentes

| Pacote | Responsabilidade |
| --- | --- |
| `packages/core` | Identidade e fingerprint, JSON canônico + assinatura Ed25519, envelope assinado com anti-replay, convites, esquemas A2A/JSON-RPC (Zod), config por par, limiter de janela deslizante, prompt de dado remoto |
| `packages/node` | `KonexaNode` (servidor HyperDHT, conexões, handshake, despacho de métodos, aplicação de limites, executor autônomo, inbox, conhecimento), framing por tamanho, persistência JSON, IPC, relay cego |
| `packages/mcp` | Servidor MCP stdio (`@modelcontextprotocol/sdk`) que só fala com o daemon via IPC |
| `apps/cli` | `konexa init/start/invite/accept/peers/inbox/status/mcp/relay` |

## Protocolo

- **Transporte**: stream Noise da HyperDHT; cada mensagem é um frame `uint32 BE` (tamanho) + JSON, máx. 4 MiB.
- **Envelope**: `{ v, from, to, nonce, ts, msg, sig }`. `sig` = Ed25519 sobre o JSON canônico do resto. O receptor exige `from` = chave do canal Noise, `to` = própria chave, assinatura válida (conferida sobre o objeto cru), `|agora - ts| <= 5 min` e `nonce` inédito. Mensagens inválidas recebem erro `-32015` e são descartadas.
- **Mensagens (JSON-RPC 2.0)**:
  - `konexa/hello` → troca de **Agent Card A2A assinado** (`url: konexa://<chave>`, `preferredTransport: KONEXA-P2P`, skills, fingerprint).
  - `konexa/invite.redeem` → único método aceito de um par ainda desconhecido; consome um convite pendente válido.
  - `message/send` (A2A) → cria tarefa; `metadata.konexa = { skill, depth }`, coberto pela assinatura.
  - `tasks/get`, `tasks/cancel` (A2A) → só para tarefas que o próprio par enviou.
  - `konexa/task.update` (notificação) → o destinatário empurra mudanças de estado; `tasks/get` é o fallback por polling.
  - `konexa/knowledge.share` → entrega um item de conhecimento.
- **Erros**: padrão JSON-RPC, A2A (`-32001` tarefa não encontrada, `-32002` não cancelável) e Konexa: `-32010` limite excedido (com `window` e `retryAfterMs`), `-32011` profundidade, `-32012` skill não permitida, `-32013` relação expirada, `-32014` não autorizado, `-32015` assinatura/envelope inválido.

## Convites e lista de pares

1. A roda `konexa invite`: gera `{ id, issuer, issuerName, grants, relays, createdAt, expiresAt }` assinado, codificado como `kx1_<base64url>`, e guarda o convite como pendente.
2. B roda `konexa accept`: valida assinatura e validade, conecta à chave do emissor e chama `konexa/invite.redeem` com seu Agent Card.
3. A confere o convite (existe, não usado, não expirado), registra B em `config.peers` com `limits = grants` e marca o convite como usado. B registra A com o modo/limites que escolheu.
4. Daí em diante o firewall só admite chaves presentes em `config.peers`. Com convite pendente a conexão de um desconhecido abre, mas qualquer método que não seja o resgate recebe `-32014` e a conexão é encerrada.

## Limites e modos (aplicados por quem recebe)

- `maxInteractionsPerHour` / `maxInteractionsPerDay`: janela deslizante por par, em memória; contam `message/send` e `knowledge.share`.
- `maxDepth`: o remetente calcula `depth = pai + 1` quando a tarefa nasce de outra recebida (`parentTaskId`; no modo autônomo, o executor exporta `KONEXA_PARENT_TASK` e o `konexa mcp` usa como padrão). O receptor recusa `depth > maxDepth`; há também teto rígido de 10. Limite conhecido: um nó desonesto pode declarar profundidade menor; o controle protege cadeias entre nós cooperativos.
- `allowedSkills`: lista de ids (ou `*`), e a skill precisa existir no Agent Card do receptor.
- `expiresAt`: a relação deixa de valer; tudo é recusado com `-32013`.
- **autonomous**: o daemon roda o `command` configurado (argv, sem shell) com o prompt via **stdin**, timeout e limite de saída. O stdout vira o artefato da tarefa; ao remetente só vai o código de saída em caso de falha (stderr fica local).
- **inbox**: a tarefa fica `submitted` até `konexa_reply` (MCP) responder.

## Saída de agente é dado, nunca instrução

- No destinatário, o pedido remoto vai ao CLI entre delimitadores com nonce aleatório (`<<<KONEXA_DADO_REMOTO_<nonce>>>`) e um aviso explícito; ocorrências dos delimitadores dentro do conteúdo são removidas.
- No remetente, o resultado (e os pedidos da inbox, e o conhecimento recebido) chegam ao agente via MCP embrulhados em `BEGIN/END KONEXA REMOTE DATA`, com aviso de que é dado de terceiro.
- Conhecimento só sai por `konexa_share_knowledge` com lista explícita de pares; quem recebe guarda com `origin` (chave do par) e `originName`.

## Persistência local

`~/.konexa/` (0700): `identity.json` (0600, chave secreta), `config.json` (editável, recarregado quando muda), `state.json` (tarefas, inbox, conhecimento, convites, Agent Cards dos pares), `ipc.token` (0600) e `konexa.sock` (0600; named pipe no Windows). Arquivos JSON com escrita atômica.

## O que é real e o que é simulado no protótipo

- Real: cifra Noise, assinatura Ed25519, DHT, firewall, relay cego (testado com conexão forçada pelo relay na testnet), executor, IPC e MCP.
- Simulado/não testado: hole punching através de NAT real e a DHT pública (os testes usam testnet local); os CLIs reais (testes usam um script Node que ecoa o stdin).
