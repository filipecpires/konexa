import { AnthropicProvider, GeminiProvider, OpenAIProvider } from "@konexa/providers";
import { loadKek } from "@konexa/vault";
import { buildApp } from "./app";
import { createRepositoryFromEnv } from "./repository.factory";

// DATABASE_URL presente -> PostgresRepository (role konexa_app, RLS); senão -> memória.
const { repo, kind, close } = createRepositoryFromEnv();
const app = buildApp({
  repo,
  kek: loadKek(),
  providers: { anthropic: new AnthropicProvider(), openai: new OpenAIProvider(), gemini: new GeminiProvider() },
  publicUrl: process.env.PUBLIC_URL,
});
app.addHook("onClose", async () => close());

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: "0.0.0.0" });
console.log(`Konexa API ouvindo na porta ${port} (repositório: ${kind === "postgres" ? "Postgres" : "memória"})`);
