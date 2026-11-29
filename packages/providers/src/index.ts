export interface CompleteRequest {
  apiKey: string;
  model: string;
  system?: string;
  prompt: string;
  maxTokens?: number;
}

export interface CompleteResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

export interface LLMProvider {
  readonly id: "anthropic" | "openai" | "gemini";
  complete(req: CompleteRequest): Promise<CompleteResult>;
  /**
   * Custo em USD a partir da tabela de preços configurada.
   * Retorna `null` quando o modelo não tem preço na tabela (custo DESCONHECIDO, nunca zero silencioso).
   */
  countCost(model: string, inputTokens: number, outputTokens: number): number | null;
}

/** USD por 1 milhão de tokens. */
export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  /** Degrau por tamanho do prompt: se inputTokens > aboveInputTokens, usa estas tarifas (prompt inteiro). */
  tier?: { aboveInputTokens: number; inputPerMTok: number; outputPerMTok: number };
}
export type PriceTable = Record<string, ModelPrice>;

export interface ProviderOptions {
  fetch?: typeof fetch;
  prices?: PriceTable;
  baseUrl?: string;
}

/**
 * Tabela de preços padrão (USD por 1M de tokens, tarifa standard/não-batch), consulta 2026-11-29.
 * Modelo sem entrada => custo desconhecido (`null`). Os preços mudam: em produção prefira
 * injetar a tabela via `ProviderOptions.prices`.
 */
export const DEFAULT_PRICES: Record<"anthropic" | "openai" | "gemini", PriceTable> = {
  // fonte: https://platform.claude.com/docs/en/about-claude/pricing (consulta 2026-11-29)
  anthropic: {
    "claude-opus-5-5": { inputPerMTok: 4, outputPerMTok: 20 },
    "claude-sonnet-5-5": { inputPerMTok: 2, outputPerMTok: 10 },
    "claude-haiku-5-5": {
      inputPerMTok: 0.1,
      outputPerMTok: 0.5,
      tier: { aboveInputTokens: 100_000, inputPerMTok: 0.5, outputPerMTok: 2.5 },
    },
  },
  // fonte: https://openai.com/api/pricing/ (consulta 2026-11-29), standard, contexto < 270K.
  // O ID "gpt-5.4-mini" foi inferido do nome do modelo (não confirmado como ID de API).
  openai: {
    "gpt-5.5": { inputPerMTok: 5, outputPerMTok: 30 },
    "gpt-5.4": { inputPerMTok: 2.5, outputPerMTok: 15 },
    "gpt-5.4-mini": { inputPerMTok: 0.75, outputPerMTok: 4.5 },
  },
  // fonte: https://ai.google.dev/gemini-api/docs/pricing (consulta 2026-11-29).
  // Outros modelos Gemini omitidos: preços em transição em dez/2026.
  gemini: {
    "gemini-3.6-flash": { inputPerMTok: 0.75, outputPerMTok: 3.75 },
  },
};

function cost(prices: PriceTable, model: string, i: number, o: number): number | null {
  const p = prices[model];
  if (!p) return null;
  const r = p.tier && i > p.tier.aboveInputTokens ? p.tier : p;
  return (i * r.inputPerMTok + o * r.outputPerMTok) / 1_000_000;
}

async function post(f: typeof fetch, url: string, headers: Record<string, string>, body: unknown) {
  const res = await f(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    // Nunca incluir headers/chave na mensagem de erro.
    throw new Error(`Provedor respondeu HTTP ${res.status}`);
  }
  return (await res.json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON de provedor externo, campos lidos defensivamente
}

export class AnthropicProvider implements LLMProvider {
  readonly id = "anthropic" as const;
  private f: typeof fetch;
  private prices: PriceTable;
  private baseUrl: string;
  constructor(opts: ProviderOptions = {}) {
    this.f = opts.fetch ?? fetch;
    this.prices = opts.prices ?? DEFAULT_PRICES.anthropic;
    this.baseUrl = opts.baseUrl ?? "https://api.anthropic.com";
  }
  async complete(req: CompleteRequest): Promise<CompleteResult> {
    const json = await post(
      this.f,
      `${this.baseUrl}/v1/messages`,
      { "x-api-key": req.apiKey, "anthropic-version": "2023-06-01" },
      {
        model: req.model,
        max_tokens: req.maxTokens ?? 1024,
        ...(req.system ? { system: req.system } : {}),
        messages: [{ role: "user", content: req.prompt }],
      },
    );
    const text = ((json.content ?? []) as Array<{ type: string; text?: string }>)
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("");
    return {
      text,
      inputTokens: json.usage?.input_tokens ?? 0,
      outputTokens: json.usage?.output_tokens ?? 0,
    };
  }
  countCost(model: string, i: number, o: number): number | null {
    return cost(this.prices, model, i, o);
  }
}

export class OpenAIProvider implements LLMProvider {
  readonly id = "openai" as const;
  private f: typeof fetch;
  private prices: PriceTable;
  private baseUrl: string;
  constructor(opts: ProviderOptions = {}) {
    this.f = opts.fetch ?? fetch;
    this.prices = opts.prices ?? DEFAULT_PRICES.openai;
    this.baseUrl = opts.baseUrl ?? "https://api.openai.com";
  }
  async complete(req: CompleteRequest): Promise<CompleteResult> {
    const messages = [
      ...(req.system ? [{ role: "system", content: req.system }] : []),
      { role: "user", content: req.prompt },
    ];
    const json = await post(
      this.f,
      `${this.baseUrl}/v1/chat/completions`,
      { authorization: `Bearer ${req.apiKey}` },
      { model: req.model, max_tokens: req.maxTokens ?? 1024, messages },
    );
    return {
      text: json.choices?.[0]?.message?.content ?? "",
      inputTokens: json.usage?.prompt_tokens ?? 0,
      outputTokens: json.usage?.completion_tokens ?? 0,
    };
  }
  countCost(model: string, i: number, o: number): number | null {
    return cost(this.prices, model, i, o);
  }
}

/**
 * Google Generative Language API (REST). Endpoint: POST {base}/v1beta/models/{model}:generateContent.
 * Chave SOMENTE no header `x-goog-api-key` (nunca na query string/URL).
 * Formato conforme conhecimento prévio; não reconfirmado em ai.google.dev nesta sessão.
 */
export class GeminiProvider implements LLMProvider {
  readonly id = "gemini" as const;
  private f: typeof fetch;
  private prices: PriceTable;
  private baseUrl: string;
  constructor(opts: ProviderOptions = {}) {
    this.f = opts.fetch ?? fetch;
    this.prices = opts.prices ?? DEFAULT_PRICES.gemini;
    this.baseUrl = opts.baseUrl ?? "https://generativelanguage.googleapis.com";
  }
  async complete(req: CompleteRequest): Promise<CompleteResult> {
    const json = await post(
      this.f,
      `${this.baseUrl}/v1beta/models/${encodeURIComponent(req.model)}:generateContent`,
      { "x-goog-api-key": req.apiKey },
      {
        ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
        contents: [{ role: "user", parts: [{ text: req.prompt }] }],
        generationConfig: { maxOutputTokens: req.maxTokens ?? 1024 },
      },
    );
    const parts = (json.candidates?.[0]?.content?.parts ?? []) as Array<{ text?: string; thought?: boolean }>;
    const text = parts
      .filter((p) => !p.thought)
      .map((p) => p.text ?? "")
      .join("");
    // thoughtsTokenCount é cobrado como saída: soma ao candidatesTokenCount.
    return {
      text,
      inputTokens: json.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: (json.usageMetadata?.candidatesTokenCount ?? 0) + (json.usageMetadata?.thoughtsTokenCount ?? 0),
    };
  }
  countCost(model: string, i: number, o: number): number | null {
    return cost(this.prices, model, i, o);
  }
}
