import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { expect, it } from "bun:test";
import {
  CodexAppServerRuntime,
  __setCodexAppServerLauncherForTests,
  type CodexDynamicToolCall,
  type CodexDynamicToolSpec,
} from "../src/runtimes/codex-app-server";

const threadId = "thread_board";
const turnId = "turn_board";
const prompt = "Inspect the board files and move card C-1 to done.";
const finalText = "Inspected the board and moved C-1 to done.";

const calls = [
  {
    id: "rpc-read",
    callId: "call-read",
    tool: "read_file",
    arguments: { path: "board.md" },
  },
  {
    id: "rpc-list",
    callId: "call-list",
    tool: "list_dir",
    arguments: { path: "." },
  },
  {
    id: "rpc-edit",
    callId: "call-edit",
    tool: "edit_card",
    arguments: { id: "C-1", status: "done" },
  },
] as const;

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

/** Scripted JSONL peer, using the same process seam as the runtime replay tests. */
class BoardAppServerProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  readonly requests: RpcMessage[] = [];
  readonly toolReplies = new Map<string, RpcMessage>();
  readonly timeline: string[] = [];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor() {
    super();
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        try {
          for (const line of String(chunk).trim().split("\n")) {
            if (line) this.handleRequest(JSON.parse(line) as RpcMessage);
          }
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

  private notify(method: string, params: Record<string, unknown>): void {
    this.send({ method, params: { threadId, turnId, ...params } });
  }

  private handleRequest(message: RpcMessage): void {
    this.requests.push(message);
    if (message.method === "initialize") {
      this.send({ id: message.id, result: { codexHome: "/fake/.codex" } });
      return;
    }
    if (message.method === "thread/start") {
      this.send({ id: message.id, result: { thread: { id: threadId } } });
      return;
    }
    if (message.method === "turn/start") {
      this.send({ id: message.id, result: { turn: { id: turnId, status: "inProgress" } } });
      queueMicrotask(() => {
        this.notify("turn/started", { turn: { id: turnId, status: "inProgress" } });
        const first = {
          inputTokens: 1000,
          cachedInputTokens: 400,
          outputTokens: 25,
          reasoningOutputTokens: 5,
          totalTokens: 1025,
        };
        this.notify("thread/tokenUsage/updated", {
          tokenUsage: { last: first, total: first, modelContextWindow: 128000 },
        });

        // Send all three server requests without waiting for any client reply.
        for (const { id, ...call } of calls) {
          this.send({
            id,
            method: "item/tool/call",
            params: { threadId, turnId, ...call },
          });
        }
      });
      return;
    }

    // The peer cannot finish the turn until it receives all three RPC replies.
    if (
      message.method === undefined &&
      typeof message.id === "string" &&
      calls.some((call) => call.id === message.id)
    ) {
      const id = message.id;
      this.timeline.push(`reply:${id}`);
      this.toolReplies.set(id, message);
      if (this.toolReplies.size !== calls.length) return;
      if (this.timeline.includes("turn/completed")) return;

      // The final notification contains the cumulative usage, not just the
      // second model invocation's usage. The runtime must not double-count it.
      this.notify("thread/tokenUsage/updated", {
        tokenUsage: {
          last: {
            inputTokens: 1200,
            cachedInputTokens: 900,
            outputTokens: 45,
            reasoningOutputTokens: 10,
            totalTokens: 1245,
          },
          total: {
            inputTokens: 2200,
            cachedInputTokens: 1300,
            outputTokens: 70,
            reasoningOutputTokens: 15,
            totalTokens: 2270,
          },
          modelContextWindow: 128000,
        },
      });
      this.timeline.push("final-text");
      this.notify("item/agentMessage/delta", {
        itemId: "message_board",
        delta: "Inspected the board ",
      });
      this.notify("item/agentMessage/delta", {
        itemId: "message_board",
        delta: "and moved C-1 to done.",
      });
      this.notify("item/completed", {
        item: { id: "message_board", type: "agentMessage", text: finalText },
      });
      this.timeline.push("turn/completed");
      this.notify("turn/completed", {
        turn: { id: turnId, status: "completed", items: [] },
      });
    }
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

type BoardTool = Pick<CodexDynamicToolSpec, "name" | "description" | "inputSchema"> & {
  execute(args: Record<string, unknown>): unknown | Promise<unknown>;
};

function objectArguments(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected object tool arguments");
  }
  return value as Record<string, unknown>;
}

function textArgument(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string") throw new Error(`Expected string argument ${key}`);
  return value;
}

it("runs three board tools in one Codex turn and reports final text and usage", async () => {
  const files = { "board.md": "# Board\n", "cards.json": "[]" };
  const cards = new Map([["C-1", "todo"]]);
  const started: string[] = [];
  const finished: string[] = [];
  const receivedCalls: CodexDynamicToolCall[] = [];
  const deltas: string[] = [];

  // A deterministic rendezvous inside the actual tool executions. If the
  // runtime serializes requests, the first tool cannot finish and the bounded
  // turn timeout fails the test rather than silently accepting serialization.
  let release!: () => void;
  const allStarted = new Promise<void>((resolve) => { release = resolve; });
  async function enter(name: string): Promise<void> {
    started.push(name);
    if (started.length === calls.length) release();
    await allStarted;
  }

  const tools: readonly BoardTool[] = [
    {
      name: "read_file",
      description: "Read a board file.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
      async execute(args) {
        await enter("read_file");
        const path = textArgument(args, "path");
        if (!Object.hasOwn(files, path)) throw new Error(`Unknown file ${path}`);
        return { path, content: files[path as keyof typeof files] };
      },
    },
    {
      name: "list_dir",
      description: "List board files.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
      async execute(args) {
        await enter("list_dir");
        const path = textArgument(args, "path");
        if (path !== ".") throw new Error(`Unknown directory ${path}`);
        return { path, entries: Object.keys(files) };
      },
    },
    {
      name: "edit_card",
      description: "Change a card's status.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" }, status: { type: "string" } },
        required: ["id", "status"],
        additionalProperties: false,
      },
      async execute(args) {
        await enter("edit_card");
        const id = textArgument(args, "id");
        const status = textArgument(args, "status");
        if (!cards.has(id)) throw new Error(`Unknown card ${id}`);
        cards.set(id, status);
        return { id, status };
      },
    },
    {
      name: "run_check",
      description: "Check that the board contains cards.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      async execute() {
        await enter("run_check");
        return { ok: cards.size > 0 };
      },
    },
  ];
  const specs: CodexDynamicToolSpec[] = tools.map(
    ({ name, description, inputSchema }) => ({ name, description, inputSchema }),
  );

  const child = new BoardAppServerProcess();
  let runtime: CodexAppServerRuntime | undefined;
  __setCodexAppServerLauncherForTests(
    () => child as unknown as ChildProcessWithoutNullStreams,
  );
  try {
    runtime = await CodexAppServerRuntime.create({
      codex: { codexPathOverride: "fake-codex" },
    });
    const thread = await runtime.startThread(undefined, undefined, true, specs);
    const turn = await thread.run(prompt, {
      timeoutMs: 3000,
      async onDynamicToolCall(call) {
        receivedCalls.push(call);
        const tool = tools.find((candidate) => candidate.name === call.tool);
        if (!tool) throw new Error(`Unexpected tool ${call.tool}`);
        const result = await tool.execute(objectArguments(call.arguments));
        finished.push(tool.name);
        return {
          success: true,
          contentItems: [{ type: "inputText", text: JSON.stringify(result) }],
        };
      },
      onTextDelta(delta) {
        expect(finished).toHaveLength(3);
        expect(child.toolReplies.size).toBe(3);
        deltas.push(delta);
      },
    });

    const threadStarts = child.requests.filter((request) => request.method === "thread/start");
    expect(threadStarts).toHaveLength(1);
    expect(threadStarts[0]?.params).toMatchObject({ dynamicTools: specs });
    const turnStarts = child.requests.filter((request) => request.method === "turn/start");
    expect(turnStarts).toHaveLength(1);
    expect(turnStarts[0]?.params).toMatchObject({
      threadId,
      input: [{ type: "text", text: prompt }],
    });
    expect(receivedCalls).toEqual(calls.map(({ id: _id, ...call }) => ({
      threadId,
      turnId,
      ...call,
    })));
    expect(started.slice().sort()).toEqual(["edit_card", "list_dir", "read_file"]);
    expect(finished.slice().sort()).toEqual(["edit_card", "list_dir", "read_file"]);
    expect(cards.get("C-1")).toBe("done");

    function reply(id: string, result: unknown): RpcMessage {
      return {
        id,
        result: {
          success: true,
          contentItems: [{ type: "inputText", text: JSON.stringify(result) }],
        },
      };
    }
    expect(child.toolReplies.size).toBe(3);
    expect(child.toolReplies.get("rpc-read")).toEqual(
      reply("rpc-read", { path: "board.md", content: "# Board\n" }),
    );
    expect(child.toolReplies.get("rpc-list")).toEqual(
      reply("rpc-list", { path: ".", entries: ["board.md", "cards.json"] }),
    );
    expect(child.toolReplies.get("rpc-edit")).toEqual(
      reply("rpc-edit", { id: "C-1", status: "done" }),
    );
    expect(child.timeline.slice(0, 3).sort()).toEqual(
      ["reply:rpc-edit", "reply:rpc-list", "reply:rpc-read"],
    );
    expect(child.timeline.slice(3)).toEqual(["final-text", "turn/completed"]);
    expect(turn.id).toBe(turnId);
    expect(deltas).toEqual(["Inspected the board ", "and moved C-1 to done."]);
    expect(turn.finalResponse).toBe(finalText);
    expect(turn.items).toContainEqual({
      id: "message_board", type: "agentMessage", text: finalText,
    });
    expect(turn.usage).toMatchObject({
      inputTokens: 2200,
      cacheReadTokens: 1300,
      cachedInputTokens: 1300,
      outputTokens: 70,
      totalTokens: 2270,
      modelContextWindow: 128000,
    });
  } finally {
    // Release any parked handlers even if the replay failed or timed out.
    release();
    try {
      await runtime?.close();
    } finally {
      __setCodexAppServerLauncherForTests();
    }
  }
}, 10000);
