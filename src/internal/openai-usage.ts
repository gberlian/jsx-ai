import { number, record } from "./json";

/** OpenAI input includes cached input; reasoning is included in output. */
export function openAIUsage(value: unknown) {
  const u = record(value);
  if (!u) return undefined;
  const cached = number(u.cachedInputTokens) ?? number(u.cached_input_tokens)
    ?? number(record(u.input_tokens_details)?.cached_tokens)
    ?? number(record(u.prompt_tokens_details)?.cached_tokens);
  const thinking = number(u.reasoningOutputTokens) ?? number(u.reasoning_output_tokens)
    ?? number(record(u.output_tokens_details)?.reasoning_tokens)
    ?? number(record(u.completion_tokens_details)?.reasoning_tokens);
  return {
    inputTokens: number(u.inputTokens) ?? number(u.input_tokens) ?? number(u.prompt_tokens) ?? 0,
    outputTokens: number(u.outputTokens) ?? number(u.output_tokens) ?? number(u.completion_tokens) ?? 0,
    ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
    ...(thinking !== undefined ? { thinkingTokens: thinking } : {}),
  };
}
