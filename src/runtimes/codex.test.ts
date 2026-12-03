import { EventEmitter } from "node:events";
import { resolve as resolvePath } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, describe, expect, it } from "bun:test";
import { runAgent } from "../agent";
import { isJsxAiError } from "../errors";
import { normalizePromptIR } from "../ir";
import { Fragment, jsx } from "../jsx-runtime";
import { callLLM } from "../llm";
import type { ExtractedMessage } from "../types";
import { __setCodexAppServerLauncherForTests } from "./codex-app-server";
import { callCodexRuntime, type CodexRuntimeOptions } from "./codex";

interface FakeTurn {
  response?: string;
  nativeCalls?: readonly {
    name: string;
    args: Record<string, unknown>;
    id?: string;
  }[];
  deltas?: readonly string[];
  progress?: string;
  items?: readonly Record<string, unknown>[];
  usage?: {
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
    reasoningOutputTokens?: number;
    totalTokens?: number;
  };
  error?: string;
  block?: boolean;
}

interface FakeServerOptions {
  turns: readonly FakeTurn[];
}

class FakeAppServerProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  readonly requests: Array<{ id?: number; method?: string; params?: unknown }> =
    [];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private turn = 0;
  private thread = 0;
  private nextToolRequest = 1000;
  private readonly pendingTools = new Map<number, {
    threadId: string;
    turnId: string;
    item: Record<string, unknown>;
    resume: () => void;
  }>();

  constructor(private readonly options: FakeServerOptions) {
    super();
    this.stdin = new Writable({
      write: (
        chunk: unknown,
        _encoding: unknown,
        callback: (error?: Error | null) => void,
      ) => {
        try {
          this.handleRequest(String(chunk).trim());
          callback();
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
        }
      },
    });
    this.stdin.once("finish", () => this.finish());
  }

  private send(value: unknown): void {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }

  private handleRequest(line: string): void {
    if (!line) return;
    const message = JSON.parse(line) as {
      id?: number;
      method?: string;
      params?: unknown;
    };
    this.requests.push(message);

    if (typeof message.id === "number" && !message.method) {
      const pending = this.pendingTools.get(message.id);
      if (pending) {
        this.pendingTools.delete(message.id);
        this.send({
          method: "item/completed",
          params: {
            threadId: pending.threadId,
            turnId: pending.turnId,
            item: {
              ...pending.item,
              status: "completed",
              success: (message as { result?: { success?: boolean } }).result?.success ?? false,
            },
          },
        });
        pending.resume();
      }
      return;
    }

    if (message.method === "initialize" && typeof message.id === "number") {
      this.send({ id: message.id, result: { codexHome: "C:/fake/.codex" } });
      return;
    }
    if (message.method === "thread/start" && typeof message.id === "number") {
      const threadId = `thread_${++this.thread}`;
      this.send({ id: message.id, result: { thread: { id: threadId } } });
      return;
    }
    if (message.method !== "turn/start" || typeof message.id !== "number")
      return;

    const params = message.params as { threadId?: string } | undefined;
    const threadId = params?.threadId ?? `thread_${this.thread}`;
    const turnId = `turn_${++this.turn}`;
    const config =
      this.options.turns[this.turn - 1] ?? this.options.turns.at(-1);
    if (!config)
      throw new Error(`No fake turn configured for turn ${this.turn}`);

    this.send({
      id: message.id,
      result: { turn: { id: turnId, status: "inProgress" } },
    });
    if (config.block) return;

    queueMicrotask(async () => {
      this.send({ method: "turn/started", params: { threadId, turnId } });
      if (config.progress) {
        this.send({
          method: "item/reasoning/summaryTextDelta",
          params: {
            threadId,
            turnId,
            itemId: `reason_${this.turn}`,
            delta: config.progress,
          },
        });
      }
      if (config.usage) {
        const inputTokens = config.usage.inputTokens ?? 0;
        const cachedInputTokens = config.usage.cachedInputTokens ?? 0;
        const outputTokens = config.usage.outputTokens ?? 0;
        const reasoningOutputTokens = config.usage.reasoningOutputTokens ?? 0;
        this.send({
          method: "thread/tokenUsage/updated",
          params: {
            threadId,
            turnId,
            tokenUsage: {
              last: {
                inputTokens,
                cachedInputTokens,
                outputTokens,
                reasoningOutputTokens,
                totalTokens:
                  config.usage.totalTokens ?? inputTokens + outputTokens,
              },
              total: {},
              modelContextWindow: 200_000,
            },
          },
        });
      }
      if (config.error) {
        this.send({
          method: "error",
          params: {
            threadId,
            turnId,
            willRetry: false,
            error: { message: config.error },
          },
        });
        return;
      }

      for (const item of config.items ?? []) {
        const started = {
          ...item,
          status: item.status === "completed" ? "inProgress" : item.status,
        };
        this.send({
          method: "item/started",
          params: { threadId, turnId, item: started },
        });
        this.send({
          method: "item/completed",
          params: { threadId, turnId, item },
        });
      }

      for (const [index, nativeCall] of (config.nativeCalls ?? []).entries()) {
        const item = {
          id: nativeCall.id ?? `call_${threadId}_${turnId}_${index}`,
          type: "dynamicToolCall",
          tool: nativeCall.name,
          arguments: nativeCall.args,
          status: "inProgress",
        };
        this.send({ method: "item/started", params: { threadId, turnId, item } });
        await new Promise<void>((resume) => {
          const id = this.nextToolRequest++;
          this.pendingTools.set(id, { threadId, turnId, item, resume });
          this.send({
            id,
            method: "item/tool/call",
            params: {
              threadId,
              turnId,
              callId: item.id,
              tool: nativeCall.name,
              arguments: nativeCall.args,
            },
          });
        });
      }

      const response = config.response ?? (config.nativeCalls?.length ? "" : "ok");
      if (response) {
        for (const delta of config.deltas ?? [response]) {
          this.send({
            method: "item/agentMessage/delta",
            params: { threadId, turnId, itemId: `message_${this.turn}`, delta },
          });
        }
        this.send({
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: {
              id: `message_${this.turn}`,
              type: "agentMessage",
              text: response,
            },
          },
        });
      }
      this.send({
        method: "turn/completed",
        params: {
          threadId,
          turn: { id: turnId, status: "completed", items: [] },
        },
      });
    });
  }

  private finish(): void {
    if (this.exitCode !== null) return;
    this.exitCode = 0;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", 0, null);
  }

  kill(): boolean {
    this.finish();
    return true;
  }
}

interface LaunchCapture {
  env?: NodeJS.ProcessEnv;
  args?: string[];
  children: FakeAppServerProcess[];
}

function installFakeServer(
  turns: readonly FakeTurn[],
  capture: LaunchCapture,
): void {
  __setCodexAppServerLauncherForTests((launch, env) => {
    capture.env = env;
    capture.args = launch.args;
    const child = new FakeAppServerProcess({ turns });
    capture.children.push(child);
    return child as unknown as ChildProcessWithoutNullStreams;
  });
}

function prompt() {
  return normalizePromptIR({
    system: "You edit files through host tools.",
    tools: [
      {
        name: "write_file",
        description: "Write a file",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" },
          },
          required: ["path", "content"],
        },
      },
    ],
    messages: [{ role: "user", content: "Create index.html" }],
  });
}

function agentPrompt(history: readonly ExtractedMessage[]) {
  return Fragment({
    children: [
      jsx("system", {
        children: "Use host tools to inspect and finish the task.",
      }),
      jsx("tool", { name: "list_files", description: "List project files" }),
      jsx("tool", {
        name: "done",
        description: "Finish the task",
        children: jsx("param", {
          name: "summary",
          type: "string",
          required: true,
        }),
      }),
      ...history.map((message) =>
        jsx("message", {
          role: message.role,
          toolCalls:
            message.role === "assistant" ? message.toolCalls : undefined,
          toolCallId: message.role === "tool" ? message.toolCallId : undefined,
          toolName: message.role === "tool" ? message.toolName : undefined,
          isError: message.role === "tool" ? message.isError : undefined,
          attachments: message.attachments,
          children: message.content,
        }),
      ),
    ],
  });
}

afterEach(() => {
  __setCodexAppServerLauncherForTests();
  delete process.env.OPENAI_API_KEY;
  delete process.env.CODEX_API_KEY;
  delete process.env.openai_api_key;
  delete process.env.JSX_AI_RUNTIME;
  delete process.env.JSX_AI_MODEL;
});

describe("Codex unified app-server runtime", () => {
  it("round-trips native tools, usage, and auth environment", async () => {
    const capture: LaunchCapture = { children: [] };
    process.env.OPENAI_API_KEY = "must-not-leak";
    process.env.CODEX_API_KEY = "must-not-leak-either";
    process.env.openai_api_key = "must-not-leak-on-windows";
    installFakeServer(
      [
        {
          nativeCalls: [{
            name: "write_file",
            args: { path: "index.html", content: "<canvas></canvas>" },
          }],
          usage: {
            inputTokens: 120,
            cachedInputTokens: 80,
            outputTokens: 25,
            reasoningOutputTokens: 7,
          },
        },
      ],
      capture,
    );

    const result = await callCodexRuntime(prompt(), "gpt-test", {
      codex: { codexPathOverride: "fake-codex" },
    });

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]?.name).toBe("write_file");
    expect(result.toolCalls[0]?.args).toEqual({
      path: "index.html",
      content: "<canvas></canvas>",
    });
    expect(result.toolCalls[0]?.id).toContain("thread_1");
    expect(result.usage).toEqual({
      inputTokens: 120,
      cacheReadTokens: 80,
      outputTokens: 25,
      thinkingTokens: 7,
    });
    expect(result.request?.url).toBe("codex://app-server");
    expect(result.raw).toMatchObject({
      runtime: "codex",
      transport: "app-server",
    });
    expect(capture.args).toEqual(["app-server", "--stdio"]);
    expect(capture.env?.OPENAI_API_KEY).toBeUndefined();
    expect(capture.env?.CODEX_API_KEY).toBeUndefined();
    expect(capture.env?.openai_api_key).toBeUndefined();

    const requests = capture.children[0]?.requests ?? [];
    expect(
      requests.find((request) => request.method === "thread/start")?.params,
    ).toMatchObject({
      model: "gpt-test",
      sandbox: "read-only",
      approvalPolicy: "never",
      ephemeral: true,
    });
    expect(
      requests.find((request) => request.method === "turn/start")?.params,
    ).toMatchObject({
      threadId: "thread_1",
    });
    const dynamicTools = (requests.find((request) => request.method === "thread/start")?.params as {
      dynamicTools?: Record<string, unknown>[];
    })?.dynamicTools ?? [];
    expect(dynamicTools).toHaveLength(1);
    expect(dynamicTools[0]).toMatchObject({
      name: "write_file",
      inputSchema: { type: "object", required: ["path", "content"] },
    });
    expect(dynamicTools[0]?.type).toBeUndefined();
    expect(requests.filter((request) => request.method === "item/tool/call")).toHaveLength(0);
    expect(requests.some((request) => request.id === 1000 && !request.method)).toBe(true);
    expect(capture.children[0]?.exitCode).toBe(0);
  });

  it("can intentionally inherit API-key environment", async () => {
    const capture: LaunchCapture = { children: [] };
    process.env.OPENAI_API_KEY = "inherited";
    installFakeServer(
      [{ response: "ok" }],
      capture,
    );
    const codex: CodexRuntimeOptions = {
      auth: "inherit",
      codexPathOverride: "fake-codex",
    };

    await callCodexRuntime(prompt(), undefined, { codex });
    expect(capture.env?.OPENAI_API_KEY).toBe("inherited");
  });

  it("rejects explicit apiKey so billing mode cannot change silently", async () => {
    await expect(
      callCodexRuntime(prompt(), undefined, {
        apiKey: "sk-explicit",
        codex: { codexPathOverride: "fake-codex" },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("preserves timeout and caller-abort identities", async () => {
    const timeoutCapture: LaunchCapture = { children: [] };
    installFakeServer([{ block: true }], timeoutCapture);
    await expect(
      callCodexRuntime(prompt(), undefined, {
        timeoutMs: 1,
        codex: { codexPathOverride: "fake-codex" },
      }),
    ).rejects.toMatchObject({ code: "REQUEST_TIMEOUT" });

    const abortCapture: LaunchCapture = { children: [] };
    installFakeServer([{ block: true }], abortCapture);
    const controller = new AbortController();
    controller.abort("stop-now");
    await expect(
      callCodexRuntime(prompt(), undefined, {
        signal: controller.signal,
        codex: { codexPathOverride: "fake-codex" },
      }),
    ).rejects.toMatchObject({ code: "ABORTED" });
  });

  it("does not add an authentication hint to unrelated runtime errors", async () => {
    const capture: LaunchCapture = { children: [] };
    installFakeServer([{ error: "worker crashed" }], capture);

    try {
      await callCodexRuntime(prompt(), undefined, {
        codex: { codexPathOverride: "fake-codex" },
      });
      throw new Error("expected runtime failure");
    } catch (error) {
      expect(isJsxAiError(error, "RUNTIME_ERROR")).toBe(true);
      expect(error instanceof Error ? error.message : String(error)).toContain(
        "worker crashed",
      );
      expect(
        error instanceof Error ? error.message : String(error),
      ).not.toContain("codex login");
    }
  });

  it("rejects undeclared tools returned by Codex", async () => {
    const capture: LaunchCapture = { children: [] };
    installFakeServer(
      [
        {
          nativeCalls: [{ name: "shell", args: {} }],
        },
      ],
      capture,
    );

    await expect(
      callCodexRuntime(prompt(), undefined, {
        codex: { codexPathOverride: "fake-codex" },
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("routes callLLM through Codex from environment without requiring an API key or model", async () => {
    const capture: LaunchCapture = { children: [] };
    process.env.JSX_AI_RUNTIME = "codex";
    installFakeServer(
      [{ response: "from env" }],
      capture,
    );

    const result = await callLLM(
      jsx("message", { role: "user", children: "Say hello" }),
      {
        codex: { codexPathOverride: "fake-codex" },
      },
    );

    expect(result.text).toBe("from env");
    expect(result.request?.url).toBe("codex://app-server");
    const threadStart = capture.children[0]?.requests.find(
      (request) => request.method === "thread/start",
    );
    expect(threadStart?.params).not.toMatchObject({
      model: expect.any(String),
    });
  });

  it("forwards progress, reuses one thread within runAgent, sends deltas, and closes the process", async () => {
    const capture: LaunchCapture = { children: [] };
    process.env.JSX_AI_RUNTIME = "codex";
    installFakeServer(
      [
        {
          nativeCalls: [{ name: "list_files", args: {} }],
          response: "I will inspect the project.",
          progress: "Inspecting the project structure",
          items: [
            {
              id: "image_1",
              type: "imageGeneration",
              status: "completed",
              revisedPrompt: "A tiny test sprite",
              result: "aGVsbG8=",
              savedPath: "C:/fake/.codex/generated_images/image_1.png",
            },
          ],
          usage: {
            inputTokens: 100,
            cachedInputTokens: 40,
            outputTokens: 10,
            reasoningOutputTokens: 2,
          },
        },
        {
          nativeCalls: [{ name: "done", args: { summary: "complete" } }],
          response: "The project is ready.",
          usage: {
            inputTokens: 130,
            cachedInputTokens: 90,
            outputTokens: 12,
            reasoningOutputTokens: 1,
          },
        },
      ],
      capture,
    );
    const progress: string[] = [];

    const result = await runAgent({
      history: [{ role: "user", content: "Build it" }],
      buildPrompt: (history) => agentPrompt(history),
      callOptions: { codex: { codexPathOverride: "fake-codex" } },
      executeTool: (call) =>
        call.name === "list_files" ? '["index.html"]' : "done",
      isComplete: (response) =>
        response.toolCalls.some((call) => call.name === "done"),
      onEvent: (event) => {
        if (event.type === "runtime_progress")
          progress.push(`${event.progress.kind}:${event.progress.message}`);
      },
      maxSteps: 3,
    });

    expect(result.reason).toBe("completed");
    expect(capture.children).toHaveLength(1);
    const requests = capture.children[0]?.requests ?? [];
    expect(
      requests.filter((request) => request.method === "thread/start"),
    ).toHaveLength(1);
    const turns = requests.filter((request) => request.method === "turn/start");
    expect(turns).toHaveLength(2);
    const firstInput = JSON.stringify(turns[0]?.params);
    const secondInput = JSON.stringify(turns[1]?.params);
    // The canonical tools are registered once on thread/start, not repeated
    // as an applicationTools envelope inside every turn input.
    expect(firstInput).not.toContain("applicationTools");
    expect(JSON.stringify(requests.find((request) => request.method === "thread/start")?.params)).toContain("dynamicTools");
    expect(firstInput).toContain("Build it");
    expect(secondInput).toContain("index.html");
    expect(secondInput).not.toContain("applicationTools");
    expect(secondInput).not.toContain("Build it");
    expect(result.steps[0]?.response.request?.body.bridgeMode).toBe("initial");
    expect(result.steps[1]?.response.request?.body.bridgeMode).toBe("delta");
    expect(
      progress.some((message) =>
        message.includes("Inspecting the project structure"),
      ),
    ).toBe(true);
    expect(progress).toContain("activity:Codex image generation started");
    expect(
      progress.some((message) =>
        message.includes("status:Codex image generation completed"),
      ),
    ).toBe(true);
    expect(capture.children[0]?.exitCode).toBe(0);
  });

  it("feeds tool-result image attachments into the next Codex turn without resending old images", async () => {
    const capture: LaunchCapture = { children: [] };
    process.env.JSX_AI_RUNTIME = "codex";
    installFakeServer(
      [
        {
          response: "I will inspect the screenshot.",
          nativeCalls: [{ name: "list_files", args: {} }],
        },
        {
          response: "I saw the screenshot; I need one more text observation.",
          nativeCalls: [{ name: "list_files", args: {} }],
        },
        {
          response: "I can see the running game.",
          nativeCalls: [{ name: "done", args: { summary: "seen" } }],
        },
      ],
      capture,
    );

    const imagePath = ".agent/screenshots/game.png";
    let listCalls = 0;
    const result = await runAgent({
      history: [{ role: "user", content: "Inspect the game" }],
      buildPrompt: (history) => agentPrompt(history),
      callOptions: {
        codex: {
          codexPathOverride: "fake-codex",
          workingDirectory: process.cwd(),
        },
      },
      executeTool: (call) => {
        if (call.name !== "list_files") return "done";
        listCalls++;
        return listCalls === 1
          ? {
              content: "Current game screenshot.",
              attachments: [
                { type: "image", path: imagePath, mimeType: "image/png" },
              ],
            }
          : {
              content:
                "No new screenshot; continue from the previous visual observation.",
            };
      },
      isComplete: (response) =>
        response.toolCalls.some((call) => call.name === "done"),
      maxSteps: 3,
    });

    expect(result.reason).toBe("completed");
    const turns =
      capture.children[0]?.requests.filter(
        (request) => request.method === "turn/start",
      ) ?? [];
    expect(turns).toHaveLength(3);
    const firstInput =
      (turns[0]?.params as { input?: unknown[] } | undefined)?.input ?? [];
    const secondInput =
      (turns[1]?.params as { input?: unknown[] } | undefined)?.input ?? [];
    const thirdInput =
      (turns[2]?.params as { input?: unknown[] } | undefined)?.input ?? [];
    expect(firstInput).toHaveLength(1);
    expect(secondInput).toContainEqual({
      type: "localImage",
      path: resolvePath(process.cwd(), imagePath),
    });
    expect(thirdInput).toHaveLength(1);
    expect(result.steps[1]?.response.request?.body.bridgeAttachmentsSent).toBe(
      1,
    );
    expect(result.steps[1]?.response.request?.body.bridgeAttachmentsTotal).toBe(
      1,
    );
    expect(result.steps[2]?.response.request?.body.bridgeAttachmentsSent).toBe(
      0,
    );
    expect(result.steps[2]?.response.request?.body.bridgeAttachmentsTotal).toBe(
      1,
    );
  });

  it("streams only assistant text while native tool calls stay atomic", async () => {
    const capture: LaunchCapture = { children: [] };
    process.env.JSX_AI_RUNTIME = "codex";
    const response = "I’ll inspect the file, then update it.";
    installFakeServer(
      [{
        response,
        nativeCalls: [{
          name: "list_files",
          args: { path: "game.js", content: "SECRET_TOOL_PAYLOAD_123456789" },
        }],
        deltas: [response.slice(0, 17), response.slice(17)],
      }],
      capture,
    );

    const deltas: string[] = [];
    const progress: string[] = [];
    let executed = false;
    const result = await runAgent({
      history: [{ role: "user", content: "Inspect" }],
      buildPrompt: (history) => agentPrompt(history),
      callOptions: { codex: { codexPathOverride: "fake-codex" } },
      executeTool: () => {
        expect(progress.at(-1)).toBe("tool_ready:list_files");
        executed = true;
        return "listed";
      },
      maxSteps: 1,
      onEvent: (event) => {
        if (event.type === "text_delta") deltas.push(event.delta);
        if (event.type === "tool_progress") {
          expect(executed).toBe(false);
          const tool = event.progress;
          if (tool.type === "tool_detected")
            progress.push(`tool_detected:${tool.name}`);
          if (tool.type === "field_delta")
            progress.push(`field_delta:${tool.path.join(".")}`);
          if (tool.type === "field_ready")
            progress.push(`field_ready:${tool.path.join(".")}`);
          if (tool.type === "tool_ready")
            progress.push(`tool_ready:${tool.call.name}`);
        }
      },
    });

    expect(deltas.join("")).toBe(response);
    expect(deltas.join("")).not.toContain("list_files");
    expect(deltas.join("")).not.toContain("SECRET_TOOL_PAYLOAD");
    expect(progress[0]).toBe("tool_detected:list_files");
    expect(progress).toContain("field_ready:path");
    expect(progress).toContain("field_ready:content");
    // Native JSON-RPC provides complete argument objects, never partial chunks.
    expect(progress.some((entry) => entry.startsWith("field_delta:"))).toBe(false);
    expect(progress.at(-1)).toBe("tool_ready:list_files");
    expect(executed).toBe(true);
    expect(result.steps[0]?.response.toolCalls[0]?.name).toBe("list_files");
  });

  it("scopes native Codex process/thread reuse to one runAgent invocation", async () => {
    const capture: LaunchCapture = { children: [] };
    process.env.JSX_AI_RUNTIME = "codex";
    installFakeServer(
      [{ response: "idle" }],
      capture,
    );

    const run = () =>
      runAgent({
        history: [{ role: "user", content: "Inspect" }],
        buildPrompt: (history) => agentPrompt(history),
        callOptions: { codex: { codexPathOverride: "fake-codex" } },
        executeTool: () => "unused",
        maxSteps: 1,
      });

    await run();
    await run();
    expect(capture.children).toHaveLength(2);
    expect(capture.children.every((child) => child.exitCode === 0)).toBe(true);
  });
});
