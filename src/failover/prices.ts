import { array, number, record } from "../internal/json";
import type { JsonObject } from "../types";

/** USD per million tokens. */
export interface TokenPrice {
  input: number;
  output: number;
  /** Default: the input price. */
  cacheRead?: number;
  /** Default: 1.25 times the input price. */
  cacheWrite?: number;
}

export interface ModelPrice extends TokenPrice {
  /** Prices of the whole request once its prompt is longer than `tokens`. */
  over?: TokenPrice & { tokens: number };
}

export interface TokenCount {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Anthropic price list, read on 25 December 2026. A model missing here needs `api.prices`. */
export const ANTHROPIC_PRICES: Readonly<Record<string, ModelPrice>> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25 },
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01,
    over: { tokens: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05 } },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1 },
};

export function priceOf(
  model: string,
  own?: Readonly<Record<string, ModelPrice>>,
): ModelPrice | undefined {
  const id = model.replace(/-[0-9]{8}$/, "");
  return own?.[model] ?? own?.[id] ?? ANTHROPIC_PRICES[id];
}

/** Cost in billionths of a dollar, rounded up. */
export function costNano(price: ModelPrice, count: TokenCount): number {
  const prompt = count.input + count.cacheRead + count.cacheWrite;
  const rate = price.over && prompt > price.over.tokens ? price.over : price;
  return Math.ceil(1000 * (
    count.input * rate.input +
    count.cacheRead * (rate.cacheRead ?? rate.input) +
    count.cacheWrite * (rate.cacheWrite ?? rate.input * 1.25) +
    count.output * rate.output
  ));
}

const IMAGE_TOKENS = 5_000;
const TOOL_PROMPT_TOKENS = 1_000;

/** The most tokens this request can use: a token covers at least one byte, an image has a fixed ceiling, and the
 * answer cannot be longer than max_tokens. */
export function worstCase(body: JsonObject): { prompt: number; output: number } {
  let images = 0;
  const withoutImages = (content: unknown): unknown =>
    Array.isArray(content)
      ? content.map((item: unknown) => {
          const block = record(item);
          if (block?.type === "image") {
            images++;
            return 0;
          }
          return block?.type === "tool_result"
            ? { ...block, content: withoutImages(block.content) }
            : item;
        })
      : content;
  const messages = array(body.messages).map((item) => {
    const message = record(item);
    return { ...message, content: withoutImages(message?.content) };
  });
  const bytes = new TextEncoder().encode(JSON.stringify({ ...body, messages })).length;
  return {
    prompt: bytes + images * IMAGE_TOKENS + TOOL_PROMPT_TOKENS,
    output: number(body.max_tokens) ?? 0,
  };
}
