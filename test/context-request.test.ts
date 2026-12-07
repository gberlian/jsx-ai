import { describe, expect, it } from "bun:test";
import { callLLM } from "../src/llm";
import { jsx } from "../src/jsx-runtime";
import { appendTurnRecord, contextPrompt, contextRequestText, renderContextFile } from "../src/context-file";

const KEY = "fixture-api-key";
const context = appendTurnRecord(
  renderContextFile({ brief: "Be brief.", memory: "Prefers short answers." }),
  { at: "2026-12-06T10:00:00Z", message: "hello", reply: "hi", tools: [] },
);
const tool = jsx("tool", { name: "run", description: "Run bash", children: [jsx("param", { name: "command", type: "string", required: true, children: "Command" })] });
const expectedText = contextRequestText(context, "List files");

function program() {
  return contextPrompt({ system: "You help.", tools: tool, context, message: "List files" });
}

describe("context file: the one-message request on the wire", () => {
  it("sends the context file and the new message as ONE user message (openai)", async () => {
    let body: any;
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({
        id: "x", model: "gpt-4o-mini",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    try {
      const res = await callLLM(program(), { runtime: "api", provider: "openai", model: "gpt-4o-mini", strategy: "native", apiKey: KEY, retries: 0 });
      expect(res.text).toBe("done");
    } finally { globalThis.fetch = original; }
    const roles = body.messages.map((m: any) => m.role);
    expect(roles).toEqual(["system", "user"]);
    expect(body.messages.filter((m: any) => m.role === "user")).toHaveLength(1);
    expect(body.messages[1].content).toBe(expectedText);
    expect(body.messages[1].content).toContain("# Brief");
    expect(body.messages[1].content).toContain("## Turn 1");
    expect(body.messages[1].content).toEndWith("# New message from the owner\n\nList files");
    expect(body.tools).toHaveLength(1);
  });

  it("sends exactly one user message to anthropic with the context file in it", async () => {
    let body: any;
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({
        id: "m", type: "message", role: "assistant", model: "claude-sonnet-4-5",
        content: [{ type: "text", text: "done" }], stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    try {
      await callLLM(program(), { runtime: "api", provider: "anthropic", model: "claude-sonnet-4-5", strategy: "native", apiKey: KEY, retries: 0 });
    } finally { globalThis.fetch = original; }
    expect(body.system).toBe("You help.");
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].role).toBe("user");
    expect(JSON.stringify(body.messages[0].content)).toContain("Prefers short answers.");
    expect(JSON.stringify(body.messages[0].content)).toContain("List files");
  });

  it("keeps the first message single when the turn adds tool calls: earlier turns are never replayed as messages", () => {
    const text = contextRequestText(context, "again");
    expect(text.match(/# New message from the owner/g)).toHaveLength(1);
    expect(text.startsWith("# Brief")).toBe(true);
  });
});
