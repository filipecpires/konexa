import { createHash, randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { z } from "zod";
import {
  AgentCardSchema,
  MAX_DELEGATION_DEPTH,
  ProviderIdSchema,
  type Agent,
  type AgentCard,
  type ProviderId,
  type Task,
} from "@konexa/core";
import type { LLMProvider } from "@konexa/providers";
import { createWrappedDek, decrypt, encrypt, maskKey } from "@konexa/vault";
import { newId, type Repository, type TenantRecord } from "./repository";

export interface AppDeps {
  repo: Repository;
  kek: Buffer;
  providers: Record<ProviderId, LLMProvider>;
  publicUrl?: string;
  /** Orçamento máximo de tokens de saída por tarefa (guardrail). */
  maxOutputTokens?: number;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const now = () => new Date().toISOString();

const CreateTenantBody = z.object({ name: z.string().min(1).max(120) });
const CreateAgentBody = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(1000).optional(),
  provider: ProviderIdSchema,
  model: z.string().min(1),
  systemPrompt: z.string().max(20000).optional(),
});
const ProviderKeyBody = z.object({ provider: ProviderIdSchema, apiKey: z.string().min(8) });
const RpcBody = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).nullable(),
  method: z.string(),
  params: z.unknown().optional(),
});
const SendParams = z.object({
  message: z.object({
    parts: z.array(z.object({ kind: z.literal("text"), text: z.string() })).min(1),
    metadata: z.object({ depth: z.number().int().min(0).optional() }).passthrough().optional(),
  }),
});

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: false });
  const baseUrl = deps.publicUrl ?? "http://localhost:3000";
  const maxOut = deps.maxOutputTokens ?? 1024;

  /** Autentica via x-api-key e devolve o tenant (ou responde 401). */
  async function auth(req: FastifyRequest): Promise<TenantRecord | null> {
    const key = req.headers["x-api-key"];
    if (typeof key !== "string" || !key) return null;
    return deps.repo.findTenantByApiKeyHash(sha256(key));
  }

  function buildCard(agent: Agent): AgentCard {
    return AgentCardSchema.parse({
      protocolVersion: "1.0",
      name: agent.name,
      description: agent.description,
      url: `${baseUrl}/a2a/${agent.tenantId}/${agent.id}`,
      version: "0.1.0",
      capabilities: { streaming: false, pushNotifications: false },
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"],
      skills: [{ id: "chat", name: agent.name, description: agent.description, tags: [agent.provider] }],
    });
  }

  app.get("/health", async () => ({ status: "ok" }));

  app.post("/tenants", async (req, reply) => {
    const body = CreateTenantBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_body" });
    const apiKey = `kx_${randomBytes(24).toString("hex")}`;
    const tenant: TenantRecord = {
      id: newId(),
      name: body.data.name,
      createdAt: now(),
      apiKeyHash: sha256(apiKey),
      wrappedDek: createWrappedDek(deps.kek),
    };
    await deps.repo.createTenant(tenant);
    // A apiKey só é exibida agora; só o hash é guardado.
    return reply.code(201).send({ id: tenant.id, name: tenant.name, apiKey });
  });

  app.post("/provider-keys", async (req, reply) => {
    const tenant = await auth(req);
    if (!tenant) return reply.code(401).send({ error: "unauthorized" });
    const body = ProviderKeyBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_body" });
    const enc = encrypt(body.data.apiKey, tenant.wrappedDek, deps.kek);
    await deps.repo.saveProviderKey(tenant.id, body.data.provider, enc, body.data.apiKey.slice(-4));
    return reply.code(201).send({ provider: body.data.provider, key: maskKey(body.data.apiKey) });
  });

  app.post("/agents", async (req, reply) => {
    const tenant = await auth(req);
    if (!tenant) return reply.code(401).send({ error: "unauthorized" });
    const body = CreateAgentBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_body" });
    const agent: Agent = {
      id: newId(),
      tenantId: tenant.id,
      name: body.data.name,
      description: body.data.description ?? "",
      provider: body.data.provider,
      model: body.data.model,
      systemPrompt: body.data.systemPrompt ?? "",
      createdAt: now(),
    };
    await deps.repo.createAgent(agent);
    return reply.code(201).send({ agent, agentCard: buildCard(agent) });
  });

  /** Resolve tenant autenticado + agente; 401/403/404 conforme o caso. */
  async function resolve(req: FastifyRequest, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) {
    const { tenant: tenantId, agent: agentId } = req.params as { tenant: string; agent: string };
    const tenant = await auth(req);
    if (!tenant) {
      reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (tenant.id !== tenantId) {
      reply.code(403).send({ error: "forbidden" });
      return null;
    }
    const agent = await deps.repo.getAgent(tenant.id, agentId);
    if (!agent) {
      reply.code(404).send({ error: "agent_not_found" });
      return null;
    }
    return { tenant, agent };
  }

  app.get("/a2a/:tenant/:agent/.well-known/agent-card.json", async (req, reply) => {
    const r = await resolve(req, reply);
    if (!r) return reply;
    return buildCard(r.agent);
  });

  app.post("/a2a/:tenant/:agent", async (req, reply) => {
    const r = await resolve(req, reply);
    if (!r) return reply;
    const { tenant, agent } = r;

    const rpc = RpcBody.safeParse(req.body);
    if (!rpc.success) {
      return reply.send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    }
    const id = rpc.data.id;
    const rpcError = (code: number, message: string) => reply.send({ jsonrpc: "2.0", id, error: { code, message } });

    if (rpc.data.method !== "message/send") return rpcError(-32601, "Method not found");
    const params = SendParams.safeParse(rpc.data.params);
    if (!params.success) return rpcError(-32602, "Invalid params");

    const depth = params.data.message.metadata?.depth ?? 0;
    if (depth > MAX_DELEGATION_DEPTH) return rpcError(-32001, "Profundidade máxima de delegação excedida");

    const encKey = await deps.repo.getProviderKey(tenant.id, agent.provider);
    if (!encKey) return rpcError(-32002, `Chave do provedor ${agent.provider} não cadastrada (BYOK)`);

    const prompt = params.data.message.parts.map((p) => p.text).join("\n");
    const task: Task = {
      id: newId(),
      tenantId: tenant.id,
      agentId: agent.id,
      state: "working",
      input: prompt,
      output: null,
      depth,
      createdAt: now(),
      updatedAt: now(),
    };
    await deps.repo.saveTask(task);

    const provider = deps.providers[agent.provider];
    try {
      const apiKey = decrypt(encKey, tenant.wrappedDek, deps.kek);
      const res = await provider.complete({
        apiKey,
        model: agent.model,
        system: agent.systemPrompt || undefined,
        prompt,
        maxTokens: maxOut,
      });
      const costUsd = provider.countCost(agent.model, res.inputTokens, res.outputTokens);
      await deps.repo.addCost({
        id: newId(),
        tenantId: tenant.id,
        taskId: task.id,
        agentId: agent.id,
        provider: agent.provider,
        model: agent.model,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        costUsd,
        createdAt: now(),
      });
      await deps.repo.saveTask({ ...task, state: "completed", output: res.text, updatedAt: now() });
      return reply.send({
        jsonrpc: "2.0",
        id,
        result: {
          kind: "task",
          id: task.id,
          status: { state: "completed" },
          artifacts: [{ artifactId: newId(), parts: [{ kind: "text", text: res.text }] }],
          metadata: { costUsd, inputTokens: res.inputTokens, outputTokens: res.outputTokens },
        },
      });
    } catch {
      await deps.repo.saveTask({ ...task, state: "failed", updatedAt: now() });
      // Mensagem genérica: nunca propagar detalhes que possam conter segredos.
      return reply.send({
        jsonrpc: "2.0",
        id,
        result: { kind: "task", id: task.id, status: { state: "failed" } },
      });
    }
  });

  return app;
}
