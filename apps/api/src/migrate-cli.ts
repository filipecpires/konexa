import pg from "pg";
import { runMigrations } from "./migrate";

// Usa uma URL administrativa (dona das tabelas); não use a URL da role konexa_app.
const url = process.env.MIGRATION_DATABASE_URL;
if (!url) {
  console.error("Defina MIGRATION_DATABASE_URL (role administrativa) para rodar as migrations.");
  process.exit(1);
}
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const applied = await runMigrations(client);
  console.log(applied.length ? `Migrations aplicadas: ${applied.join(", ")}` : "Nenhuma migration pendente.");
} finally {
  await client.end();
}
