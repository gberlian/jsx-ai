/**
 * Context file: one Markdown document per conversation that holds everything the model
 * sees beyond the fixed system text. A request is the system text, the native tools, and
 * ONE user message: the context file followed by the new message. Earlier turns are not
 * replayed as provider messages; each finished turn is folded into the file as a short
 * record (the owner's message, the reply, every tool call with its outcome, duration and
 * output size, and the turn's tokens and time).
 *
 * The file is plain Markdown so a person can read and edit it, and so the agent can
 * rewrite parts of it (its working memory, or older turn records compacted into a summary).
 *
 * Layout (only these exact level-1 headings are structural; anything else is body text):
 *
 *   # Brief            (left out when empty)
 *   # Working memory
 *   # Earlier
 *   # Previous turns
 *   ## Turn 1 · ...
 */
import { jsx } from "./jsx-runtime";
import type { ExtractedMessage, JsxAiNode, PromptNode } from "./types";

export type ContextSection = "brief" | "memory" | "earlier" | "turns";

/** The level-1 heading of each section, in file order. */
export const CONTEXT_HEADINGS: Readonly<Record<ContextSection, string>> = Object.freeze({
  brief: "Brief",
  memory: "Working memory",
  earlier: "Earlier",
  turns: "Previous turns",
});
const ORDER: readonly ContextSection[] = ["brief", "memory", "earlier", "turns"];

export interface ContextFile {
  /** Text before the first known heading (kept as written). */
  preamble: string;
  brief: string;
  memory: string;
  earlier: string;
  /** One Markdown block per finished turn, each starting with "## Turn N". */
  turns: string[];
}

export interface ContextToolRecord {
  name: string;
  /** Short, one-line summary of the input (a command, a path, a URL). */
  input?: string;
  ok: boolean;
  /** "ok", "timeout", "error: first line", or a caller's own short outcome. */
  outcome?: string;
  ms?: number;
  /** Size of the tool output the model received, in characters. */
  outputChars?: number;
}

export interface ContextTokens {
  /** All prompt tokens of the turn, cached ones included. */
  input: number;
  /** Prompt tokens read from the provider's cache. */
  cached?: number;
  output: number;
}

export interface ContextTurnRecord {
  /** ISO time the turn started. */
  at: string;
  /** What started the turn: the owner's message, or a board event's text. */
  message: string;
  /** Label for who sent the message (default "Owner"). */
  from?: string;
  reply?: string;
  error?: string;
  tools?: readonly ContextToolRecord[];
  tokens?: ContextTokens;
  ms?: number;
  model?: string;
}

const TURN_HEADING = /^## Turn (\d+)\b/;

function headingOf(line: string): ContextSection | undefined {
  const match = /^# (.+?)\s*$/.exec(line);
  if (!match) return undefined;
  return ORDER.find((key) => CONTEXT_HEADINGS[key] === match[1]);
}

/** Splits a context file into its sections. Unknown headings stay inside the section above them. */
export function parseContextFile(text: string): ContextFile {
  const out: ContextFile = { preamble: "", brief: "", memory: "", earlier: "", turns: [] };
  const bodies: Record<string, string[]> = { preamble: [], brief: [], memory: [], earlier: [], turns: [] };
  let current: ContextSection | "preamble" = "preamble";
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const section = headingOf(line);
    if (section) { current = section; continue; }
    bodies[current]!.push(line);
  }
  out.preamble = bodies.preamble!.join("\n").trim();
  out.brief = bodies.brief!.join("\n").trim();
  out.memory = bodies.memory!.join("\n").trim();
  out.earlier = bodies.earlier!.join("\n").trim();
  const blocks: string[][] = [];
  for (const line of bodies.turns!) {
    if (TURN_HEADING.test(line) || !blocks.length) blocks.push([]);
    blocks.at(-1)!.push(line);
  }
  out.turns = blocks.map((lines) => lines.join("\n").trim()).filter(Boolean);
  return out;
}

/** Writes the sections back as one Markdown document. Empty sections keep their heading, except an empty Brief:
 * the file then opens with the working memory (facts about the agent's setup belong in the system text). */
export function renderContextFile(file: Partial<ContextFile>): string {
  const parts: string[] = [];
  if (file.preamble?.trim()) parts.push(file.preamble.trim());
  for (const key of ORDER) {
    if (key === "brief" && !file.brief?.trim()) continue;
    const body = key === "turns" ? (file.turns ?? []).map((t) => t.trim()).filter(Boolean).join("\n\n") : (file[key] ?? "").trim();
    parts.push(`# ${CONTEXT_HEADINGS[key]}` + (body ? "\n\n" + body : ""));
  }
  return parts.join("\n\n") + "\n";
}

/** Replaces one text section (brief, memory or earlier). */
export function replaceContextSection(text: string, section: Exclude<ContextSection, "turns">, body: string): string {
  const file = parseContextFile(text);
  file[section] = body.trim();
  return renderContextFile(file);
}

/** Adds lines to a text section, after what is already there. */
export function appendContextSection(text: string, section: Exclude<ContextSection, "turns">, body: string): string {
  const file = parseContextFile(text);
  file[section] = [file[section], body.trim()].filter(Boolean).join("\n\n");
  return renderContextFile(file);
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1) + "M";
  if (value >= 10_000) return Math.round(value / 1000) + "k";
  if (value >= 1000) return (value / 1000).toFixed(1) + "k";
  return String(Math.round(value));
}

export function formatDuration(ms: number): string {
  if (ms < 10_000) return (ms / 1000).toFixed(1) + " s";
  const s = Math.round(ms / 1000);
  if (s < 60) return s + " s";
  const m = Math.floor(s / 60);
  if (m < 60) return m + " m " + (s % 60) + " s";
  return Math.floor(m / 60) + " h " + (m % 60) + " m";
}

export function formatSize(chars: number): string {
  if (chars < 1000) return chars + " chars";
  if (chars < 1_000_000) return (chars / 1000).toFixed(chars < 10_000 ? 1 : 0) + "k chars";
  return (chars / 1_000_000).toFixed(1) + "M chars";
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

/** A one-line summary of a tool's arguments: the command, path, URL or query when there is one. */
export function summarizeToolInput(args: unknown, max = 160): string {
  if (typeof args === "string") {
    try { return summarizeToolInput(JSON.parse(args), max); } catch { return oneLine(args, max); }
  }
  if (!args || typeof args !== "object") return args == null ? "" : oneLine(String(args), max);
  const a = args as Record<string, unknown>;
  for (const key of ["command", "path", "url", "query", "name", "task", "id", "project"]) {
    if (typeof a[key] === "string" && a[key]) return oneLine(a[key] as string, max);
  }
  if (typeof a.description === "string" && a.description) return oneLine(a.description, max);
  return oneLine(JSON.stringify(a), max);
}

/** "ok", "timeout", or "error: <first line of the output>". */
export function toolOutcome(output: string, failed: boolean, max = 120): string {
  if (/\btimed out\b|\btimeout\b/i.test(output.split("\n", 3).join(" ")) && failed) return "timeout";
  if (!failed) return "ok";
  const first = output.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  return first ? "error: " + oneLine(first, max) : "error";
}

/** Builds a tool record from what a harness saw when the tool ran. */
export function toolRecord(input: { name: string; args?: unknown; output?: string; failed?: boolean; ms?: number }): ContextToolRecord {
  const output = input.output ?? "";
  const failed = !!input.failed;
  return {
    name: input.name,
    input: summarizeToolInput(input.args),
    ok: !failed,
    outcome: toolOutcome(output, failed),
    ms: input.ms,
    outputChars: output.length,
  };
}

function quote(text: string): string {
  return text.trim().split("\n").map((line) => (line ? "> " + line : ">")).join("\n");
}

/** Renders one turn as a Markdown block. Message and reply are quoted so their own headings stay inert. */
export function formatTurnRecord(turn: ContextTurnRecord, number: number): string {
  const date = new Date(turn.at);
  const when = Number.isNaN(date.getTime()) ? turn.at : date.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const head = [`## Turn ${number}`, when];
  if (turn.ms != null) head.push(formatDuration(turn.ms));
  if (turn.tokens) {
    const cached = turn.tokens.cached ? ` (${formatTokens(turn.tokens.cached)} cached)` : "";
    head.push(`${formatTokens(turn.tokens.input)} in${cached}, ${formatTokens(turn.tokens.output)} out`);
  }
  if (turn.model) head.push(turn.model);
  const lines = [head.join(" · "), "", `**${turn.from ?? "Owner"}:**`, quote(turn.message || "(empty)")];
  const tools = turn.tools ?? [];
  if (tools.length) {
    lines.push("", `**Tools (${tools.length}):**`);
    for (const tool of tools) {
      const parts = [tool.input ? `${tool.name} \`${tool.input.replace(/`/g, "'")}\`` : tool.name, tool.outcome ?? (tool.ok ? "ok" : "error")];
      if (tool.ms != null) parts.push(formatDuration(tool.ms));
      if (tool.outputChars != null) parts.push(formatSize(tool.outputChars));
      lines.push("- " + parts.join(" · "));
    }
  }
  if (turn.reply?.trim()) lines.push("", "**Reply:**", quote(turn.reply));
  if (turn.error?.trim()) lines.push("", "**Stopped:** " + oneLine(turn.error, 400));
  return lines.join("\n");
}

function lastTurnNumber(file: ContextFile): number {
  const last = file.turns.at(-1);
  const match = last ? TURN_HEADING.exec(last) : null;
  return match ? Number(match[1]) : 0;
}

/** Folds a finished turn into the file: its record goes to the end of "Previous turns". */
export function appendTurnRecord(text: string, turn: ContextTurnRecord): string {
  const file = parseContextFile(text);
  file.turns.push(formatTurnRecord(turn, lastTurnNumber(file) + 1));
  return renderContextFile(file);
}

/** One line per turn block: "Turn 3 · 2026-12-06 10:00 UTC: <message> → <reply>". Written by code, not a model. */
export function summarizeTurnBlocks(blocks: readonly string[], max = 140): string {
  return blocks.map((block) => {
    const lines = block.split("\n");
    const head = (lines[0] ?? "").replace(/^## /, "").split(" · ").slice(0, 2).join(" · ");
    const quoted = (label: string) => {
      const start = lines.findIndex((line) => /^\*\*.+:\*\*$/.test(line) && line.includes(label));
      if (start < 0) return "";
      const body: string[] = [];
      for (const line of lines.slice(start + 1)) { if (!line.startsWith(">")) break; body.push(line.replace(/^> ?/, "")); }
      return oneLine(body.join(" "), max);
    };
    const firstLabel = /^\*\*(.+):\*\*$/.exec(lines.find((line) => /^\*\*.+:\*\*$/.test(line)) ?? "")?.[1] ?? "Owner";
    const message = quoted(firstLabel);
    const reply = quoted("Reply") || (lines.find((line) => line.startsWith("**Stopped:**"))?.replace("**Stopped:** ", "stopped: ") ?? "");
    return `- ${head}: ${message || "(no message)"}${reply ? " → " + oneLine(reply, max) : ""}`;
  }).join("\n");
}

/**
 * Keeps the newest `keep` turn records and moves the older ones into "Earlier", as the
 * given summary or, without one, as one generated line per turn.
 */
export function compactTurnRecords(text: string, options: { keep: number; summary?: string }): string {
  const file = parseContextFile(text);
  const keep = Math.max(0, Math.floor(options.keep));
  if (file.turns.length <= keep) {
    if (options.summary?.trim()) file.earlier = [file.earlier, options.summary.trim()].filter(Boolean).join("\n\n");
    return renderContextFile(file);
  }
  const old = file.turns.slice(0, file.turns.length - keep);
  const first = TURN_HEADING.exec(old[0]!)?.[1], last = TURN_HEADING.exec(old.at(-1)!)?.[1];
  const label = first && last ? (first === last ? `Turn ${first}` : `Turns ${first}–${last}`) : `${old.length} turns`;
  const summary = options.summary?.trim() || summarizeTurnBlocks(old);
  file.earlier = [file.earlier, `${label}:\n${summary}`].filter(Boolean).join("\n\n");
  file.turns = file.turns.slice(file.turns.length - keep);
  return renderContextFile(file);
}

/** The text of the single user message: the context file, then the new message under its own heading. */
export function contextRequestText(context: string, message: string, heading = "New message from the owner"): string {
  return [context.trim(), `# ${heading}\n\n${message.trim()}`].filter(Boolean).join("\n\n");
}

export interface ContextPromptInput {
  system: string;
  /** Tool components (a fragment or an array); they stay in the provider's native tool format. */
  tools?: JsxAiNode | readonly JsxAiNode[];
  /** The context file's text. */
  context: string;
  /** The new message that starts this turn. */
  message: string;
  heading?: string;
  /** Messages of the turn in progress (assistant tool calls and tool results), after the opening message. */
  turn?: readonly ExtractedMessage[];
}

/** The opening message of a turn as canonical history, for runAgent({ history }). */
export function contextHistory(context: string, message: string, heading?: string): ExtractedMessage[] {
  return [{ role: "user", content: contextRequestText(context, message, heading) }];
}

/**
 * Builds the request: system text, native tools, one user message with the context file and
 * the new message, then the current turn's own tool calls and results.
 */
export function contextPrompt(input: ContextPromptInput): PromptNode {
  const tools = input.tools == null ? [] : Array.isArray(input.tools) ? input.tools : [input.tools];
  return jsx("prompt", {
    children: [
      jsx("system", { children: input.system }),
      ...tools,
      jsx("message", { role: "user", children: contextRequestText(input.context, input.message, input.heading) }),
      ...(input.turn ?? []).map((m) => jsx("message", {
        role: m.role,
        toolCalls: m.toolCalls,
        toolCallId: m.toolCallId,
        toolName: m.toolName,
        isError: m.isError,
        attachments: m.attachments,
        children: m.content,
      })),
    ],
  }) as PromptNode;
}
