#!/usr/bin/env bun
// @jsxImportSource jsx-ai
/**
 * Run one small jsx-ai agent on your own login, no API key:
 *
 *   bun run examples/own-login.tsx --runtime claude --model <claude-model-id>   # Claude Code login
 *   bun run examples/own-login.tsx --runtime codex                              # ChatGPT/Codex login
 *
 * Options:
 *   --runtime claude|codex   which login to use (default: JSX_AI_RUNTIME=codex -> codex, otherwise required)
 *   --model <id>             model id; Claude needs it (or JSX_AI_MODEL), Codex picks its own when omitted
 *   --check                  resolve the configuration, print one line and exit; never calls a model
 *
 * Claude: log in once with Claude Code (`claude`, then /login). This example sets JSX_AI_ANTHROPIC_AUTH=claude-code
 * for you; jsx-ai then reads the OAuth token from ~/.claude/.credentials.json on every call and starts the system
 * prompt with Claude Code's introduction line, which Anthropic requires for that token.
 * Codex: log in once with `bunx @openai/codex login`.
 */

import { existsSync } from "node:fs";
import { runAgent } from "../src/index";
import type { CallOptions, CanonicalToolCall, ExtractedMessage } from "../src/index";

type Runtime = "claude" | "codex";

function fail(message: string): never {
  console.error(`own-login: ${message}`);
  console.error("usage: bun run examples/own-login.tsx --runtime claude|codex [--model <id>] [--check] [question]");
  process.exit(1);
}

function parseArgs(argv: readonly string[]) {
  let runtime: string | undefined;
  let model: string | undefined;
  let check = false;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") check = true;
    else if (arg === "--runtime" || arg === "--model") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) fail(`${arg} needs a value`);
      i++;
      if (arg === "--runtime") runtime = value;
      else model = value;
    } else if (arg.startsWith("--runtime=")) runtime = arg.slice("--runtime=".length);
    else if (arg.startsWith("--model=")) model = arg.slice("--model=".length);
    else if (arg.startsWith("--")) fail(`unknown option ${arg}`);
    else rest.push(arg);
  }
  return { runtime, model, check, question: rest.join(" ") };
}

const args = parseArgs(process.argv.slice(2));

const runtimeArg = args.runtime ?? (process.env.JSX_AI_RUNTIME === "codex" ? "codex" : undefined);
if (!runtimeArg) fail("missing --runtime; use --runtime claude (Claude Code login) or --runtime codex (ChatGPT/Codex login)");
if (runtimeArg !== "claude" && runtimeArg !== "codex")
  fail(`unknown runtime "${runtimeArg}"; use --runtime claude or --runtime codex`);
const runtime: Runtime = runtimeArg;

const model = args.model?.trim() || process.env.JSX_AI_MODEL?.trim() || undefined;
if (runtime === "claude" && !model)
  fail("Claude needs a model: pass --model <claude-model-id> (for example claude-sonnet-5-5) or set JSX_AI_MODEL");
if (runtime === "claude" && !/^claude/i.test(model!))
  fail(`--runtime claude needs a Claude model id (starting with "claude"); got "${model}"`);

const auth = runtime === "claude" ? "claude-code" : "codex-login";

// Codex: an explicit Claude model makes no sense there; treat it as "let Codex choose" only when not explicit.
const codexModel = runtime === "codex" && model && !/^claude/i.test(model) ? model : undefined;
const shownModel = runtime === "claude" ? model! : codexModel ?? "codex-default";

if (args.check) {
  console.log(`runtime=${runtime} model=${shownModel} auth=${auth}`);
  process.exit(0);
}

// ── Real run ──

let callOptions: CallOptions;
if (runtime === "claude") {
  process.env.JSX_AI_ANTHROPIC_AUTH = "claude-code";
  const credentials =
    process.env.JSX_AI_CLAUDE_CREDENTIALS ||
    `${process.env.USERPROFILE || process.env.HOME}/.claude/.credentials.json`;
  if (!existsSync(credentials))
    fail(`no Claude Code login found at ${credentials}; run "claude" and log in once (/login), then try again`);
  // The login token replaces the API key; jsx-ai only needs a placeholder so it does not look for ANTHROPIC_API_KEY.
  callOptions = { runtime: "api", provider: "anthropic", model: model!, apiKey: "claude-code-login" };
} else {
  callOptions = { runtime: "codex", ...(codexModel ? { model: codexModel } : {}) };
}

const question = args.question || "What is 1234 plus 5678? Use the add tool, then answer in one short sentence.";

function AgentPrompt({ history }: { history: readonly ExtractedMessage[] }) {
  return (
    <prompt strategy="native">
      <system>
        You are a small calculator agent: use the add tool for every addition, then give the final answer in one
        short sentence without calling any tool.
      </system>
      <tool name="add" description="Add two numbers and return the sum">
        <param name="a" type="number" required>First number</param>
        <param name="b" type="number" required>Second number</param>
      </tool>
      {history.map((message) => (
        <message
          role={message.role}
          toolCalls={message.toolCalls}
          toolCallId={message.toolCallId}
          toolName={message.toolName}
          isError={message.isError}
        >
          {message.content}
        </message>
      ))}
    </prompt>
  );
}

function executeTool(call: CanonicalToolCall) {
  if (call.name !== "add") return { content: `Unknown tool: ${call.name}`, isError: true };
  const a = Number(call.args.a), b = Number(call.args.b);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return { content: "add needs two numbers a and b", isError: true };
  return { content: String(a + b) };
}

console.log(`runtime=${runtime} model=${shownModel} auth=${auth}`);
console.log(`question: ${question}\n`);

const result = await runAgent({
  history: [{ role: "user", content: question }],
  buildPrompt: (history) => <AgentPrompt history={history} />,
  executeTool,
  callOptions,
  maxSteps: 4,
  maxToolCalls: 4,
  maxDurationMs: 3 * 60_000,
});

const answer = [...result.history].reverse().find((m) => m.role === "assistant" && m.content.trim())?.content.trim();
console.log(`answer: ${answer ?? "(no text answer)"}`);
console.log(`finished: ${result.reason === "no_tool_calls" && answer ? "answered" : result.reason} after ${result.steps.length} step(s), ${result.toolCallsExecuted} tool call(s)`);
for (const step of result.steps) {
  const u = step.response.usage;
  console.log(
    `step ${step.index + 1}: input=${u?.inputTokens ?? 0} cached=${u?.cacheReadTokens ?? 0} output=${u?.outputTokens ?? 0}`,
  );
}
console.log(
  `total: input=${result.usage.inputTokens} cached=${result.usage.cacheReadTokens ?? 0} output=${result.usage.outputTokens}`,
);
