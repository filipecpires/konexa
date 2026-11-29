import { InMemoryRepository, type Repository } from "./repository";
import { PostgresRepository } from "./repository.pg";

export interface RepositoryHandle {
  repo: Repository;
  kind: "postgres" | "memory";
  close: () => Promise<void>;
}

/** `DATABASE_URL` presente (e não vazia) -> Postgres (role konexa_app); senão -> memória. */
export function createRepositoryFromEnv(env: NodeJS.ProcessEnv = process.env): RepositoryHandle {
  const url = env.DATABASE_URL?.trim();
  if (url) {
    const repo = PostgresRepository.fromUrl(url);
    return { repo, kind: "postgres", close: () => repo.close() };
  }
  return { repo: new InMemoryRepository(), kind: "memory", close: async () => undefined };
}
