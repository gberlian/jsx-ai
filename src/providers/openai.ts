import { openAIUsage } from "../internal/openai-usage";
import { providerStreamError } from "../errors";
import {
  array,
  number,
  parseJsonObject,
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

export class OpenAIProvider implements Provider {
  readonly name = "openai";

  buildRequest(
    prepared: PreparedPrompt,
    model: string,
    apiKey: string,
  ): ProviderRequest {
    return {
      url: this.baseUrl(model),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: this.toBody(prepared, model),
    };
  }

  buildStreamRequest(
    prepared: PreparedPrompt,
    model: string,
    apiKey: string,
  ): ProviderRequest {
    const request = this.buildRequest(prepared, model, apiKey);
    return { ...request, body: { ...request.body, stream: true, stream_options: { include_usage: true } } };
  }

  parseStreamEvent(data: unknown): string {
    const root = record(data);
    if (root?.error) throw providerStreamError("openai stream", root);
    const choice = record(array(root?.choices)[0]);
    const delta = record(choice?.delta);
    return string(delta?.content) ?? "";
  }

  /**
   * OpenAI streams interleaved deltas keyed by tool_calls[].index. Individual
   * function.arguments fragments are not JSON until the call has finished.
   * The final, empty-choices chunk may contain usage when requested.
   */
  parseStreamResponse(events: readonly unknown[]): ProviderResponse {
    let content = "";
    let finishReason: string | undefined;
    let usage: unknown;
    const calls = new Map<number, {
      id: string;
      type: "function";
      function: { name: string; arguments: string };
    }>();

    for (const event of events) {
      const root = record(event);
      if (root?.error) throw providerStreamError("openai stream", root);
      if (root?.usage) usage = root.usage;
      if (root?.type === "response.completed") return this.parseResponse(root.response);
      const choice = record(array(root?.choices)[0]);
      if (!choice) continue;
      finishReason = string(choice.finish_reason) ?? finishReason;
      const delta = record(choice.delta);
      content += string(delta?.content) ?? "";
      for (const item of array(delta?.tool_calls)) {
        const chunk = record(item);
        const index = number(chunk?.index);
        if (index === undefined) throw new Error("OpenAI stream tool delta missing index");
        const current = calls.get(index) ?? {
          id: "",
          type: "function" as const,
          function: { name: "", arguments: "" },
        };
        current.id = string(chunk?.id) ?? current.id;
        const fn = record(chunk?.function);
        current.function.name += string(fn?.name) ?? "";
        current.function.arguments += string(fn?.arguments) ?? "";
        calls.set(index, current);
      }
    }

    return this.parseResponse({
      choices: [{
        finish_reason: finishReason,
        message: {
          role: "assistant",
          content,
          tool_calls: [...calls.entries()]
            .sort(([left], [right]) => left - right)
            .map(([, call]) => call),
        },
      }],
      ...(usage ? { usage } : {}),
    });
  }

  parseResponse(data: unknown): ProviderResponse {
    const root = record(data);
    if (Array.isArray(root?.output)) {
      const output = array(root.output);
      const text = output.flatMap(item => array(record(item)?.content))
        .filter(item => record(item)?.type === "output_text")
        .map(item => string(record(item)?.text) ?? "").join("");
      const nativeToolCalls: ToolCall[] = output.flatMap(item => {
        const call = record(item);
        if (call?.type !== "function_call") return [];
        const name = string(call.name);
        if (!name) throw new Error("OpenAI returned a function tool call without a name");
        return [{ id: string(call.call_id), name, args: parseJsonObject(string(call.arguments) ?? "{}", `OpenAI tool call ${name} arguments`) }];
      });
      return { text, nativeToolCalls, raw: data, finishReason: string(root.status), usage: openAIUsage(root.usage) };
    }
    const choice = record(array(root?.choices)[0]);
    const message = record(choice?.message);
    const nativeToolCalls: ToolCall[] = [];

    for (const rawCall of array(message?.tool_calls)) {
      const call = record(rawCall);
      if (string(call?.type) !== "function") continue;
      const fn = record(call?.function);
      const name = string(fn?.name);
      if (!name)
        throw new Error("OpenAI returned a function tool call without a name");
      const argumentText = string(fn?.arguments) ?? "{}";
      nativeToolCalls.push({
        ...(string(call?.id) ? { id: string(call?.id) } : {}),
        name,
        args: parseJsonObject(
          argumentText,
          `OpenAI tool call ${name} arguments`,
        ),
      });
    }

    const usage = record(root?.usage);
    return {
      text: string(message?.content) ?? "",
      nativeToolCalls,
      raw: data,
      finishReason: string(choice?.finish_reason),
      usage: openAIUsage(usage),
    };
  }

  private baseUrl(model: string): string {
    let base: string;
    if (model.startsWith("deepseek")) {
      base = process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1";
    } else if (model.startsWith("qwen")) {
      base =
        process.env.DASHSCOPE_BASE_URL ||
        process.env.OPENAI_API_URL ||
        "https://coding-intl.dashscope.aliyuncs.com/v1";
    } else {
      base =
        process.env.OPENAI_API_URL ||
        process.env.OPENAI_BASE_URL ||
        "https://api.openai.com/v1";
    }
    return `${base.replace(/\/$/, "")}/chat/completions`;
  }

  private serializeMessage(message: ExtractedMessage): JsonObject {
    if (message.role === "tool") {
      if (!message.toolCallId)
        throw new Error("OpenAI tool-result messages require toolCallId");
      return {
        role: "tool",
        tool_call_id: message.toolCallId,
        content: message.content,
      };
    }

    if (message.role === "assistant" && message.toolCalls?.length) {
      return {
        role: "assistant",
        content: message.content || null,
        tool_calls: message.toolCalls.map((call, index) => ({
          id: call.id || `call_${index}_${call.name}`,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      };
    }

    return { role: message.role, content: message.content };
  }

  private toBody(prepared: PreparedPrompt, model: string): JsonObject {
    prepared = normalizePreparedPrompt(prepared);
    const messages = prepared.messages.map((message) =>
      this.serializeMessage(message),
    );
    if (prepared.system)
      messages.unshift({ role: "system", content: prepared.system });

    const isReasoning = /^o[0-9]/.test(model);
    const body: JsonObject = {
      model,
      messages,
      ...(isReasoning ? {} : { temperature: prepared.temperature ?? 0.1 }),
      ...(isReasoning
        ? { max_completion_tokens: prepared.maxTokens ?? 4000 }
        : { max_tokens: prepared.maxTokens ?? 4000 }),
    };

    if (prepared.nativeTools?.length) {
      body.tools = prepared.nativeTools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: jsonSchemaToJson(tool.parameters),
        },
      }));
      body.tool_choice = "auto";
    }
    return body;
  }
}
