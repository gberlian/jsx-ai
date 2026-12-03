import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { JsxAiError } from "../errors";
import type { RuntimeProgress } from "../internal/agent-runtime";
import type { JsonObject } from "../types";
import { JSX_AI_VERSION } from "../version";
import {
  codexEnvironment,
  codexUsage,
  codexOperationSignal,
  throwCodexOperationError,
  type CodexRuntimeCallOptions,
  type CodexRuntimeOptions,
} from "./codex-common";

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

interface RpcNotification {
  method: string;
  params?: unknown;
}

interface RpcServerRequest extends RpcNotification {
  id: number | string;
}

type RpcServerRequestHandler = (request: RpcServerRequest) => Promise<unknown>;

interface CodexLaunch {
  command: string;
  args: string[];
}

export interface CodexAppServerUsage {
  inputTokens: number;
  cachedInputTokens: number;
  /** Provider-neutral alias for cachedInputTokens. */
  cacheReadTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  modelContextWindow?: number;
}

export interface CodexAppServerStreamStats {
  events: number;
  progressEvents: number;
  firstEventMs?: number;
  firstStatusMs?: number;
  durationMs: number;
}

export interface CodexAppServerTurn {
  id: string;
  finalResponse: string;
  items: unknown[];
  usage?: CodexAppServerUsage;
  stream: CodexAppServerStreamStats;
}

export type CodexAppServerInput =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "localImage"; readonly path: string };

export type CodexDynamicToolSpec = JsonObject & {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly deferLoading?: boolean;
};

export interface CodexDynamicToolCall {
  readonly threadId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly tool: string;
  readonly namespace?: string | null;
  readonly arguments: unknown;
}

export type CodexDynamicToolCallOutputContentItem =
  | { readonly type: "inputText"; readonly text: string }
  | { readonly type: "inputImage"; readonly imageUrl: string }
  | { readonly type: "inputAudio"; readonly audioUrl: string };

export interface CodexDynamicToolCallResponse {
  readonly success: boolean;
  readonly contentItems: readonly CodexDynamicToolCallOutputContentItem[];
}

function appServerInput(
  input: string | readonly CodexAppServerInput[],
): JsonObject[] {
  const items =
    typeof input === "string"
      ? [{ type: "text" as const, text: input }]
      : [...input];
  if (items.length === 0) {
    throw new JsxAiError(
      "INVALID_ARGUMENT",
      "Codex app-server turn input must not be empty",
    );
  }
  return items.map((item, index) => {
    if (item.type === "text") {
      if (!item.text)
        throw new JsxAiError(
          "INVALID_ARGUMENT",
          `Codex turn input[${index}] text must not be empty`,
        );
      return { type: "text", text: item.text } as JsonObject;
    }
    if (!item.path)
      throw new JsxAiError(
        "INVALID_ARGUMENT",
        `Codex turn input[${index}] localImage path must not be empty`,
      );
    return { type: "localImage", path: item.path } as JsonObject;
  });
}

export interface CodexAppServerTurnOptions extends CodexRuntimeCallOptions {
  outputSchema?: JsonObject;
  onProgress?: (progress: RuntimeProgress) => void | Promise<void>;
  onTextDelta?: (delta: string) => void | Promise<void>;
  onDynamicToolCall?: (
    call: CodexDynamicToolCall,
  ) => CodexDynamicToolCallResponse | Promise<CodexDynamicToolCallResponse>;
}

type AppServerLauncher = (
  launch: CodexLaunch,
  env: NodeJS.ProcessEnv,
) => ChildProcessWithoutNullStreams;

const defaultLauncher: AppServerLauncher = (launch, env) =>
  spawn(launch.command, launch.args, {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

let appServerLauncher: AppServerLauncher = defaultLauncher;

/** Internal test seam; not re-exported from the package root. */
export function __setCodexAppServerLauncherForTests(
  launcher?: AppServerLauncher,
): void {
  appServerLauncher = launcher ?? defaultLauncher;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rpcError(value: unknown): Error {
  if (!isRecord(value)) return new Error("Codex app-server request failed");
  return new Error(
    typeof value.message === "string"
      ? value.message
      : "Codex app-server request failed",
  );
}

class NotificationQueue {
  private readonly values: RpcNotification[] = [];
  private readonly waiters: Array<{
    resolve(value: RpcNotification): void;
    reject(error: unknown): void;
  }> = [];
  private closed = false;
  private terminalError: unknown;

  push(value: RpcNotification): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve(value);
      return;
    }
    this.values.push(value);
  }

  fail(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.terminalError = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  next(): Promise<RpcNotification> {
    const value = this.values.shift();
    if (value) return Promise.resolve(value);
    if (this.closed) {
      return Promise.reject(
        this.terminalError ?? new Error("Codex app-server closed"),
      );
    }
    return new Promise<RpcNotification>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }
}

class CodexAppServerClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly notifications = new NotificationQueue();
  private serverRequestHandler?: RpcServerRequestHandler;
  private nextId = 1;
  private stderr = "";
  private closed = false;

  constructor(launch: CodexLaunch, env: NodeJS.ProcessEnv) {
    this.child = appServerLauncher(launch, env);
    const stdout = createInterface({ input: this.child.stdout });
    stdout.on("line", (line) => this.handleLine(line));

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr = `${this.stderr}${String(chunk)}`.slice(-12_000);
    });

    this.child.once("error", (error) => this.fail(error));
    this.child.once("exit", (code, signal) => {
      if (this.closed) return;
      const details = this.stderr.trim();
      const suffix = details ? `\n${details}` : "";
      this.fail(
        new Error(
          `Codex app-server exited before the turn completed (code=${code ?? "null"}, signal=${signal ?? "null"}).${suffix}`,
        ),
      );
    });
  }

  private write(value: unknown): void {
    if (this.closed || this.child.stdin.destroyed) {
      throw new Error("Codex app-server stdin is closed");
    }
    this.child.stdin.write(`${JSON.stringify(value)}\n`);
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    if (typeof parsed.method === "string") {
      if (typeof parsed.id === "number" || typeof parsed.id === "string") {
        const request: RpcServerRequest = {
          id: parsed.id,
          method: parsed.method,
          ...(parsed.params !== undefined ? { params: parsed.params } : {}),
        };
        const handler = this.serverRequestHandler;
        if (!handler) {
          // Approval policy defaults to never, so any request not explicitly
          // handled by the active turn is a protocol/configuration error.
          this.write({
            id: parsed.id,
            error: {
              code: -32601,
              message: `jsx-ai does not service Codex client request ${parsed.method}`,
            },
          });
          return;
        }

        void Promise.resolve(handler(request)).then(
          (result) => {
            try {
              this.write({ id: parsed.id, result });
            } catch {
              // The runtime may have been closed while the handler was running.
            }
          },
          (error) => {
            try {
              this.write({
                id: parsed.id,
                error: {
                  code: -32603,
                  message:
                    error instanceof Error
                      ? error.message
                      : "jsx-ai failed to service Codex client request",
                },
              });
            } catch {
              // Preserve the original handler failure.
            }
            // Wakes a turn that otherwise may await notifications indefinitely
            // after a rejected server-to-client tool request.
            this.notifications.push({ method: "jsx-ai/internal-tool-error" });
          },
        );
        return;
      }
      this.notifications.push({
        method: parsed.method,
        ...(parsed.params !== undefined ? { params: parsed.params } : {}),
      });
      return;
    }

    if (typeof parsed.id !== "number") return;
    const pending = this.pending.get(parsed.id);
    if (!pending) return;
    this.pending.delete(parsed.id);

    if (parsed.error !== undefined) {
      pending.reject(rpcError(parsed.error));
      return;
    }
    pending.resolve(parsed.result);
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.notifications.fail(error);
  }

  request(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    try {
      this.write({ id, method, ...(params !== undefined ? { params } : {}) });
    } catch (error) {
      this.pending.delete(id);
      throw error;
    }
    return promise;
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, ...(params !== undefined ? { params } : {}) });
  }

  nextNotification(): Promise<RpcNotification> {
    return this.notifications.next();
  }

  setServerRequestHandler(handler?: RpcServerRequestHandler): void {
    this.serverRequestHandler = handler;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.child.stdin.end();
    const exited = new Promise<void>((resolve) =>
      this.child.once("exit", () => resolve()),
    );
    await Promise.race([
      exited,
      new Promise<void>((resolve) => setTimeout(resolve, 500)),
    ]);
    if (this.child.exitCode === null && this.child.signalCode === null)
      this.child.kill();
    for (const pending of this.pending.values())
      pending.reject(new Error("Codex app-server closed"));
    this.pending.clear();
    this.notifications.fail(new Error("Codex app-server closed"));
  }
}

function findCodexLaunch(options?: CodexRuntimeOptions): CodexLaunch {
  if (options?.codexPathOverride) {
    return {
      command: options.codexPathOverride,
      args: ["app-server", "--stdio"],
    };
  }

  const localRequire = createRequire(import.meta.url);
  let directError: unknown;
  try {
    const cliEntry = localRequire.resolve("@openai/codex/bin/codex.js");
    return {
      command: process.execPath,
      args: [cliEntry, "app-server", "--stdio"],
    };
  } catch (error) {
    directError = error;
  }

  // Backward compatibility for jsx-ai 0.14 installations that installed only
  // @openai/codex-sdk. The published SDK depends on @openai/codex, so resolve
  // the CLI from the SDK package scope when it is not hoisted to our scope.
  try {
    const sdkEntry = localRequire.resolve("@openai/codex-sdk");
    const sdkRequire = createRequire(sdkEntry);
    const cliEntry = sdkRequire.resolve("@openai/codex/bin/codex.js");
    return {
      command: process.execPath,
      args: [cliEntry, "app-server", "--stdio"],
    };
  } catch (sdkError) {
    throw new JsxAiError(
      "MISSING_RUNTIME_DEPENDENCY",
      "Codex runtime requires `@openai/codex`. Install it, then authenticate with `bunx @openai/codex login` (or `codex login`).",
      { cause: directError ?? sdkError },
    );
  }
}

function threadConfig(options?: CodexRuntimeOptions): JsonObject {
  const workspaceWrite: JsonObject = {
    network_access: options?.networkAccessEnabled ?? false,
    ...(options?.additionalDirectories?.length
      ? { writable_roots: [...options.additionalDirectories] }
      : {}),
  };

  return {
    web_search: options?.webSearchMode ?? "disabled",
    sandbox_workspace_write: workspaceWrite,
  };
}

function threadIdFromResponse(value: unknown): string {
  if (
    !isRecord(value) ||
    !isRecord(value.thread) ||
    typeof value.thread.id !== "string"
  ) {
    throw new JsxAiError(
      "INVALID_RESPONSE",
      "Codex app-server thread/start returned no thread id",
    );
  }
  return value.thread.id;
}

function turnIdFromResponse(value: unknown): string {
  if (
    !isRecord(value) ||
    !isRecord(value.turn) ||
    typeof value.turn.id !== "string"
  ) {
    throw new JsxAiError(
      "INVALID_RESPONSE",
      "Codex app-server turn/start returned no turn id",
    );
  }
  return value.turn.id;
}

function matchingIds(
  params: unknown,
  threadId: string,
  turnId: string,
): params is Record<string, unknown> {
  return (
    isRecord(params) && params.threadId === threadId && params.turnId === turnId
  );
}

function dynamicToolCallFromParams(
  params: unknown,
  expectedThreadId: string,
): CodexDynamicToolCall {
  if (
    !isRecord(params) ||
    params.threadId !== expectedThreadId ||
    typeof params.turnId !== "string" ||
    typeof params.callId !== "string" ||
    typeof params.tool !== "string"
  ) {
    throw new JsxAiError(
      "INVALID_RESPONSE",
      "Codex app-server item/tool/call request was malformed",
    );
  }
  return {
    threadId: expectedThreadId,
    turnId: params.turnId,
    callId: params.callId,
    tool: params.tool,
    ...(typeof params.namespace === "string" || params.namespace === null
      ? { namespace: params.namespace as string | null }
      : {}),
    arguments: params.arguments,
  };
}

function completedAgentText(
  params: unknown,
  threadId: string,
  turnId: string,
): string | undefined {
  if (!matchingIds(params, threadId, turnId) || !isRecord(params.item))
    return undefined;
  const item = params.item;
  if (item.type !== "agentMessage" || typeof item.text !== "string")
    return undefined;
  return item.text;
}

function turnCompletion(
  params: unknown,
  threadId: string,
  turnId: string,
): { done: boolean; error?: string } {
  if (
    !isRecord(params) ||
    params.threadId !== threadId ||
    !isRecord(params.turn)
  ) {
    return { done: false };
  }
  const turn = params.turn;
  if (turn.id !== turnId) return { done: false };
  const status = typeof turn.status === "string" ? turn.status : "completed";
  if (status === "completed") return { done: true };
  const error =
    isRecord(turn.error) && typeof turn.error.message === "string"
      ? turn.error.message
      : `Codex turn ended with status ${status}`;
  return { done: true, error };
}

function usageFromNotification(params: unknown, threadId: string, turnId: string) {
  if (!matchingIds(params, threadId, turnId) || !isRecord(params.tokenUsage)) return undefined;
  const { last, total, modelContextWindow } = params.tokenUsage;
  const window = typeof modelContextWindow === "number" ? { modelContextWindow } : {};
  const normalize = (value: unknown): CodexAppServerUsage | undefined => {
    const parsed = codexUsage(value);
    if (!parsed) return undefined;
    return { ...parsed, cacheReadTokens: parsed.cachedInputTokens, ...window };
  };
  return {
    last: normalize(last),
    total: isRecord(total) && (typeof total.inputTokens === "number" || typeof total.input_tokens === "number")
      ? normalize(total)
      : undefined,
  };
}

function combineUsage(a: CodexAppServerUsage | undefined, b: CodexAppServerUsage, subtract = false): CodexAppServerUsage {
  const result = { ...b };
  for (const key of ["inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"] as const) {
    result[key] = subtract ? Math.max(0, b[key] - (a?.[key] ?? 0)) : b[key] + (a?.[key] ?? 0);
  }
  result.cacheReadTokens = result.cachedInputTokens;
  return result;
}

function itemFromCompleted(
  params: unknown,
  threadId: string,
  turnId: string,
): unknown | undefined {
  if (!matchingIds(params, threadId, turnId) || !isRecord(params.item))
    return undefined;
  return params.item;
}

function conciseText(value: unknown, limit = 220): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length <= limit
    ? text
    : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

function progressFromNotification(
  event: RpcNotification,
  startedAt: number,
): RuntimeProgress | undefined {
  const elapsedMs = Date.now() - startedAt;
  const params = isRecord(event.params) ? event.params : undefined;

  if (event.method === "turn/started") {
    return {
      runtime: "codex",
      kind: "activity",
      message: "Codex turn started",
      elapsedMs,
    };
  }

  if (event.method === "warning") {
    const message = conciseText(params?.message);
    if (!message) return undefined;
    return { runtime: "codex", kind: "warning", message, elapsedMs };
  }

  if (event.method === "configWarning") {
    const message = conciseText(params?.summary ?? params?.details);
    if (!message) return undefined;
    return { runtime: "codex", kind: "warning", message, elapsedMs };
  }

  if (event.method === "item/reasoning/summaryTextDelta") {
    const message = conciseText(params?.delta);
    if (!message) return undefined;
    return {
      runtime: "codex",
      kind: "status",
      message,
      itemType: "reasoning",
      elapsedMs,
    };
  }

  if (event.method === "item/plan/delta") {
    const message = conciseText(params?.delta);
    if (!message) return undefined;
    return {
      runtime: "codex",
      kind: "status",
      message,
      itemType: "plan",
      elapsedMs,
    };
  }

  if (event.method === "item/started" && isRecord(params?.item)) {
    const item = params.item;
    const itemType = typeof item.type === "string" ? item.type : undefined;
    const labels: Record<string, string> = {
      commandExecution: "Codex command started",
      fileChange: "Codex file-change item started",
      webSearch: "Codex web search started",
      imageGeneration: "Codex image generation started",
      imageView: "Codex image inspection started",
      mcpToolCall: "Codex MCP tool call started",
    };
    const message = itemType ? labels[itemType] : undefined;
    if (!message) return undefined;
    return { runtime: "codex", kind: "activity", message, itemType, elapsedMs };
  }

  if (event.method === "item/completed" && isRecord(params?.item)) {
    const item = params.item;
    if (item.type === "imageGeneration") {
      const status =
        typeof item.status === "string" ? item.status : "completed";
      const savedPath = conciseText(item.savedPath, 180);
      if (status === "completed") {
        return {
          runtime: "codex",
          kind: "status",
          message: savedPath
            ? `Codex image generation completed: ${savedPath}`
            : "Codex image generation completed",
          itemType: "imageGeneration",
          elapsedMs,
        };
      }
      return {
        runtime: "codex",
        kind: "warning",
        message: `Codex image generation ${status}`,
        itemType: "imageGeneration",
        elapsedMs,
      };
    }
  }

  return undefined;
}

class AsyncTextQueue implements AsyncIterable<string> {
  private readonly values: string[] = [];
  private readonly waiters: Array<{
    resolve(value: IteratorResult<string>): void;
    reject(error: unknown): void;
  }> = [];
  private done = false;
  private error: unknown;

  push(value: string): void {
    if (this.done || !value) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value, done: false });
      return;
    }
    this.values.push(value);
  }

  close(): void {
    if (this.done) return;
    this.done = true;
    for (const waiter of this.waiters.splice(0))
      waiter.resolve({ value: undefined, done: true });
  }

  fail(error: unknown): void {
    if (this.done) return;
    this.done = true;
    this.error = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: () => {
        const value = this.values.shift();
        if (value !== undefined) return Promise.resolve({ value, done: false });
        if (this.error !== undefined) return Promise.reject(this.error);
        if (this.done) return Promise.resolve({ value: undefined, done: true });
        return new Promise<IteratorResult<string>>((resolve, reject) => {
          this.waiters.push({ resolve, reject });
        });
      },
    };
  }
}

export class CodexAppServerRuntime {
  private readonly client: CodexAppServerClient;
  private readonly threadUsage = new Map<string, CodexAppServerUsage>();
  private closed = false;

  private constructor(client: CodexAppServerClient) {
    this.client = client;
  }

  static async create(
    options?: CodexRuntimeCallOptions,
  ): Promise<CodexAppServerRuntime> {
    const client = new CodexAppServerClient(
      findCodexLaunch(options?.codex),
      codexEnvironment(options?.codex, options?.apiKey),
    );
    try {
      await client.request("initialize", {
        clientInfo: {
          name: "jsx-ai",
          title: "jsx-ai",
          version: JSX_AI_VERSION,
        },
        capabilities: {
          experimentalApi: true,
        },
      });
      client.notify("initialized", {});
      return new CodexAppServerRuntime(client);
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  async startThread(
    model: string | undefined,
    options?: CodexRuntimeOptions,
    ephemeral = true,
    dynamicTools?: readonly CodexDynamicToolSpec[],
  ): Promise<CodexAppServerThread> {
    if (this.closed) throw new Error("Codex app-server runtime is closed");
    const result = await this.client.request("thread/start", {
      ...(model ? { model } : {}),
      ...(options?.workingDirectory ? { cwd: options.workingDirectory } : {}),
      sandbox: options?.sandboxMode ?? "read-only",
      approvalPolicy: options?.approvalPolicy ?? "never",
      config: threadConfig(options),
      ephemeral,
      ...(dynamicTools?.length ? { dynamicTools } : {}),
    });
    return new CodexAppServerThread(
      this,
      threadIdFromResponse(result),
      options,
    );
  }

  async runTurn(
    threadId: string,
    input: string | readonly CodexAppServerInput[],
    runtimeOptions: CodexRuntimeOptions | undefined,
    options: CodexAppServerTurnOptions = {},
  ): Promise<CodexAppServerTurn> {
    if (this.closed) throw new Error("Codex app-server runtime is closed");
    const operation = codexOperationSignal(options.timeoutMs, options.signal);
    const closeOnAbort = () => void this.close();
    operation.signal.addEventListener("abort", closeOnAbort, { once: true });
    const startedAt = Date.now();
    let dynamicToolCallCount = 0;
    let serverRequestError: unknown;

    this.client.setServerRequestHandler(
      options.onDynamicToolCall
        ? async (request) => {
            if (request.method !== "item/tool/call") {
              throw new JsxAiError(
                "RUNTIME_ERROR",
                `jsx-ai does not service Codex client request ${request.method}`,
              );
            }
            const call = dynamicToolCallFromParams(request.params, threadId);
            dynamicToolCallCount++;
            try {
              return await options.onDynamicToolCall!(call);
            } catch (error) {
              serverRequestError ??= error;
              throw error;
            }
          }
        : undefined,
    );

    try {
      const turnResult = await this.client.request("turn/start", {
        threadId,
        input: appServerInput(input),
        ...(runtimeOptions?.modelReasoningEffort
          ? { effort: runtimeOptions.modelReasoningEffort }
          : {}),
        ...(options.outputSchema ? { outputSchema: options.outputSchema } : {}),
      });
      const turnId = turnIdFromResponse(turnResult);
      const items: unknown[] = [];
      let finalResponse = "";
      let deltaText = "";
      let usage: CodexAppServerUsage | undefined;
      const baseline = this.threadUsage.get(threadId);
      let events = 0;
      let progressEvents = 0;
      let firstEventMs: number | undefined;
      let firstStatusMs: number | undefined;

      while (true) {
        if (operation.signal.aborted) throw operation.signal.reason;
        const event = await this.client.nextNotification();
        if (serverRequestError !== undefined) throw serverRequestError;
        events++;
        const elapsedMs = Date.now() - startedAt;
        firstEventMs ??= elapsedMs;

        if (
          event.method === "item/agentMessage/delta" &&
          matchingIds(event.params, threadId, turnId)
        ) {
          const delta =
            isRecord(event.params) && typeof event.params.delta === "string"
              ? event.params.delta
              : "";
          if (delta) {
            deltaText += delta;
            await options.onTextDelta?.(delta);
          }
          continue;
        }

        if (event.method === "thread/tokenUsage/updated") {
          const update = usageFromNotification(event.params, threadId, turnId);
          if (update?.total) {
            usage = combineUsage(baseline, update.total, true);
            this.threadUsage.set(threadId, update.total);
          } else if (update?.last) {
            usage = combineUsage(usage, update.last);
          }
          continue;
        }

        if (event.method === "item/completed") {
          const item = itemFromCompleted(event.params, threadId, turnId);
          if (item !== undefined) items.push(item);
          finalResponse =
            completedAgentText(event.params, threadId, turnId) ?? finalResponse;
        }

        if (
          event.method === "error" &&
          matchingIds(event.params, threadId, turnId)
        ) {
          if (isRecord(event.params) && event.params.willRetry === true)
            continue;
          const message =
            isRecord(event.params) &&
            isRecord(event.params.error) &&
            typeof event.params.error.message === "string"
              ? event.params.error.message
              : "Codex app-server turn failed";
          throw new Error(message);
        }

        const progress = progressFromNotification(event, startedAt);
        if (progress) {
          progressEvents++;
          if (progress.kind === "status") firstStatusMs ??= progress.elapsedMs;
          await options.onProgress?.(progress);
        }

        if (event.method === "turn/completed") {
          const completion = turnCompletion(event.params, threadId, turnId);
          if (!completion.done) continue;
          if (completion.error) throw new Error(completion.error);
          const response = finalResponse || deltaText;
          if (!response && dynamicToolCallCount === 0) {
            throw new JsxAiError(
              "INVALID_RESPONSE",
              "Codex app-server turn completed without an agent message",
            );
          }
          return {
            id: turnId,
            finalResponse: response,
            items,
            ...(usage ? { usage } : {}),
            stream: {
              events,
              progressEvents,
              ...(firstEventMs !== undefined ? { firstEventMs } : {}),
              ...(firstStatusMs !== undefined ? { firstStatusMs } : {}),
              durationMs: Date.now() - startedAt,
            },
          };
        }
      }
    } catch (error) {
      throwCodexOperationError(error, operation, options.signal);
    } finally {
      this.client.setServerRequestHandler(undefined);
      operation.signal.removeEventListener("abort", closeOnAbort);
      operation.cleanup();
    }
  }

  async *streamTextTurn(
    threadId: string,
    input: string,
    runtimeOptions: CodexRuntimeOptions | undefined,
    options: CodexRuntimeCallOptions = {},
  ): AsyncGenerator<string> {
    const queue = new AsyncTextQueue();
    let streamedText = "";
    const turn = this.runTurn(threadId, input, runtimeOptions, {
      ...options,
      onTextDelta: (delta) => {
        streamedText += delta;
        queue.push(delta);
      },
    }).then(
      (result) => {
        // Older/alternate Codex builds may expose only item/completed.
        if (!streamedText && result.finalResponse)
          queue.push(result.finalResponse);
        queue.close();
        return result;
      },
      (error) => {
        queue.fail(error);
        throw error;
      },
    );

    try {
      for await (const chunk of queue) yield chunk;
      await turn;
    } finally {
      // Absorb the background promise if the consumer stops iteration early.
      // The owner closes the runtime, which cancels any still-running turn.
      await turn.catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.client.close();
  }
}

export class CodexAppServerThread {
  constructor(
    private readonly runtime: CodexAppServerRuntime,
    readonly id: string,
    private readonly options?: CodexRuntimeOptions,
  ) {}

  run(
    input: string | readonly CodexAppServerInput[],
    options?: CodexAppServerTurnOptions,
  ): Promise<CodexAppServerTurn> {
    return this.runtime.runTurn(this.id, input, this.options, options);
  }

  streamText(
    input: string,
    options?: CodexRuntimeCallOptions,
  ): AsyncGenerator<string> {
    return this.runtime.streamTextTurn(this.id, input, this.options, options);
  }
}
