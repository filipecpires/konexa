import { randomUUID } from "node:crypto";
import type { Agent, CostRecord, ProviderId, Task, Tenant } from "@konexa/core";

export interface TenantRecord extends Tenant {
  /** sha256 (hex, 64 chars) da api key. A chave crua nunca é persistida. */
  apiKeyHash: string;
  /** DEK do tenant cifrada pela KEK (envelope). */
  wrappedDek: string;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Garante que só hash sha256 (hex) chegue ao armazenamento (espelha o CHECK do Postgres). */
export function assertApiKeyHash(hash: string): void {
  if (!SHA256_HEX.test(hash)) throw new Error("apiKeyHash deve ser sha256 em hex (a chave crua nunca é armazenada)");
}

/**
 * Toda operação de dados é escopada por tenantId (espelha o RLS do Postgres).
 * A implementação Postgres (repository.pg.ts) executa `set_config('app.tenant_id', ..., true)` por transação.
 */
export interface Repository {
  createTenant(t: TenantRecord): Promise<void>;
  findTenantByApiKeyHash(hash: string): Promise<TenantRecord | null>;
  getTenant(tenantId: string): Promise<TenantRecord | null>;
  createAgent(a: Agent): Promise<void>;
  getAgent(tenantId: string, agentId: string): Promise<Agent | null>;
  saveProviderKey(tenantId: string, provider: ProviderId, encrypted: string, last4: string): Promise<void>;
  getProviderKey(tenantId: string, provider: ProviderId): Promise<string | null>;
  saveTask(t: Task): Promise<void>;
  addCost(c: CostRecord): Promise<void>;
  listCosts(tenantId: string): Promise<CostRecord[]>;
}

export class InMemoryRepository implements Repository {
  private tenants = new Map<string, TenantRecord>();
  private agents = new Map<string, Agent>();
  private keys = new Map<string, { encrypted: string; last4: string }>();
  private tasks = new Map<string, Task>();
  private costs: CostRecord[] = [];

  async createTenant(t: TenantRecord) {
    assertApiKeyHash(t.apiKeyHash);
    if ([...this.tenants.values()].some((x) => x.apiKeyHash === t.apiKeyHash)) {
      throw new Error("apiKeyHash duplicado");
    }
    this.tenants.set(t.id, t);
  }
  async findTenantByApiKeyHash(hash: string) {
    return [...this.tenants.values()].find((t) => t.apiKeyHash === hash) ?? null;
  }
  async getTenant(id: string) {
    return this.tenants.get(id) ?? null;
  }
  async createAgent(a: Agent) {
    this.agents.set(a.id, a);
  }
  async getAgent(tenantId: string, agentId: string) {
    const a = this.agents.get(agentId);
    return a && a.tenantId === tenantId ? a : null;
  }
  async saveProviderKey(tenantId: string, provider: ProviderId, encrypted: string, last4: string) {
    this.keys.set(`${tenantId}:${provider}`, { encrypted, last4 });
  }
  async getProviderKey(tenantId: string, provider: ProviderId) {
    return this.keys.get(`${tenantId}:${provider}`)?.encrypted ?? null;
  }
  async saveTask(t: Task) {
    this.tasks.set(t.id, t);
  }
  async addCost(c: CostRecord) {
    this.costs.push(c);
  }
  async listCosts(tenantId: string) {
    return this.costs.filter((c) => c.tenantId === tenantId);
  }
}

export const newId = () => randomUUID();
