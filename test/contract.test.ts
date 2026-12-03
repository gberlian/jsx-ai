import { describe, expect, it } from "bun:test";
import { Fragment, jsx } from "../src/jsx-runtime";
import { extract } from "../src/render";
import { native } from "../src/strategies/native";
import { OpenAIProvider } from "../src/providers/openai";
import { GeminiProvider } from "../src/providers/gemini";
import { AnthropicProvider } from "../src/providers/anthropic";
import type { ProviderResponse } from "../src/types";

// The exact same JSX contract is lowered to three public provider protocols.
// This JSON Schema is the tool argument schema (not a vendor-specific response
// formatting option). No API key, network call, or model response is generated.
const program = Fragment({ children: [
  jsx("system", { children: "Find requested items. Use lookup_item for factual data." }),
  jsx("tool", {
    name: "lookup_item",
    description: "Look up an item by key",
    schema: {
      type: "object",
      properties: {
        item: { type: "string", minLength: 1 },
        limit: { type: "integer", minimum: 1 },
      },
      required: ["item"],
      additionalProperties: false,
    },
  }),
  jsx("message", { role: "user", children: "Look up docs." }),
] });
const prepared = native.prepare(extract(program));
const expectedArguments = { item: "docs" };
const expectedText = "Looking it up.";

function canonical(response: ProviderResponse) {
  const parsed = native.parseResponse(response);
  return {
    text: parsed.text,
    toolCalls: parsed.toolCalls.map(call => ({ name: call.name, args: call.args })),
    usage: response.usage,
  };
}

const expected = {
  text: expectedText,
  toolCalls: [{ name: "lookup_item", args: expectedArguments }],
  usage: { inputTokens: 12, outputTokens: 5 },
};

// These are versioned in-repository *wire-shape* samples; they are not live
// provider results. The upstream references below define their JSON structure.
describe("single JSX program: provider request/response contracts", () => {
  // OpenAI Chat Completions: https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
  it("OpenAI Chat Completions uses system/user messages and function.parameters", () => {
    const provider = new OpenAIProvider();
    const request = provider.buildRequest(prepared, "gpt-4o-mini", "test-key");
    const body = request.body as Record<string, any>;
    expect(request.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(request.headers.Authorization).toBe("Bearer test-key");
    expect(body.model).toBe("gpt-4o-mini");
    expect(body.messages).toEqual([
      { role: "system", content: "Find requested items. Use lookup_item for factual data." },
      { role: "user", content: "Look up docs." },
    ]);
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0]).toMatchObject({
      type: "function",
      function: {
        name: "lookup_item",
        description: "Look up an item by key",
        parameters: {
          type: "object",
          required: ["item"],
          additionalProperties: false,
          properties: { item: { type: "string", minLength: 1 }, limit: { type: "integer", minimum: 1 } },
        },
      },
    });
    expect(body.tool_choice).toBe("auto");
    expect(body.max_tokens).toBe(4000);
    // Representative ChatCompletion object with one function call.
    const recorded = {
      id: "chatcmpl_contract",
      object: "chat.completion",
      choices: [{ index: 0, finish_reason: "tool_calls", message: {
        role: "assistant", content: expectedText,
        tool_calls: [{ id: "call_contract", type: "function", function: {
          name: "lookup_item", arguments: JSON.stringify(expectedArguments),
        } }],
      } }],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
    };
    expect(canonical(provider.parseResponse(recorded))).toEqual(expected);
  });

  // Gemini generateContent: https://ai.google.dev/api/generate-content
  it("Gemini generateContent uses systemInstruction, contents.parts, and functionDeclarations", () => {
    const provider = new GeminiProvider();
    const request = provider.buildRequest(prepared, "gemini-2.5-flash", "test-key");
    const body = request.body as Record<string, any>;
    expect(request.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
    expect(request.headers["x-goog-api-key"]).toBe("test-key");
    expect(body.systemInstruction).toEqual({ parts: [{ text: "Find requested items. Use lookup_item for factual data." }] });
    expect(body.contents).toEqual([{ role: "user", parts: [{ text: "Look up docs." }] }]);
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0].functionDeclarations).toHaveLength(1);
    expect(body.tools[0].functionDeclarations[0]).toMatchObject({
      name: "lookup_item",
      description: "Look up an item by key",
      parameters: {
        type: "object",
        required: ["item"],
        properties: { item: { type: "string", minLength: 1 }, limit: { type: "integer", minimum: 1 } },
      },
    });
    // Gemini functionDeclaration parameters use a restricted schema subset.
    expect(body.tools[0].functionDeclarations[0].parameters.additionalProperties).toBeUndefined();
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: "AUTO" } });
    // Representative GenerateContentResponse with text + functionCall parts.
    const recorded = {
      candidates: [{ content: { role: "model", parts: [
        { text: expectedText },
        { functionCall: { name: "lookup_item", args: expectedArguments } },
      ] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5 },
    };
    const parsed = provider.parseResponse(recorded);
    expect(canonical(parsed)).toEqual({ ...expected, usage: { ...expected.usage, thinkingTokens: 0 } });
  });

  // Anthropic Messages: https://platform.claude.com/docs/en/api/http/messages/create
  it("Anthropic Messages uses top-level system, content blocks, and input_schema", () => {
    const provider = new AnthropicProvider();
    const request = provider.buildRequest(prepared, "claude-sonnet-4-5", "test-key");
    const body = request.body as Record<string, any>;
    expect(request.url).toBe("https://api.anthropic.com/v1/messages");
    expect(request.headers["x-api-key"]).toBe("test-key");
    expect(request.headers["anthropic-version"]).toBe("2023-06-01");
    expect(body.system).toBe("Find requested items. Use lookup_item for factual data.");
    expect(body.messages).toEqual([{ role: "user", content: [{ type: "text", text: "Look up docs." }] }]);
    expect(body.max_tokens).toBe(4000);
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0]).toMatchObject({
      name: "lookup_item", description: "Look up an item by key",
      input_schema: {
        type: "object", required: ["item"], additionalProperties: false,
        properties: { item: { type: "string", minLength: 1 }, limit: { type: "integer", minimum: 1 } },
      },
    });
    // Representative Message with text and tool_use blocks.
    const recorded = {
      id: "msg_contract", type: "message", role: "assistant",
      content: [
        { type: "text", text: expectedText },
        { type: "tool_use", id: "toolu_contract", name: "lookup_item", input: expectedArguments },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 12, output_tokens: 5 },
    };
    expect(canonical(provider.parseResponse(recorded))).toEqual(expected);
  });
});
