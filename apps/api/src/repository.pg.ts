import pg from "pg";
import type { Agent, CostRecord, ProviderId, Task } from "@konexa/core";
import { assertApiKeyHash, type Repository, type TenantRecord } from "./repository";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s: string) => UUID.test(s);
const iso = (d: Date | string) => (d instanceof Date ? d : new Date(d)).toISOString();

/**
 * Repository sobre Postgres com isolamento por RLS.
 *
 * - Conecte com a role `konexa_app` (sem BYPASSRLS, não dona das tabelas; ver 0002).
 * - Toda operação abre uma transação e executa `set_config('app.tenant_id', $1, true)`
 *   (equivalente a `SET LOCAL`), de modo que as policies filtram por tenant.
 * - O login por api key usa `auth_tenant_by_api_key` (SECURITY DEFINER), pois ocorre
 *   antes de o tenant ser conhecido.
 * - Os filtros `tenant_id = $n` nas queries são redundantes com o RLS (defesa em profundidade).
 */
export class PostgresRepository implements Repository {
  constructor(private readonly pool: pg.Pool) {}

  static fromUrl(connectionString: string): PostgresRepository {
    return new PostgresRepository(new pg.Pool({ connectionString }));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async withTenant<T>(tenantId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    if (!isUuid(tenantId)) throw new Error("tenantId inválido");
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      const out = await fn(client);
      await client.query("commit");
      return out;
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async createTenant(t: TenantRecord): Promise<void> {
    assertApiKeyHash(t.apiKeyHash);
    await this.withTenant(t.id, (c) =>
      c.query(
        "insert into tenants (id, name, api_key_hash, wrapped_dek, created_at) values ($1, $2, $3, $4, $5)",
        [t.id, t.name, t.apiKeyHash, t.wrappedDek, t.createdAt],
      ),
    );
  }

  async findTenantByApiKeyHash(hash: string): Promise<TenantRecord | null> {
    const r = await this.pool.query<{ id: string | null }>("select public.auth_tenant_by_api_key($1) as id", [hash]);
    const id = r.rows[0]?.id;
    return id ? this.getTenant(id) : null;
  }

  async getTenant(tenantId: string): Promise<TenantRecord | null> {
    if (!isUuid(tenantId)) return null;
    return this.withTenant(tenantId, async (c) => {
      const r = await c.query<{ id: string; name: string; api_key_hash: string; wrapped_dek: string; created_at: Date }>(
        "select id, name, api_key_hash, wrapped_dek, created_at from tenants where id = $1",
        [tenantId],
      );
      const row = r.rows[0];
      return row
        ? { id: row.id, name: row.name, apiKeyHash: row.api_key_hash, wrappedDek: row.wrapped_dek, createdAt: iso(row.created_at) }
        : null;
    });
  }

  async createAgent(a: Agent): Promise<void> {
    await this.withTenant(a.tenantId, (c) =>
      c.query(
        `insert into agents (id, tenant_id, name, description, provider, model, system_prompt, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [a.id, a.tenantId, a.name, a.description, a.provider, a.model, a.systemPrompt, a.createdAt],
      ),
    );
  }

  async getAgent(tenantId: string, agentId: string): Promise<Agent | null> {
    if (!isUuid(tenantId) || !isUuid(agentId)) return null;
    return this.withTenant(tenantId, async (c) => {
      const r = await c.query<{
        id: string;
        tenant_id: string;
        name: string;
        description: string;
        provider: ProviderId;
        model: string;
        system_prompt: string;
        created_at: Date;
      }>(
        `select id, tenant_id, name, description, provider, model, system_prompt, created_at
           from agents where id = $1 and tenant_id = $2`,
        [agentId, tenantId],
      );
      const row = r.rows[0];
      return row
        ? {
            id: row.id,
            tenantId: row.tenant_id,
            name: row.name,
            description: row.description,
            provider: row.provider,
            model: row.model,
            systemPrompt: row.system_prompt,
            createdAt: iso(row.created_at),
          }
        : null;
    });
  }

  async saveProviderKey(tenantId: string, provider: ProviderId, encrypted: string, last4: string): Promise<void> {
    await this.withTenant(tenantId, (c) =>
      c.query(
        `insert into provider_keys (tenant_id, provider, encrypted_key, last4) values ($1, $2, $3, $4)
         on conflict (tenant_id, provider) do update set encrypted_key = excluded.encrypted_key, last4 = excluded.last4`,
        [tenantId, provider, encrypted, last4],
      ),
    );
  }

  async getProviderKey(tenantId: string, provider: ProviderId): Promise<string | null> {
    return this.withTenant(tenantId, async (c) => {
      const r = await c.query<{ encrypted_key: string }>(
        "select encrypted_key from provider_keys where tenant_id = $1 and provider = $2",
        [tenantId, provider],
      );
      return r.rows[0]?.encrypted_key ?? null;
    });
  }

  async saveTask(t: Task): Promise<void> {
    await this.withTenant(t.tenantId, (c) =>
      c.query(
        `insert into tasks (id, tenant_id, agent_id, state, input, output, depth, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (id) do update set state = excluded.state, output = excluded.output, updated_at = excluded.updated_at`,
        [t.id, t.tenantId, t.agentId, t.state, t.input, t.output, t.depth, t.createdAt, t.updatedAt],
      ),
    );
  }

  async addCost(r: CostRecord): Promise<void> {
    await this.withTenant(r.tenantId, (c) =>
      c.query(
        `insert into cost_records (id, tenant_id, task_id, agent_id, provider, model, input_tokens, output_tokens, cost_usd, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [r.id, r.tenantId, r.taskId, r.agentId, r.provider, r.model, r.inputTokens, r.outputTokens, r.costUsd, r.createdAt],
      ),
    );
  }

  async listCosts(tenantId: string): Promise<CostRecord[]> {
    if (!isUuid(tenantId)) return [];
    return this.withTenant(tenantId, async (c) => {
      const r = await c.query<{
        id: string;
        tenant_id: string;
        task_id: string;
        agent_id: string;
        provider: ProviderId;
        model: string;
        input_tokens: number;
        output_tokens: number;
        cost_usd: string | null;
        created_at: Date;
      }>(
        `select id, tenant_id, task_id, agent_id, provider, model, input_tokens, output_tokens, cost_usd, created_at
           from cost_records where tenant_id = $1 order by created_at, id`,
        [tenantId],
      );
      return r.rows.map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        taskId: row.task_id,
        agentId: row.agent_id,
        provider: row.provider,
        model: row.model,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        // numeric chega como string; NULL (custo desconhecido) permanece null.
        costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
        createdAt: iso(row.created_at),
      }));
    });
  }
}
