import { readFileSync } from "node:fs";
import { describe, expect, it } from "bun:test";
import { callLLM, callText, streamLLM } from "../../src/llm";
import {
  ContextLengthError,
  HttpError,
  JsxAiError,
  InvalidRequestError,
  OverloadedError,
  RateLimitError,
  TransportError,
} from "../../src/errors";
import { normalizePromptIR } from "../../src/ir";
import { native } from "../../src/strategies/native";
import { parseSSEEvents } from "../../src/internal/transport";
import type { Provider } from "../../src/providers/provider";
import type { ExtractedMessage, ExtractedTool, JsonObject, JsxAiNode, ProviderResponse } from "../../src/types";

export type Builtin = "openai" | "anthropic" | "gemini";
const KEY = "fixture-api-key"; // Intentionally not a usable key.
const SYSTEM = "Find the item. Call lookup_item when necessary.";
const TOOL: ExtractedTool = {
  name: "lookup_item",
  description: "Look up an item by key",
  parameters: {
    type: "object",
    properties: { item: { type: "string", minLength: 1 } },
    required: ["item"],
    additionalProperties: false,
  },
};
const TEXT = "The record is ready.";
const TOOL_TEXT = "Looking it up.";

export function fixture<T = unknown>(provider: Builtin, name: string): T {
  return JSON.parse(readFileSync(
    new URL(`../fixtures/${provider}/${name}.json`, import.meta.url), "utf8",
  )) as T;
}

export function prepared(
  mode: "text" | "tool" | "roundtrip",
) {
  const isText = mode === "text";
  const messages: ExtractedMessage[] = isText
    ? [{ role: "user", content: "Say whether the record is ready." }]
    : [{ role: "user", content: "Look up docs." }];
  if (mode === "roundtrip") {
    messages.push(
      {
        role: "assistant", content: "", toolCalls: [{
          id: "call_docs", name: "lookup_item", args: { item: "docs" },
        }],
      },
      {
        role: "tool", content: '{"title":"Docs"}',
        toolCallId: "call_docs", toolName: "lookup_item",
      },
      { role: "user", content: "Summarize." },
    );
  }
  return native.prepare(normalizePromptIR({
    system: isText ? "Be concise." : SYSTEM,
    messages,
    tools: isText ? [] : [TOOL],
    temperature: 0.2,
    maxTokens: 128,
  }));
}

export interface SseFixture {
  chunks: string[];
}

export function streamResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      // Enqueue actual byte chunks, including some that cut through a JSON event.
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

export async function streamEvents(
  provider: Builtin,
  kind: "text" | "tool",
): Promise<unknown[]> {
  const { chunks } = fixture<SseFixture>(provider, `stream-${kind}`);
  const events: unknown[] = [];
  for await (const event of parseSSEEvents(streamResponse(chunks))) events.push(event);
  return events;
}

interface FakeRoute {
  url: string;
  expectedBody?: unknown;
  response?: unknown;
  chunks?: string[];
  status?: number;
}

export async function withFakeFetch<T>(
  routes: readonly FakeRoute[],
  execute: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  const pending = [...routes];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const index = pending.findIndex((route) => route.url === url);
    if (index < 0) {
      throw new Error(`UNMOCKED NETWORK REQUEST: ${url}`);
    }
    const [route] = pending.splice(index, 1);
    expect(init?.method).toBe("POST");
    if (route.expectedBody !== undefined) {
      expect(JSON.parse(String(init?.body))).toEqual(route.expectedBody);
    }
    if (route.chunks) return streamResponse(route.chunks);
    return new Response(JSON.stringify(route.response), {
      status: route.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const result = await execute();
    expect(pending).toHaveLength(0);
    return result;
  } finally {
    globalThis.fetch = original;
  }
}

function normalized(response: ProviderResponse) {
  return {
    text: response.text,
    calls: response.nativeToolCalls.map(({ id, name, args, providerMetadata }) => ({
      id, name, args, ...(providerMetadata ? { providerMetadata } : {}),
    })),
    reason: response.finishReason,
    usage: response.usage,
  };
}

export function contractSuite(
  name: Builtin,
  factory: () => Provider,
  model: string,
) {
  describe(`${name} offline wire contract`, () => {
    const provider = factory();

    it("builds documented text, native-tool, and multi-turn tool-result bodies from canonical IR", () => {
      for (const kind of ["text", "tool", "roundtrip"] as const) {
        const request = provider.buildRequest(prepared(kind), model, KEY);
        expect(request.body).toEqual(fixture(name, `request-${kind}`));
        expect(request.headers["Content-Type"]).toBe("application/json");
        expect(request.url).toBe(
          fixture<{ url: string; streamUrl: string }>(name, "endpoint").url,
        );
        if (name === "openai") expect(request.headers.Authorization).toBe(`Bearer ${KEY}`);
        if (name === "anthropic") {
          expect(request.headers["x-api-key"]).toBe(KEY);
          expect(request.headers["anthropic-version"]).toBe("2023-06-01");
        }
        if (name === "gemini") expect(request.headers["x-goog-api-key"]).toBe(KEY);
      }
    });

    it("round-trips a real JSX tool invocation through callLLM and the fake HTTP transport", async () => {
      const program: JsxAiNode = {
        type: "fragment",
        children: [
          { type: "system", props: { children: SYSTEM } },
          { type: "tool", props: {
            name: TOOL.name,
            description: TOOL.description,
            schema: TOOL.parameters,
          } },
          { type: "message", props: { role: "user", children: "Look up docs." } },
        ],
      };
      const request = provider.buildRequest(prepared("tool"), model, KEY);
      await withFakeFetch([{
        url: request.url,
        expectedBody: fixture(name, "request-tool"),
        response: fixture(name, "response-tool"),
      }], async () => {
        const response = await callLLM(program, {
          runtime: "api", provider: name, model, strategy: "native",
          apiKey: KEY, temperature: 0.2, maxTokens: 128, retries: 0,
        });
        expect(response.text).toBe(TOOL_TEXT);
        expect(response.toolCalls).toHaveLength(1);
        expect(response.toolCalls[0]).toMatchObject({
          id: "call_docs", name: "lookup_item", args: { item: "docs" },
        });
        expect(response.usage?.inputTokens).toBe(12);
      });
    });

    it("rejects image attachments it cannot send before any network request", async () => {
      const program: JsxAiNode = {
        type: "message",
        props: {
          role: "user",
          children: "Describe this picture.",
          attachments: [{ type: "image", path: "offline-image.png", mimeType: "image/png" }],
        },
      };
      await withFakeFetch([], async () => {
        let caught: unknown;
        try {
          await callLLM(program, {
            runtime: "api", provider: name, model, apiKey: KEY, retries: 0,
          });
        } catch (error) {
          caught = error;
        }
        // Anthropic sends images (base64 from the file), so a missing file fails while building the request.
        if (name === "anthropic") expect(String(caught)).toMatch(/offline-image\.png/);
        else {
          expect(caught).toBeInstanceOf(JsxAiError);
          expect((caught as JsxAiError).code).toBe("INVALID_ARGUMENT");
        }
      });
    });

    for (const kind of ["text", "tool"] as const) {
      it(`parses ${kind} HTTP JSON and ${kind} streamed SSE into identical canonical results`, async () => {
        const data = fixture(name, `response-${kind}`);
        const direct = provider.parseResponse(data);
        const events = await streamEvents(name, kind);
        expect(events.length).toBeGreaterThan(1);
        expect(provider.parseStreamResponse).toBeDefined();
        const reconstructed = provider.parseStreamResponse!(events);
        expect(normalized(reconstructed)).toEqual(normalized(direct));
        expect(reconstructed.text).toBe(kind === "text" ? TEXT : TOOL_TEXT);
        expect(reconstructed.usage?.inputTokens).toBe(12);
        expect(reconstructed.usage?.outputTokens).toBe(5);
        if (kind === "tool") {
          expect(reconstructed.nativeToolCalls).toHaveLength(1);
          expect(reconstructed.nativeToolCalls[0]).toMatchObject({
            id: "call_docs", name: "lookup_item", args: { item: "docs" },
          });
        } else {
          expect(reconstructed.nativeToolCalls).toEqual([]);
        }
      });
    }

    it("uses an offline fake fetch for the public text and streaming APIs", async () => {
      const request = provider.buildRequest(prepared("text"), model, KEY);
      await withFakeFetch([{
        url: request.url,
        expectedBody: fixture(name, "request-text"),
        response: fixture(name, "response-text"),
      }], async () => {
        expect(await callText(model, [
          { role: "system", content: "Be concise." },
          { role: "user", content: "Say whether the record is ready." },
        ], {
          provider: name, runtime: "api", apiKey: KEY, temperature: 0.2, maxTokens: 128, retries: 0,
        })).toBe(TEXT);
      });

      const streamRequest = provider.buildStreamRequest!(prepared("text"), model, KEY);
      await withFakeFetch([{
        url: streamRequest.url,
        expectedBody: streamRequest.body,
        chunks: fixture<SseFixture>(name, "stream-text").chunks,
      }], async () => {
        const pieces: string[] = [];
        for await (const piece of streamLLM(model, [
          { role: "system", content: "Be concise." },
          { role: "user", content: "Say whether the record is ready." },
        ], {
          provider: name, runtime: "api", apiKey: KEY, temperature: 0.2, maxTokens: 128, retries: 0,
        })) pieces.push(piece);
        expect(pieces.join("")).toBe(TEXT);
        expect(pieces.length).toBeGreaterThan(1);
      });
    });

    it("emits streaming request flags without changing the rest of the request", () => {
      const standard = provider.buildRequest(prepared("tool"), model, KEY);
      const streamed = provider.buildStreamRequest!(prepared("tool"), model, KEY);
      expect(streamed.url).toBe(
        fixture<{ url: string; streamUrl: string }>(name, "endpoint").streamUrl,
      );
      expect(streamed.headers).toEqual(standard.headers);
      expect(streamed.body).toEqual(name === "gemini"
        ? standard.body : { ...standard.body, stream: true, ...(name === "openai" ? { stream_options: { include_usage: true } } : {}) });
    });

    for (const [errorKind, expectedClass] of [
      ["invalid-request", InvalidRequestError],
      ["rate-limit", RateLimitError],
      ["overloaded", OverloadedError],
      ["context-length", ContextLengthError],
    ] as const) {
      it(`maps ${errorKind} provider error JSON to the correct jsx-ai HTTP subclass`, async () => {
        const { status, body } = fixture<{ status: number; body: JsonObject }>(
          name, `error-${errorKind}`,
        );
        const request = provider.buildRequest(prepared("text"), model, KEY);
        await withFakeFetch([{
          url: request.url, status, response: body,
        }], async () => {
          let caught: unknown;
          try {
            await callText(model, [{ role: "user", content: "Test." }], {
              provider: name, runtime: "api", apiKey: KEY, retries: 0,
            });
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(expectedClass);
          expect(caught).toBeInstanceOf(HttpError);
          expect((caught as HttpError).code).toBe("HTTP_ERROR");
          expect((caught as HttpError).status).toBe(status);
          expect(JSON.parse((caught as HttpError).responseBody)).toEqual(body);
        });
      });
    }

    it("surfaces an error SSE event after the stream has already started", async () => {
      const errorFixture = fixture<SseFixture & { status: number }>(name, "stream-error");
      const request = provider.buildStreamRequest!(prepared("text"), model, KEY);
      await withFakeFetch([{
        url: request.url, chunks: errorFixture.chunks,
        expectedBody: request.body,
      }], async () => {
        let caught: unknown;
        try {
          for await (const _piece of streamLLM(model, [
            { role: "system", content: "Be concise." },
            { role: "user", content: "Say whether the record is ready." },
          ], {
            provider: name, runtime: "api", apiKey: KEY, temperature: 0.2, maxTokens: 128, retries: 0,
          })) { /* consume until mid-stream error */ }
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(HttpError);
        expect((caught as HttpError).status).toBe(errorFixture.status);
        expect(caught).toBeInstanceOf(
          name === "openai" ? RateLimitError : OverloadedError,
        );
      });
      const events: unknown[] = [];
      for await (const event of parseSSEEvents(streamResponse(errorFixture.chunks))) {
        events.push(event);
      }
      let caught: unknown;
      try {
        provider.parseStreamResponse!(events);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(HttpError);
      expect((caught as HttpError).status).toBe(errorFixture.status);
    });

    it("fails closed for URLs not explicitly listed in the fake fetch", async () => {
      await withFakeFetch([], async () => {
        let caught: unknown;
        try {
          await callText(model, [{ role: "user", content: "Test." }], {
            provider: name, runtime: "api", apiKey: KEY, retries: 0,
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(TransportError);
        expect(String((caught as TransportError).cause))
          .toContain("UNMOCKED NETWORK REQUEST");
      });
    });

    if (name === "gemini") {
      it("round-trips Gemini thought signatures on tool calls", () => {
        const call = provider.parseResponse(fixture(name, "response-tool")).nativeToolCalls[0];
        expect(call.providerMetadata?.gemini).toEqual({
          thoughtSignature: "signature-fixture",
        });
        const request = provider.buildRequest({
          ...prepared("tool"),
          messages: [
            { role: "user", content: "Look up docs." },
            { role: "assistant", content: "", toolCalls: [{ ...call, id: "call_docs" }] },
            { role: "tool", content: '{"title":"Docs"}',
              toolCallId: "call_docs", toolName: "lookup_item" },
          ],
        }, model, KEY);
        const contents = request.body.contents as JsonObject[];
        const modelParts = contents[1]?.parts as JsonObject[];
        expect(modelParts[0]?.thoughtSignature).toBe("signature-fixture");
      });
    }
  });
}
