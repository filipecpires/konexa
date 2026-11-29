import { describe, expect, it } from "vitest";
import { InMemoryRepository, assertApiKeyHash } from "../src/repository";
import { PostgresRepository } from "../src/repository.pg";
import { createRepositoryFromEnv } from "../src/repository.factory";

const tenant = (apiKeyHash: string) => ({
  id: "00000000-0000-4000-8000-000000000001",
  name: "T",
  createdAt: new Date().toISOString(),
  apiKeyHash,
  wrappedDek: "x",
});

describe("hash de api key", () => {
  it("aceita só sha256 hex e recusa chave crua", async () => {
    expect(() => assertApiKeyHash("a".repeat(64))).not.toThrow();
    expect(() => assertApiKeyHash("kx_chave_crua")).toThrow();
    await expect(new InMemoryRepository().createTenant(tenant("kx_" + "a".repeat(61)))).rejects.toThrow();
  });
  it("recusa hash duplicado", async () => {
    const r = new InMemoryRepository();
    await r.createTenant(tenant("b".repeat(64)));
    await expect(r.createTenant({ ...tenant("b".repeat(64)), id: "00000000-0000-4000-8000-000000000002" })).rejects.toThrow();
  });
});

describe("seleção do repositório por env", () => {
  it("sem DATABASE_URL -> memória", async () => {
    const h = createRepositoryFromEnv({});
    expect(h.kind).toBe("memory");
    expect(h.repo).toBeInstanceOf(InMemoryRepository);
    expect(createRepositoryFromEnv({ DATABASE_URL: "  " }).kind).toBe("memory");
  });
  it("com DATABASE_URL -> Postgres (sem conectar até o primeiro uso)", async () => {
    const h = createRepositoryFromEnv({ DATABASE_URL: "postgres://konexa_app@127.0.0.1:1/x" });
    expect(h.kind).toBe("postgres");
    expect(h.repo).toBeInstanceOf(PostgresRepository);
    await h.close();
  });
  it("PostgresRepository rejeita ids não-UUID sem tocar no banco", async () => {
    const h = createRepositoryFromEnv({ DATABASE_URL: "postgres://konexa_app@127.0.0.1:1/x" });
    expect(await h.repo.getAgent("nao-uuid", "x")).toBeNull();
    expect(await h.repo.getTenant("nao-uuid")).toBeNull();
    await h.close();
  });
});
