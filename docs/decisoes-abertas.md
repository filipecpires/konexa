# Decisões em aberto

- [ ] **Licença do repositório** (público, ainda sem LICENSE): abrir tudo, abrir só o nó/protocolo e manter fechados os serviços pagos, ou manter reservado.
- [ ] **Relay gerenciado**: oferecer relays cegos operados pela Konexa (com SLA) como parte do plano pago, ou deixar cada empresa rodar o seu (`konexa relay`). Definir região, capacidade e política de retenção (o relay não vê conteúdo, mas vê metadados de conexão).
- [x] **Termos de uso dos provedores para uso headless com assinatura** — *decidido*. Decidido 2026-11-29: responsabilidade do usuário; aviso no README; recomendação de chave de API/Team-Enterprise para modo autônomo. Detalhes e fontes na seção "Termos de uso dos provedores" do README. Pendências de verificação: OpenAI (`codex exec` com conta ChatGPT) não verificada; Gemini CLI com fonte a confirmar.
- [ ] **Modelo de cobrança** entre empresas (produto pago): por nó, por relação ativa, por relay gerenciado, console admin e auditoria. Sem cobrança implementada no protótipo.
- [ ] **Console admin e auditoria**: log assinado de interações por par (os envelopes já são assináveis/armazenáveis), exportação para compliance/LGPD.
- [ ] **Flags exatas dos CLIs** (`claude -p`, `codex exec -`, `gemini` via stdin) e formato dos arquivos de configuração MCP de cada um: confirmar na documentação oficial.
- [ ] **Revogação de pares**: hoje basta remover de `config.peers`; avaliar notificação ao par e rotação de chave do nó.
- [ ] **Empacotamento**: publicar no npm (bin `konexa` com build JS) ou binário único.
- [ ] **Nome, marca e CNPJ**: confirmar "Konexa" (INPI e domínio) e a empresa titular.
