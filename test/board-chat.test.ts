import { expect, test } from "bun:test";
import { render } from "../src";
import type { AgentRunOptions } from "../src/agent";
import type { LLMResponse } from "../src/types";
import { jsx } from "../src/jsx-runtime";
import {
  createMemoryBoardFs,
  runBoardChat,
  type BoardFileSystem,
} from "../examples/board-chat-agent";

const boardState = {
  readme: "# Example project\nRun bun test before completing a card.",
  goals: "# Goals\n- [~] Add board chat\n- [ ] Publish release\n",
  resumeNote: "Implementation is ready; verification is still pending.",
};
const message = "Verify board chat and mark the card complete if the check passes.";
const proof = "bun test: 1 passed";
const finalText = "Board chat passed its check and the card is complete.";

test("board chat runs a parallel batch, records proof and preserves history/usage", async () => {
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
    // No timer or fallback releases this gate: serial execution must time out.
    await barrier;
    expect(started.size).toBe(3);
    finished.add(name);
  }

  const fs: BoardFileSystem = {
    async readFile(path) {
      // Only the first-step read participates. edit_card reads GOALS.md later.
      if (path === "README.md") await enter("read_file");
      return await memory.readFile(path);
    },
    async listDir(path) {
      await enter("list_dir");
      return await memory.listDir(path);
    },
    async writeFile(path, content) {
      expect(finished.size).toBe(3);
      return await memory.writeFile(path, content);
    },
  };

  const usage = [
    { inputTokens: 120, cacheReadTokens: 0, cacheWriteTokens: 100, outputTokens: 30, thinkingTokens: 1 },
    { inputTokens: 40, cacheReadTokens: 100, cacheWriteTokens: 20, outputTokens: 15, thinkingTokens: 2 },
    { inputTokens: 25, cacheReadTokens: 120, cacheWriteTokens: 0, outputTokens: 10, thinkingTokens: 3 },
  ];
  const responses: LLMResponse[] = [
    {
      text: "",
      toolCalls: [
        { id: "read-1", name: "read_file", args: { path: "README.md" } },
        { id: "list-1", name: "list_dir", args: { path: "." } },
        { id: "check-1", name: "run_check", args: { command: "bun test" } },
      ],
      raw: {},
      usage: usage[0]!,
    },
    {
      text: "",
      toolCalls: [
        {
          id: "edit-1", name: "edit_card",
          args: { card: "Add board chat", status: "x", proof },
        },
      ],
      raw: {},
      usage: usage[1]!,
    },
    { text: finalText, toolCalls: [], raw: {}, usage: usage[2]! },
  ];

  const expectedTools = [
    ["read-1", "read_file", boardState.readme],
    ["list-1", "list_dir", JSON.stringify(["GOALS.md", "README.md", "src/"])],
    ["check-1", "run_check", JSON.stringify({ exitCode: 0, tail: proof })],
    ["edit-1", "edit_card", `Updated GOALS.md: [x] Add board chat\n    proof: ${proof}`],
  ];

  let modelCalls = 0;
  let initialSystem: unknown;
  const call: NonNullable<AgentRunOptions["call"]> = async tree => {
    const step = modelCalls++;
    const response = responses[step];
    if (!response) throw new Error(`Unexpected model step ${step}`);
    const rendered = render(tree);
    expect(rendered.tools.map(tool => tool.name)).toEqual([
      "read_file", "list_dir", "edit_card", "run_check",
    ]);
    expect(JSON.stringify(rendered.system)).toContain("README.md");
    expect(JSON.stringify(rendered.system)).toContain("Example project");
    if (step === 0) initialSystem = rendered.system;
    else expect(rendered.system).toEqual(initialSystem);

    expect(rendered.messages[0]?.role).toBe("user");
    expect(rendered.messages[0]?.content).toContain(boardState.goals.trim());
    expect(rendered.messages[0]?.content).toContain(boardState.resumeNote);
    expect(rendered.messages[0]?.content).toContain(message);

    const observed = rendered.messages.filter(m => m.role === "tool");
    expect(observed.map(m => [m.toolCallId, m.toolName, m.content]))
      .toEqual(expectedTools.slice(0, step === 0 ? 0 : step === 1 ? 3 : 4));
    expect(observed.every(m => !m.isError)).toBe(true);
    if (step > 0) {
      expect(started.size).toBe(3);
      expect(finished.size).toBe(3);
    }
    if (step === 2) {
      expect(await memory.readFile("GOALS.md")).toBe(
        `# Goals\n- [x] Add board chat\n    proof: ${proof}\n- [ ] Publish release\n`,
      );
    }
    return response;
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
  expect(await memory.readFile("GOALS.md")).toBe(
    `# Goals\n- [x] Add board chat\n    proof: ${proof}\n- [ ] Publish release\n`,
  );

  expect(result.history.map(m => m.role)).toEqual([
    "user", "assistant", "tool", "tool", "tool", "assistant", "tool", "assistant",
  ]);
  const calls = result.history.flatMap(m => m.role === "assistant" ? m.toolCalls ?? [] : []);
  const observations = result.history.filter(m => m.role === "tool");
  expect(calls.map(c => [c.id, c.name])).toEqual(expectedTools.map(([id, name]) => [id, name]));
  expect(observations.map(m => [m.toolCallId, m.toolName, m.content])).toEqual(expectedTools);
  expect(observations.every(m => !m.isError)).toBe(true);
  expect(result.history.at(-1)?.content).toBe(finalText);

  expect(result.steps.map(step => step.index)).toEqual([0, 1, 2]);
  expect(result.steps.map(step => step.toolResults.length)).toEqual([3, 1, 0]);
  expect(result.steps.map(step => step.response.usage)).toEqual(usage);
  expect(result.usage).toEqual({
    inputTokens: 185,
    cacheReadTokens: 220,
    cacheWriteTokens: 120,
    outputTokens: 55,
    thinkingTokens: 6,
  });
}, 5000);
