import { randomBytes } from "node:crypto";
import { z } from "zod";
import { PeerLimitsSchema } from "./config.ts";
import type { PeerLimits } from "./config.ts";
import { PublicKeyHexSchema, SignatureHexSchema, fingerprint, signObject, verifyObject } from "./identity.ts";
import type { Identity } from "./identity.ts";

export const INVITE_PREFIX = "kx1_";

export const InvitePayloadSchema = z.object({
  v: z.literal(1),
  kind: z.literal("konexa-invite"),
  id: z.string().regex(/^[0-9a-f]{32}$/),
  issuer: PublicKeyHexSchema,
  issuerName: z.string().min(1).max(120),
  issuerFingerprint: z.string(),
  /** Permissões que o EMISSOR concede a quem aceitar (aplicadas pelo emissor). */
  grants: PeerLimitsSchema,
  /** Relays cegos que o emissor sugere (dica, opcional). */
  relays: z.array(PublicKeyHexSchema).default([]),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
});
export type InvitePayload = z.infer<typeof InvitePayloadSchema>;

export const SignedInviteSchema = z.object({ payload: InvitePayloadSchema, sig: SignatureHexSchema });
export type SignedInvite = z.infer<typeof SignedInviteSchema>;

export function createInvite(
  id: Identity,
  opts: { issuerName: string; grants: PeerLimits; ttlMs: number; relays?: string[]; now?: Date },
): { code: string; invite: SignedInvite } {
  const now = opts.now ?? new Date();
  const payload: InvitePayload = {
    v: 1,
    kind: "konexa-invite",
    id: randomBytes(16).toString("hex"),
    issuer: id.publicKey.toString("hex"),
    issuerName: opts.issuerName,
    issuerFingerprint: fingerprint(id.publicKey),
    grants: opts.grants,
    relays: opts.relays ?? [],
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + opts.ttlMs).toISOString(),
  };
  const invite: SignedInvite = { payload, sig: signObject(payload, id.secretKey) };
  return { code: encodeInvite(invite), invite };
}

export function encodeInvite(invite: SignedInvite): string {
  return INVITE_PREFIX + Buffer.from(JSON.stringify(invite)).toString("base64url");
}

export class InviteError extends Error {
  override name = "InviteError";
}

/** Decodifica, valida o esquema, a assinatura do emissor e a validade. */
export function decodeInvite(code: string, now = new Date()): SignedInvite {
  const trimmed = code.trim();
  if (!trimmed.startsWith(INVITE_PREFIX)) throw new InviteError("Código de convite inválido (prefixo).");
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(trimmed.slice(INVITE_PREFIX.length), "base64url").toString("utf8"));
  } catch {
    throw new InviteError("Código de convite ilegível.");
  }
  const parsed = SignedInviteSchema.safeParse(raw);
  if (!parsed.success) throw new InviteError("Convite com formato inválido.");
  const rawPayload = (raw as { payload: unknown }).payload;
  if (!verifyObject(rawPayload, parsed.data.sig, parsed.data.payload.issuer)) {
    throw new InviteError("Assinatura do convite inválida.");
  }
  if (new Date(parsed.data.payload.expiresAt).getTime() <= now.getTime()) {
    throw new InviteError("Convite expirado.");
  }
  return parsed.data;
}
