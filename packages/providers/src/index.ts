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
  readonly id: "anthropic" | "openai";
  complete(req: CompleteRequest): Promise<CompleteResult>;
  /** Custo em USD a partir da tabela de preços configurada. */
  countCost(model: string, inputTokens: number, outputTokens: number): number;
}

/** USD por 1 milhão de tokens. */
export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
}
export type PriceTable = Record<string, ModelPrice>;

export interface ProviderOptions {
  fetch?: typeof fetch;
  prices?: PriceTable;
  baseUrl?: string;
}

/** Valores ILUSTRATIVOS: configure a tabela real por ambiente (os preços mudam). */
export const DEFAULT_PRICES: Record<"anthropic" | "openai", PriceTable> = {
  anthropic: { "claude-sonnet-4-5": { inputPerMTok: 3, outputPerMTok: 15 } },
  openai: { "gpt-4o-mini": { inputPerMTok: 0.15, outputPerMTok: 0.6 } },
};

function cost(prices: PriceTable, model: string, i: number, o: number): number {
  const p = prices[model];
  if (!p) throw new Error(`Sem preço configurado para o modelo: ${model}`);
  return (i * p.inputPerMTok + o * p.outputPerMTok) / 1_000_000;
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
  return (await res.json()) as Record<string, any>;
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
  countCost(model: string, i: number, o: number): number {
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
  countCost(model: string, i: number, o: number): number {
    return cost(this.prices, model, i, o);
  }
}
