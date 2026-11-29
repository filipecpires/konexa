import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGO = "aes-256-gcm";
const VERSION = "v1";

/** Lê a KEK (32 bytes em base64) da env KONEXA_KEK. */
export function loadKek(env: Record<string, string | undefined> = process.env): Buffer {
  const raw = env.KONEXA_KEK;
  if (!raw) throw new Error("KONEXA_KEK não definida");
  const kek = Buffer.from(raw, "base64");
  if (kek.length !== 32) throw new Error("KONEXA_KEK deve ter 32 bytes em base64");
  return kek;
}

function seal(plaintext: Buffer, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, key, iv);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64"), tag.toString("base64"), ct.toString("base64")].join(".");
}

function open(payload: string, key: Buffer): Buffer {
  const [v, iv, tag, ct] = payload.split(".");
  if (v !== VERSION || !iv || !tag || !ct) throw new Error("payload cifrado inválido");
  const decipher = createDecipheriv(ALGO, key, Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]);
}

/** Gera uma DEK nova e devolve-a já cifrada (wrapped) pela KEK; é isso que vai para o banco. */
export function createWrappedDek(kek: Buffer): string {
  return seal(randomBytes(32), kek);
}

/** Cifra um segredo (ex.: chave de API do provedor) com a DEK do tenant. */
export function encrypt(plaintext: string, wrappedDek: string, kek: Buffer): string {
  const dek = open(wrappedDek, kek);
  try {
    return seal(Buffer.from(plaintext, "utf8"), dek);
  } finally {
    dek.fill(0);
  }
}

/** Decifra um segredo com a DEK do tenant. Lança erro se a DEK não corresponder. */
export function decrypt(payload: string, wrappedDek: string, kek: Buffer): string {
  const dek = open(wrappedDek, kek);
  try {
    return open(payload, dek).toString("utf8");
  } finally {
    dek.fill(0);
  }
}

/** Mostra apenas os últimos 4 caracteres. */
export function maskKey(key: string): string {
  if (key.length <= 4) return "****";
  return "*".repeat(Math.min(key.length - 4, 12)) + key.slice(-4);
}
