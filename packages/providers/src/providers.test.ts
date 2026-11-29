import { describe, expect, it, vi } from "vitest";
import { AnthropicProvider, GeminiProvider, OpenAIProvider } from "./index";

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
    expect(p.countCost("desconhecido", 1, 1)).toBeNull();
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

describe("GeminiProvider", () => {
  it("normaliza a resposta e envia a chave só no header", async () => {
    const f = vi.fn(async () =>
      ok({
        candidates: [{ content: { parts: [{ text: "ol" }, { text: "á" }] } }],
        usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4 },
      }),
    );
    const p = new GeminiProvider({ fetch: f as unknown as typeof fetch });
    const r = await p.complete({ apiKey: "SEGREDO", model: "gemini-x", prompt: "oi", system: "s" });
    expect(r).toEqual({ text: "olá", inputTokens: 11, outputTokens: 4 });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent");
    expect(url).not.toContain("SEGREDO");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("SEGREDO");
    expect(JSON.parse(init.body as string).systemInstruction.parts[0].text).toBe("s");
  });

  it.each([429, 500, 503])("erro HTTP %i não vaza a chave", async (status) => {
    const f = vi.fn(async () => new Response("key=SEGREDO", { status }));
    const p = new GeminiProvider({ fetch: f as unknown as typeof fetch });
    const err = await p.complete({ apiKey: "SEGREDO", model: "m", prompt: "p" }).catch((e: Error) => e);
    expect((err as Error).message).toContain(String(status));
    expect((err as Error).message).not.toContain("SEGREDO");
  });

  it("custo conhecido e desconhecido", () => {
    const p = new GeminiProvider({ prices: { m: { inputPerMTok: 1, outputPerMTok: 4 } } });
    expect(p.countCost("m", 1_000_000, 1_000_000)).toBe(5);
    expect(p.countCost("sem-preco", 1, 1)).toBeNull();
  });
});

describe("tabela de preços padrão", () => {
  it("modelos sem preço têm custo desconhecido", () => {
    expect(new AnthropicProvider().countCost("claude-desconhecido", 1, 1)).toBeNull();
    expect(new OpenAIProvider().countCost("gpt-x", 1, 1)).toBeNull();
    expect(new GeminiProvider().countCost("gemini-x", 1, 1)).toBeNull();
  });

  it("custos dos modelos conhecidos", () => {
    const a = new AnthropicProvider();
    expect(a.countCost("claude-opus-5-5", 1_000_000, 1_000_000)).toBeCloseTo(24);
    expect(a.countCost("claude-sonnet-5-5", 1_000_000, 1_000_000)).toBeCloseTo(12);
    const o = new OpenAIProvider();
    expect(o.countCost("gpt-5.5", 1_000_000, 1_000_000)).toBeCloseTo(35);
    expect(o.countCost("gpt-5.4", 1_000_000, 1_000_000)).toBeCloseTo(17.5);
    expect(o.countCost("gpt-5.4-mini", 1_000_000, 1_000_000)).toBeCloseTo(5.25);
    expect(new GeminiProvider().countCost("gemini-3.6-flash", 1_000_000, 1_000_000)).toBeCloseTo(4.5);
  });

  it("Haiku: degrau por tamanho do prompt", () => {
    const a = new AnthropicProvider();
    expect(a.countCost("claude-haiku-5-5", 100_000, 1_000_000)).toBeCloseTo(0.01 + 0.5);
    expect(a.countCost("claude-haiku-5-5", 100_001, 1_000_000)).toBeCloseTo(100_001 * 0.5e-6 + 2.5);
  });
});
