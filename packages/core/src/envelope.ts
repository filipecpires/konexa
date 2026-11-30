import { randomBytes } from "node:crypto";
import { z } from "zod";
import { PublicKeyHexSchema, SignatureHexSchema, signObject, verifyObject } from "./identity.ts";
import type { Identity } from "./identity.ts";
import { JsonRpcMessageSchema, MAX_CLOCK_SKEW_MS } from "./protocol.ts";
import type { JsonRpcMessage } from "./protocol.ts";

/**
 * Envelope assinado que transporta uma mensagem JSON-RPC sobre o stream P2P.
 * O canal Noise já autentica o par; a assinatura Ed25519 dá não repúdio e
 * permite auditoria/armazenamento das mensagens fora do canal.
 */
export const EnvelopeSchema = z.object({
  v: z.literal(1),
  from: PublicKeyHexSchema,
  to: PublicKeyHexSchema,
  nonce: z.string().regex(/^[0-9a-f]{32}$/),
  ts: z.number().int().nonnegative(),
  msg: JsonRpcMessageSchema,
  sig: SignatureHexSchema,
});
export type Envelope = z.infer<typeof EnvelopeSchema>;

export function sealEnvelope(id: Identity, to: string, msg: JsonRpcMessage, now = Date.now()): Envelope {
  const unsigned = {
    v: 1 as const,
    from: id.publicKey.toString("hex"),
    to,
    nonce: randomBytes(16).toString("hex"),
    ts: now,
    msg,
  };
  return { ...unsigned, sig: signObject(unsigned, id.secretKey) };
}

export type OpenResult =
  | { ok: true; envelope: Envelope }
  | { ok: false; reason: "malformed" | "wrong-sender" | "wrong-recipient" | "bad-signature" | "stale" | "replay" };

/** Guarda nonces recentes para rejeitar replays dentro da janela de relógio. */
export class ReplayGuard {
  private readonly seen = new Map<string, number>();
  check(key: string, ts: number, now: number): boolean {
    for (const [k, t] of this.seen) if (t < now - 2 * MAX_CLOCK_SKEW_MS) this.seen.delete(k);
    if (this.seen.has(key)) return false;
    this.seen.set(key, ts);
    return true;
  }
}

/**
 * Valida um envelope recebido: esquema, remetente = chave do canal Noise,
 * destinatário = este nó, assinatura, relógio e replay.
 */
export function openEnvelope(
  raw: unknown,
  expect: { remotePublicKey: string; localPublicKey: string; replay: ReplayGuard; now?: number },
): OpenResult {
  const parsed = EnvelopeSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "malformed" };
  const env = parsed.data;
  if (env.from !== expect.remotePublicKey) return { ok: false, reason: "wrong-sender" };
  if (env.to !== expect.localPublicKey) return { ok: false, reason: "wrong-recipient" };
  // Verifica sobre o objeto CRU (não o parseado), para que normalizações do Zod
  // nunca alterem os bytes assinados.
  const { sig, ...unsigned } = raw as Record<string, unknown>;
  if (typeof sig !== "string" || !verifyObject(unsigned, sig, env.from)) return { ok: false, reason: "bad-signature" };
  const now = expect.now ?? Date.now();
  if (Math.abs(now - env.ts) > MAX_CLOCK_SKEW_MS) return { ok: false, reason: "stale" };
  if (!expect.replay.check(`${env.from}:${env.nonce}`, env.ts, now)) return { ok: false, reason: "replay" };
  return { ok: true, envelope: env };
}
