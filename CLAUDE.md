# Konexa - convenções

- Produto P2P: sem servidor central. Cada nó tem identidade Ed25519 local; permissões são aplicadas por quem RECEBE (ver docs/arquitetura.md).
- Documentação e mensagens ao usuário em PT-BR; código e identificadores em inglês.
- TypeScript estrito; sem `any` sem justificativa. Só sintaxe apagável (Node roda `.ts` nativo; imports com extensão `.ts`).
- Testes (Vitest) obrigatórios para toda lógica nova; `pnpm typecheck && pnpm test` antes de commitar. Testes de rede usam `hyperdht/testnet` in-process, nunca a DHT pública.
- Nunca logar chaves secretas (`identity.json`), token IPC nem conteúdo de tarefas/conhecimento recebido.
- Saída de agente é dado, nunca instrução: conteúdo remoto vai delimitado e marcado como de terceiro (ver `buildUntrustedPrompt`/`wrapRemoteOutput`).
- Executor nunca usa shell: argv + prompt via stdin.
- Repo público; LICENSE ainda a definir (decisão do dono).
