import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ErrorCodes, PeerLimitsSchema, RpcError, generateIdentity, sealEnvelope } from "@konexa/core";
import type { KonexaNode } from "../src/node.ts";
import { startBlindRelay } from "../src/relay.ts";
import { TestNet, autonomousEcho, pair } from "./helpers.ts";

const limits = (l: Partial<ReturnType<typeof PeerLimitsSchema.parse>>) => PeerLimitsSchema.parse(l);

async function rpcCode(p: Promise<unknown>): Promise<number | string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof RpcError ? e.code : (e as Error).message;
  }
}

describe("P2P sobre testnet HyperDHT local", () => {
  const net = new TestNet();
  let alice: KonexaNode;
  let bob: KonexaNode;
  let carol: KonexaNode;

  beforeAll(async () => {
    await net.init();
    alice = await net.node("Alice", (c) => {
      c.node.skills.push({ id: "pesquisa", name: "Pesquisa", description: "", tags: [] });
    });
    bob = await net.node("Bob", (c) => {
      c.node.skills.push({ id: "segredo", name: "Interna", description: "", tags: [] });
    });
    carol = await net.node("Carol");
    // Bob convida; Alice aceita e executa pedidos do Bob em modo autônomo.
    await pair(bob, alice, { accepterView: autonomousEcho() });
  });
  afterAll(() => net.destroy());

  it("handshake troca Agent Cards assinados nos dois sentidos", () => {
    const seenByAlice = alice.listPeers().find((p) => p.publicKey === bob.publicKey);
    const seenByBob = bob.listPeers().find((p) => p.publicKey === alice.publicKey);
    expect(seenByAlice?.card?.name).toBe("Bob");
    expect(seenByAlice?.card?.skills.map((s) => s.id)).toContain("segredo");
    expect(seenByBob?.card?.konexa.fingerprint).toBe(alice.fingerprint);
    expect(seenByBob?.mode).toBe("inbox");
    expect(seenByAlice?.mode).toBe("autonomous");
  });

  it("tarefa autônoma: executa o comando local via stdin e o resultado volta ao remetente", async () => {
    const sent = await bob.sendTask({ peer: "Alice", skill: "general", input: "resuma o contrato X" });
    expect(sent.direction).toBe("outbound");
    const done = await bob.waitForTask(sent.id, 15_000);
    expect(done.state).toBe("completed");
    expect(done.output).toContain("ECHO[avisado]");
    expect(done.output).toContain("resuma o contrato X");
    // O executor recebeu o id da tarefa pai (propagação de profundidade via MCP).
    expect(done.output).toContain(`pai=${sent.id}`);
    expect(alice.getTask(sent.id)?.direction).toBe("inbound");
  });

  it("modo inbox: tarefa fica na caixa de entrada até reply", async () => {
    const sent = await alice.sendTask({ peer: bob.publicKey, skill: "general", input: "orçamento de climatização?" });
    expect(sent.state).toBe("submitted");
    const inbox = bob.inbox();
    expect(inbox.map((t) => t.id)).toContain(sent.id);
    bob.reply(sent.id, "R$ 10 mil");
    const done = await alice.waitForTask(sent.id, 10_000);
    expect(done.state).toBe("completed");
    expect(done.output).toBe("R$ 10 mil");
    expect(bob.inbox().map((t) => t.id)).not.toContain(sent.id);
  });

  it("tasks/get e tasks/cancel funcionam para quem enviou", async () => {
    const sent = await alice.sendTask({ peer: "Bob", skill: "general", input: "cancelar depois" });
    const remote = await alice.refreshTask(sent.id);
    expect(remote.state).toBe("submitted");
    const c = await alice.cancelTask(sent.id);
    expect(c.state).toBe("canceled");
    expect(bob.getTask(sent.id)?.state).toBe("canceled");
    expect(await rpcCode(alice.cancelTask(sent.id))).toBe(ErrorCodes.TaskNotCancelable);
  });

  it("allowedSkills nega skill fora da lista (e skill inexistente)", async () => {
    alice.config.update((c) => {
      c.peers[bob.publicKey]!.limits.allowedSkills = ["general"];
    });
    expect(await rpcCode(bob.sendTask({ peer: "Alice", skill: "pesquisa", input: "x" }))).toBe(ErrorCodes.SkillNotAllowed);
    expect(await rpcCode(bob.sendTask({ peer: "Alice", skill: "nao-existe", input: "x" }))).toBe(ErrorCodes.SkillNotAllowed);
    alice.config.update((c) => {
      c.peers[bob.publicKey]!.limits.allowedSkills = ["*"];
    });
    const ok = await bob.sendTask({ peer: "Alice", skill: "pesquisa", input: "x" });
    expect((await bob.waitForTask(ok.id, 15_000)).state).toBe("completed");
  });

  it("limite por hora excedido devolve erro JSON-RPC claro", async () => {
    const tn = new TestNet();
    await tn.init();
    try {
      const a = await tn.node("A");
      const b = await tn.node("B");
      await pair(a, b, { accepterView: { limits: limits({ maxInteractionsPerHour: 2 }) } });
      await a.sendTask({ peer: "B", skill: "general", input: "1" });
      await a.sendTask({ peer: "B", skill: "general", input: "2" });
      const err = await a.sendTask({ peer: "B", skill: "general", input: "3" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RpcError);
      expect((err as RpcError).code).toBe(ErrorCodes.RateLimited);
      expect((err as RpcError).message).toMatch(/por hora/);
      expect((err as RpcError).data).toMatchObject({ window: "hour" });
    } finally {
      await tn.destroy();
    }
  });

  it("maxDepth: delegação em cadeia acima do permitido é recusada", async () => {
    // Carol -> Alice (profundidade 0); Alice delega a Bob com pai = tarefa da Carol (profundidade 1).
    await pair(alice, carol);
    const fromCarol = await carol.sendTask({ peer: "Alice", skill: "general", input: "pedido original" });
    const parent = alice.getTask(fromCarol.id);
    expect(parent?.depth).toBe(0);
    // Bob só aceita pedidos diretos da Alice.
    bob.config.update((c) => {
      c.peers[alice.publicKey]!.limits.maxDepth = 0;
    });
    expect(await rpcCode(alice.sendTask({ peer: "Bob", skill: "general", input: "sub", parentTaskId: fromCarol.id }))).toBe(
      ErrorCodes.DepthExceeded,
    );
    bob.config.update((c) => {
      c.peers[alice.publicKey]!.limits.maxDepth = 1;
    });
    const sub = await alice.sendTask({ peer: "Bob", skill: "general", input: "sub", parentTaskId: fromCarol.id });
    expect(sub.depth).toBe(1);
    expect(bob.getTask(sub.id)?.depth).toBe(1);
  });

  it("conhecimento compartilhado chega só ao par alvo e fica marcado com a origem", async () => {
    const r = await alice.shareKnowledge(["Bob"], { title: "Tabela BDI 2026", content: "BDI de referência 25%", tags: ["bdi"] });
    expect(r).toEqual([{ peer: bob.publicKey, ok: true }]);
    const atBob = bob.searchKnowledge("bdi referência");
    expect(atBob).toHaveLength(1);
    expect(atBob[0]!.origin).toBe(alice.publicKey);
    expect(atBob[0]!.originName).toBe("Alice");
    expect(carol.searchKnowledge("bdi")).toHaveLength(0);
    const local = alice.searchKnowledge("bdi");
    expect(local[0]!.origin).toBe("local");
    expect(local[0]!.sharedWith).toEqual([bob.publicKey]);
  });

  it("mensagem com assinatura inválida é rejeitada", async () => {
    const msg = { jsonrpc: "2.0" as const, id: "sig-1", method: "tasks/get", params: { id: "inexistente" } };
    const env = alice.sealFor(bob.publicKey, msg);
    const tampered = { ...env, msg: { ...msg, params: { id: "outro" } } };
    expect(await rpcCode(alice.sendRawFrame(bob.publicKey, tampered, "sig-1"))).toBe(ErrorCodes.InvalidSignature);
    // Assinado por outra chave alegando ser a Alice.
    const forged = { ...sealEnvelope(generateIdentity(), bob.publicKey, { ...msg, id: "sig-2" }), from: alice.publicKey };
    expect(await rpcCode(alice.sendRawFrame(bob.publicKey, forged, "sig-2"))).toBe(ErrorCodes.InvalidSignature);
    // Controle: o mesmo pedido assinado corretamente chega e é processado.
    const valid = alice.sealFor(bob.publicKey, { ...msg, id: "sig-3" });
    expect(await rpcCode(alice.sendRawFrame(bob.publicKey, valid, "sig-3"))).toBe(ErrorCodes.TaskNotFound);
  });

  it("par desconhecido é recusado (firewall de rede e, com convite pendente, no protocolo)", async () => {
    const mallory = await net.node("Mallory");
    // Mallory finge que Bob é seu par; Bob não tem convites pendentes → firewall recusa a conexão.
    for (const k of Object.keys(bob.state.data.invites)) bob.state.data.invites[k]!.redeemedBy ??= "0".repeat(64);
    mallory.config.update((c) => {
      c.peers[bob.publicKey] = { ...c.defaults, name: "Bob" };
    });
    const refused = await rpcCode(mallory.request(bob.publicKey, "tasks/get", { id: "x" }));
    expect(String(refused)).toMatch(/PEER_CONNECTION_FAILED/);
    // Com convite pendente a conexão abre, mas qualquer método que não seja resgate é recusado.
    bob.createInvite();
    expect(await rpcCode(mallory.request(bob.publicKey, "tasks/get", { id: "x" }))).toBe(ErrorCodes.Unauthorized);
    expect(bob.listPeers().map((p) => p.publicKey)).not.toContain(mallory.publicKey);
  });

  it("convite expirado é recusado", async () => {
    const { code } = carol.createInvite({ ttlMs: 30 });
    await new Promise((r) => setTimeout(r, 80));
    await expect(bob.acceptInvite(code)).rejects.toThrow(/expirado/);
  });

  it("relação expirada (expiresAt) bloqueia novas interações", async () => {
    carol.config.update((c) => {
      c.peers[alice.publicKey]!.limits.expiresAt = new Date(Date.now() - 1000).toISOString();
    });
    expect(await rpcCode(alice.sendTask({ peer: "Carol", skill: "general", input: "x" }))).toBe(ErrorCodes.RelationExpired);
  });
});

describe("relay cego como reserva", () => {
  it("conecta e executa tarefa por relay quando não há caminho direto", async () => {
    const net = new TestNet();
    await net.init();
    try {
      const relay = await startBlindRelay(net.tn.createNode());
      const forced = {
        relayMode: "always" as const,
        dhtOptions: { ephemeral: true, firewalled: true },
        connectOptions: { holepunch: false, localConnection: false },
        serverOptions: { holepunch: false, shareLocalAddress: false },
      };
      const setRelay = (c: { network: { relays: string[] } }) => void (c.network.relays = [relay.publicKey]);
      const a = await net.node("A", setRelay, forced);
      const b = await net.node("B", setRelay, forced);
      await pair(a, b, { accepterView: autonomousEcho() });
      const t = await a.sendTask({ peer: "B", skill: "general", input: "via relay" });
      const done = await a.waitForTask(t.id, 15_000);
      expect(done.state).toBe("completed");
      expect(done.output).toContain("via relay");
      expect(relay.stats().pairings.matched).toBeGreaterThanOrEqual(1);
      expect(relay.stats().streams.opened).toBeGreaterThanOrEqual(2);
      await relay.close();
    } finally {
      await net.destroy();
    }
  });
});
