/**
 * Deterministic Codex App Server fixture. This is a separate process speaking
 * newline-delimited JSON-RPC over stdin/stdout (no Codex binary, network, or auth).
 *
 * Wire protocol: https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md
 * Only test-supplied turns are replayed. Unsupported methods return JSON-RPC
 * errors rather than silently producing a plausible model response.
 */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

type JsonRecord = Record<string, unknown>;
interface FakeToolCall {
  name: string;
  args: JsonRecord;
  id?: string;
}
interface FakeTurn {
  text?: string;
  deltas?: string[];
  nativeCalls?: FakeToolCall[];
  usage?: { inputTokens: number; cachedInputTokens?: number; outputTokens: number; reasoningOutputTokens?: number };
  progress?: string;
  error?: string;
}

const turns: FakeTurn[] = JSON.parse(process.env.JSX_AI_FAKE_TURNS ?? "[]");
const logPath = process.env.JSX_AI_FAKE_LOG;
let threadCount = 0;
let turnCount = 0;
let nextToolRpcId = 1000;
const pending = new Map<number, (reply: JsonRecord) => void>();

function log(direction: "from-client" | "to-client" | "state", value: unknown): void {
  if (logPath) appendFileSync(logPath, `${JSON.stringify({ direction, value })}\n`);
}

function send(value: JsonRecord): void {
  log("to-client", value);
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function requestNativeTool(threadId: string, turnId: string, call: FakeToolCall, index: number): Promise<void> {
  const callId = call.id ?? `call_${threadId}_${turnId}_${index}`;
  const item = {
    id: callId,
    type: "dynamicToolCall",
    tool: call.name,
    arguments: call.args,
    status: "inProgress",
  };
  send({ method: "item/started", params: { threadId, turnId, item } });
  const id = nextToolRpcId++;
  return new Promise<void>((resolve) => {
    pending.set(id, (reply) => {
      const result = reply.result as JsonRecord | undefined;
      send({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            ...item,
            status: result?.success === true ? "completed" : "failed",
            success: result?.success === true,
            contentItems: result?.contentItems ?? [],
          },
        },
      });
      resolve();
    });
    send({
      id,
      method: "item/tool/call",
      params: { threadId, turnId, callId, tool: call.name, arguments: call.args },
    });
  });
}

async function playTurn(threadId: string, turnId: string, turn: FakeTurn): Promise<void> {
  send({ method: "turn/started", params: { threadId, turnId } });
  if (turn.progress) {
    send({
      method: "item/reasoning/summaryTextDelta",
      params: { threadId, turnId, itemId: `reason_${turnId}`, delta: turn.progress },
    });
  }
  if (turn.usage) {
    const { inputTokens, outputTokens } = turn.usage;
    send({
      method: "thread/tokenUsage/updated",
      params: {
        threadId,
        turnId,
        tokenUsage: {
          last: {
            ...turn.usage,
            cachedInputTokens: turn.usage.cachedInputTokens ?? 0,
            reasoningOutputTokens: turn.usage.reasoningOutputTokens ?? 0,
            totalTokens: inputTokens + outputTokens,
          },
          total: {},
          modelContextWindow: 200_000,
        },
      },
    });
  }
  if (turn.error) {
    send({ method: "error", params: { threadId, turnId, willRetry: false, error: { message: turn.error } } });
    return;
  }

  for (const [index, call] of (turn.nativeCalls ?? []).entries()) {
    await requestNativeTool(threadId, turnId, call, index);
  }
  const text = turn.text ?? (turn.nativeCalls?.length ? "" : "ok");
  if (text) {
    const itemId = `message_${turnId}`;
    for (const delta of turn.deltas ?? [text]) {
      send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId, delta } });
    }
    send({
      method: "item/completed",
      params: { threadId, turnId, item: { id: itemId, type: "agentMessage", text } },
    });
  }
  send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
}

function onLine(line: string): void {
  let message: JsonRecord;
  try {
    message = JSON.parse(line) as JsonRecord;
  } catch {
    // Real app-server's stdio transport is line-framed JSON; malformed JSON
    // must not be interpreted as a request.
    return;
  }
  log("from-client", message);
  const id = message.id;
  if (typeof id !== "number") return; // e.g. `initialized` notification
  if (typeof message.method !== "string") {
    const resume = pending.get(id);
    if (resume) {
      pending.delete(id);
      resume(message);
    }
    return;
  }
  if (message.method === "initialize") {
    log("state", {
      apiKeyPresent: Boolean(process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY || process.env.openai_api_key),
    });
    send({ id, result: { codexHome: "/fixture/.codex" } });
    return;
  }
  if (message.method === "thread/start") {
    const threadId = `fixture_thread_${++threadCount}`;
    send({ id, result: { thread: { id: threadId } } });
    return;
  }
  if (message.method === "turn/start") {
    const threadId = (message.params as { threadId?: string } | undefined)?.threadId;
    if (!threadId) {
      send({ id, error: { code: -32602, message: "missing threadId" } });
      return;
    }
    const turn = turns[turnCount];
    if (!turn) {
      send({ id, error: { code: -32602, message: "fixture has no more turns" } });
      return;
    }
    const turnId = `fixture_turn_${++turnCount}`;
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
    queueMicrotask(() => void playTurn(threadId, turnId, turn));
    return;
  }
  send({ id, error: { code: -32601, message: `Unsupported fixture RPC method ${message.method}` } });
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", onLine);
