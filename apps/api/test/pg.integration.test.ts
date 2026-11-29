/**
 * Testes de integração contra Postgres real (RLS de verdade).
 * Pulados automaticamente sem TEST_DATABASE_URL (URL administrativa, ex.: superuser local/CI).
 * Cria um banco descartável, roda as migrations como admin e conecta a API como `konexa_app`.
 */
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AnthropicProvider, type LLMProvider } from "@konexa/providers";
import { buildApp } from "../src/app";
import { runMigrations } from "../src/migrate";
import { PostgresRepository } from "../src/repository.pg";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

describe.skipIf(!ADMIN_URL)("Postgres + RLS (integração)", () => {
  const dbName = `konexa_it_${randomBytes(4).toString("hex")}`;
  const appPassword = randomBytes(16).toString("hex");
  let admin: pg.Client; // conectado ao banco de teste como admin
  let appUrl: string;
  let repo: PostgresRepository;
  let app: ReturnType<typeof buildApp>;
  const providerCalls: string[] = [];

  /** fetch mockado do provedor: nunca sai para a rede. */
  const mockFetch: typeof fetch = async (input) => {
    providerCalls.push(String(input));
    return new Response(
      JSON.stringify({ content: [{ type: "text", text: "olá do mock" }], usage: { input_tokens: 1000, output_tokens: 500 } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const unused = (id: LLMProvider["id"]): LLMProvider => ({
    id,
    complete: async () => {
      throw new Error("não usado");
    },
    countCost: () => null,
  });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN_URL });
    await root.connect();
    await root.query(`create database ${dbName}`);
    await root.end();

    const u = new URL(ADMIN_URL!);
    u.pathname = `/${dbName}`;
    admin = new pg.Client({ connectionString: u.toString() });
    await admin.connect();
    await runMigrations(admin);
    // Senha definida fora da migration (como seria via secret manager).
    await admin.query(`alter role konexa_app password '${appPassword}'`);

    u.username = "konexa_app";
    u.password = appPassword;
    appUrl = u.toString();
    repo = PostgresRepository.fromUrl(appUrl);
    app = buildApp({
      repo,
      kek: randomBytes(32),
      providers: {
        anthropic: new AnthropicProvider({
          fetch: mockFetch,
          prices: { "claude-sonnet-4-5": { inputPerMTok: 3, outputPerMTok: 15 } },
        }),
        openai: unused("openai"),
        gemini: unused("gemini"),
      },
    });
  });

  afterAll(async () => {
    await app?.close();
    await repo?.close();
    await admin?.end();
    const root = new pg.Client({ connectionString: ADMIN_URL });
    await root.connect();
    await root.query(`drop database if exists ${dbName} with (force)`);
    await root.end();
  });

  /** Cliente direto como konexa_app (sem passar pelo Repository). */
  async function asApp<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: appUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function newTenant(name: string) {
    const r = await app.inject({ method: "POST", url: "/tenants", payload: { name } });
    expect(r.statusCode).toBe(201);
    return r.json() as { id: string; apiKey: string };
  }
  async function setup(name: string, model = "claude-sonnet-4-5") {
    const t = await newTenant(name);
    const h = { "x-api-key": t.apiKey };
    const k = await app.inject({
      method: "POST",
      url: "/provider-keys",
      headers: h,
      payload: { provider: "anthropic", apiKey: "sk-ant-segredo-9876" },
    });
    expect(k.statusCode).toBe(201);
    const a = await app.inject({ method: "POST", url: "/agents", headers: h, payload: { name: "Ag", provider: "anthropic", model } });
    expect(a.statusCode).toBe(201);
    return { ...t, h, agentId: (a.json() as { agent: { id: string } }).agent.id };
  }
  const rpc = (text: string) => ({
    jsonrpc: "2.0",
    id: 1,
    method: "message/send",
    params: { message: { parts: [{ kind: "text", text }] } },
  });

  it("migrations aplicadas e role de app sem superuser/BYPASSRLS; tabelas com RLS forçada", async () => {
    const role = await admin.query("select rolsuper, rolbypassrls from pg_roles where rolname = 'konexa_app'");
    expect(role.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    const t = await admin.query(
      `select relname, relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) as owner from pg_class
        where relname in ('tenants','agents','provider_keys','tasks','cost_records','memory_items') order by relname`,
    );
    expect(t.rows).toHaveLength(6);
    for (const r of t.rows) {
      expect(r.relrowsecurity).toBe(true);
      expect(r.relforcerowsecurity).toBe(true);
      expect(r.owner).not.toBe("konexa_app");
    }
  });

  it("fluxo POST /tenants -> /provider-keys -> /agents -> message/send registra custo no banco", async () => {
    const a = await setup("A");
    const run = await app.inject({ method: "POST", url: `/a2a/${a.id}/${a.agentId}`, headers: a.h, payload: rpc("oi") });
    const body = run.json();
    expect(body.result.status.state).toBe("completed");
    expect(body.result.artifacts[0].parts[0].text).toBe("olá do mock");
    expect(providerCalls.at(-1)).toContain("/v1/messages");

    const costs = await admin.query("select tenant_id, input_tokens, output_tokens, cost_usd from cost_records where tenant_id = $1", [a.id]);
    expect(costs.rows).toHaveLength(1);
    expect(costs.rows[0]).toMatchObject({ tenant_id: a.id, input_tokens: 1000, output_tokens: 500 });
    expect(Number(costs.rows[0].cost_usd)).toBeCloseTo(0.0105);
    const task = await admin.query("select state, output from tasks where tenant_id = $1", [a.id]);
    expect(task.rows).toEqual([{ state: "completed", output: "olá do mock" }]);
    expect((await repo.listCosts(a.id))[0]!.costUsd).toBeCloseTo(0.0105);

    // Segredos: só hash da api key e chave do provedor cifrada.
    const ten = await admin.query("select api_key_hash from tenants where id = $1", [a.id]);
    expect(ten.rows[0].api_key_hash).toBe(sha256(a.apiKey));
    const dump = await admin.query("select row_to_json(t)::text as j from tenants t union all select row_to_json(k)::text from provider_keys k");
    for (const r of dump.rows) {
      expect(r.j).not.toContain(a.apiKey);
      expect(r.j).not.toContain("segredo-9876");
    }
  });

  it("modelo sem preço grava cost_usd NULL (não 0)", async () => {
    const a = await setup("SemPreco", "modelo-sem-preco");
    const run = await app.inject({ method: "POST", url: `/a2a/${a.id}/${a.agentId}`, headers: a.h, payload: rpc("oi") });
    expect(run.json().result.status.state).toBe("completed");
    const costs = await admin.query("select cost_usd from cost_records where tenant_id = $1", [a.id]);
    expect(costs.rows).toEqual([{ cost_usd: null }]);
    expect((await repo.listCosts(a.id))[0]!.costUsd).toBeNull();
  });

  it("login por api key via função SECURITY DEFINER", async () => {
    const a = await newTenant("Login");
    const found = await asApp((c) => c.query("select public.auth_tenant_by_api_key($1) as id", [sha256(a.apiKey)]));
    expect(found.rows[0].id).toBe(a.id);
    const none = await asApp((c) => c.query("select public.auth_tenant_by_api_key($1) as id", [sha256("kx_errada")]));
    expect(none.rows[0].id).toBeNull();
    expect((await repo.findTenantByApiKeyHash(sha256(a.apiKey)))?.id).toBe(a.id);
    const bad = await app.inject({ method: "POST", url: "/agents", headers: { "x-api-key": "kx_errada" }, payload: {} });
    expect(bad.statusCode).toBe(401);
    // A função não é executável por PUBLIC e a chave crua é recusada pelo CHECK.
    const acl = await admin.query("select has_function_privilege('public', 'public.auth_tenant_by_api_key(text)', 'execute') as p");
    expect(acl.rows[0].p).toBe(false);
    await expect(
      admin.query("insert into tenants (name, api_key_hash, wrapped_dek) values ('x', 'kx_chave_crua', 'x')"),
    ).rejects.toThrow(/tenants_api_key_hash_sha256/);
  });

  it("tenant B não lê nem aciona dados de A (API)", async () => {
    const a = await setup("A2");
    const b = await setup("B2");
    expect((await app.inject({ method: "POST", url: `/a2a/${a.id}/${a.agentId}`, headers: b.h, payload: rpc("x") })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: `/a2a/${b.id}/${a.agentId}`, headers: b.h, payload: rpc("x") })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: "GET", url: `/a2a/${b.id}/${a.agentId}/.well-known/agent-card.json`, headers: b.h })).statusCode,
    ).toBe(404);
    // Repository escopado em B não enxerga nada de A.
    expect(await repo.getAgent(b.id, a.agentId)).toBeNull();
    expect(await repo.listCosts(b.id)).toHaveLength(0);
    const cnt = await admin.query("select count(*)::int as n from tasks where tenant_id = $1", [a.id]);
    expect(cnt.rows[0].n).toBe(0);
  });

  it("konexa_app: sem set_config vê 0 linhas; com tenant B não vê nem grava em A", async () => {
    const a = await setup("A3");
    const b = await setup("B3");
    await asApp(async (c) => {
      for (const t of ["tenants", "agents", "provider_keys", "tasks", "cost_records", "memory_items"]) {
        const r = await c.query(`select count(*)::int as n from ${t}`);
        expect(r.rows[0].n, t).toBe(0);
      }
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [b.id]);
      expect((await c.query("select id from agents where id = $1", [a.agentId])).rowCount).toBe(0);
      expect((await c.query("select id from tenants")).rows.map((r) => r.id)).toEqual([b.id]);
      expect((await c.query("select count(*)::int as n from provider_keys where tenant_id = $1", [a.id])).rows[0].n).toBe(0);
      // UPDATE/DELETE em linhas de A não afetam nada.
      expect((await c.query("update agents set name = 'hack' where id = $1", [a.agentId])).rowCount).toBe(0);
      expect((await c.query("delete from provider_keys where tenant_id = $1", [a.id])).rowCount).toBe(0);
      await c.query("commit");

      // INSERT com tenant_id de A estando em B -> violação da policy.
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [b.id]);
      await expect(
        c.query("insert into agents (tenant_id, name, provider, model) values ($1, 'x', 'anthropic', 'm')", [a.id]),
      ).rejects.toThrow(/row-level security/);
      await c.query("rollback");

      // Mover linha própria para A via UPDATE -> violação (WITH CHECK).
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [b.id]);
      await expect(c.query("update agents set tenant_id = $1 where id = $2", [a.id, b.agentId])).rejects.toThrow(
        /row-level security/,
      );
      await c.query("rollback");
    });
    const still = await admin.query("select name from agents where id = $1", [a.agentId]);
    expect(still.rows[0].name).toBe("Ag");
  });

  it("konexa_app não consegue burlar o RLS", async () => {
    await asApp(async (c) => {
      // row_security=off com policies ativas -> erro em vez de ver tudo.
      await c.query("set row_security = off");
      await expect(c.query("select * from agents")).rejects.toThrow(/row-level security/);
      await c.query("reset row_security");
      await expect(c.query("alter table agents disable row level security")).rejects.toThrow(/must be owner/);
      await expect(c.query("alter table agents no force row level security")).rejects.toThrow(/must be owner/);
      await expect(c.query("drop policy tenant_isolation on agents")).rejects.toThrow(/must be owner/);
      await expect(c.query("set role konexa_auth")).rejects.toThrow(/permission denied/);
      await expect(c.query("set role postgres")).rejects.toThrow(/permission denied|does not exist/);
      await expect(c.query("alter role konexa_app bypassrls")).rejects.toThrow(/permission denied/);
      await expect(
        c.query("create function public.leak() returns setof public.tenants language sql security definer as 'select * from public.tenants'"),
      ).rejects.toThrow(/permission denied/);
      // set_config com valor inválido não abre nada: falha no cast.
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', 'x'' or true --', true)");
      await expect(c.query("select * from agents")).rejects.toThrow(/invalid input syntax for type uuid/);
      await c.query("rollback");
    });
  });
});
