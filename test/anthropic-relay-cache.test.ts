import { afterEach, expect, test } from "bun:test";
import { AnthropicProvider } from "../src/providers/anthropic";

const saved = { base: process.env.JSX_AI_ANTHROPIC_BASE_URL, cache: process.env.JSX_AI_PROMPT_CACHE };
afterEach(() => { process.env.JSX_AI_ANTHROPIC_BASE_URL = saved.base; process.env.JSX_AI_PROMPT_CACHE = saved.cache;
  if (saved.base === undefined) delete process.env.JSX_AI_ANTHROPIC_BASE_URL; if (saved.cache === undefined) delete process.env.JSX_AI_PROMPT_CACHE; });
const prepared: any = { system: "board state", messages: [{ role: "user", content: "hi" }],
  nativeTools: [{ name: "a", description: "A", parameters: { type: "object", properties: {} } }, { name: "b", description: "B", parameters: { type: "object", properties: {} } }] };

test("JSX_AI_ANTHROPIC_BASE_URL routes requests through a relay", () => {
  process.env.JSX_AI_ANTHROPIC_BASE_URL = "http://127.0.0.1:5190/anthropic/";
  expect(new AnthropicProvider().buildRequest(prepared, "claude-haiku-4-5", "k").url).toBe("http://127.0.0.1:5190/anthropic/v1/messages");
  delete process.env.JSX_AI_ANTHROPIC_BASE_URL;
  expect(new AnthropicProvider().buildRequest(prepared, "claude-haiku-4-5", "k").url).toBe("https://api.anthropic.com/v1/messages");
});
test("JSX_AI_PROMPT_CACHE=1 marks the system prompt and the last tool as cache breakpoints", () => {
  process.env.JSX_AI_PROMPT_CACHE = "1";
  const body: any = new AnthropicProvider().buildRequest(prepared, "m", "k").body;
  expect(body.system).toEqual([{ type: "text", text: "board state", cache_control: { type: "ephemeral" } }]);
  expect(body.tools[0].cache_control).toBeUndefined();
  expect(body.tools[1].cache_control).toEqual({ type: "ephemeral" });
  delete process.env.JSX_AI_PROMPT_CACHE;
  expect((new AnthropicProvider().buildRequest(prepared, "m", "k").body as any).system).toBe("board state");
});

test("JSX_AI_ANTHROPIC_AUTH=claude-code sends the Claude Code login as a bearer token", async () => {
  const { authHeaders } = await import("../src/providers/anthropic");
  const { mkdtempSync, writeFileSync } = await import("node:fs"); const { join } = await import("node:path"); const { tmpdir } = await import("node:os");
  const f = join(mkdtempSync(join(tmpdir(), "cred-")), "c.json");
  writeFileSync(f, JSON.stringify({ claudeAiOauth: { accessToken: "tok-1" } }));
  process.env.JSX_AI_ANTHROPIC_AUTH = "claude-code"; process.env.JSX_AI_CLAUDE_CREDENTIALS = f;
  const h = authHeaders("unused");
  expect(h.Authorization).toBe("Bearer tok-1"); expect(h["x-api-key"]).toBeUndefined(); expect(h["anthropic-beta"]).toContain("oauth");
  delete process.env.JSX_AI_ANTHROPIC_AUTH; delete process.env.JSX_AI_CLAUDE_CREDENTIALS;
  expect(authHeaders("k")["x-api-key"]).toBe("k");
});

test("Claude 5 requests carry no temperature; older models keep it", () => {
  const p = new AnthropicProvider();
  expect((p.buildRequest(prepared, "claude-sonnet-5-5", "k").body as any).temperature).toBeUndefined();
  expect((p.buildRequest(prepared, "claude-haiku-4-5", "k").body as any).temperature).toBe(0.1);
});
