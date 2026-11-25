/** USD per 1M tokens. */
export interface Price {
  input: number;
  cachedInput: number;
  output: number;
}

/**
 * Known prices, Standard tier, from https://developers.openai.com/api/docs/pricing.md as read on
 * 2026-11-13. Any other model needs DESK_PRICE_PER_M (0,0,0 for a free tier): a cost is never
 * guessed, because the daily budget depends on it.
 */
export const PRICES: Record<string, Price> = {
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01, output: 0.5 },
  'gpt-5.6-luna': { input: 0.2, cachedInput: 0.02, output: 1.2 },
  'gpt-5.4-mini': { input: 0.75, cachedInput: 0.075, output: 4.5 },
  'gpt-5.4-nano': { input: 0.2, cachedInput: 0.02, output: 1.25 },
  'gpt-5-mini': { input: 0.25, cachedInput: 0.025, output: 2.0 },
  'gpt-5-nano': { input: 0.05, cachedInput: 0.005, output: 0.4 },
};

/** "input,cached_input,output" in USD per 1M tokens, e.g. "0.15,0.075,0.6". */
export function parsePrice(text: string): Price | null {
  const parts = text.split(',').map((p) => p.trim());
  if (parts.length !== 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
  const [input, cachedInput, output] = parts.map(Number);
  return { input, cachedInput, output };
}

export interface Usage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
}

export const NO_USAGE: Usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    input_tokens: a.input_tokens + b.input_tokens,
    cached_input_tokens: a.cached_input_tokens + b.cached_input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
  };
}

/** Output tokens include reasoning tokens, which are billed as output. */
export function costUsd(price: Price, usage: Usage): number {
  const uncached = usage.input_tokens - usage.cached_input_tokens;
  return (
    (uncached * price.input +
      usage.cached_input_tokens * price.cachedInput +
      usage.output_tokens * price.output) /
    1_000_000
  );
}

/** Stops spending once the limit is reached. One call can overshoot it by a fraction of a cent. */
export class SpendLimit {
  private spentUsd = 0;
  constructor(readonly maxUsd: number) {}

  get spent(): number {
    return this.spentUsd;
  }
  get exhausted(): boolean {
    return this.spentUsd >= this.maxUsd;
  }
  add(usd: number): void {
    this.spentUsd += usd;
  }
}
