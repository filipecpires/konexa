import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FrameDecoder, encodeFrame } from "../src/framing.ts";
import { runCommand } from "../src/executor.ts";

const echo = fileURLToPath(new URL("./fixtures/echo-agent.mjs", import.meta.url));

describe("framing por tamanho", () => {
  it("remonta frames fragmentados e múltiplos no mesmo chunk", () => {
    const a = encodeFrame({ a: 1 });
    const b = encodeFrame({ b: "ç" });
    const all = Buffer.concat([a, b]);
    const dec = new FrameDecoder();
    expect(dec.push(all.subarray(0, 3))).toEqual([]);
    expect(dec.push(all.subarray(3, a.length + 2))).toEqual([{ a: 1 }]);
    expect(dec.push(all.subarray(a.length + 2))).toEqual([{ b: "ç" }]);
  });

  it("rejeita frame acima do limite", () => {
    const dec = new FrameDecoder(10);
    expect(() => dec.push(encodeFrame({ texto: "x".repeat(50) }))).toThrow();
  });
});

describe("executor", () => {
  it("entrega o prompt via stdin, sem shell (metacaracteres não são interpretados)", async () => {
    const prompt = "<<<KONEXA_DADO_REMOTO_ab>>>\n$(rm -rf /) ; `whoami` && echo hacked\n<<<FIM_KONEXA_DADO_REMOTO_ab>>>";
    const r = await runCommand([process.execPath, echo], prompt, { timeoutMs: 10_000 });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("$(rm -rf /) ; `whoami` && echo hacked");
  });

  it("mata o processo no timeout", async () => {
    const r = await runCommand([process.execPath, echo, "--sleep"], "x", { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
  });

  it("reporta código de saída e comando inexistente", async () => {
    expect((await runCommand([process.execPath, echo, "--fail"], "x", { timeoutMs: 10_000 })).exitCode).toBe(3);
    expect((await runCommand(["/nao/existe/konexa-cli"], "x", { timeoutMs: 10_000 })).error).not.toBeNull();
  });
});
