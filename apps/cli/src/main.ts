#!/usr/bin/env node
// CLI do Konexa. Requer Node >= 22.18 (executa TypeScript nativamente, sem build).
import { parseArgs } from "node:util";
import { fingerprint } from "@konexa/core";
import {
  ConfigStore,
  IpcClient,
  KonexaNode,
  defaultHome,
  loadOrCreateIdentity,
  startBlindRelay,
  startIpcServer,
} from "@konexa/node";
import { runStdioMcp } from "@konexa/mcp";

const HELP = `konexa - conecta agentes de IA de empresas diferentes, P2P e cifrado

Uso: konexa <comando> [opções]   (opção global: --home <dir>, padrão ~/.konexa)

  init [--name <nome>]              cria identidade Ed25519 e config.json
  start                             inicia o daemon (rede P2P + IPC local)
  invite [--ttl-hours 24] [--max-per-hour N] [--max-per-day N]
         [--max-depth N] [--skills a,b]
                                    gera código de convite assinado (daemon ativo)
  accept <código> [--mode inbox|autonomous] [--preset claude|codex|gemini] [--name <nome>]
                                    aceita convite e cria a relação (daemon ativo)
  peers | inbox | status            consultas ao daemon
  mcp                               servidor MCP stdio (para Claude Code, Codex, Gemini CLI)
  relay                             roda um relay cego (reserva quando hole punching falha)
`;

async function withDaemon<T>(home: string, fn: (c: IpcClient) => Promise<T>): Promise<T> {
  const c = await IpcClient.connect(home);
  try {
    return await fn(c);
  } finally {
    c.close();
  }
}

const num = (v: string | undefined) => (v === undefined ? undefined : Number(v));

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      home: { type: "string" },
      name: { type: "string" },
      mode: { type: "string" },
      preset: { type: "string" },
      "ttl-hours": { type: "string" },
      "max-per-hour": { type: "string" },
      "max-per-day": { type: "string" },
      "max-depth": { type: "string" },
      skills: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const home = values.home ?? defaultHome();
  const [cmd, arg] = positionals;
  const out = (v: unknown) => process.stdout.write(`${typeof v === "string" ? v : JSON.stringify(v, null, 2)}\n`);

  switch (cmd) {
    case "init": {
      const { identity, created } = loadOrCreateIdentity(home);
      const cfg = new ConfigStore(home);
      if (values.name) cfg.update((c) => void (c.node.name = values.name!));
      else cfg.get();
      out(`${created ? "Identidade criada" : "Identidade já existia"} em ${home}`);
      out(`Fingerprint: ${fingerprint(identity.publicKey)}`);
      out(`Chave pública: ${identity.publicKey.toString("hex")}`);
      out(`Edite ${home}/config.json para skills, modo e limites por par.`);
      return;
    }
    case "start": {
      const node = new KonexaNode({ home, log: (m) => process.stderr.write(`[konexa] ${m}\n`) });
      await node.start();
      const ipc = await startIpcServer(node);
      out(`Konexa ativo. Fingerprint ${node.fingerprint}. IPC em ${ipc.path}`);
      const shutdown = async () => {
        await ipc.close();
        await node.stop();
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
      return;
    }
    case "invite": {
      const grants = Object.fromEntries(
        Object.entries({
          maxInteractionsPerHour: num(values["max-per-hour"]),
          maxInteractionsPerDay: num(values["max-per-day"]),
          maxDepth: num(values["max-depth"]),
          allowedSkills: values.skills?.split(",").map((s) => s.trim()).filter(Boolean),
        }).filter(([, v]) => v !== undefined),
      );
      const r = await withDaemon(home, (c) =>
        c.call<{ code: string; expiresAt: string }>("inviteCreate", { ttlHours: num(values["ttl-hours"]) ?? 24, grants }),
      );
      out(`Convite válido até ${r.expiresAt}. Envie este código ao parceiro por um canal confiável:\n\n${r.code}`);
      return;
    }
    case "accept": {
      if (!arg) throw new Error("Uso: konexa accept <código>");
      const params = Object.fromEntries(
        Object.entries({ code: arg, mode: values.mode, preset: values.preset, name: values.name }).filter(([, v]) => v !== undefined),
      );
      out(await withDaemon(home, (c) => c.call("inviteAccept", params)));
      return;
    }
    case "peers":
    case "inbox":
    case "status":
      out(await withDaemon(home, (c) => c.call(cmd)));
      return;
    case "mcp":
      await runStdioMcp(home);
      return;
    case "relay": {
      const relay = await startBlindRelay();
      out(`Relay cego ativo. Chave pública (adicione em network.relays): ${relay.publicKey}`);
      return;
    }
    default:
      out(HELP);
      if (cmd && cmd !== "help" && !values.help) process.exitCode = 1;
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`Erro: ${(e as Error).message}\n`);
  process.exit(1);
});
