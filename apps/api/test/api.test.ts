import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { LLMProvider } from "@konexa/providers";
import { buildApp } from "../src/app";
import { InMemoryRepository } from "../src/repository";

const fakeProvider = (id: LLMProvider["id"]): LLMProvider => ({
  id,
  complete: async () => ({ text: "resposta", inputTokens: 1000, outputTokens: 500 }),
  countCost: (_m, i, o) => (i * 3 + o * 15) / 1_000_000,
});

let repo: InMemoryRepository;
let app: ReturnType<typeof buildApp>;

beforeEach(() => {
  repo = new InMemoryRepository();
  app = buildApp({
    repo,
    kek: randomBytes(32),
    providers: { anthropic: fakeProvider("anthropic"), openai: fakeProvider("openai"), gemini: fakeProvider("gemini") },
  });
});

async function newTenant(name: string) {
  const r = await app.inject({ method: "POST", url: "/tenants", payload: { name } });
  expect(r.statusCode).toBe(201);
  return r.json() as { id: string; apiKey: string };
}

async function newAgent(apiKey: string) {
  const r = await app.inject({
    method: "POST",
    url: "/agents",
    headers: { "x-api-key": apiKey },
    payload: { name: "Ag", provider: "anthropic", model: "claude-sonnet-4-5" },
  });
  expect(r.statusCode).toBe(201);
  return r.json() as { agent: { id: string; tenantId: string }; agentCard: { name: string; url: string } };
}

const rpc = (text: string, depth?: number) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "message/send",
  params: { message: { parts: [{ kind: "text", text }], ...(depth !== undefined ? { metadata: { depth } } : {}) } },
});

describe("api", () => {
  it("GET /health", async () => {
    const r = await app.inject({ method: "GET", url: "/health" });
    expect(r.json()).toEqual({ status: "ok" });
  });

  it("exige x-api-key", async () => {
    const r = await app.inject({ method: "POST", url: "/agents", payload: {} });
    expect(r.statusCode).toBe(401);
  });

  it("registra agente, serve Agent Card e executa tarefa com custo registrado", async () => {
    const a = await newTenant("A");
    const { agent, agentCard } = await newAgent(a.apiKey);
    expect(agentCard.url).toContain(`/a2a/${a.id}/${agent.id}`);

    await app.inject({
      method: "POST",
      url: "/provider-keys",
      headers: { "x-api-key": a.apiKey },
      payload: { provider: "anthropic", apiKey: "sk-ant-abcdef1234" },
    });
    // a chave fica cifrada no repositório
    const stored = await repo.getProviderKey(a.id, "anthropic");
    expect(stored).not.toContain("abcdef");

    const card = await app.inject({
      method: "GET",
      url: `/a2a/${a.id}/${agent.id}/.well-known/agent-card.json`,
      headers: { "x-api-key": a.apiKey },
    });
    expect(card.statusCode).toBe(200);
    expect(card.json().protocolVersion).toBe("1.0");

    const run = await app.inject({
      method: "POST",
      url: `/a2a/${a.id}/${agent.id}`,
      headers: { "x-api-key": a.apiKey },
      payload: rpc("oi"),
    });
    const body = run.json();
    expect(body.result.status.state).toBe("completed");
    expect(body.result.artifacts[0].parts[0].text).toBe("resposta");
    const costs = await repo.listCosts(a.id);
    expect(costs).toHaveLength(1);
    expect(costs[0]!.costUsd).toBeCloseTo(0.0105);
  });

  it("recusa delegação além da profundidade máxima", async () => {
    const a = await newTenant("A");
    const { agent } = await newAgent(a.apiKey);
    const r = await app.inject({
      method: "POST",
      url: `/a2a/${a.id}/${agent.id}`,
      headers: { "x-api-key": a.apiKey },
      payload: rpc("x", 4),
    });
    expect(r.json().error.code).toBe(-32001);
  });

  it("erro BYOK quando não há chave cadastrada", async () => {
    const a = await newTenant("A");
    const { agent } = await newAgent(a.apiKey);
    const r = await app.inject({
      method: "POST",
      url: `/a2a/${a.id}/${agent.id}`,
      headers: { "x-api-key": a.apiKey },
      payload: rpc("x"),
    });
    expect(r.json().error.code).toBe(-32002);
  });
});

describe("isolamento entre tenants", () => {
  it("tenant B não vê nem aciona agente do tenant A", async () => {
    const a = await newTenant("A");
    const b = await newTenant("B");
    const { agent } = await newAgent(a.apiKey);
    await app.inject({
      method: "POST",
      url: "/provider-keys",
      headers: { "x-api-key": a.apiKey },
      payload: { provider: "anthropic", apiKey: "sk-ant-abcdef1234" },
    });

    // B usando o caminho de A -> 403
    const cardViaA = await app.inject({
      method: "GET",
      url: `/a2a/${a.id}/${agent.id}/.well-known/agent-card.json`,
      headers: { "x-api-key": b.apiKey },
    });
    expect(cardViaA.statusCode).toBe(403);
    const runViaA = await app.inject({
      method: "POST",
      url: `/a2a/${a.id}/${agent.id}`,
      headers: { "x-api-key": b.apiKey },
      payload: rpc("x"),
    });
    expect(runViaA.statusCode).toBe(403);

    // B usando o próprio caminho com o id do agente de A -> 404
    const cardViaB = await app.inject({
      method: "GET",
      url: `/a2a/${b.id}/${agent.id}/.well-known/agent-card.json`,
      headers: { "x-api-key": b.apiKey },
    });
    expect(cardViaB.statusCode).toBe(404);
    const runViaB = await app.inject({
      method: "POST",
      url: `/a2a/${b.id}/${agent.id}`,
      headers: { "x-api-key": b.apiKey },
      payload: rpc("x"),
    });
    expect(runViaB.statusCode).toBe(404);

    // nenhum custo vazou para B nem foi gerado
    expect(await repo.listCosts(b.id)).toHaveLength(0);
    expect(await repo.listCosts(a.id)).toHaveLength(0);
  });

  it("chave de provedor de A não é usada por B", async () => {
    const a = await newTenant("A");
    const b = await newTenant("B");
    await app.inject({
      method: "POST",
      url: "/provider-keys",
      headers: { "x-api-key": a.apiKey },
      payload: { provider: "anthropic", apiKey: "sk-ant-abcdef1234" },
    });
    const { agent } = await newAgent(b.apiKey);
    const r = await app.inject({
      method: "POST",
      url: `/a2a/${b.id}/${agent.id}`,
      headers: { "x-api-key": b.apiKey },
      payload: rpc("x"),
    });
    expect(r.json().error.code).toBe(-32002);
  });
});

describe("custo desconhecido", () => {
  it("grava costUsd null (não 0) quando o modelo não tem preço", async () => {
    const r2 = new InMemoryRepository();
    const unpriced: LLMProvider = { ...fakeProvider("anthropic"), countCost: () => null };
    const app2 = buildApp({
      repo: r2,
      kek: randomBytes(32),
      providers: { anthropic: unpriced, openai: fakeProvider("openai"), gemini: fakeProvider("gemini") },
    });
    const t = (await app2.inject({ method: "POST", url: "/tenants", payload: { name: "N" } })).json() as {
      id: string;
      apiKey: string;
    };
    const h = { "x-api-key": t.apiKey };
    await app2.inject({ method: "POST", url: "/provider-keys", headers: h, payload: { provider: "anthropic", apiKey: "sk-ant-abcdef1234" } });
    const ag = (
      await app2.inject({ method: "POST", url: "/agents", headers: h, payload: { name: "Ag", provider: "anthropic", model: "x" } })
    ).json() as { agent: { id: string } };
    const run = await app2.inject({ method: "POST", url: `/a2a/${t.id}/${ag.agent.id}`, headers: h, payload: rpc("oi") });
    expect(run.json().result.metadata.costUsd).toBeNull();
    const costs = await r2.listCosts(t.id);
    expect(costs).toHaveLength(1);
    expect(costs[0]!.costUsd).toBeNull();
  });
});
