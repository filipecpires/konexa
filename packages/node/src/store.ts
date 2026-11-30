import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  KnowledgeItemSchema,
  KonexaConfigSchema,
  PeerLimitsSchema,
  PublicKeyHexSchema,
  SignedAgentCardSchema,
  TaskStateSchema,
  generateIdentity,
  identityFromFile,
  identityToFile,
} from "@konexa/core";
import type { Identity, KonexaConfig } from "@konexa/core";

export function defaultHome(): string {
  return process.env.KONEXA_HOME ?? join(homedir(), ".konexa");
}

export function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dir, 0o700);
}

/** Escrita atômica (tmp + rename) com permissão 0600. */
export function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

export const paths = (home: string) => ({
  identity: join(home, "identity.json"),
  config: join(home, "config.json"),
  state: join(home, "state.json"),
  socketToken: join(home, "ipc.token"),
});

export function loadOrCreateIdentity(home: string): { identity: Identity; created: boolean } {
  ensureDir(home);
  const p = paths(home).identity;
  if (existsSync(p)) return { identity: identityFromFile(readJson(p)), created: false };
  const identity = generateIdentity();
  writeJsonAtomic(p, identityToFile(identity));
  return { identity, created: true };
}

/** Config editável pelo usuário. Recarrega do disco quando o arquivo muda. */
export class ConfigStore {
  private readonly path: string;
  private cached: KonexaConfig | null = null;
  private mtimeMs = -1;

  constructor(home: string) {
    this.path = paths(home).config;
  }

  get(): KonexaConfig {
    if (!existsSync(this.path)) {
      const fresh = KonexaConfigSchema.parse({});
      this.save(fresh);
      return fresh;
    }
    const m = statSync(this.path).mtimeMs;
    if (this.cached && m === this.mtimeMs) return this.cached;
    this.cached = KonexaConfigSchema.parse(readJson(this.path));
    this.mtimeMs = m;
    return this.cached;
  }

  save(cfg: KonexaConfig): void {
    writeJsonAtomic(this.path, KonexaConfigSchema.parse(cfg));
    this.cached = null;
  }

  update(fn: (cfg: KonexaConfig) => void): KonexaConfig {
    const cfg = structuredClone(this.get());
    fn(cfg);
    this.save(cfg);
    return this.get();
  }
}

export const TaskRecordSchema = z.object({
  id: z.string(),
  contextId: z.string(),
  direction: z.enum(["inbound", "outbound"]),
  peer: PublicKeyHexSchema,
  peerName: z.string(),
  skill: z.string(),
  input: z.string(),
  depth: z.number().int(),
  parentTaskId: z.string().nullable(),
  mode: z.enum(["autonomous", "inbox"]).nullable(),
  state: TaskStateSchema,
  output: z.string().nullable(),
  statusMessage: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const KnowledgeRecordSchema = z.object({
  item: KnowledgeItemSchema,
  /** `local` = publicado por este nó; senão a chave pública do par de origem. */
  origin: z.union([z.literal("local"), PublicKeyHexSchema]),
  originName: z.string(),
  receivedAt: z.string(),
  /** Pares para quem este nó enviou o item (só para itens locais). */
  sharedWith: z.array(PublicKeyHexSchema).default([]),
});
export type KnowledgeRecord = z.infer<typeof KnowledgeRecordSchema>;

export const PendingInviteSchema = z.object({
  id: z.string(),
  grants: PeerLimitsSchema,
  createdAt: z.string(),
  expiresAt: z.string(),
  redeemedBy: PublicKeyHexSchema.nullable(),
});
export type PendingInvite = z.infer<typeof PendingInviteSchema>;

export const StateSchema = z.object({
  version: z.literal(1).default(1),
  tasks: z.record(TaskRecordSchema).default({}),
  knowledge: z.array(KnowledgeRecordSchema).default([]),
  invites: z.record(PendingInviteSchema).default({}),
  peerCards: z.record(PublicKeyHexSchema, SignedAgentCardSchema).default({}),
});
export type State = z.infer<typeof StateSchema>;

/** Estado local (tarefas, inbox, conhecimento, convites). Persistência em JSON. */
export class StateStore {
  private readonly path: string;
  readonly data: State;

  constructor(home: string) {
    this.path = paths(home).state;
    this.data = existsSync(this.path) ? StateSchema.parse(readJson(this.path)) : StateSchema.parse({});
  }

  flush(): void {
    writeJsonAtomic(this.path, this.data);
  }
}
