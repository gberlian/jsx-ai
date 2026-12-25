import { readFileSync } from "node:fs";
import { providerStreamError } from "../errors";
import { array, jsonObject, number, record, string } from "../internal/json";
import { jsonSchemaToJson, normalizePreparedPrompt } from "../ir";
import type {
  ExtractedMessage,
  JsonObject,
  PreparedPrompt,
  ProviderResponse,
  ToolCall,
} from "../types";
import type { Provider, ProviderRequest } from "./provider";

interface AnthropicMessage {
  role: "user" | "assistant";
  content: JsonObject[];
}

/** Local image attachments as Anthropic base64 image blocks (in user messages and tool results). */
function imageBlocks(message: ExtractedMessage): JsonObject[] {
  return (message.attachments ?? []).map((a) => {
    const lower = a.path.toLowerCase();
    const media = a.mimeType ?? (lower.endsWith(".png") ? "image/png" : lower.endsWith(".gif") ? "image/gif" : lower.endsWith(".webp") ? "image/webp" : "image/jpeg");
    return { type: "image", source: { type: "base64", media_type: media, data: readFileSync(a.path).toString("base64") } };
  });
}

export class AnthropicProvider implements Provider {
  readonly name = "anthropic";

  /** With a fixed address the API key is always the sign-in; the JSX_AI_ANTHROPIC_* settings do not apply. */
  constructor(private readonly fixed?: { baseUrl: string }) {}

  buildRequest(
    prepared: PreparedPrompt,
    model: string,
    apiKey: string,
  ): ProviderRequest {
    return {
      // JSX_AI_ANTHROPIC_BASE_URL routes calls through a relay, e.g. http://127.0.0.1:5190/anthropic (its own name: Claude Code sessions set ANTHROPIC_BASE_URL).
      url: `${(this.fixed?.baseUrl || process.env.JSX_AI_ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, "")}/v1/messages`,
      headers: this.fixed
        ? { "Content-Type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": apiKey }
        : authHeaders(apiKey),
      body: this.toBody(prepared, model),
      ...(this.fixed ? { redirect: "manual" as const } : {}),
    };
  }

  buildStreamRequest(
    prepared: PreparedPrompt,
    model: string,
    apiKey: string,
  ): ProviderRequest {
    const request = this.buildRequest(prepared, model, apiKey);
    return { ...request, body: { ...request.body, stream: true } };
  }

  parseStreamEvent(data: unknown): string {
    const root = record(data);
    if (string(root?.type) === "error") {
      throw providerStreamError("anthropic stream", root);
    }
    if (string(root?.type) !== "content_block_delta") return "";
    const delta = record(root?.delta);
    return string(delta?.type) === "text_delta"
      ? (string(delta?.text) ?? "")
      : "";
  }

  /**
   * Anthropic streams content_block_start/text_delta/input_json_delta by
   * content index. Keep partial JSON intact until content_block_stop.
   */
  parseStreamResponse(events: readonly unknown[]): ProviderResponse {
    const blocks = new Map<number, {
      type: string;
      text?: string;
      id?: string;
      name?: string;
      input?: JsonObject;
      partialJson?: string;
    }>();
    let stopReason: string | undefined;
    let inputTokens = 0;
    let cacheRead: number | undefined;
    let cacheWrite: number | undefined;
    let outputTokens = 0;
    let sawUsage = false;

    for (const event of events) {
      const root = record(event);
      const type = string(root?.type);
      if (type === "error") {
        throw providerStreamError("anthropic stream", root);
      }
      if (type === "message_start") {
        const message = record(root?.message);
        const usage = record(message?.usage);
        if (usage) {
          sawUsage = true;
          inputTokens = number(usage.input_tokens) ?? inputTokens;
          outputTokens = number(usage.output_tokens) ?? outputTokens;
          cacheRead = number(usage.cache_read_input_tokens) ?? cacheRead;
          cacheWrite = number(usage.cache_creation_input_tokens) ?? cacheWrite;
        }
      }
      if (type === "message_delta") {
        stopReason = string(record(root?.delta)?.stop_reason) ?? stopReason;
        const usage = record(root?.usage);
        if (usage) {
          sawUsage = true;
          outputTokens = number(usage.output_tokens) ?? outputTokens;
        }
      }
      const index = number(root?.index);
      if (index === undefined) continue;
      if (type === "content_block_start") {
        const block = record(root?.content_block);
        const blockType = string(block?.type) ?? "";
        blocks.set(index, blockType === "tool_use"
          ? {
              type: "tool_use",
              id: string(block?.id),
              name: string(block?.name),
              input: jsonObject(block?.input ?? {}, "Anthropic stream tool input"),
              partialJson: "",
            }
          : { type: blockType, text: string(block?.text) ?? "" });
      } else if (type === "content_block_delta") {
        const delta = record(root?.delta);
        const block = blocks.get(index);
        if (!block) throw new Error(`Anthropic stream delta without block ${index}`);
        if (string(delta?.type) === "text_delta") {
          block.text = (block.text ?? "") + (string(delta?.text) ?? "");
        } else if (string(delta?.type) === "input_json_delta") {
          block.partialJson = (block.partialJson ?? "") +
            (string(delta?.partial_json) ?? "");
        }
      }
    }

    const content = [...blocks.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, block]) => block.type === "tool_use"
        ? {
            type: "tool_use",
            id: block.id,
            name: block.name,
            input: block.partialJson
              ? jsonObject(JSON.parse(block.partialJson), "Anthropic streamed tool input")
              : (block.input ?? {}),
          }
        : { type: block.type, text: block.text ?? "" });
    return this.parseResponse({
      content,
      stop_reason: stopReason,
      ...(sawUsage
        ? { usage: { input_tokens: inputTokens, output_tokens: outputTokens,
            ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
            ...(cacheWrite !== undefined ? { cache_creation_input_tokens: cacheWrite } : {}) } }
        : {}),
    });
  }

  parseResponse(data: unknown): ProviderResponse {
    const root = record(data);
    const nativeToolCalls: ToolCall[] = [];
    let text = "";

    for (const rawBlock of array(root?.content)) {
      const block = record(rawBlock);
      const type = string(block?.type);
      if (type === "text") {
        text += string(block?.text) ?? "";
        continue;
      }
      if (type !== "tool_use") continue;
      const name = string(block?.name);
      if (!name)
        throw new Error("Anthropic returned a tool_use block without a name");
      nativeToolCalls.push({
        ...(string(block?.id) ? { id: string(block?.id) } : {}),
        name,
        args: jsonObject(
          block?.input ?? {},
          `Anthropic tool call ${name} input`,
        ),
      });
    }

    const usage = record(root?.usage);
    return {
      text,
      nativeToolCalls,
      raw: data,
      finishReason: string(root?.stop_reason),
      usage: usage
        ? {
            inputTokens: number(usage.input_tokens) ?? 0,
            outputTokens: number(usage.output_tokens) ?? 0,
            ...(number(usage.cache_read_input_tokens) !== undefined ? { cacheReadTokens: number(usage.cache_read_input_tokens) } : {}),
            ...(number(usage.cache_creation_input_tokens) !== undefined ? { cacheWriteTokens: number(usage.cache_creation_input_tokens) } : {}),
          }
        : undefined,
    };
  }

  private serializeMessage(
    message: ExtractedMessage,
    index: number,
  ): AnthropicMessage {
    if (message.role === "tool") {
      if (!message.toolCallId)
        throw new Error("Anthropic tool-result messages require toolCallId");
      return {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: message.toolCallId,
            content: message.attachments?.length
              ? [...(message.content ? [{ type: "text", text: message.content }] : []), ...imageBlocks(message)]
              : message.content,
            ...(message.isError ? { is_error: true } : {}),
          },
        ],
      };
    }

    const content: JsonObject[] = [];
    if (message.content) content.push({ type: "text", text: message.content });
    if (message.role === "user") content.push(...imageBlocks(message));
    for (
      let callIndex = 0;
      callIndex < (message.toolCalls?.length ?? 0);
      callIndex++
    ) {
      const call = message.toolCalls?.[callIndex];
      if (!call) continue;
      content.push({
        type: "tool_use",
        id: call.id || `toolu_${index}_${callIndex}_${call.name}`,
        name: call.name,
        input: call.args,
      });
    }
    if (content.length === 0) content.push({ type: "text", text: "" });
    return { role: message.role, content };
  }

  private toBody(prepared: PreparedPrompt, model: string): JsonObject {
    prepared = normalizePreparedPrompt(prepared);
    // Anthropic requires alternating roles. Merge consecutive same-role messages,
    // including user tool_result blocks following ordinary user content.
    const messages: AnthropicMessage[] = [];
    for (let index = 0; index < prepared.messages.length; index++) {
      const serialized = this.serializeMessage(prepared.messages[index], index);
      const last = messages[messages.length - 1];
      if (last?.role === serialized.role)
        last.content.push(...serialized.content);
      else messages.push(serialized);
    }

    const body: JsonObject = {
      model,
      messages: messages.map((message) => ({
        role: message.role,
        content: message.content,
      })),
      max_tokens: prepared.maxTokens ?? 4000,
    };
    // Claude 5 models refuse a temperature ("temperature is deprecated for this model"); older ones keep the default.
    if (!/^claude-(?:opus|sonnet|haiku|fable)-5/.test(model)) body.temperature = prepared.temperature ?? 0.1;
    // Prompt caching (JSX_AI_PROMPT_CACHE=1): the system prompt and the tool list are the same on every step of an agent
    // run, so both end with a cache breakpoint (Anthropic ignores breakpoints under its minimum size).
    const cache = process.env.JSX_AI_PROMPT_CACHE === "1";
    if (prepared.system) body.system = cache ? [{ type: "text", text: prepared.system, cache_control: { type: "ephemeral" } }] : prepared.system;
    // With the Claude Code login, the introduction goes first as its own system block, exactly as Claude Code sends it.
    // Callers never write it themselves: the same prompt then works unchanged with an API key, OpenAI or Codex.
    const intro = CLAUDE_CODE_INTRO;
    if (!this.fixed && claudeCodeLogin()) {
      const rest = (prepared.system ?? "").startsWith(intro) ? (prepared.system ?? "").slice(intro.length).trim() : (prepared.system ?? "");
      body.system = [{ type: "text", text: intro }, ...(rest ? [{ type: "text", text: rest, ...(cache ? { cache_control: { type: "ephemeral" } } : {}) }] : [])];
    }
    if (prepared.nativeTools?.length) {
      const tools: JsonObject[] = prepared.nativeTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: jsonSchemaToJson(tool.parameters),
      }));
      if (cache) tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: { type: "ephemeral" } };
      body.tools = tools;
    }
    // A rolling breakpoint on the newest message: step N+1 of an agent run reads steps 1..N from the cache instead of
    // sending them fresh (2 Dec, ray-board demo fleet: half of all input tokens were fresh conversation history).
    if (cache) {
      const lastMsg = (body.messages as { content: JsonObject[] }[]).at(-1);
      const lastBlock = lastMsg?.content?.at(-1);
      if (lastMsg && lastBlock && !(lastBlock.type === "text" && !lastBlock.text))
        lastMsg.content[lastMsg.content.length - 1] = { ...lastBlock, cache_control: { type: "ephemeral" } };
    }
    return body;
  }
}

/** Anthropic accepts the Claude Code login (OAuth) only for requests whose system text opens with this line. jsx-ai
 * adds it by itself for that login, and only for it (never for an API key, OpenAI or Codex). */
export const CLAUDE_CODE_INTRO = "You are Claude Code, Anthropic's official CLI for Claude.";

/** True when Anthropic calls sign in with the Claude Code login (JSX_AI_ANTHROPIC_AUTH=claude-code). */
export const claudeCodeLogin = () => process.env.JSX_AI_ANTHROPIC_AUTH === "claude-code";

/** JSX_AI_ANTHROPIC_AUTH=claude-code signs in with the Claude Code login on this machine (its OAuth access token in
 * ~/.claude/.credentials.json, re-read on every call so Claude Code's own refreshes apply), the way Claude Code itself
 * calls the API; otherwise the API key goes in x-api-key. */
export function authHeaders(apiKey: string): Record<string, string> {
  const base = { "Content-Type": "application/json", "anthropic-version": "2023-06-01" };
  if (!claudeCodeLogin()) return { ...base, "x-api-key": apiKey };
  const file = process.env.JSX_AI_CLAUDE_CREDENTIALS || `${process.env.USERPROFILE || process.env.HOME}/.claude/.credentials.json`;
  const token = JSON.parse(readFileSync(file, "utf8"))?.claudeAiOauth?.accessToken;
  if (typeof token !== "string" || !token) throw new Error("no Claude Code login found in " + file);
  return { ...base, Authorization: `Bearer ${token}`, "anthropic-beta": "claude-code-20250219,oauth-2025-04-20", "x-app": "cli" };
}
