import crypto from "hypercore-crypto";
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "./canonical.ts";

/** Chave pública Ed25519 em hex (32 bytes). */
export const PublicKeyHexSchema = z.string().regex(/^[0-9a-f]{64}$/, "chave pública inválida");
export const SignatureHexSchema = z.string().regex(/^[0-9a-f]{128}$/, "assinatura inválida");

export interface Identity {
  publicKey: Buffer;
  secretKey: Buffer;
}

export const IdentityFileSchema = z.object({
  version: z.literal(1),
  publicKey: PublicKeyHexSchema,
  secretKey: z.string().regex(/^[0-9a-f]{128}$/),
  createdAt: z.string(),
});
export type IdentityFile = z.infer<typeof IdentityFileSchema>;

export function generateIdentity(): Identity {
  const kp = crypto.keyPair();
  return { publicKey: kp.publicKey, secretKey: kp.secretKey };
}

export function identityToFile(id: Identity, now = new Date()): IdentityFile {
  return {
    version: 1,
    publicKey: id.publicKey.toString("hex"),
    secretKey: id.secretKey.toString("hex"),
    createdAt: now.toISOString(),
  };
}

export function identityFromFile(raw: unknown): Identity {
  const f = IdentityFileSchema.parse(raw);
  return { publicKey: Buffer.from(f.publicKey, "hex"), secretKey: Buffer.from(f.secretKey, "hex") };
}

/** Fingerprint legível: 5 grupos de 4 hex do sha256 da chave pública (ex.: `3f2a-91bc-...`). */
export function fingerprint(publicKey: Buffer | string): string {
  const buf = typeof publicKey === "string" ? Buffer.from(publicKey, "hex") : publicKey;
  const hex = createHash("sha256").update(buf).digest("hex").slice(0, 20);
  return hex.match(/.{4}/g)!.join("-");
}

export function signObject(value: unknown, secretKey: Buffer): string {
  return crypto.sign(Buffer.from(canonicalJson(value)), secretKey).toString("hex");
}

export function verifyObject(value: unknown, signatureHex: string, publicKeyHex: string): boolean {
  if (!SignatureHexSchema.safeParse(signatureHex).success) return false;
  if (!PublicKeyHexSchema.safeParse(publicKeyHex).success) return false;
  try {
    return crypto.verify(
      Buffer.from(canonicalJson(value)),
      Buffer.from(signatureHex, "hex"),
      Buffer.from(publicKeyHex, "hex"),
    );
  } catch {
    return false;
  }
}
