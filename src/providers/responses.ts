import { JsxAiError, RequestTimeoutError, providerStreamError } from "../errors";
import { abortReason } from "../internal/errors";
import { array, number, record, string } from "../internal/json";
import { parseSSEEvents, requestStream, type RequestOptions } from "../internal/transport";
import { jsonSchemaToJson, normalizePreparedPrompt } from "../ir";
import type { JsonObject, PreparedPrompt } from "../types";
import { OpenAIProvider } from "./openai";
import type { ProviderRequest } from "./provider";

export interface ResponsesOptions {
  /** Fixed by the app, not by individual prompts. */
  model: string;
  /** Hard ceiling enforced by this relay/model, including reasoning tokens. */
  maxOutputTokens: number;
  /** Only for relays accepting max_output_tokens. Otherwise reserve the full ceiling. */
  sendMaxOutputTokens?: boolean;
}

const invalid = (detail: string) => new JsxAiError("INVALID_RESPONSE", `Responses relay: ${detail}`);

/** A single request. The relay owns upstream authentication and always streams, even for callLLM. */
export class ResponsesRelay extends OpenAIProvider {
  began = false;
  completed?: unknown;

  constructor(private readonly relayUrl: string, readonly config: ResponsesOptions) { super(); }

  override buildRequest(prompt: PreparedPrompt, model: string, key: string): ProviderRequest {
    const prepared = normalizePreparedPrompt(prompt);
    const input: JsonObject[] = [];
    for (const message of prepared.messages) {
      if (message.role === "tool") {
        input.push({ type: "function_call_output", call_id: message.toolCallId, output: message.content });
        continue;
      }
      if (message.content) input.push({ type: "message", role: message.role, content: [{
        type: message.role === "assistant" ? "output_text" : "input_text", text: message.content,
      }] });
      if (message.role === "assistant") for (const call of message.toolCalls ?? []) {
        input.push({ type: "function_call", call_id: call.id, name: call.name, arguments: JSON.stringify(call.args) });
      }
    }
    const body: JsonObject = { model, instructions: prepared.system || "You are a helpful assistant.", input, store: false, stream: true };
    if (this.config.sendMaxOutputTokens) {
      body.max_output_tokens = Math.min(this.config.maxOutputTokens, prepared.maxTokens ?? Infinity);
    }
    if (prepared.nativeTools?.length) body.tools = prepared.nativeTools.map(tool => ({
      type: "function", name: tool.name, description: tool.description, parameters: jsonSchemaToJson(tool.parameters), strict: false,
    }));
    return {
      url: `${this.relayUrl}/chatgpt/v1/responses`, redirect: "manual", body,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "text/event-stream" },
    };
  }

  override buildStreamRequest(prepared: PreparedPrompt, model: string, key: string): ProviderRequest {
    return this.buildRequest(prepared, model, key);
  }

  /** Only response.completed permits delivery of tools. Never replay a partial stream. */
  async *read(url: string, init: RequestInit, options?: RequestOptions): AsyncGenerator<string> {
    const timeout = options?.timeoutMs ?? 60_000;
    const controller = new AbortController();
    const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(new RequestTimeoutError(timeout)), timeout);
    const items = new Map<number, Record<string, unknown>>();
    const pending = new Set<number>();
    let text = "";
    try {
      const stream = await requestStream(url, init, { signal, timeoutMs: timeout, retries: 0 }, "Responses relay");
      this.began = true;
      for await (const data of parseSSEEvents(stream)) {
        if (signal.aborted) throw abortReason(signal);
        const event = record(data);
        const response = record(event?.response);
        const index = number(event?.output_index) ?? 0;
        switch (event?.type) {
          case "error":
          case "response.failed":
            throw providerStreamError("Responses relay", response?.error ? { error: response.error } : event);
          case "response.incomplete":
          case "response.cancelled":
            throw invalid("unfinished answer");
          case "response.output_text.delta": {
            const delta = string(event.delta);
            if (delta) { text += delta; yield delta; }
            break;
          }
          case "response.output_item.added":
          case "response.output_item.done": {
            const item = record(event.item);
            if (item) items.set(index, item);
            if (event.type === "response.output_item.done") pending.delete(index);
            else if (item?.type === "function_call") pending.add(index);
            break;
          }
          case "response.function_call_arguments.delta":
          case "response.function_call_arguments.done": {
            const item = items.get(index);
            if (item?.type === "function_call") {
              if (event.type === "response.function_call_arguments.done") pending.delete(index);
              item.arguments = string(event.arguments) ?? ((string(item.arguments) ?? "") + (string(event.delta) ?? ""));
            }
            break;
          }
          case "response.completed": {
            if (!response || response.error || (response.status && response.status !== "completed")) throw invalid("not completed");
            if (!array(response.output).length && pending.size) throw invalid("unfinished function call");
            const output = array(response.output).length ? array(response.output) :
              [...items].sort(([a], [b]) => a - b).map(([, item]) => item);
            const ids = new Set<string>();
            for (const value of output) {
              const item = record(value);
              if (item?.type !== "function_call") continue;
              const id = string(item.call_id);
              if (!id || ids.has(id) || !string(item.arguments) || (item.status && item.status !== "completed"))
                throw invalid("invalid function call");
              ids.add(id);
            }
            const finalText = output.flatMap(item => array(record(item)?.content))
              .filter(part => record(part)?.type === "output_text").map(part => string(record(part)?.text) ?? "").join("");
            if (!finalText && text) output.push({ type: "message", content: [{ type: "output_text", text }] });
            if (!finalText && !text && !ids.size) throw invalid("no text or function calls");
            if (finalText && !finalText.startsWith(text)) throw invalid("inconsistent text");
            this.completed = { ...response, output };
            if (finalText.length > text.length) yield finalText.slice(text.length);
            return;
          }
        }
      }
      throw invalid("stream ended without response.completed");
    } catch (error) {
      if (signal.aborted) throw abortReason(signal);
      throw error;
    } finally {
      clearTimeout(timer);
      controller.abort(); // also disconnect on iterator.return() or an agent callback failure
    }
  }
}
