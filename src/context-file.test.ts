import { expect, test } from "bun:test";
import { jsx } from "./jsx-runtime";
import { extract } from "./render";
import {
  appendContextSection,
  appendTurnRecord,
  compactTurnRecords,
  contextHistory,
  contextPrompt,
  contextRequestText,
  formatTurnRecord,
  parseContextFile,
  renderContextFile,
  replaceContextSection,
  summarizeToolInput,
  toolOutcome,
  toolRecord,
} from "./context-file";

const turn = {
  at: "2026-12-06T10:00:00.000Z",
  message: "Fix the build.\n# not a section",
  reply: "Fixed.\n\n# Brief\nstill quoted",
  ms: 72_000,
  tokens: { input: 45_210, cached: 40_000, output: 1_234 },
  tools: [
    toolRecord({ name: "run", args: { description: "Build", command: "bun run build", timeout_seconds: 600 }, output: "exit 0 · 3.1 s\nok", ms: 3100 }),
    toolRecord({ name: "run", args: { command: "sleep 99" }, output: "timed out after 5 s (timeout_seconds 5)", failed: true, ms: 5000 }),
    toolRecord({ name: "read_file", args: '{"path":"src/a.ts"}', output: "ENOENT: no such file\nstack", failed: true, ms: 2 }),
  ],
};

test("a turn record lists the message, every tool with outcome, time and size, the reply and the tokens", () => {
  const block = formatTurnRecord(turn, 3);
  expect(block.split("\n")[0]).toBe("## Turn 3 · 2026-12-06 10:00 UTC · 1 m 12 s · 45k in (40k cached), 1.2k out");
  expect(block).toContain("> Fix the build.\n> # not a section");
  expect(block).toContain("- run `bun run build` · ok · 3.1 s · 17 chars");
  expect(block).toContain("- run `sleep 99` · timeout · 5.0 s");
  expect(block).toContain("- read_file `src/a.ts` · error: ENOENT: no such file · 0.0 s");
  expect(block).toContain("**Reply:**\n> Fixed.\n>\n> # Brief");
});

test("sections round-trip; quoted headings inside turns and unknown headings stay body text", () => {
  let text = renderContextFile({ brief: "Role: reviewer", memory: "", earlier: "", turns: [] });
  expect(text).toBe("# Brief\n\nRole: reviewer\n\n# Working memory\n\n# Earlier\n\n# Previous turns\n");
  text = appendTurnRecord(text, turn);
  text = appendTurnRecord(text, { ...turn, message: "Second", tools: [], tokens: undefined, ms: undefined });
  text = replaceContextSection(text, "memory", "# Notes\nThe build uses bun.");
  const file = parseContextFile(text);
  expect(file.brief).toBe("Role: reviewer");
  expect(file.memory).toBe("# Notes\nThe build uses bun.");
  expect(file.turns).toHaveLength(2);
  expect(file.turns[1]!.startsWith("## Turn 2 · ")).toBe(true);
  expect(renderContextFile(parseContextFile(text))).toBe(text);
  expect(parseContextFile("Owner note on top\n# Brief\nx").preamble).toBe("Owner note on top");
  expect(appendContextSection(text, "earlier", "One more line")).toContain("# Earlier\n\nOne more line\n\n# Previous turns");
});

test("an empty Brief is left out, so the file opens with the working memory", () => {
  const text = renderContextFile({ brief: "", memory: "Uses bun." });
  expect(text).toBe("# Working memory\n\nUses bun.\n\n# Earlier\n\n# Previous turns\n");
  expect(replaceContextSection(text, "brief", "Role: reviewer").startsWith("# Brief\n\nRole: reviewer\n\n# Working memory")).toBe(true);
});

test("compaction keeps the newest turns and writes the older ones into Earlier", () => {
  let text = renderContextFile({ brief: "b" });
  for (let i = 1; i <= 5; i++) text = appendTurnRecord(text, { ...turn, message: "message " + i, reply: "reply " + i, tools: [] });
  const generated = parseContextFile(compactTurnRecords(text, { keep: 2 }));
  expect(generated.turns.map((t) => t.split(" · ")[0])).toEqual(["## Turn 4", "## Turn 5"]);
  expect(generated.earlier).toStartWith("Turns 1–3:\n- Turn 1 · 2026-12-06 10:00 UTC: message 1 → reply 1");
  const written = parseContextFile(compactTurnRecords(text, { keep: 0, summary: "We fixed the build." }));
  expect(written.turns).toEqual([]);
  expect(written.earlier).toBe("Turns 1–5:\nWe fixed the build.");
  // A new turn after compaction continues the numbering.
  expect(parseContextFile(appendTurnRecord(compactTurnRecords(text, { keep: 1 }), turn)).turns[1]).toStartWith("## Turn 6");
});

test("the request is the system text, native tools and one user message with the context and the new message", () => {
  const tool = jsx("tool", { name: "run", description: "Run bash", children: [jsx("param", { name: "command", type: "string", required: true, children: "Command" })] });
  const context = renderContextFile({ brief: "Be brief." });
  const turnMessages = [
    { role: "assistant" as const, content: "", toolCalls: [{ id: "c1", name: "run", args: { command: "ls" } }] },
    { role: "tool" as const, content: "exit 0", toolCallId: "c1", toolName: "run" },
  ];
  const extracted = extract(contextPrompt({ system: "You help.", tools: tool, context, message: "List files", turn: turnMessages }));
  expect(extracted.system).toBe("You help.");
  expect(extracted.tools.map((t) => t.name)).toEqual(["run"]);
  expect(extracted.messages[0]).toEqual({ role: "user", content: contextRequestText(context, "List files") });
  expect(extracted.messages[0]!.content).toEndWith("# New message from the owner\n\nList files");
  expect(extracted.messages.slice(1).map((m) => m.role)).toEqual(["assistant", "tool"]);
  expect(contextHistory(context, "Task failed", "Board event")).toEqual([{ role: "user", content: context.trim() + "\n\n# Board event\n\nTask failed" }]);
});

test("tool input summaries prefer the command or path and stay on one line", () => {
  expect(summarizeToolInput({ description: "x", command: "git status\n  --short" })).toBe("git status --short");
  expect(summarizeToolInput({ a: 1 })).toBe('{"a":1}');
  expect(summarizeToolInput("x".repeat(300), 10)).toBe("xxxxxxxxx…");
  expect(toolOutcome("exit 2\nboom", true)).toBe("error: exit 2");
  expect(toolOutcome("anything", false)).toBe("ok");
});
