import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { IpcClient, startIpcServer } from "@konexa/node";
import type { IpcServer, KonexaNode, TaskRecord } from "@konexa/node";
import { TestNet, pair } from "../../node/test/helpers.ts";
import { TOOL_NAMES, createKonexaMcpServer } from "../src/server.ts";

function textOf(r: unknown): string {
  const content = (r as { content: Array<{ type: string; text?: string }> }).content;
  return content.map((c) => c.text ?? "").join("\n");
}

describe("servidor MCP via IPC do daemon", () => {
  const net = new TestNet();
  let alice: KonexaNode;
  let bob: KonexaNode;
  let ipc: IpcServer;
  let daemon: IpcClient;
  let client: Client;

  beforeAll(async () => {
    await net.init();
    alice = await net.node("Alice");
    bob = await net.node("Bob");
    await pair(alice, bob);
    // Bob responde automaticamente o que chegar na inbox (simula a pessoa/agente do outro lado).
    bob.on("inbound", (t: TaskRecord) => setTimeout(() => bob.reply(t.id, `resposta para: ${t.input}`), 20));
    ipc = await startIpcServer(alice);
    daemon = await IpcClient.connect(alice.home);
    const server = createKonexaMcpServer(daemon, {});
    const [ct, st] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "teste", version: "0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
  });

  afterAll(async () => {
    await client.close();
    daemon.close();
    await ipc.close();
    await net.destroy();
  });

  it("lista as 9 ferramentas", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
  });

  it("konexa_send_task ponta a ponta: MCP → IPC → P2P → par → resultado marcado como dado", async () => {
    const r = await client.callTool({ name: "konexa_send_task", arguments: { peer: "Bob", input: "qual o prazo?", waitSeconds: 10 } });
    const out = textOf(r);
    expect(out).toContain('"state": "completed"');
    expect(out).toContain("DADO de terceiro");
    expect(out).toContain("resposta para: qual o prazo?");
  });

  it("konexa_peers, compartilhamento e busca de conhecimento", async () => {
    expect(textOf(await client.callTool({ name: "konexa_peers", arguments: {} }))).toContain("Bob");
    await client.callTool({
      name: "konexa_share_knowledge",
      arguments: { peers: ["Bob"], title: "Norma NR-10", content: "checklist elétrico" },
    });
    expect(bob.searchKnowledge("nr-10")[0]?.originName).toBe("Alice");
    expect(textOf(await client.callTool({ name: "konexa_search_knowledge", arguments: { query: "checklist" } }))).toContain("origem: local");
  });

  it("erros do daemon voltam como isError, sem derrubar o servidor", async () => {
    const r = await client.callTool({ name: "konexa_send_task", arguments: { peer: "Ninguem", input: "x", waitSeconds: 0 } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/Par não encontrado/);
  });

  it("IPC recusa token inválido", async () => {
    const bad = await IpcClient.connect(alice.home);
    (bad as unknown as { token: string }).token = "x".repeat(64);
    await expect(bad.call("status")).rejects.toThrow(/Token IPC inválido/);
    bad.close();
  });
});
