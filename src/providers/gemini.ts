import { providerStreamError } from "../errors";
import {
  array,
  jsonObject,
  jsonValue,
  number,
  record,
  string,
} from "../internal/json";
import { jsonSchemaToJson, normalizePreparedPrompt } from "../ir";
import type {
  ExtractedMessage,
  JsonObject,
  PreparedPrompt,
  ProviderResponse,
  ToolCall,
} from "../types";
import type { Provider, ProviderRequest } from "./provider";

interface GeminiContent {
  role: string;
  parts: JsonObject[];
}

// Gemini accepts only an OpenAPI subset of JSON Schema and rejects the rest (additionalProperties, $schema, $ref, ...).
// https://ai.google.dev/api/caching#Schema
const GEMINI_SCHEMA_KEYS = new Set([
  "type", "format", "title", "description", "nullable", "enum", "default", "example",
  "properties", "required", "propertyOrdering", "minProperties", "maxProperties",
  "items", "minItems", "maxItems",
  "minimum", "maximum", "minLength", "maxLength", "pattern",
  "anyOf",
])

function geminiSchema(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(geminiSchema)
  }

  if (value === null || typeof value !== "object") {
    return value
  }

  return Object.fromEntries(
    Object.entries(value).flatMap(([key, child]) => {
      if (!GEMINI_SCHEMA_KEYS.has(key)) {
        return []
      }

      if (key === "properties") {
        return [
          [
            key,
            Object.fromEntries(
              Object.entries(child as Record<string, unknown>).map(
                ([propertyName, propertySchema]) => [
                  propertyName,
                  geminiSchema(propertySchema),
                ],
              ),
            ),
          ],
        ]
      }

      return [[key, geminiSchema(child)]]
    }),
  )
}

export class GeminiProvider implements Provider {
  readonly name = "gemini";

  buildRequest(
    prepared: PreparedPrompt,
    model: string,
    apiKey: string,
  ): ProviderRequest {
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: this.toBody(prepared),
    };
  }

  buildStreamRequest(
    prepared: PreparedPrompt,
    model: string,
    apiKey: string,
  ): ProviderRequest {
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: this.toBody(prepared),
    };
  }

  parseStreamEvent(data: unknown): string {
    const root = record(data);
    if (root?.error) throw providerStreamError("gemini stream", root);
    const candidate = record(array(root?.candidates)[0]);
    const content = record(candidate?.content);
    return array(content?.parts)
      .map((part) => string(record(part)?.text) ?? "")
      .join("");
  }

  /**
   * Gemini sends a sequence of GenerateContentResponse objects, each with
   * incremental text/part content and (usually final-chunk) usageMetadata.
   */
  parseStreamResponse(events: readonly unknown[]): ProviderResponse {
    let text = "";
    const nativeToolCalls: ToolCall[] = [];
    let finishReason: string | undefined;
    let usage: ProviderResponse["usage"];
    for (const event of events) {
      const root = record(event);
      if (root?.error) throw providerStreamError("gemini stream", root);
      const result = this.parseResponse(event);
      text += result.text;
      nativeToolCalls.push(...result.nativeToolCalls);
      finishReason = result.finishReason ?? finishReason;
      if (record(root?.usageMetadata)) usage = result.usage;
    }
    return { text, nativeToolCalls, finishReason, usage, raw: events };
  }

  parseResponse(data: unknown): ProviderResponse {
    const root = record(data);
    const candidate = record(array(root?.candidates)[0]);
    const content = record(candidate?.content);
    const parts = array(content?.parts);
    const nativeToolCalls: ToolCall[] = [];
    let text = "";

    for (let index = 0; index < parts.length; index++) {
      const part = record(parts[index]);
      if (!part) continue;
      text += string(part.text) ?? "";
      const functionCall = record(part.functionCall);
      if (!functionCall) continue;
      const name = string(functionCall.name);
      if (!name)
        throw new Error("Gemini returned a functionCall without a name");
      const id = string(functionCall.id);
      const thoughtSignature = string(part.thoughtSignature);
      nativeToolCalls.push({
        ...(id ? { id } : { id: `gemini_${index}_${name}` }),
        name,
        args: jsonObject(
          functionCall.args ?? {},
          `Gemini tool call ${name} args`,
        ),
        ...(thoughtSignature
          ? { providerMetadata: { gemini: { thoughtSignature } } }
          : {}),
      });
    }

    const usage = record(root?.usageMetadata);
    return {
      text,
      nativeToolCalls,
      raw: data,
      finishReason: string(candidate?.finishReason),
      usage: usage
        ? {
            inputTokens: number(usage.promptTokenCount) ?? 0,
            outputTokens: number(usage.candidatesTokenCount) ?? 0,
            thinkingTokens: number(usage.thoughtsTokenCount) ?? 0,
            ...(number(usage.cachedContentTokenCount) !== undefined ? { cacheReadTokens: number(usage.cachedContentTokenCount) } : {}),
          }
        : undefined,
    };
  }

  private resultPayload(content: string): JsonObject {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return { result: content };
    }
    const value = jsonValue(parsed, "Gemini tool result");
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? value
      : { result: value };
  }

  private messageParts(message: ExtractedMessage): GeminiContent {
    if (message.role === "tool") {
      if (!message.toolName)
        throw new Error("Gemini tool-result messages require toolName");
      return {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: message.toolCallId,
              name: message.toolName,
              response: this.resultPayload(message.content),
            },
          },
        ],
      };
    }

    const parts: JsonObject[] = [];
    if (message.content) parts.push({ text: message.content });
    for (const call of message.toolCalls ?? []) {
      const geminiMetadata = call.providerMetadata?.gemini;
      const thoughtSignature =
        geminiMetadata && typeof geminiMetadata.thoughtSignature === "string"
          ? geminiMetadata.thoughtSignature
          : undefined;
      parts.push({
        functionCall: { id: call.id, name: call.name, args: call.args },
        ...(thoughtSignature ? { thoughtSignature } : {}),
      });
    }
    if (parts.length === 0) parts.push({ text: "" });
    return { role: message.role === "assistant" ? "model" : "user", parts };
  }

  private toBody(prepared: PreparedPrompt): JsonObject {
    prepared = normalizePreparedPrompt(prepared);
    // Gemini rejects consecutive same-role messages. Merge while preserving structured parts.
    const contents: GeminiContent[] = [];
    for (const message of prepared.messages) {
      const serialized = this.messageParts(message);
      const last = contents[contents.length - 1];
      if (last?.role === serialized.role) last.parts.push(...serialized.parts);
      else contents.push(serialized);
    }

    const body: JsonObject = {
      contents: contents.map((content) => ({
        role: content.role,
        parts: content.parts,
      })),
      generationConfig: {
        temperature: prepared.temperature ?? 0.1,
        maxOutputTokens: prepared.maxTokens ?? 4000,
      },
    };
    if (prepared.system)
      body.systemInstruction = { parts: [{ text: prepared.system }] };
    if (prepared.nativeTools?.length) {
      body.tools = [
        {
          functionDeclarations: prepared.nativeTools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: jsonValue(
              geminiSchema(jsonSchemaToJson(tool.parameters)),
              `Gemini tool ${tool.name} parameters`,
            ),
          })),
        },
      ];
      body.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
    }
    return body;
  }
}
