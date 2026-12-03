import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "bun:test";
import { runAgent } from "../src/agent";
import { jsx, Fragment } from "../src/jsx-runtime";
import { callLLM } from "../src/llm";
import { __setCodexAppServerLauncherForTests } from "../src/runtimes/codex-app-server";
import { callCodexRuntime } from "../src/runtimes/codex";
import { normalizePromptIR } from "../src/ir";
import type { ExtractedMessage } from "../src/types";

const fixture = fileURLToPath(new URL("./fixtures/fake-codex.ts", import.meta.url));
const temporaryDirectories: string[] = [];

type WireEntry = { direction: string; value: Record<string, any> };

function fakeProcess(turns: unknown[]): { getWire: () => WireEntry[]; getLaunch: () => {command:string;args:string[]} | undefined } {
  const dir = mkdtempSync(join(tmpdir(), "jsx-ai-codex-stdio-"));
  temporaryDirectories.push(dir);
  const trace = join(dir, "rpc.jsonl");
  let launched: {command:string;args:string[]} | undefined;
  __setCodexAppServerLauncherForTests((launch, env) => {
    launched = launch;
    return spawn(process.execPath, [fixture], {
      env: { ...env, JSX_AI_FAKE_TURNS: JSON.stringify(turns), JSX_AI_FAKE_LOG: trace },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
  });
  return {
    getLaunch: () => launched,
    getWire: () => readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as WireEntry),
  };
}

function messages(wire: WireEntry[], method: string): Record<string, any>[] {
  return wire.filter(entry => entry.direction === "from-client" && entry.value.method === method).map(entry => entry.value);
}

afterEach(() => {
  __setCodexAppServerLauncherForTests();
  delete process.env.JSX_AI_RUNTIME;
  delete process.env.JSX_AI_MODEL;
  delete process.env.OPENAI_API_KEY;
  delete process.env.CODEX_API_KEY;
  delete process.env.openai_api_key;
  for (const dir of temporaryDirectories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Codex real stdio fixture contract", () => {
  it("loads the Codex runtime from the environment without credentials or a model", async () => {
    process.env.JSX_AI_RUNTIME = "codex";
    process.env.OPENAI_API_KEY = "do-not-leak";
    process.env.CODEX_API_KEY = "also-do-not-leak";
    process.env.openai_api_key = "do-not-leak-on-Windows";
    const fake = fakeProcess([{ text: "from subprocess" }]);

    const result = await callLLM(jsx("message", { role: "user", children: "Say hello" }), {
      codex: { codexPathOverride: "fake-codex" },
    });
    expect(result.text).toBe("from subprocess");
    expect(result.toolCalls).toEqual([]);
    expect(result.request?.url).toBe("codex://app-server");
    expect(fake.getLaunch()).toMatchObject({ command: "fake-codex", args: ["app-server", "--stdio"] });
    const wire = fake.getWire();
    expect(messages(wire, "initialize")[0].params.capabilities.experimentalApi).toBe(true);
    expect(messages(wire, "thread/start")).toHaveLength(1);
    expect(messages(wire, "thread/start")[0].params.model).toBeUndefined();
    expect(messages(wire, "thread/start")[0].params.ephemeral).toBe(true);
    expect(messages(wire, "turn/start")).toHaveLength(1);
    expect(wire.find(entry => entry.direction === "state")?.value.apiKeyPresent).toBe(false);
    expect(wire.some(entry => entry.direction === "to-client" && entry.value.method === "turn/completed")).toBe(true);
  });

  it("round-trips native JSON-RPC tools, streams progress, and reuses a single thread for host image results", async () => {
    process.env.JSX_AI_RUNTIME = "codex";
    const fake = fakeProcess([
      {
        text: "Inspecting project.",
        deltas: ["Inspecting ", "project."],
        nativeCalls: [{ name: "scan", args: { path: "src/index.ts" } }],
        usage: { inputTokens: 40, outputTokens: 10, cachedInputTokens: 8 },
        progress: "Analyzing source tree",
      },
      {
        text: "Done.",
        nativeCalls: [{ name: "done", args: { summary: "ok" } }],
        usage: { inputTokens: 30, outputTokens: 5 },
      },
    ]);

    function makePrompt(history: readonly ExtractedMessage[]) {
      return Fragment({ children: [
        jsx("system", { children: "Inspect and finish." }),
        jsx("tool", { name: "scan", description: "Read project file", schema: {
          type: "object", properties: { path: { type: "string" } }, required: ["path"],
          additionalProperties: false,
        } }),
        jsx("tool", { name: "done", description: "Complete the job", schema: {
          type: "object", properties: { summary: { type: "string" } }, required: ["summary"],
          additionalProperties: false,
        } }),
        ...history.map(message => jsx("message", {
          role: message.role,
          toolCalls: message.toolCalls,
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          attachments: message.attachments,
          children: message.content,
        })),
      ] });
    }

    const deltas: string[] = [];
    const statuses: string[] = [];
    const tools: string[] = [];
    const result = await runAgent({
      history: [{ role: "user", content: "Read src/index.ts" }],
      buildPrompt: history => makePrompt(history),
      callOptions: { codex: { codexPathOverride: "fake-codex", workingDirectory: process.cwd() } },
      executeTool: call => {
        tools.push(call.name);
        return call.name === "scan"
          ? { content: "A screenshot from the host", attachments: [{ type: "image", path: "screenshots/snap.png", mimeType: "image/png" }] }
          : "done";
      },
      isComplete: response => response.toolCalls.some(call => call.name === "done"),
      maxSteps: 3,
      onEvent: event => {
        if (event.type === "text_delta") deltas.push(event.delta);
        if (event.type === "runtime_progress") statuses.push(event.progress.message);
      },
    });

    expect(result.reason).toBe("completed");
    expect(tools).toEqual(["scan", "done"]);
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0].response.toolCalls[0].args).toEqual({ path: "src/index.ts" });
    expect(result.usage.inputTokens).toBe(70);
    expect(result.usage.outputTokens).toBe(15);
    expect(deltas.join("")).toBe("Inspecting project.Done.");
    expect(statuses).toContain("Analyzing source tree");
    expect(fake.getWire().filter(entry => entry.direction === "state")).toHaveLength(1);

    const wire = fake.getWire();
    const threadStarts = messages(wire, "thread/start");
    const turnStarts = messages(wire, "turn/start");
    expect(threadStarts).toHaveLength(1);
    expect(turnStarts).toHaveLength(2);
    expect(threadStarts[0].params.dynamicTools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "scan", inputSchema: expect.objectContaining({ type: "object" }) }),
      expect.objectContaining({ name: "done" }),
    ]));
    expect(turnStarts[0].params.threadId).toBe(turnStarts[1].params.threadId);
    expect(JSON.stringify(turnStarts[0].params.input)).toContain("Read src/index.ts");
    expect(JSON.stringify(turnStarts[1].params.input)).not.toContain("Read src/index.ts");
    expect(turnStarts[1].params.input).toContainEqual({ type: "localImage", path: resolvePath(process.cwd(), "screenshots/snap.png") });
    const replies = wire.filter(entry => entry.direction === "from-client" && !entry.value.method && entry.value.id >= 1000);
    expect(replies).toHaveLength(2);
    expect(replies.every(entry => entry.value.result.success === true)).toBe(true);
    expect(replies.every(entry => entry.value.result.contentItems[0].type === "inputText")).toBe(true);
    expect(wire.some(entry => entry.direction === "to-client" && entry.value.method === "item/agentMessage/delta")).toBe(true);
  });

  it("rejects an undeclared native tool request rather than executing it", async () => {
    const fake = fakeProcess([{ nativeCalls: [{ name: "shell", args: { command: "echo unsafe" } }] }]);
    await expect(callCodexRuntime(normalizePromptIR({
      tools: [{ name: "scan", description: "Read", parameters: { type: "object", properties: {}, required: [] } }],
      messages: [{ role: "user", content: "Inspect" }],
    }), undefined, { codex: { codexPathOverride: "fake-codex" } })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    const wire = fake.getWire();
    expect(wire.some(entry => entry.direction === "from-client" && !entry.value.method && entry.value.error?.code === -32603)).toBe(true);
  });
});
