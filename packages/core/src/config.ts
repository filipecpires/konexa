import { z } from "zod";
import { PublicKeyHexSchema } from "./identity.ts";

export const ExecutionModeSchema = z.enum(["autonomous", "inbox"]);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

/** Limites que o nó RECEPTOR aplica a um par. */
export const PeerLimitsSchema = z.object({
  maxInteractionsPerHour: z.number().int().nonnegative().default(20),
  maxInteractionsPerDay: z.number().int().nonnegative().default(100),
  /** Profundidade máxima aceita (0 = só tarefas diretas, sem delegação em cadeia). */
  maxDepth: z.number().int().min(0).max(10).default(1),
  /** Ids de skill aceitos; `["*"]` libera todas as skills do Agent Card. */
  allowedSkills: z.array(z.string().min(1)).default(["*"]),
  /** ISO 8601; depois disso a relação deixa de valer. `null` = sem validade. */
  expiresAt: z.string().datetime().nullable().default(null),
});
export type PeerLimits = z.infer<typeof PeerLimitsSchema>;

/** Presets de CLI headless. Prompt sempre via stdin. Formatos a confirmar na doc oficial. */
export const CLI_PRESETS = {
  claude: ["claude", "-p"],
  codex: ["codex", "exec", "-"],
  gemini: ["gemini"],
} as const satisfies Record<string, readonly string[]>;
export type CliPreset = keyof typeof CLI_PRESETS;

export const PeerConfigSchema = z.object({
  name: z.string().min(1).max(120),
  mode: ExecutionModeSchema.default("inbox"),
  /** argv do executor (sem shell), ex.: `["claude","-p"]`. Tem precedência sobre `preset`. */
  command: z.array(z.string().min(1)).min(1).optional(),
  preset: z.enum(["claude", "codex", "gemini"]).optional(),
  timeoutMs: z.number().int().positive().max(3_600_000).default(300_000),
  limits: PeerLimitsSchema.default({}),
  addedAt: z.string().datetime().optional(),
});
export type PeerConfig = z.infer<typeof PeerConfigSchema>;

export const SkillSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  description: z.string().max(2000).default(""),
  tags: z.array(z.string()).default([]),
});
export type Skill = z.infer<typeof SkillSchema>;

export const KonexaConfigSchema = z.object({
  version: z.literal(1).default(1),
  node: z
    .object({
      name: z.string().min(1).max(120).default("konexa-node"),
      description: z.string().max(2000).default(""),
      skills: z.array(SkillSchema).default([{ id: "general", name: "Geral", description: "Tarefa livre", tags: [] }]),
    })
    .default({}),
  network: z
    .object({
      /** Bootstrap da DHT; vazio = bootstrap público da HyperDHT. */
      bootstrap: z.array(z.string()).default([]),
      /** Host de bind da DHT (ex.: `127.0.0.1` para redes de teste locais). Padrão: todas as interfaces. */
      host: z.string().optional(),
      /** Chaves públicas (hex) de relays cegos usados como reserva. */
      relays: z.array(PublicKeyHexSchema).default([]),
    })
    .default({}),
  /** Padrões aplicados a pares novos (ex.: ao aceitar convite). */
  defaults: PeerConfigSchema.omit({ name: true, addedAt: true }).default({}),
  /** Pares aceitos, indexados pela chave pública (hex). Quem não está aqui é recusado. */
  peers: z.record(PublicKeyHexSchema, PeerConfigSchema).default({}),
});
export type KonexaConfig = z.infer<typeof KonexaConfigSchema>;

export function resolveCommand(peer: PeerConfig): string[] | null {
  if (peer.command) return [...peer.command];
  if (peer.preset) return [...CLI_PRESETS[peer.preset]];
  return null;
}

/** Relação expirada? */
export function isExpired(limits: PeerLimits, now: Date): boolean {
  return limits.expiresAt !== null && new Date(limits.expiresAt).getTime() <= now.getTime();
}

export function skillAllowed(limits: PeerLimits, skill: string): boolean {
  return limits.allowedSkills.includes("*") || limits.allowedSkills.includes(skill);
}
