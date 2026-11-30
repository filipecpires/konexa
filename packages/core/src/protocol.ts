import { z } from "zod";
import { PublicKeyHexSchema, SignatureHexSchema, fingerprint, signObject, verifyObject } from "./identity.ts";
import type { Identity } from "./identity.ts";
import { SkillSchema } from "./config.ts";
import type { Skill } from "./config.ts";

export const PROTOCOL_VERSION = "konexa/1";
export const A2A_PROTOCOL_VERSION = "0.3.0";
/** Teto rígido de profundidade, independente da configuração por par. */
export const HARD_MAX_DEPTH = 10;
/** Tolerância de relógio para `ts` dos envelopes (anti-replay). */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;
export const MAX_TEXT_BYTES = 512 * 1024;

// ---------------- JSON-RPC 2.0 ----------------

export const JsonRpcIdSchema = z.union([z.string().max(128), z.number().int()]);

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema,
  method: z.string().min(1).max(64),
  params: z.unknown().optional(),
});
export const JsonRpcNotificationSchema = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.string().min(1).max(64),
  params: z.unknown().optional(),
});
export const JsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});
// A variante de erro vem primeiro: `result: z.unknown()` aceitaria `undefined`.
export const JsonRpcResponseSchema = z.union([
  z.object({ jsonrpc: z.literal("2.0"), id: JsonRpcIdSchema.nullable(), error: JsonRpcErrorSchema }),
  z.object({ jsonrpc: z.literal("2.0"), id: JsonRpcIdSchema.nullable(), result: z.unknown() }),
]);
export const JsonRpcMessageSchema = z.union([JsonRpcRequestSchema, JsonRpcResponseSchema, JsonRpcNotificationSchema]);
export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;
export type JsonRpcNotification = z.infer<typeof JsonRpcNotificationSchema>;
export type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;
export type JsonRpcMessage = z.infer<typeof JsonRpcMessageSchema>;
export type JsonRpcErrorObject = z.infer<typeof JsonRpcErrorSchema>;

/** Códigos de erro: JSON-RPC padrão, A2A (-32001..-32006) e Konexa (-32010..). */
export const ErrorCodes = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  TaskNotFound: -32001,
  TaskNotCancelable: -32002,
  UnsupportedOperation: -32004,
  RateLimited: -32010,
  DepthExceeded: -32011,
  SkillNotAllowed: -32012,
  RelationExpired: -32013,
  Unauthorized: -32014,
  InvalidSignature: -32015,
  InviteInvalid: -32016,
} as const;

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
  toJSON(): JsonRpcErrorObject {
    return this.data === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, data: this.data };
  }
}

// ---------------- A2A ----------------

export const TaskStateSchema = z.enum(["submitted", "working", "input-required", "completed", "failed", "canceled"]);
export type TaskState = z.infer<typeof TaskStateSchema>;
export const TERMINAL_STATES: readonly TaskState[] = ["completed", "failed", "canceled"];

export const TextPartSchema = z.object({ kind: z.literal("text"), text: z.string().max(MAX_TEXT_BYTES) });
export type TextPart = z.infer<typeof TextPartSchema>;

export const KonexaMessageMetaSchema = z.object({
  skill: z.string().min(1).max(64),
  /** Profundidade de delegação (0 = pedido direto). Coberta pela assinatura do envelope. */
  depth: z.number().int().min(0).max(HARD_MAX_DEPTH),
});

export const A2AMessageSchema = z.object({
  kind: z.literal("message"),
  role: z.enum(["user", "agent"]),
  messageId: z.string().min(1).max(128),
  taskId: z.string().max(128).optional(),
  contextId: z.string().max(128).optional(),
  parts: z.array(TextPartSchema).min(1).max(32),
  metadata: z.object({ konexa: KonexaMessageMetaSchema }).passthrough(),
});
export type A2AMessage = z.infer<typeof A2AMessageSchema>;

export const A2ATaskSchema = z.object({
  kind: z.literal("task"),
  id: z.string().min(1).max(128),
  contextId: z.string().min(1).max(128),
  status: z.object({
    state: TaskStateSchema,
    timestamp: z.string(),
    message: z.string().max(4096).optional(),
  }),
  artifacts: z
    .array(z.object({ artifactId: z.string(), name: z.string().optional(), parts: z.array(TextPartSchema) }))
    .default([]),
  metadata: z.record(z.unknown()).optional(),
});
export type A2ATask = z.infer<typeof A2ATaskSchema>;

export const AgentCardSchema = z.object({
  protocolVersion: z.string(),
  name: z.string().min(1).max(120),
  description: z.string().max(2000),
  url: z.string().startsWith("konexa://"),
  preferredTransport: z.literal("KONEXA-P2P"),
  version: z.string(),
  capabilities: z.object({ streaming: z.boolean(), pushNotifications: z.boolean() }),
  defaultInputModes: z.array(z.string()),
  defaultOutputModes: z.array(z.string()),
  skills: z.array(SkillSchema).max(64),
  konexa: z.object({ publicKey: PublicKeyHexSchema, fingerprint: z.string() }),
});
export type AgentCard = z.infer<typeof AgentCardSchema>;

export const SignedAgentCardSchema = z.object({ card: AgentCardSchema, signature: SignatureHexSchema });
export type SignedAgentCard = z.infer<typeof SignedAgentCardSchema>;

export function buildAgentCard(
  id: Identity,
  info: { name: string; description: string; skills: Skill[] },
): SignedAgentCard {
  const pk = id.publicKey.toString("hex");
  const card: AgentCard = {
    protocolVersion: A2A_PROTOCOL_VERSION,
    name: info.name,
    description: info.description,
    url: `konexa://${pk}`,
    preferredTransport: "KONEXA-P2P",
    version: "0.1.0",
    capabilities: { streaming: false, pushNotifications: true },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: info.skills,
    konexa: { publicKey: pk, fingerprint: fingerprint(id.publicKey) },
  };
  return { card, signature: signObject(card, id.secretKey) };
}

/** Valida o Agent Card e confere que foi assinado pela chave esperada. */
export function verifyAgentCard(raw: unknown, expectedPublicKeyHex: string): SignedAgentCard | null {
  const parsed = SignedAgentCardSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { card, signature } = parsed.data;
  if (card.konexa.publicKey !== expectedPublicKeyHex) return null;
  if (card.url !== `konexa://${expectedPublicKeyHex}`) return null;
  // Assinatura conferida sobre o card cru (antes de defaults do Zod).
  const rawCard = (raw as { card: unknown }).card;
  return verifyObject(rawCard, signature, expectedPublicKeyHex) ? parsed.data : null;
}

// ---------------- Conhecimento compartilhado ----------------

export const KnowledgeItemSchema = z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(300),
  content: z.string().max(MAX_TEXT_BYTES),
  tags: z.array(z.string().max(64)).max(32).default([]),
  createdAt: z.string(),
});
export type KnowledgeItem = z.infer<typeof KnowledgeItemSchema>;

// ---------------- Parâmetros por método P2P ----------------

export const HelloParamsSchema = z.object({ protocol: z.literal(PROTOCOL_VERSION), card: SignedAgentCardSchema });
export const RedeemParamsSchema = z.object({ inviteId: z.string().min(1).max(128), card: SignedAgentCardSchema });
export const MessageSendParamsSchema = z.object({ message: A2AMessageSchema });
export const TaskIdParamsSchema = z.object({ id: z.string().min(1).max(128) });
export const TaskUpdateParamsSchema = z.object({ task: A2ATaskSchema });
export const KnowledgeShareParamsSchema = z.object({ item: KnowledgeItemSchema });

export const P2PMethods = {
  hello: "konexa/hello",
  redeemInvite: "konexa/invite.redeem",
  messageSend: "message/send",
  tasksGet: "tasks/get",
  tasksCancel: "tasks/cancel",
  taskUpdate: "konexa/task.update",
  knowledgeShare: "konexa/knowledge.share",
} as const;
