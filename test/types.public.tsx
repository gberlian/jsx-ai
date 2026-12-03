/** @jsxImportSource jsx-ai */
import { callLLM, callText, render, type JsxAiNode } from "jsx-ai";
import { jsx, Fragment } from "jsx-ai/jsx-runtime";
import { jsxDEV } from "jsx-ai/jsx-dev-runtime";
import type {
  CallOptions,
  TextCallOptions,
  LLMResponse,
  ProviderResponse,
  ProviderRequest,
  AgentRunResult,
} from "jsx-ai";
import type { StagehandBrowserToolset } from "jsx-ai/browser";

// Compile-only consumer fixture: exercises the actual JSX automatic runtime
// and every public subpath without invoking a provider.
const prompt: JsxAiNode = (
  <prompt model="gpt-4o-mini" provider="openai" strategy="native" temperature={0.2}>
    <system>Be concise</system>
    <tool name="lookup" description="Lookup a value">
      <param name="key" type="string" required />
    </tool>
    <message role="user">Look up a key</message>
  </prompt>
);
const callOptions: CallOptions = {
  provider: "anthropic",
  runtime: "api",
  strategy: "hybrid",
  maxTokens: 512,
  timeoutMs: 1500,
};
const textOptions: TextCallOptions = { provider: "gemini", model: "gemini-2.5-flash" };
const component = (props: { who: string }) => <message role="user">{props.who}</message>;
const treeFromRuntime: JsxAiNode = jsx(component, { who: "typescript" });
const fragment: JsxAiNode = Fragment({ children: [prompt, treeFromRuntime] });
const extracted = render(fragment);
const callResult: Promise<LLMResponse> = callLLM(prompt, callOptions);
const textResult: Promise<string> = callText([{ role: "user", content: "hi" }], textOptions);
type StreamResult = AsyncIterable<string>;
type BrowserTools = StagehandBrowserToolset;
type AgentResult = AgentRunResult<{ count: number }>;
type Parsed = ProviderResponse;
type Request = ProviderRequest;
const jsxDevFunction: typeof jsx = jsxDEV;
void [extracted, callResult, textResult, jsxDevFunction];
type PublicContracts = [StreamResult, BrowserTools, AgentResult, Parsed, Request];
export type { PublicContracts };

// @ts-expect-error tool JSX props require a description
const missingDescription = <tool name="lookup" />;
// @ts-expect-error JSX message roles are restricted to the canonical set
const invalidRole = <message role="developer">No</message>;
// @ts-expect-error temperature is numeric
const invalidTemperature: CallOptions = { temperature: "hot" };
void [missingDescription, invalidRole, invalidTemperature];
