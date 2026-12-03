import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { codexExecEventUsage } from "../src/runtimes/codex-common.ts";
import { OpenAIProvider } from "../src/providers/openai.ts";
import { __setCodexAppServerLauncherForTests } from "../src/runtimes/codex-app-server.ts";
import { runAgent } from "../src/agent.ts";
import { jsx, Fragment } from "../src/jsx-runtime.ts";
const samples = readFileSync(new URL("./fixtures/codex-openai-usage.jsonl", import.meta.url), "utf8").trim().split("\n").map(s => JSON.parse(s));
test("Codex exec usage: turn.completed and token_count", () => {
  assert.equal(codexExecEventUsage(samples[0])?.cachedInputTokens, 1536);
  assert.equal(codexExecEventUsage(samples[1])?.cachedInputTokens, 1792);
});
test("OpenAI Chat Completions and Responses cached usage, including streams", () => {
  const provider = new OpenAIProvider();
  assert.deepEqual(provider.parseResponse(samples[2]).usage, { inputTokens: 2048, outputTokens: 35, cacheReadTokens: 1024, thinkingTokens: 7 });
  assert.deepEqual(provider.parseResponse(samples[3]).usage, { inputTokens: 2048, outputTokens: 35, cacheReadTokens: 1536, thinkingTokens: 7 });
  assert.equal(provider.parseStreamResponse([{ choices: [], usage: samples[2].usage }]).usage?.cacheReadTokens, 1024);
  assert.equal(provider.parseStreamResponse([{ type: "response.completed", response: samples[3] }]).usage?.cacheReadTokens, 1536);
});
test("app-server replays native write and receives real result before turn completion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-native-"));
  const trace = join(dir, "trace.jsonl");
  const script = new URL("./fixtures/replay-codex.mjs", import.meta.url);
  __setCodexAppServerLauncherForTests((_launch, env) => spawn(process.execPath, [fileURLToPath(script)], { env: { ...env, REPLAY_TRACE: trace }, stdio: ["pipe", "pipe", "pipe"] }));
  try {
    let executions = 0;
    const result = await runAgent({
      history: [{ role: "user", content: "Create docs/fruit.md" }],
      buildPrompt: () => Fragment({ children: [jsx("system", { children: "Use application tools" }), jsx("tool", { name: "write_file", description: "Write a file", schema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } }), jsx("message", { role: "user", children: "Create docs/fruit.md" })] }),
      callOptions: { runtime: "codex", model: "gpt-test", codex: { codexPathOverride: "fake-codex" } },
      nativeToolExecution: true,
      executeTool: async call => {
        executions++;
        assert.equal(call.name, "write_file");
        assert.equal(call.args.path, "docs/fruit.md");
        mkdirSync(join(dir, "docs"));
        writeFileSync(join(dir, "docs/fruit.md"), String(call.args.content));
        return "Wrote fruit list to disk";
      },
    });
    assert.equal(executions, 1);
    assert.equal(readFileSync(join(dir, "docs/fruit.md"), "utf8"), "apple\nbanana\ncherry\n");
    assert.equal(result.steps.length, 1);
    assert.equal(result.steps[0].response.text, "Created the fruit list.");
    assert.equal(result.steps[0].toolResults[0].content, "Wrote fruit list to disk");
    assert.deepEqual(result.usage, { inputTokens: 3100, outputTokens: 62, thinkingTokens: 12, cacheReadTokens: 2304 });
    const wire = readFileSync(trace, "utf8").trim().split("\n").map(s => JSON.parse(s));
    const reply = wire.findIndex(e => e.direction === "in" && e.value.id === "tool-rpc-1");
    const completed = wire.findIndex(e => e.direction === "out" && e.value.method === "turn/completed");
    assert.ok(reply >= 0 && reply < completed);
    assert.deepEqual(wire[reply].value.result, { success: true, contentItems: [{ type: "inputText", text: "Wrote fruit list to disk" }] });
    assert.equal(wire.filter(e => e.direction === "in" && e.value.method === "turn/start").length, 1);
    const start = wire.find(e => e.direction === "in" && e.value.method === "thread/start");
    assert.equal(start.value.params.dynamicTools[0].name, "write_file");
    assert.equal(start.value.params.dynamicTools[0].deferLoading, false);
  } finally { __setCodexAppServerLauncherForTests(); rmSync(dir, { recursive: true, force: true }); }
});
