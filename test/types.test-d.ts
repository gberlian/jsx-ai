/**
 * Compile-time public API contract. Included in `tsc --noEmit`, not `dist`.
 * These exported assertions fail compilation if a public type regresses.
 */
import type {
  CallOptions,
  TextCallOptions,
  LLMResponse,
  ProviderResponse,
  PromptNode,
  ToolNode,
  MessageNode,
  ProviderName,
  ToolCall,
  CanonicalToolCall,
  JsonObject,
  PreparedPrompt,
  Provider,
  ProviderRequest,
  AgentRunOptions,
  AgentRunResult,
} from "../src/index";
import type { JsxChild } from "../src/jsx-runtime";

type Equal<L, R> =
  (<T>() => T extends L ? 1 : 2) extends
  (<T>() => T extends R ? 1 : 2) ? true : false;
type Expect<T extends true> = T;

// JSX intrinsic attributes remain strongly typed for downstream TSX users.
export type ToolHasRequiredName = Expect<Equal<ToolNode["props"]["name"], string>>;
export type ToolHasRequiredDescription = Expect<Equal<ToolNode["props"]["description"], string>>;
export type PromptModelIsOptional = Expect<Equal<PromptNode["props"]["model"], string | undefined>>;
export type PromptProviderIsOptional = Expect<Equal<PromptNode["props"]["provider"], ProviderName | undefined>>;
export type MessageRoleIsClosed = Expect<
  Equal<MessageNode["props"]["role"], "user" | "assistant" | "tool">
>;
export type ToolIntrinsicName = Expect<Equal<JSX.IntrinsicElements["tool"]["name"], string>>;
export type PromptIntrinsicTemperature = Expect<
  Equal<JSX.IntrinsicElements["prompt"]["temperature"], number | undefined>
>;
export type MessageIntrinsicChildren = Expect<
  Equal<JSX.IntrinsicElements["message"]["children"], JsxChild | undefined>
>;

// Provider selection and per-request controls are part of the public API.
export type ProviderOption = Expect<Equal<CallOptions["provider"], ProviderName | undefined>>;
export type StrategyOption = Expect<Equal<CallOptions["strategy"], PromptNode["props"]["strategy"]>>;
export type TextProviderOption = Expect<Equal<TextCallOptions["provider"], ProviderName | undefined>>;
export type TimeoutOption = Expect<Equal<CallOptions["timeoutMs"], number | undefined>>;
export type RuntimeOption = Expect<Equal<CallOptions["runtime"], "api" | "codex" | undefined>>;
export type ProviderRequestBody = Expect<Equal<ProviderRequest["body"], JsonObject>>;
export type ProviderBuildInput = Expect<Equal<Parameters<Provider["buildRequest"]>[0], PreparedPrompt>>;

// Public response shapes (normalized tools, usage and agent state).
export type ResponseText = Expect<Equal<LLMResponse["text"], string>>;
export type ResponseTools = Expect<Equal<LLMResponse["toolCalls"], readonly ToolCall[]>>;
export type ProviderRawResponse = Expect<Equal<ProviderResponse["raw"], unknown>>;
export type ProviderNativeTools = Expect<Equal<ProviderResponse["nativeToolCalls"], readonly ToolCall[]>>;
export type CanonicalIdRequired = Expect<Equal<CanonicalToolCall["id"], string>>;
export type UsageTokens = Expect<
  Equal<NonNullable<LLMResponse["usage"]>["inputTokens"], number>
>;
export type AgentResultSteps = Expect<
  Equal<AgentRunResult<{}>["steps"][number]["response"], LLMResponse>
>;
export type AgentOptionsState = Expect<
  Equal<NonNullable<AgentRunOptions<{ ready: boolean }>["state"]>, { ready: boolean }>
>;
