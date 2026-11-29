import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createWrappedDek, decrypt, encrypt, loadKek, maskKey } from "./index";

const kek = randomBytes(32);

describe("vault", () => {
  it("faz roundtrip encrypt/decrypt", () => {
    const dek = createWrappedDek(kek);
    const ct = encrypt("sk-ant-segredo-1234", dek, kek);
    expect(ct).not.toContain("segredo");
    expect(decrypt(ct, dek, kek)).toBe("sk-ant-segredo-1234");
  });

  it("gera ciphertext diferente a cada chamada (IV aleatório)", () => {
    const dek = createWrappedDek(kek);
    expect(encrypt("x", dek, kek)).not.toBe(encrypt("x", dek, kek));
  });

  it("tenant A não decifra com a DEK do tenant B", () => {
    const dekA = createWrappedDek(kek);
    const dekB = createWrappedDek(kek);
    const ct = encrypt("chave-do-A", dekA, kek);
    expect(() => decrypt(ct, dekB, kek)).toThrow();
  });

  it("KEK errada não abre a DEK", () => {
    const dek = createWrappedDek(kek);
    expect(() => encrypt("x", dek, randomBytes(32))).toThrow();
  });

  it("detecta adulteração do ciphertext", () => {
    const dek = createWrappedDek(kek);
    const parts = encrypt("abc", dek, kek).split(".");
    parts[3] = Buffer.from("adulterado").toString("base64");
    expect(() => decrypt(parts.join("."), dek, kek)).toThrow();
  });

  it("maskKey mostra só os últimos 4", () => {
    expect(maskKey("sk-abcdefghij1234")).toMatch(/^\*+1234$/);
    expect(maskKey("sk-abcdefghij1234")).not.toContain("abcdef");
    expect(maskKey("abc")).toBe("****");
  });

  it("loadKek valida tamanho", () => {
    expect(() => loadKek({})).toThrow();
    expect(() => loadKek({ KONEXA_KEK: Buffer.alloc(16).toString("base64") })).toThrow();
    expect(loadKek({ KONEXA_KEK: kek.toString("base64") })).toHaveLength(32);
  });
});
