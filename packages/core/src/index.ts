import { z } from "zod";

export const MAX_DELEGATION_DEPTH = 3;

export const ProviderIdSchema = z.enum(["anthropic", "openai", "gemini"]);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const TenantSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(120),
  createdAt: z.string().datetime(),
});
export type Tenant = z.infer<typeof TenantSchema>;

export const AgentSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  name: z.string().min(1).max(120),
  description: z.string().max(1000).default(""),
  provider: ProviderIdSchema,
  model: z.string().min(1),
  systemPrompt: z.string().max(20000).default(""),
  createdAt: z.string().datetime(),
});
export type Agent = z.infer<typeof AgentSchema>;

/** Agent Card A2A (subconjunto mínimo). */
export const AgentCardSchema = z.object({
  protocolVersion: z.string(),
  name: z.string(),
  description: z.string(),
  url: z.string().url(),
  version: z.string(),
  capabilities: z.object({
    streaming: z.boolean(),
    pushNotifications: z.boolean(),
  }),
  defaultInputModes: z.array(z.string()),
  defaultOutputModes: z.array(z.string()),
  skills: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string(),
      tags: z.array(z.string()),
    }),
  ),
});
export type AgentCard = z.infer<typeof AgentCardSchema>;

export const TaskStateSchema = z.enum([
  "submitted",
  "working",
  "input-required",
  "completed",
  "failed",
  "canceled",
]);
export type TaskState = z.infer<typeof TaskStateSchema>;

export const TaskSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  agentId: z.string().uuid(),
  state: TaskStateSchema,
  input: z.string(),
  output: z.string().nullable(),
  /** Profundidade de delegação (guardrail: máx. 3). */
  depth: z.number().int().min(0).max(MAX_DELEGATION_DEPTH),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Task = z.infer<typeof TaskSchema>;

export const CostRecordSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  taskId: z.string().uuid(),
  agentId: z.string().uuid(),
  provider: ProviderIdSchema,
  model: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  /** Custo em USD; `null` = desconhecido (modelo sem preço configurado). Nunca converter para 0. */
  costUsd: z.number().nonnegative().nullable(),
  createdAt: z.string().datetime(),
});
export type CostRecord = z.infer<typeof CostRecordSchema>;

