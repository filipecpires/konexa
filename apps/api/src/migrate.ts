import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";

export const MIGRATIONS_DIR = fileURLToPath(new URL("../../../db/migrations", import.meta.url));

/**
 * Aplica, em ordem, os arquivos `NNNN_*.sql` ainda não registrados em `schema_migrations`.
 * Deve rodar com uma role administrativa (dona das tabelas), NUNCA com `konexa_app`.
 * Cada arquivo roda numa transação própria.
 */
export async function runMigrations(client: pg.ClientBase, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  await client.query(
    "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
  );
  const done = new Set((await client.query<{ name: string }>("select name from schema_migrations")).rows.map((r) => r.name));
  const files = (await readdir(dir)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  const applied: string[] = [];
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = await readFile(join(dir, f), "utf8");
    await client.query("begin");
    try {
      await client.query(sql);
      await client.query("insert into schema_migrations (name) values ($1)", [f]);
      await client.query("commit");
      applied.push(f);
    } catch (err) {
      await client.query("rollback");
      throw new Error(`Falha na migration ${f}: ${(err as Error).message}`);
    }
  }
  return applied;
}
