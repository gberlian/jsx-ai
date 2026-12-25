import type {
  JsonObject,
  PreparedPrompt,
  ProviderName,
  ProviderResponse,
} from "../types";

export interface ProviderRequest {
  url: string;
  headers: Record<string, string>;
  body: JsonObject;
  /** "manual": a redirect is an error, so the key never follows one to another address. */
  redirect?: "manual";
}

/** Provider backend: canonical prepared prompt ↔ provider wire protocol. */
export interface Provider {
  readonly name: ProviderName;
  buildRequest(
    prepared: PreparedPrompt,
    model: string,
    apiKey: string,
  ): ProviderRequest;
  parseResponse(data: unknown): ProviderResponse;
  /** Optional streaming wire protocol. streamLLM throws if a custom provider omits these. */
  buildStreamRequest?(
    prepared: PreparedPrompt,
    model: string,
    apiKey: string,
  ): ProviderRequest;
  parseStreamEvent?(data: unknown): string;
  /**
   * Reconstruct a complete response from parsed provider SSE payloads, including
   * streamed function arguments, stop reason, and token usage. [DONE] is omitted.
   * The public streamLLM iterator remains text-only.
   */
  parseStreamResponse?(events: readonly unknown[]): ProviderResponse;
}
