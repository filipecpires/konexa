import { AnthropicProvider, OpenAIProvider } from "@konexa/providers";
import { loadKek } from "@konexa/vault";
import { buildApp } from "./app";
import { InMemoryRepository } from "./repository";

// TODO(fase 0): trocar por PostgresRepository (migration em db/migrations).
const app = buildApp({
  repo: new InMemoryRepository(),
  kek: loadKek(),
  providers: { anthropic: new AnthropicProvider(), openai: new OpenAIProvider() },
  publicUrl: process.env.PUBLIC_URL,
});

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: "0.0.0.0" });
console.log(`Konexa API ouvindo na porta ${port}`);
