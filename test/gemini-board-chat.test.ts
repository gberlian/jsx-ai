import { expect, test } from "bun:test";
import type { AgentRunOptions } from "../src/agent";
import { callLLM } from "../src/llm";
import {
  createMemoryBoardFs,
  runBoardChat,
  type BoardFileSystem,
} from "../examples/board-chat-agent";

const model = "gemini-2.5-flash";
const apiKey = "fake-key";
const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const boardState = {
  readme: "# Example project\nRun bun test before completing a card.",
  goals: "# Goals\n- [ ] Publish release\n- [~] Add board chat\n",
  resumeNote: "Implementation is ready; verification is still pending.",
};
const message = "Verify board chat and mark the card complete if the check passes.";
const proof = "bun test: 1 passed";
const finalText = "Board chat passed its check and the card is complete.";
const completedGoals = `# Goals\n- [ ] Publish release\n- [x] Add board chat\n    proof: ${proof}\n`;

interface GeminiRequestBody {
  tools: { functionDeclarations: { name: string }[] }[];
  systemInstruction: { parts: { text: string }[] };
  contents: { role: string; parts: unknown[] }[];
}

test("board chat runs through Gemini native tools and aggregates usage offline", async () => {
  const memory = createMemoryBoardFs({
    "README.md": boardState.readme,
    "GOALS.md": boardState.goals,
    "src/board.ts": "export const ready = true;",
  });

  const started = new Set<string>();
  const finished = new Set<string>();
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });

  async function enter(name: string) {
    expect(started.has(name)).toBe(false);
    started.add(name);
    if (started.size === 3) release();
    // No fallback: a serial tool loop cannot finish this batch.
    await barrier;
    expect(started.size).toBe(3);
    finished.add(name);
  }

  const fs: BoardFileSystem = {
    async readFile(path) {
      // edit_card's later read of GOALS.md must not enter the barrier.
      if (path === "README.md") await enter("read_file");
      return await memory.readFile(path);
    },
    async listDir(path) {
      expect(path).toBe(".");
      await enter("list_dir");
      return await memory.listDir(path);
    },
    async writeFile(path, content) {
      expect(path).toBe("GOALS.md");
      expect(finished.size).toBe(3);
      return await memory.writeFile(path, content);
    },
  };

  // All incoming functionCall parts deliberately omit id. These are raw
  // Gemini GenerateContentResponse bodies, not pre-parsed LLMResponses.
  const firstParts = [
    { functionCall: { name: "read_file", args: { path: "README.md" } } },
    { functionCall: { name: "list_dir", args: { path: "." } } },
    { functionCall: { name: "run_check", args: { command: "bun test" } } },
  ];
  const editPart = {
    functionCall: {
      name: "edit_card",
      args: { card: "Add board chat", status: "x", proof },
    },
  };
  const responses = [
    {
      candidates: [{
        content: { role: "model", parts: firstParts },
        finishReason: "STOP",
        index: 0,
      }],
      usageMetadata: {
        promptTokenCount: 120,
        cachedContentTokenCount: 100,
        candidatesTokenCount: 30,
        totalTokenCount: 150,
      },
    },
    {
      candidates: [{
        content: { role: "model", parts: [editPart] },
        finishReason: "STOP",
        index: 0,
      }],
      usageMetadata: {
        promptTokenCount: 150,
        cachedContentTokenCount: 110,
        candidatesTokenCount: 15,
        thoughtsTokenCount: 2,
        totalTokenCount: 167,
      },
    },
    {
      candidates: [{
        content: { role: "model", parts: [{ text: finalText }] },
        finishReason: "STOP",
        index: 0,
      }],
      usageMetadata: {
        promptTokenCount: 180,
        cachedContentTokenCount: 140,
        candidatesTokenCount: 10,
        thoughtsTokenCount: 3,
        totalTokenCount: 193,
      },
    },
  ];

  // GeminiProvider.parseResponse synthesizes gemini_<part index>_<name>
  // for id-less calls. runAgent must preserve these IDs and the tool names.
  const firstCalls = [
    { id: "gemini_0_read_file", name: "read_file", args: { path: "README.md" } },
    { id: "gemini_1_list_dir", name: "list_dir", args: { path: "." } },
    { id: "gemini_2_run_check", name: "run_check", args: { command: "bun test" } },
  ];
  const editCall = {
    id: "gemini_0_edit_card",
    name: "edit_card",
    args: { card: "Add board chat", status: "x", proof },
  };

  const directory = ["GOALS.md", "README.md", "src/"];
  const checkResult = { exitCode: 0, tail: proof };
  const editResult = `Updated GOALS.md: [x] Add board chat\n    proof: ${proof}`;

  // Gemini wraps plain text and arrays in { result: ... }, but sends
  // JSON objects directly. The three results share a single user content.
  const firstRoundtrip = [
    {
      role: "model",
      parts: firstCalls.map(functionCall => ({ functionCall })),
    },
    {
      role: "user",
      parts: [
        {
          functionResponse: {
            id: "gemini_0_read_file",
            name: "read_file",
            response: { result: boardState.readme },
          },
        },
        {
          functionResponse: {
            id: "gemini_1_list_dir",
            name: "list_dir",
            response: { result: directory },
          },
        },
        {
          functionResponse: {
            id: "gemini_2_run_check",
            name: "run_check",
            response: checkResult,
          },
        },
      ],
    },
  ];
  const editRoundtrip = [
    { role: "model", parts: [{ functionCall: editCall }] },
    {
      role: "user",
      parts: [{
        functionResponse: {
          id: editCall.id,
          name: editCall.name,
          response: { result: editResult },
        },
      }],
    },
  ];

  let modelCalls = 0;
  let initialSystem: GeminiRequestBody["systemInstruction"] | undefined;
  const call: NonNullable<AgentRunOptions["call"]> = async (tree, options) => {
    const step = modelCalls++;
    const payload = responses[step];
    if (!payload) throw new Error(`Unexpected model step ${step}`);

    if (step > 0) {
      expect(started.size).toBe(3);
      expect(finished.size).toBe(3);
    }
    if (step === 2) {
      expect(await memory.readFile("GOALS.md")).toBe(completedGoals);
    }

    // Use the same public API/HTTP seam as test/contracts/_helpers.ts.
    // callLLM renders/prepares the actual JSX tree, invokes
    // GeminiProvider.buildRequest and parses our fake JSON response.
    // Never delegate to real fetch, even for unexpected requests.
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== endpoint) {
        throw new Error(`UNMOCKED NETWORK REQUEST: ${String(input)}`);
      }
      expect(++requests).toBe(1);
      expect(init?.method).toBe("POST");
      const headers = new Headers(init?.headers);
      expect(headers.get("x-goog-api-key")).toBe(apiKey);

      const body = JSON.parse(String(init?.body)) as GeminiRequestBody;
      expect(body.tools[0]?.functionDeclarations.map(tool => tool.name)).toEqual([
        "read_file", "list_dir", "edit_card", "run_check",
      ]);
      expect(body.systemInstruction.parts.map(part => part.text).join("\n"))
        .toContain(boardState.readme);
      if (step === 0) initialSystem = body.systemInstruction;
      else expect(body.systemInstruction).toEqual(initialSystem);

      const initial = body.contents[0];
      expect(initial?.role).toBe("user");
      const initialText = (initial?.parts[0] as { text?: string } | undefined)?.text;
      expect(initialText).toContain(boardState.goals.trim());
      expect(initialText).toContain(boardState.resumeNote);
      expect(initialText).toContain(message);

      // Assert the complete structured history, including all three
      // functionResponse parts in the second request and the edit in the third.
      expect(body.contents.slice(1)).toEqual(
        step === 0 ? [] : step === 1 ? firstRoundtrip : [...firstRoundtrip, ...editRoundtrip],
      );

      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const response = await callLLM(tree, {
        ...options,
        runtime: "api",
        provider: "gemini",
        model,
        apiKey,
        strategy: "native",
        retries: 0,
      });
      expect(requests).toBe(1);
      return response;
    } finally {
      globalThis.fetch = originalFetch;
    }
  };

  const result = await runBoardChat({
    boardState,
    message,
    call,
    workdir: "/virtual/board",
    tools: {
      fs,
      async runCheck(command, workdir) {
        expect(command).toBe("bun test");
        expect(workdir).toBe("/virtual/board");
        await enter("run_check");
        return { exitCode: 0, output: proof };
      },
    },
  });

  expect(modelCalls).toBe(3);
  expect(result.reason).toBe("no_tool_calls");
  expect(result.toolCallsExecuted).toBe(4);
  expect([...started].sort()).toEqual(["list_dir", "read_file", "run_check"]);
  expect([...finished].sort()).toEqual([...started].sort());
  expect(await memory.readFile("GOALS.md")).toBe(completedGoals);

  expect(result.history.map(m => m.role)).toEqual([
    "user", "assistant", "tool", "tool", "tool", "assistant", "tool", "assistant",
  ]);
  const calls = result.history.flatMap(m => m.role === "assistant" ? m.toolCalls ?? [] : []);
  expect(calls.map(({ id, name, args }) => ({ id, name, args })))
    .toEqual([...firstCalls, editCall]);
  const observations = result.history.filter(m => m.role === "tool");
  expect(observations.map(m => [m.toolCallId, m.toolName, m.content])).toEqual([
    ["gemini_0_read_file", "read_file", boardState.readme],
    ["gemini_1_list_dir", "list_dir", JSON.stringify(directory)],
    ["gemini_2_run_check", "run_check", JSON.stringify(checkResult)],
    [editCall.id, editCall.name, editResult],
  ]);
  expect(observations.every(m => !m.isError)).toBe(true);
  expect(result.history.at(-1)?.content).toBe(finalText);

  expect(result.steps.map(step => step.index)).toEqual([0, 1, 2]);
  expect(result.steps.map(step => step.toolResults.length)).toEqual([3, 1, 0]);
  expect(result.steps[2]?.response.text).toBe(finalText);
  expect(result.steps[2]?.response.toolCalls).toEqual([]);

  const expectedUsage = [
    { inputTokens: 120, cacheReadTokens: 100, outputTokens: 30, thinkingTokens: 0 },
    { inputTokens: 150, cacheReadTokens: 110, outputTokens: 15, thinkingTokens: 2 },
    { inputTokens: 180, cacheReadTokens: 140, outputTokens: 10, thinkingTokens: 3 },
  ];
  for (const [index, usage] of expectedUsage.entries()) {
    expect(result.steps[index]?.response.usage).toMatchObject(usage);
  }
  // The provider reports promptTokenCount in full, not net of cache reads.
  expect(result.usage).toMatchObject({
    inputTokens: 450,
    cacheReadTokens: 350,
    outputTokens: 55,
    thinkingTokens: 5,
  });
  expect(result.usage.cacheWriteTokens ?? 0).toBe(0);
}, 5000);
