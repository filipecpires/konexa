import { describe, expect, it, vi } from "vitest";
import { AnthropicProvider, OpenAIProvider } from "./index";

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe("AnthropicProvider", () => {
  it("normaliza a resposta e envia headers corretos", async () => {
    const f = vi.fn(async () =>
      ok({ content: [{ type: "text", text: "olá" }], usage: { input_tokens: 10, output_tokens: 5 } }),
    );
    const p = new AnthropicProvider({ fetch: f as unknown as typeof fetch });
    const r = await p.complete({ apiKey: "k", model: "claude-sonnet-4-5", prompt: "oi", system: "s" });
    expect(r).toEqual({ text: "olá", inputTokens: 10, outputTokens: 5 });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe("k");
  });

  it("calcula custo pela tabela configurável", () => {
    const p = new AnthropicProvider({ prices: { m: { inputPerMTok: 2, outputPerMTok: 10 } } });
    expect(p.countCost("m", 1_000_000, 500_000)).toBeCloseTo(7);
    expect(() => p.countCost("desconhecido", 1, 1)).toThrow();
  });

  it("erro HTTP não vaza a chave", async () => {
    const f = vi.fn(async () => new Response("x", { status: 401 }));
    const p = new AnthropicProvider({ fetch: f as unknown as typeof fetch });
    await expect(p.complete({ apiKey: "SEGREDO", model: "m", prompt: "p" })).rejects.toThrow(/401/);
    await p.complete({ apiKey: "SEGREDO", model: "m", prompt: "p" }).catch((e: Error) => {
      expect(e.message).not.toContain("SEGREDO");
    });
  });
});

describe("OpenAIProvider", () => {
  it("normaliza a resposta", async () => {
    const f = vi.fn(async () =>
      ok({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 7, completion_tokens: 3 } }),
    );
    const p = new OpenAIProvider({ fetch: f as unknown as typeof fetch });
    const r = await p.complete({ apiKey: "k", model: "gpt-4o-mini", prompt: "oi" });
    expect(r).toEqual({ text: "hi", inputTokens: 7, outputTokens: 3 });
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer k");
  });

  it("calcula custo", () => {
    const p = new OpenAIProvider({ prices: { m: { inputPerMTok: 1, outputPerMTok: 2 } } });
    expect(p.countCost("m", 1_000_000, 1_000_000)).toBe(3);
  });
});
