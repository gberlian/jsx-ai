import { afterEach, describe, expect, it } from "bun:test";
import { jsx } from "./jsx-runtime";
import { callLLM, previewRequest } from "./llm";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.JSX_AI_PROMPT_CACHE;
  delete process.env.JSX_AI_ANTHROPIC_AUTH;
});

const tree = () =>
  jsx("prompt", {
    children: [
      jsx("system", { children: "You are Claude Code, Anthropic's official CLI for Claude.\n\nYou help with files." }),
      jsx("tool", {
        name: "run",
        description: "Run a shell command.",
        children: [
          jsx("param", { name: "command", type: "string", required: true, children: "The command line." }),
          jsx("param", { name: "timeout_seconds", type: "number", children: "Up to 1800." }),
        ],
      }),
      jsx("tool", { name: "checkpoint", description: "Rewrite the context file.", children: [] }),
      jsx("message", { role: "user", children: "List files" }),
    ],
  });

/** Sends the tree through callLLM with fetch captured, and returns the body it sent. */
async function sentBody(options: Parameters<typeof callLLM>[1]) {
  let body: any = null;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  await callLLM(tree(), options);
  return body;
}

describe("previewRequest", () => {
  it("matches the system and tools callLLM sends (Anthropic, Claude Code login, prompt cache)", async () => {
    process.env.JSX_AI_PROMPT_CACHE = "1";
    process.env.JSX_AI_ANTHROPIC_AUTH = "claude-code";
    const options = { model: "claude-sonnet-5-5", apiKey: "k", runtime: "api" as const, retries: 0 };
    const preview = previewRequest(tree(), options);
    const sent = await sentBody(options);
    expect(preview.runtime).toBe("api");
    expect(preview.provider).toBe("anthropic");
    expect(preview.systemBlocks).toEqual(sent.system);
    expect(preview.system).toBe(sent.system.map((block: any) => block.text).join("\n\n"));
    expect(preview.tools.map((tool) => tool.name)).toEqual(["run", "checkpoint"]);
    expect(preview.tools.map((tool) => tool.schema)).toEqual(sent.tools.map((tool: any) => tool.input_schema));
    expect(preview.tools[0].schema.required).toEqual(["command"]);
    expect(preview.body?.tools).toEqual(sent.tools);
  });

  it("needs no API key", () => {
    const preview = previewRequest(tree(), { model: "claude-sonnet-5-5", runtime: "api" });
    expect(preview.system).toContain("You help with files.");
    expect(preview.tools).toHaveLength(2);
  });

  it("describes the Codex runtime's system and dynamic tools", () => {
    const preview = previewRequest(tree(), { runtime: "codex", provider: "openai", model: "gpt-5.6-sol" });
    expect(preview.runtime).toBe("codex");
    expect(preview.system).toContain("You help with files.");
    expect(preview.tools[0]).toEqual({
      name: "run", description: "Run a shell command.",
      schema: expect.objectContaining({ type: "object", required: ["command"] }),
    });
    expect(preview.body).toBeUndefined();
  });
});
