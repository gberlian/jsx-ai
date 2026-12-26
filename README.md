# jsx-ai

**JSX for structured LLM programs.** `jsx-ai` lets you compose system instructions, messages, tools, schemas, and agent conversations as JSX, then run the same program through provider APIs or a local Codex runtime.

```tsx
// @jsxImportSource jsx-ai
import { callLLM } from "jsx-ai"

const result = await callLLM(
  <>
    <system>You are a careful coding assistant.</system>

    <tool name="read_file" description="Read a UTF-8 file">
      <param name="path" type="string" required>Project-relative path</param>
    </tool>

    <message role="user">Inspect package.json and summarize the project.</message>
  </>,
)

console.log(result.text)
console.log(result.toolCalls)
console.log(result.usage)
```

No React. No provider-specific request JSON in application code. No logging side effects from the core library.

## Why JSX?

LLM applications are naturally compositional: prompts contain reusable instructions, tools contain schemas, agents contain histories, and larger systems assemble those pieces conditionally.

`jsx-ai` treats JSX as the source language for that structure:

```text
JSX components
      │
      ▼
validated PromptIR
      │
      ├── API runtime
      │     └── strategy → provider adapter → HTTP API
      │
      └── Codex runtime
            └── local Codex App Server → ephemeral thread
      │
      ▼
normalized text + tool calls + usage
```

The invariant is the canonical IR, not a provider wire format. Your application owns side effects and domain state; `jsx-ai` owns prompt normalization, provider/runtime lowering, canonical tool history, and the reusable agent loop.

---

## Install

```bash
bun add jsx-ai
```

or:

```bash
npm install jsx-ai
```

Configure TypeScript JSX:

```json
{
  "compilerOptions": {
    "jsx": "react-jsx",
    "jsxImportSource": "jsx-ai"
  }
}
```

`jsx-ai` ships `jsx-runtime` and `jsx-dev-runtime`; React is not required.

---

## Speak an answer with Fish Audio

The model writes an answer and [Fish Audio](https://fish.audio) speaks it into `answer.mp3`. `FISH_API_KEY` is the one key this example adds: the model uses your [login](#quick-start-with-your-own-login) or [runtime](#choose-a-runtime-once). The voice model `s3-pro-free` costs nothing within Fish Audio's fair-use limits. Speech recognition and a voice agent that thinks while the person speaks are in the full example, [`examples/fish-voice.tsx`](examples/fish-voice.tsx).

```bash
export FISH_API_KEY=...       # from https://fish.audio
export JSX_AI_RUNTIME=codex   # ChatGPT login; other runtimes are below
bun run example:fish          # in a clone of this repository, after bun install
```

```tsx
// @jsxImportSource jsx-ai
import { callLLM } from "jsx-ai";

const key = process.env.FISH_API_KEY;
if (!key) throw new Error("Set FISH_API_KEY (from https://fish.audio)");

// 1. The model writes the answer.
const answer = await callLLM(
  <>
    <system>You are heard, not read: answer in one or two short spoken sentences.</system>
    <message role="user">{process.argv[2] ?? "Why is the sky blue?"}</message>
  </>,
);

// 2. Fish Audio speaks it.
const speech = await fetch("https://api.fish.audio/v1/tts", {
  method: "POST",
  headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", model: "s3-pro-free" },
  body: JSON.stringify({ text: answer.text, format: "mp3" }),
});
if (!speech.ok) throw new Error(`Fish Audio: ${speech.status} ${await speech.text()}`);

await Bun.write("answer.mp3", await speech.arrayBuffer());
console.log(`${answer.text}\n\nSaved to answer.mp3`);
```

---

## Quick start with your own login

No API key needed: the same agent program, [`examples/own-login.tsx`](examples/own-login.tsx) (one `add` tool, one system line, `runAgent()`), runs on a Claude Code login or a ChatGPT/Codex login. Run these from a clone of this repository after `bun install`.

### Claude (Claude Code login)

1. Log in with Claude Code once: run `claude` and use `/login`. On Linux and Windows this writes the login to `~/.claude/.credentials.json`. On macOS Claude Code normally keeps it in the Keychain, which jsx-ai does not read: use the Codex login or an API key there.
2. Set `JSX_AI_ANTHROPIC_AUTH=claude-code` and call with a Claude model. jsx-ai then reads `claudeAiOauth.accessToken` from that file on every call (so Claude Code's own refreshes apply; `JSX_AI_CLAUDE_CREDENTIALS` points elsewhere). It sends that token as `Authorization: Bearer …` with the headers `anthropic-beta: claude-code-20250219,oauth-2025-04-20` and `x-app: cli` instead of `x-api-key`. Anthropic accepts this token only when the system prompt starts with `You are Claude Code, Anthropic's official CLI for Claude.`, so jsx-ai sends that line as the first system block and your own system prompt as the next one. There is no default Claude model: pass `--model` or set `JSX_AI_MODEL`.
3. Optional: `JSX_AI_ANTHROPIC_BASE_URL` sends the calls through a relay, e.g. `http://127.0.0.1:5190/anthropic`.

```powershell
$env:JSX_AI_ANTHROPIC_AUTH = "claude-code"
# $env:JSX_AI_ANTHROPIC_BASE_URL = "http://127.0.0.1:5190/anthropic"   # optional relay
bun examples/own-login.tsx --runtime claude --model claude-sonnet-5-5
```

```bash
export JSX_AI_ANTHROPIC_AUTH=claude-code
# export JSX_AI_ANTHROPIC_BASE_URL=http://127.0.0.1:5190/anthropic     # optional relay
bun examples/own-login.tsx --runtime claude --model claude-sonnet-5-5
```

(The example sets `JSX_AI_ANTHROPIC_AUTH=claude-code` itself when you pass `--runtime claude`. Your own programs need the variable.) In your own code, the call options are `{ runtime: "api", provider: "anthropic", model, apiKey: "claude-code-login" }`. The `apiKey` value is only a placeholder that stops jsx-ai from looking for `ANTHROPIC_API_KEY`; the login token is what gets sent.

### Codex (ChatGPT login)

Log in once with `codex login`, through the package, then pick the Codex runtime. Codex chooses the model unless you pass `--model`.

```powershell
bunx @openai/codex login
$env:JSX_AI_RUNTIME = "codex"
bun examples/own-login.tsx --runtime codex
```

```bash
bunx @openai/codex login
export JSX_AI_RUNTIME=codex
bun examples/own-login.tsx --runtime codex
```

If Codex answers `model ... is not supported when using Codex with a ChatGPT account`, the model in your Codex config (`~/.codex/config.toml`) or the one you passed is not in your plan: pass `--model` with one your ChatGPT plan includes, or fix the config.

### Check before you spend a call

`--check` only works out the configuration and prints one line. It calls no model:

```text
$ bun examples/own-login.tsx --runtime claude --model claude-sonnet-5-5 --check
runtime=claude model=claude-sonnet-5-5 auth=claude-code
$ bun examples/own-login.tsx --runtime codex --check
runtime=codex model=codex-default auth=codex-login
```

A bad or missing option exits 1 with a plain message. Without `--check`, the example prints the answer and each step's input/cached/output tokens. `bun run example:own-login -- --runtime codex` is the same command.

---

## Choose a runtime once

Repository examples and normal `callLLM()`/`runAgent()` code do not need provider branches. Runtime selection belongs to `jsx-ai` configuration.

### Provider API runtime

Set a model and its provider credential:

```powershell
$env:JSX_AI_RUNTIME = "api"
$env:JSX_AI_MODEL = "<provider-model-id>"
$env:GEMINI_API_KEY = "..."       # when using Gemini
# $env:OPENAI_API_KEY = "..."     # when using OpenAI
# $env:ANTHROPIC_API_KEY = "..."  # when using Anthropic
```

`jsx-ai` deliberately has **no hard-coded API model default**. Model release cycles are provider-owned; a provider-neutral library should not silently pin applications to one vendor or a model that will later be deprecated.

Model precedence for `callLLM()` is:

```text
callOptions.model
      ↓
JSX_AI_MODEL
      ↓
<prompt model="...">
```

If API mode reaches a call without a model, `jsx-ai` fails with an actionable configuration error.

### ChatGPT-authenticated Codex runtime

Install the optional Codex CLI package and log in once:

```bash
bun add @openai/codex
bunx @openai/codex login
```

Then:

```powershell
$env:JSX_AI_RUNTIME = "codex"
Remove-Item Env:JSX_AI_MODEL -ErrorAction SilentlyContinue
```

With no `JSX_AI_MODEL`, Codex chooses the model from its normal local configuration. You may set `JSX_AI_MODEL` when you intentionally want a library-wide override.

The same JSX application code works in either runtime.

---

## Tools are components

```tsx
const WorkspaceTools = () => (
  <>
    <tool name="list_files" description="List project files" />

    <tool name="read_file" description="Read a UTF-8 file">
      <param name="path" type="string" required>Project-relative path</param>
    </tool>

    <tool name="write_file" description="Write or replace a UTF-8 file">
      <param name="path" type="string" required>Project-relative path</param>
      <param name="content" type="string" required>Complete file contents</param>
    </tool>
  </>
)
```

For nested inputs, use JSON Schema directly:

```tsx
<tool
  name="create_scene"
  description="Create a scene"
  schema={{
    type: "object",
    properties: {
      camera: {
        type: "object",
        properties: {
          fov: { type: "number", minimum: 1, maximum: 179 },
        },
        required: ["fov"],
        additionalProperties: false,
      },
    },
    required: ["camera"],
    additionalProperties: false,
  }}
/>
```

Schemas are normalized and validated before built-in providers receive them.

---

## Agents: let `runAgent()` own the loop

Do not rebuild assistant/tool history and usage accounting by hand. `runAgent()` centralizes the invariant mechanics while leaving tools and application state under your control.

```tsx
// @jsxImportSource jsx-ai
import { runAgent } from "jsx-ai"
import type { CanonicalToolCall, ExtractedMessage } from "jsx-ai"

function Conversation({ history }: { history: readonly ExtractedMessage[] }) {
  return (
    <>
      {history.map(message => (
        <message
          role={message.role}
          toolCalls={message.toolCalls}
          toolCallId={message.toolCallId}
          toolName={message.toolName}
          isError={message.isError}
          attachments={message.attachments}
        >
          {message.content}
        </message>
      ))}
    </>
  )
}

function AgentPrompt({ history }: { history: readonly ExtractedMessage[] }) {
  return (
    <>
      <system>
        You are an autonomous workspace agent. Inspect existing work before changing it.
      </system>

      <WorkspaceTools />

      <tool name="done" description="Finish only when the task is complete">
        <param name="summary" type="string" required>Completion summary</param>
      </tool>

      <Conversation history={history} />
    </>
  )
}

const state = { done: false }

const result = await runAgent({
  state,
  history: [{ role: "user", content: "Create a polished index.html" }],
  buildPrompt: history => <AgentPrompt history={history} />,

  executeTool: async (call: CanonicalToolCall) => {
    switch (call.name) {
      case "list_files":
        return JSON.stringify(await listFiles())
      case "read_file":
        return await readFile(String(call.args.path))
      case "write_file":
        await writeFile(String(call.args.path), String(call.args.content))
        return "written"
      case "done":
        state.done = true
        return "completion accepted"
      default:
        return { content: `Unknown tool: ${call.name}`, isError: true }
    }
  },

  isComplete: () => state.done,
  maxSteps: 12,
  maxToolCalls: 64,
  maxDurationMs: 5 * 60_000,
})

console.log(result.reason)
console.log(result.usage)
```

`runAgent()` owns:

- canonical assistant/tool-result history;
- stable tool-call IDs;
- provider metadata round-tripping;
- tool/model step budgets;
- input/output token budgets;
- cancellation and overall duration limits;
- no-tool recovery and lifecycle events.

Your application owns:

- the JSX contract;
- actual tool side effects;
- filesystem/database/browser state;
- domain validation;
- the definition of “done”.

### Codex efficiency inside an agent run

When the selected runtime is Codex, `jsx-ai` starts one local App Server child process and one ephemeral Codex thread for the lifetime of a `runAgent()` invocation. The first model step sends the complete contract; later steps reuse that thread and send only newly appended host messages/tool results. The child process is closed when the run completes, stops, aborts, or throws. A new `runAgent()` invocation starts fresh.

`callLLM()`, `callText()`, and `streamLLM()` use the same internal App Server transport; one-shot calls create a one-shot ephemeral thread and close it afterward. You never start or manage App Server yourself. This is intentional for worker architectures where a process handles one bounded phase, exits, and another process may continue from durable application state hours or days later.

---

## Canonical history is structured

Tool calls are not flattened into prose. Canonical history retains assistant tool calls and matching tool-result messages:

```ts
{
  role: "assistant",
  content: "",
  toolCalls: [
    { id: "call_1", name: "read_file", args: { path: "package.json" } }
  ]
}

{
  role: "tool",
  toolCallId: "call_1",
  toolName: "read_file",
  content: "{ ... }"
}
```

Provider-specific metadata required for later turns can round-trip opaquely through the canonical call without leaking into application tool semantics.

### Multimodal agent history

Canonical user and tool-result messages may carry local image attachments alongside their text. This is the foundation for browser screenshots, visual references, image-search results, and generated assets:

```ts
return {
  content: "Current game after holding ArrowRight for two seconds.",
  attachments: [
    {
      type: "image",
      path: ".agent/screenshots/movement-004.png",
      mimeType: "image/png",
      alt: "Running game viewport after movement test",
    },
  ],
}
```

`runAgent()` appends that as a normal canonical tool result. On the next Codex model step, `jsx-ai` sends the new attachment as a native App Server `localImage` input while retaining the text/tool-result pairing in canonical history. Relative paths are resolved against `callOptions.codex.workingDirectory` when set, otherwise the current process directory.

When JSX renders canonical history back into the next prompt, preserve attachments just like tool-call fields:

```tsx
<message
  role={message.role}
  toolCalls={message.toolCalls}
  toolCallId={message.toolCallId}
  toolName={message.toolName}
  isError={message.isError}
  attachments={message.attachments}
>
  {message.content}
</message>
```

Image-only user/tool observations are valid (`content: ""` plus at least one attachment). Assistant messages do not accept attachments; generated images should enter history through an application tool result.

Codex is the first runtime wired to canonical local-image attachments. API runtime currently fails clearly when attachments are present instead of silently discarding them; provider-specific multimodal lowering can be added without changing the canonical message shape.

Within one Codex `runAgent()` invocation, attachments follow the same delta-history rule as text: an image is sent when its message is newly appended, not re-sent on every later turn. If history is rewritten and the native thread must resynchronize, the required attachments are sent again with that fresh thread.

### Codex built-in image generation

Codex can expose a built-in `$imagegen` / `image_gen` capability when using ChatGPT-authenticated Codex. This is a Codex runtime capability, not a portable jsx-ai host tool, so the dedicated example intentionally selects `runtime: "codex"` instead of pretending every provider has the same built-in.

```bash
bun run example:image
```

Or provide an output directory and asset request:

```bash
bun run example:image ./image-agent-output "Create a friendly 2D robot companion sprite concept"
```

The example demonstrates a complete visual loop without an OpenAI API key:

```text
Codex built-in image_gen
        │
        ▼
completed imageGeneration item
        │
        ├── result base64 ────────┐
        └── savedPath (fallback)  │
                                  ▼
                         host saves candidate PNG
                                  │
                                  ▼
                       review_latest_image
                                  │
                                  ▼
                     canonical image attachment
                                  │
                                  ▼
                      next Codex model step
                     visually inspects candidate
                                  │
                         regenerate or done
```

The host captures the completed App Server `imageGeneration` item and writes the PNG itself. It prefers the returned base64 `result` and only falls back to `savedPath`, so the example does not depend on Codex successfully persisting `$CODEX_HOME/generated_images/...` on every platform/build. The agent then gets that host-owned PNG back through the normal multimodal tool-result attachment path.

The example keeps Codex itself in a read-only sandbox: image generation is runtime-owned, while publishing the captured PNG into the example workspace is a host-side effect. It also deliberately rejects `done` until the latest candidate has been returned through `review_latest_image` and therefore observed on a later model step.

Built-in image generation availability is controlled by Codex/model/account capability. If your local Codex build does not expose `image_gen`, the example reports that failure instead of silently switching to the API-key image-generation CLI fallback.


### Browserbase visual game QA

The Browserbase example combines Codex reasoning/vision with one recorded remote Chromium session. Browserbase is the browser infrastructure only; the example deliberately does **not** use Stagehand or another model inside Browserbase, so there is no second browser-agent model competing with Codex.

```bash
BROWSERBASE_API_KEY=... \
BROWSERBASE_GAME_URL=https://your-public-game.example \
bun run example:browserbase
```

`BROWSERBASE_GAME_URL` must be reachable from Browserbase's cloud browser. `localhost` on your machine is not the Browserbase browser's localhost; use a deployed preview/public URL or expose local development through a tunnel you control.

The public agent loop stays semantic:

```text
game_open
   ↓
game_snapshot ────────────────┐
   │                          │ PNG attachment
   │                          ▼
   │                    next Codex turn sees it
   ▼
game_press / game_click / game_wait
   ↓
game_snapshot ────────────────┐
   │                          │ screenshot + console/page/network diagnostics
   │                          ▼
   │                    Codex compares what changed
   ▼
done
```

The host tools are intentionally small:

```text
game_open
game_press(key, holdMs?)
game_click(x, y)
game_wait(ms)
game_snapshot(label)
done(summary)
```

`game_snapshot` captures the current viewport into a host-owned PNG and returns it through the normal canonical image-attachment path. The same observation also includes Browserbase/Playwright evidence that is useful when pixels alone are ambiguous: console warnings/errors, uncaught page errors, failed requests, current URL/title/viewport, and an ARIA snapshot when available. Canvas-heavy games may expose little useful ARIA structure, so the screenshot remains the primary visual evidence.

Browserbase's current Playwright quickstart notes that Bun does not support Playwright. The example therefore remains a Bun/TSX jsx-ai agent while spawning a tiny Node sidecar for `@browserbasehq/sdk` + `playwright-core`. The sidecar is an implementation detail: the application still runs one command, and `runAgent()` still owns the model/tool loop.

The Browserbase API key is injected into that sidecar only. The example removes `BROWSERBASE_API_KEY` from the parent environment before the Codex process is created, so model-executed commands do not inherit the browser credential. Game URLs sent back to the model are also stripped of query/hash credentials.

A Browserbase session is opened once and reused for the entire agent run, which also gives you a Browserbase live debugger/session recording for post-run inspection. The sidecar closes the CDP client and requests session release during cleanup.

Use `render()` when you want to inspect the normalized prompt without sending a model request:

```tsx
import { render } from "jsx-ai"

const prompt = render(
  <>
    <system>You are helpful.</system>
    <message role="user">Hello</message>
  </>,
)

console.log(prompt.messages)
```

---

## Context file: one message per turn

Replaying every earlier message makes a long chat expensive and opaque. The context file is the other way: one Markdown document per conversation holds what the model needs from earlier turns, and each request is the system text, the native tools, and **one** user message — the file followed by the new message. A person can open the file, read exactly what the model will see, and edit it; the agent can rewrite its own working memory or compact old turns.

```md
# Brief
Role: reviewer. Keep replies short.

# Working memory
The build uses bun; tests live in test/.

# Earlier
Turns 1–12:
- Turn 1 · 2026-12-01 08:28 UTC: hello → Hello! I'm here.

# Previous turns
## Turn 13 · 2026-12-06 10:00 UTC · 1 m 12 s · 45k in (40k cached), 1.2k out

**Owner:**
> Fix the build.

**Tools (2):**
- run `bun run build` · ok · 3.1 s · 412 chars
- run `sleep 99` · timeout · 5.0 s · 39 chars

**Reply:**
> Fixed: the import path was wrong.
```

Only the four `# ` headings above are structural. Messages and replies are quoted, so headings inside them stay text.

```tsx
import { appendTurnRecord, compactTurnRecords, contextHistory, contextPrompt, replaceContextSection, runAgent, toolRecord } from "jsx-ai";

let context = readFileSync("context.md", "utf8");
const message = "Fix the build.";
const result = await runAgent({
  history: contextHistory(context, message),          // one user message: the file, then the new message
  buildPrompt: (messages) => contextPrompt({ system, tools: <Tools />, context, message, turn: messages.slice(1) }),
  executeTool,
});
// When the turn ends, fold it into the file instead of keeping its messages.
context = appendTurnRecord(context, {
  at: startedAt, message, reply: result.steps.at(-1)?.response.text, ms: result.elapsedMs,
  tokens: { input: result.usage.inputTokens + (result.usage.cacheReadTokens ?? 0), cached: result.usage.cacheReadTokens, output: result.usage.outputTokens },
  tools: calls.map(c => toolRecord({ name: c.name, args: c.args, output: c.output, failed: c.failed, ms: c.ms })),
});
context = replaceContextSection(context, "memory", "New notes");   // e.g. from a checkpoint tool
context = compactTurnRecords(context, { keep: 10 });                 // older turns become one line each in Earlier
```

| Function | Does |
| --- | --- |
| `parseContextFile(text)` / `renderContextFile(file)` | Split into `brief`, `memory`, `earlier`, `turns[]` and back (round-trips). |
| `formatTurnRecord(turn, n)` / `appendTurnRecord(text, turn)` | Render a finished turn: message, each tool (input, outcome, duration, output size), reply, tokens and time. |
| `toolRecord({ name, args, output, failed, ms })` | A tool record with a one-line input summary and `ok` / `timeout` / `error: …` outcome. |
| `replaceContextSection` / `appendContextSection` | Rewrite or extend Brief, Working memory or Earlier. |
| `compactTurnRecords(text, { keep, summary? })` | Keep the newest turns; move older ones into Earlier as the given summary or one generated line each. |
| `contextRequestText` / `contextHistory` / `contextPrompt` | Build the single opening message, as text, as `runAgent` history, or as the full prompt with the turn's own tool messages. |

Tool calls inside the current turn still travel as normal provider messages, so native tool calling and caching work unchanged; only finished turns are folded.

## API runtime: providers and strategies

Provider routing is inferred from the model name unless you explicitly register/override a provider.

| Model family | Built-in adapter | Typical credential |
|---|---|---|
| `gemini-*` | Gemini | `GEMINI_API_KEY` |
| `gpt-*`, `o*`, `chatgpt*` | OpenAI | `OPENAI_API_KEY` |
| `claude-*` | Anthropic | `ANTHROPIC_API_KEY` |
| OpenAI-compatible custom families | OpenAI/custom adapter | provider-specific |

Strategies control how tools are represented for the API runtime:

| Strategy | Purpose |
|---|---|
| `auto` | current library default policy |
| `native` | provider-native function/tool calling |
| `hybrid` | native tools plus behavioral guidance |
| `natural` | natural-language action blocks |
| `nlt` | explicit natural-language tool-selection protocol |
| `xml` | XML tool schema/response protocol |

Codex does not use an API strategy; it uses its structured bridge while preserving the same `LLMResponse` and `runAgent()` contracts.

Sampling controls such as `temperature` are provider/model capabilities, not portable guarantees. `jsx-ai` does not send deprecated temperature settings to modern Gemini generations.

---

## Runtime resolution

`callLLM()` accepts explicit overrides when an application needs them:

```ts
await callLLM(tree, {
  runtime: "api",
  model: "<model-id>",
  strategy: "native",
  timeoutMs: 60_000,
})
```

Explicit options win over environment configuration. Repository examples intentionally avoid these overrides so they can run unchanged under either runtime.

Useful environment variables:

| Variable | Meaning |
|---|---|
| `JSX_AI_RUNTIME` | `api` or `codex` |
| `JSX_AI_MODEL` | optional model override; required somewhere for API `callLLM()` |
| `GEMINI_API_KEY` | Gemini API credential |
| `OPENAI_API_KEY` | OpenAI API credential |
| `ANTHROPIC_API_KEY` | Anthropic API credential |
| `JSX_AI_EXPLORER_URL` | optional model-call telemetry sink |

---

## Limits and subscription fallback

`createFailover()` gives one app hard limits. Its calls use the paid Anthropic API first and move to an approved subscription relay only when Anthropic says the credit or spend limit is used up, when the paid key is refused (401), or when the app reaches its own paid limit. ChatGPT can follow as a [third step](#paid-api-then-claude-then-chatgpt). It is opt-in: `callLLM`, `callText` and `streamLLM` imported directly work as before.

```tsx
import { failoverFromEnv, LimitReachedError } from "jsx-ai"

const ai = failoverFromEnv({ onEvent: event => console.info(JSON.stringify(event)) })   // once per process

try {
  const result = await ai.callLLM(tree, { model: "claude-haiku-5-5", maxTokens: 800 })
} catch (error) {
  if (error instanceof LimitReachedError) showPause(error.retryAt)   // epoch ms, undefined when waiting does not help
  else throw error
}

await runAgent({ ...agent, call: ai.callLLM })   // stops with reason "limit_reached", history intact
ai.usage()                                       // requests, tokens and USD in every window
```

| Server setting | Example | Meaning |
|---|---|---|
| `JSX_AI_APP` | `my-app` | owner of the limits; never take it from a request |
| `JSX_AI_LEDGER` | `/var/lib/my-app/usage.sqlite` | usage file on a local disk, outside the folder a release replaces |
| `ANTHROPIC_API_KEY` | | the paid key |
| `JSX_AI_API_LIMITS` | `0.5 usd/1h, 3 usd/24h` | paid limits; `0 usd/24h` never uses the paid API |
| `JSX_AI_RELAY_URL`, `JSX_AI_RELAY_KEY` or `JSX_AI_RELAY_KEY_FILE` | `https://relay.example` | the approved relay and its key (a value, or the path of a file only this app can read); without it the app stops instead of switching. A refused relay allowance is a `LimitReachedError` with `relayReason` and `retryAt` |
| `JSX_AI_SUBSCRIPTION_LIMITS` | `60 requests/1h, 2000000 tokens/24h` | subscription limits, required with a relay |
| `JSX_AI_COOLDOWN_MS` | `600000` | rest of the paid API after its credit ran out; then one call tries it again |

`createFailover({ app, ledger, api, subscription, cooldownMs, onEvent })` takes the same values in code, plus `api.prices` for models without a built-in price.

| Situation | Result |
|---|---|
| Credit or Anthropic spend limit used up, or paid key refused (401) | same prompt once on the relay |
| App's paid limit reached | relay, nothing sent to the paid API |
| Subscription limit reached | `LimitReachedError`, nothing sent |
| Rate limit, overload, timeout, refused relay key, invalid request | the error, no switch and no retry (a used-up Claude subscription can move on to [ChatGPT](#paid-api-then-claude-then-chatgpt)) |
| Failure after a stream or answer began | the error, no switch |

- Each request is booked at its worst case (prompt bytes plus `maxTokens`) before it is sent and corrected from the reported usage. A small `maxTokens` lets more calls run at once under a limit.
- A request whose real usage never becomes known, such as a timeout, stays booked at its worst case.
- Limits are shared by every process that uses the same `JSX_AI_APP` and `JSX_AI_LEDGER`. Two machines have two ledgers and so two allowances.
- `usage()` and `onEvent` contain no prompts, answers or keys.
- Paid API: Anthropic. Subscription: Anthropic Messages, ChatGPT after it, or ChatGPT alone. Needs Bun, or Node 22.13, 23.4 or newer.

### Paid API, then Claude, then ChatGPT

Add two settings to the ones above, and allow ChatGPT on the calls whose text may go to OpenAI:

```dotenv
JSX_AI_CHATGPT_MODEL=<model allowed for this app>
JSX_AI_CHATGPT_MAX_OUTPUT_TOKENS=4000
```

```ts
const ai = failoverFromEnv()
const text = await ai.callText("claude-haiku-5-5", messages, { allowChatGPT: () => person.agreedToOpenAI })
```

`allowChatGPT` is `true`, `false` or a function asked right before the text would be sent. Without it the step is skipped. It works the same on `callLLM` and `streamLLM`, and in `callOptions` of `runAgent`.

| Optional setting | Meaning |
|---|---|
| `JSX_AI_CHATGPT_RELAY_URL` | the address before `/chatgpt/v1/responses`, when it differs from `JSX_AI_RELAY_URL` (for example `https://relay.example/app`) |
| `JSX_AI_CHATGPT_SEND_MAX_OUTPUT_TOKENS` | `true` if the relay accepts `max_output_tokens` |

| The Claude relay answers | Result |
|---|---|
| `subscription_quota`, `subscription_reserve`, `subscription_unavailable`, or 503 without a reason | ChatGPT if the call allows it, else `LimitReachedError` |
| `app_allowance`, or the app's own subscription limit is reached | `LimitReachedError`; ChatGPT is not asked |
| Anything else, such as a timeout, an overload or `app_busy` | the error, no switch |
| Any failure after the first word | the error, no switch |

- Every call starts at the preferred route again, so an agent can go from Claude to ChatGPT between two steps and back.
- A subscription that is out is not asked until its `Retry-After`, or for a minute when it names no time. Processes that share the ledger share this rest; `usage().subscriptionResting` shows it.
- When every route is out, `retryAt` is the earliest time a provider or a limit named, and undefined when none did.
- Both subscriptions use the same relay key and count against `JSX_AI_SUBSCRIPTION_LIMITS`.
- A prompt with an image is never sent to ChatGPT.
- `timeoutMs` applies to each route. Pass `signal` to limit the whole call.

In code, set `subscription.chatgpt: { model, maxOutputTokens, relayUrl, sendMaxOutputTokens }`.

### ChatGPT through an app-scoped Responses relay

This uses ChatGPT instead of the Claude subscription. For ChatGPT after Claude, use the section above. Here ChatGPT is used unless the call sets `allowChatGPT` to `false` or to a function that returns `false`.

Only use this with a relay that authorizes this app and enforces its own allowance. Keep the same app name, ledger and subscription limits. Set `JSX_AI_RELAY_URL` to the part of the relay address before `/chatgpt/v1/responses`, including any path (`https://relay.example/app` posts to `https://relay.example/app/chatgpt/v1/responses`), `JSX_AI_RELAY_KEY_FILE` to this app's private key file and add:

| Server setting | Value |
|---|---|
| `JSX_AI_RESPONSES_MODEL` | exact model allowed for this app |
| `JSX_AI_RESPONSES_MAX_OUTPUT_TOKENS` | hard output ceiling enforced by the relay or model, including reasoning |
| `JSX_AI_RESPONSES_SEND_MAX_OUTPUT_TOKENS` | set to `true` only if the relay accepts and enforces `max_output_tokens` |

```ts
import { failoverFromEnv } from "jsx-ai"

// With JSX_AI_API_LIMITS="0 usd/24h" no paid key is needed or used.
const ai = failoverFromEnv()
const messages = [{ role: "user" as const, content: "Say OK." }]
for await (const chunk of ai.streamLLM(messages, { timeoutMs: 30_000 })) {
  process.stdout.write(chunk) // OK
}
```

In code, set `subscription.responses: { model, maxOutputTokens, sendMaxOutputTokens }`. For paid-first use, keep the paid Claude model on the call. The relay model always comes from server settings. The adapter posts once to `<relay address>/chatgpt/v1/responses` with the app's bearer key, `store: false` and `stream: true`. It never uses local logins or OpenAI environment keys. Plain OpenAI calls still use Chat Completions.

`callLLM`, `callText` and `runAgent({ ...agent, call: ai.callLLM })` use the same stream. Only a completed response releases function calls to the agent. Text and client functions are supported, not images, hosted tools or temperature controls. Pass `signal` to cancel; `timeoutMs` covers the stream. Unknown usage stays reserved. By default the entire configured output ceiling is reserved and `maxTokens` is **not** sent; never guess a lower ceiling. With `sendMaxOutputTokens: true`, the smaller of the request and server limits is sent and reserved.

---

## Observability

The core library is silent: it does not print routine logs and does not import `measure-fn`.

Structured information is available through:

- `LLMResponse` for model text, tool calls, finish reason, usage, and request diagnostics;
- `AgentRunResult` for cumulative usage, steps, stop reason, tool count, and elapsed time;
- `runAgent({ onEvent })` for one ordered stream of assistant text, progressive tool construction, and model/tool lifecycle;
- `onTextDelta` / `onToolProgress` as convenience callbacks when separate handlers are preferable;
- `registerHook()` for model-call telemetry.

Repository examples use `measure-fn` as a development-only presentation layer. The game builder reports model/tool timing, token usage, generated file sizes, Codex bridge diagnostics, and real intermediate Codex progress while a model step is still running.

### Stream a practical agent UI

For an application with tools, use `runAgent()` once. The simplest production interface is one ordered `onEvent` callback. It includes the words the agent is saying, the tool call it is preparing, and the later host execution lifecycle.

```tsx
let generatedChars = 0
let preparedPath = ""

await runAgent({
  history,
  buildPrompt,
  executeTool,

  onEvent(event) {
    if (event.type === "text_delta") {
      chat.appendAssistantText(event.delta)
      return
    }

    if (event.type === "tool_progress") {
      const progress = event.progress

      if (progress.type === "tool_detected") {
        chat.setActivity(`Preparing ${progress.name}…`)
      }

      if (progress.type === "field_ready" && progress.path[0] === "path") {
        preparedPath = String(progress.value)
        chat.setActivity(`Preparing ${preparedPath}…`)
      }

      if (progress.type === "field_delta" && progress.path[0] === "content") {
        generatedChars += progress.delta.length
        chat.setActivity(`${preparedPath || "file"} · ${generatedChars} characters generated…`)
      }

      if (progress.type === "tool_ready") {
        chat.setActivity(`${progress.call.name} ready`)
      }
      return
    }

    if (event.type === "tool_start") {
      chat.setActivity(`Running ${event.call.name}…`)
    }

    if (event.type === "tool_end") {
      chat.setActivity("")
    }

    if (event.type === "stop") {
      chat.finish(event.reason)
    }
  },
})
```

The same ordered callback can be forwarded over SSE or WebSocket after projecting away any application-only context you do not want on the wire. Event handlers are awaited in emission order, so a slow async handler applies backpressure instead of allowing later tool-progress or execution events to overtake earlier text.

If an application prefers separate handlers, `onTextDelta` and `onToolProgress` remain convenience callbacks. They receive the same semantic data as `text_delta` and `tool_progress` respectively.

The generation/execution boundary is intentional:

```text
model step starts
    │
    ├── assistant text ───────────────→ text_delta
    │
    └── tool call being constructed
          │
          ├── name complete ─────────→ tool_progress: tool_detected
          ├── path complete ─────────→ tool_progress: field_ready(path)
          ├── content chunks ────────→ tool_progress: field_delta(content)
          ├── content complete ──────→ tool_progress: field_ready(content)
          │
          └── complete canonical call
                    │
                    └───────────────→ tool_progress: tool_ready
                                         │
                          execution boundary
                                         │
                                      tool_start
                                         │
                                      executeTool()
                                         │
                                      tool_end
```

`tool_progress` never executes a tool. It is observability/UI data only. `tool_ready` means the model turn has produced a complete canonical call; actual side effects still begin at `tool_start`.

For Codex, `jsx-ai` incrementally decodes the structured response instead of exposing partial JSON. Applications receive semantic events, not fragments such as `{"toolCalls":[{"na`. String argument values can produce `field_delta` events as their decoded contents arrive. A completed primitive/string/object/array argument produces `field_ready`. Nested object/array values are currently surfaced atomically at their top-level argument path.

A tool may theoretically stream arguments before its `name` field. In that unusual case `field_delta` / `field_ready` identify the tool by `index` and omit `name` until `tool_detected` arrives. Application code should therefore use `index` as the stable in-progress identity and treat `name` on field events as optional until `tool_detected` arrives.

Runtimes that do not yet expose progressive structured-tool data still honor the same event contract at turn completion: `jsx-ai` emits final `tool_detected`, top-level `field_ready`, and `tool_ready` events before execution. Likewise, runtimes without assistant text deltas emit the final visible text once as `text_delta`. This keeps application code runtime-neutral.

`runtime_progress` remains available through `onEvent` for optional provider/runtime diagnostics. A normal product UI does not need it.

Run the practical example:

```bash
bun run example:streaming
```

It uses only `onEvent` and shows assistant words arriving, a tool becoming visible while its fields are generated, and the later atomic host execution as separate phases.

### Plain text streaming without an agent

Use `streamLLM()` when there are no structured application tools and you simply want a text stream:

```ts
for await (const chunk of streamLLM([
  { role: "user", content: "Write a short explanation of JSX." },
])) {
  process.stdout.write(chunk)
}
```

`streamLLM()` works with both API and Codex runtimes. A yielded chunk is a transport text delta, not a guaranteed one-token boundary. Under Codex, `jsx-ai` consumes App Server `item/agentMessage/delta` notifications from the local child process.

Use this rule of thumb:

```text
structured agent with tools  → runAgent({ onEvent })
separate callback style      → onTextDelta + onToolProgress (optional convenience)
plain text generation        → streamLLM()
```

Core code returns facts; applications decide how those facts should be displayed.

---

## Skills

Skills provide two-phase context loading from Markdown files with frontmatter:

```md
---
name: bun-expert
description: Bun runtime expertise
---

Use Bun.serve, bun:sqlite, and bun:test where appropriate.
```

Discovery keeps context small:

```tsx
<>
  <Skill path="skills/bun-expert.md" />
  <Skill path="skills/security.md" />
  <UseSkillTool />
</>
```

Resolve only what the agent requests:

```tsx
<Skill path="skills/bun-expert.md" resolve />
```

See `examples/skills-agent.tsx` for an observable end-to-end example.

---

## Lower-level APIs

### `callLLM(tree, options?)`

Use for structured JSX prompts and tool calls. Runtime/model may come from environment configuration.

### `callText(messages, options?)` / `callText(model, messages, options?)`

Use for simple text-only calls. The messages-first form resolves runtime/model through the same `JSX_AI_*` configuration as `callLLM()`; the positional-model form remains available when you want an explicit override.

```ts
const text = await callText([
  { role: "system", content: "Be concise." },
  { role: "user", content: "Summarize this change." },
])
```

### `streamLLM(messages, options?)` / `streamLLM(model, messages, options?)`

Streams user-visible assistant text deltas under either runtime. API runtimes use the provider's streaming transport. Codex uses the local Codex App Server delta event (`item/agentMessage/delta`) while keeping child-process management internal to `jsx-ai`.

A yielded chunk is not guaranteed to equal one tokenizer token. `streamLLM()` is also distinct from `runAgent()`'s `runtime_progress`: the former is visible assistant text; the latter is structured status/activity inside a model step.

### Registry extension points

```ts
const disposeProvider = registerProvider(myProvider)
const disposeStrategy = registerStrategy(myStrategy)

// later

disposeProvider()
disposeStrategy()
```

Registration returns a disposer so tests/plugins do not permanently pollute global registries.

---

## Errors

Transport/runtime failures use exported error classes and stable codes:

```ts
import {
  JsxAiError,
  HttpError,
  RequestTimeoutError,
  ResponseParseError,
  TransportError,
  LimitReachedError,
  isCreditExhausted,
  isJsxAiError,
} from "jsx-ai"
```

Prefer error identity/codes over parsing message strings.

---

## Examples

General examples are runtime-neutral and intentionally observable. `example:image` and `example:browserbase` are intentionally Codex-specific because they demonstrate Codex-native vision/image behavior; the Browserbase example additionally requires a Browserbase account/API key.

```bash
bun run example:own-login -- --runtime codex
bun run example:coding
bun run example:skills
bun run example:runtime
bun run example:text-stream
bun run example:streaming
bun run example:fish
bun run example:fish-voice
bun run example:image
bun run example:browserbase
bun run example:game
```

Set `JSX_AI_RUNTIME` / `JSX_AI_MODEL` outside the example; do not edit the source to switch backends.

### `examples/own-login.tsx`

The smallest agent: one `add` tool, run on your own Claude Code login (`--runtime claude --model <id>`) or ChatGPT/Codex login (`--runtime codex`). `--check` prints the resolved `runtime=… model=… auth=…` line without calling a model. See [Quick start with your own login](#quick-start-with-your-own-login).

### `examples/runtime-agent.tsx`

Small reference agent showing the recommended boundary: JSX defines the contract, `runAgent()` owns loop mechanics, and the application owns host tools.

### `examples/text-stream.ts`

Small runtime-neutral text example using `streamLLM(messages)`. Under Codex it prints real `item/agentMessage/delta` assistant text as the local Codex turn generates it; under API runtime it prints provider text deltas. It also reports chunk count, character count, time to first chunk, and total elapsed time with `measure-fn`.

### `examples/streaming-agent.tsx`

Practical structured-agent UI using one ordered `onEvent` stream: `text_delta` for assistant words, `tool_progress` for a tool/field being prepared, and atomic `tool_start` / `tool_end` for actual host execution. The example counts generated content characters without printing the tool payload itself.

### `examples/fish-speak.tsx`

The shortest voice example: one model answer, spoken by Fish Audio into `answer.mp3`. Pass your own question with `bun run example:fish "Why do cats purr?"`. See [Speak an answer with Fish Audio](#speak-an-answer-with-fish-audio).

### `examples/fish-voice.tsx`

Voice with [Fish Audio](https://fish.audio) in one file: text to speech, speech recognition, and a loop in which the model is called again and again over the words the person has said so far. The model never answers with text: `prepare` writes a line and its voice is made at once, while the person is still speaking; `drop` discards a line that no longer fits; `say` speaks a prepared line, or a new one, once the person has stopped. Every call sees the lines already prepared. Needs `FISH_API_KEY`; the default voice model `s3-pro-free` needs no credit (`FISH_TTS_MODEL`, `FISH_ASR_MODEL` and `FISH_VOICE_ID` change the models and the voice). `--listen <recording>` takes the words from a recording, `--check` prints the configuration without a call. The spoken line is saved to `out/fish-voice.mp3`.

### `examples/codex-image-agent.tsx`

Small Codex-specific image agent using the built-in `$imagegen` capability. It captures the completed image-generation result into a host-owned PNG, returns that file as a canonical image attachment, and makes Codex visually review the candidate before it can finish. This exercises image generation and image recognition in one short loop without an `OPENAI_API_KEY`.


### `examples/browserbase-game-agent.tsx`

Codex visual-QA agent for a Browserbase-hosted Chromium session. It opens one configured game URL, captures an initial screenshot, exercises keyboard/mouse controls, captures a post-interaction screenshot plus browser diagnostics, and requires visual evidence before completion. The paired `browserbase-game-worker.mjs` is a Node/Playwright sidecar so the main jsx-ai agent can continue running under Bun.

### `examples/game-builder-agent.tsx`

A larger three-phase worker-style example:

1. build a playable Canvas game;
2. inspect durable workspace files and improve gameplay;
3. start a fresh agent phase and migrate the renderer.

Each phase has fresh conversation history. The generated workspace is the durable state between phases, matching systems where the next worker/process may run much later.

---

## Benchmark

```bash
JSX_AI_MODEL=<model-id> bun run bench
```

or use the Codex runtime/model configuration you intentionally want to evaluate.

The benchmark records final task outcomes under equal budgets, usage, latency, tool activity, stopping conditions, infrastructure failures, and evaluator results. It does not publish a timeless strategy leaderboard because model/runtime behavior changes.

Benchmarks should always be reported with their model/runtime, scenario, budgets, iteration count, and run date.

---

## Provider contract tests

The built-in API providers are **OpenAI Chat Completions**, **Anthropic Messages**,
and **Google Gemini generateContent**. They are tested against docs-derived,
version-controlled wire fixtures in `test/fixtures/<provider>/*.json`, using
`test/contracts/<provider>.test.ts`. The tests never use real API keys or call
provider endpoints: the `test/contracts/_helpers.ts` fake `fetch` accepts only
explicitly registered URLs and throws `UNMOCKED NETWORK REQUEST` otherwise.
The `.json` SSE fixtures store the actual `event:`/`data:` frames as transport
**byte chunks** (some split mid-event), not pre-parsed tokens. They are
representative examples recreated from official API documentation, **not**
credentialed/live traffic captures.

Run the provider suites with:

```sh
bun test test/contracts
bun test
```

Each adapter is checked for system messages, model and token settings,
native tool declarations, assistant tool calls and subsequent tool results,
the same text/tool/stop-reason/token-usage result from JSON and SSE,
and structured HTTP errors. Error fixtures cover invalid requests (400),
rate limiting (429), service overload (503 or Anthropic 529), and context
limits (400). Provider-specific subclasses (`InvalidRequestError`,
`RateLimitError`, `OverloadedError`, `ContextLengthError`) continue to be
`HttpError` instances with the stable `code === "HTTP_ERROR"`, numeric `status`,
and unmodified `responseBody`. Other HTTP failures remain `HttpError`.

**Add or update a fixture:**

1. Consult the provider's linked official reference below. Capture or redact a
   request and response, remove credentials, user data, and unstable IDs, and
   keep complete provider wire fields rather than an IR representation.
   For streaming, preserve `event:` and `data:` SSE frames, split into an
   ordered `{"chunks": ["...", "..."]}` JSON array. No real keys in fixtures.
2. Add matching `request-text.json`, `response-text.json`,
   `request-tool.json`, `response-tool.json`, `request-roundtrip.json`,
   `stream-text.json`, `stream-tool.json`, `stream-error.json`, `endpoint.json`
   and `error-{invalid-request,
   rate-limit,overloaded,context-length}.json` under that provider directory.
   The `endpoint.json` fixture pins the documented default HTTP and SSE URLs.
   The `stream-error.json` fixture contains `chunks` plus the expected `status`.
   The `request-*` files contain HTTP **bodies**; each `error-*` file has
   `{"status": number, "body": { ... }}`. The mocked transport matches the
   exact URL and optionally the complete request body.
3. Extend the provider suite or adjust the shared assertions in
   `test/contracts/_helpers.ts`. When adding a *new built-in adapter*, add
   `test/contracts/<provider>.test.ts`, a fixture folder, and include its name
   in the `Builtin` fixture type. First ensure native request/body serialization
   agrees with the official specification; then assert that SSE reconstruction
   matches `parseResponse` on text, tool calls, finish reason, and usage.
4. Run `bun test test/contracts` and `bun test` **without network**. Never
   silently regenerate expected fixtures from the adapter under test; review
   fixture changes against the upstream API contract.

**Official wire specifications consulted:**

- [OpenAI Chat Completions create, response, tool calls, streaming chunks,
  usage and images](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
  and [API error codes](https://developers.openai.com/api/docs/guides/error-codes).
  This adapter targets `/v1/chat/completions`, **not** the separate
  [Responses API](https://developers.openai.com/api/reference/resources/responses).
- [Anthropic Messages request/response, system and content blocks](https://platform.claude.com/docs/en/api/messages/create),
  [streaming text/tool JSON deltas and stop reasons](https://platform.claude.com/docs/en/build-with-claude/streaming),
  [tool results](https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview),
  [images](https://platform.claude.com/docs/en/build-with-claude/vision),
  and [error bodies, rate limits and overload](https://platform.claude.com/docs/en/api/errors).
- [Gemini generateContent, systemInstruction, usage, finishReason and SSE](https://aistudio.google.com/api-reference/generate-content),
  [function calls and function responses](https://aistudio.google.com/docs/function-calling),
  [images](https://aistudio.google.com/docs/image-understanding),
  and [HTTP errors](https://aistudio.google.com/docs/troubleshooting).

**Scope:** The OpenAI adapter also routes model names prefixed `deepseek`
and `qwen` to OpenAI-compatible endpoints; these are *not independent built-in
adapters* and endpoint-specific quirks are not guaranteed by the OpenAI fixture
suite. OpenRouter is not a shipped adapter (it can be used only via configurable
OpenAI-compatible base URLs when applicable). The API runtime currently rejects
canonical image attachments before provider serialization; the image links
above are references for future support, **not** a claim of image coverage.
`streamLLM()` deliberately yields text only; adapter
`parseStreamResponse(events)` reconstructs complete streaming text, tool calls,
stop reasons and usage for contract testing/consumers that need the whole reply.
The tests do not verify live vendor compatibility or agent streaming tool
execution.

**Adapter regressions fixed with these contracts:** OpenAI streamed function
argument fragments were discarded; Anthropic `input_json_delta` tool input
fragments were discarded; Gemini streamed `functionCall` parts and their
`thoughtSignature` were discarded from whole-response reconstruction; no
transport-level SSE event iterator existed to retain non-text events; HTTP
invalid-request/rate-limit/overload/context-length errors were all
indistinguishable `HttpError` instances; and the Gemini schema conversion
returned `unknown` despite the strongly typed JSON request body. These are now
covered by the fixture suites or corrected in the adapter/transport types.

---

## Development

```bash
bun install
bun run typecheck
bun test
bun run check
```

Useful scripts:

```text
example:coding   one observable structured tool call
example:skills   skill discovery/resolution
example:runtime      recommended runtime-neutral host-tool agent
example:text-stream  visible assistant text-delta stream (API or Codex)
example:streaming    practical streamed agent UI: text deltas + atomic tools
example:fish         a model answer spoken by Fish Audio
example:fish-voice   voice agent that thinks while the person speaks
example:image        Codex built-in image generation + visual self-review
example:browserbase  Codex visual QA through Browserbase + Playwright screenshots
example:game         multi-phase observable game-building agent
bench            end-to-end strategy benchmark
```

---

## Design principles

1. **JSX is source syntax, not transport.** Provider adapters own wire formats.
2. **The canonical IR is the contract.** Invalid tool schemas/history fail before provider execution.
3. **Runtime choice is configuration.** Application examples do not branch on Gemini/OpenAI/Codex.
4. **Agents own domain state through tools.** `runAgent()` owns repetitive conversation mechanics, not your filesystem/database/browser.
5. **No hidden provider default.** API models must be selected intentionally; Codex may inherit its own configured model.
6. **Core stays quiet.** Structured telemetry is returned; presentation belongs to applications and examples.
7. **Durable application state beats hidden long-lived chat state.** Separate agent runs can reconstruct what matters from files/database/domain state.

---

## License

MIT

## Types

`jsx-ai` ships compiled ESM JavaScript and TypeScript declarations. The published
package exports these entry points with both `import` and `types` conditions:

| Import | Runtime | Declarations |
| --- | --- | --- |
| `jsx-ai` | `dist/index.js` | `dist/index.d.ts` |
| `jsx-ai/jsx-runtime` | `dist/jsx-runtime.js` | `dist/jsx-runtime.d.ts` |
| `jsx-ai/jsx-dev-runtime` | `dist/jsx-dev-runtime.js` | `dist/jsx-dev-runtime.d.ts` |
| `jsx-ai/browser` | `dist/browser/index.js` | `dist/browser/index.d.ts` |

TypeScript's automatic JSX transform is supported with
`"jsx": "react-jsx"` and `"jsxImportSource": "jsx-ai"` in the consuming
application's `tsconfig.json`, or `/** @jsxImportSource jsx-ai */` in an
individual `.tsx` file. Intrinsic tags such as `<prompt>`, `<message>`, `<tool>`
and `<param>` have typed attributes. Import provider-neutral response types
directly from the root package:

```tsx
/** @jsxImportSource jsx-ai */
import { callLLM, type CallOptions, type LLMResponse } from "jsx-ai";

const options: CallOptions = {
  provider: "openai",
  model: "gpt-4o-mini",
  strategy: "native",
};

const response: LLMResponse = await callLLM(
  <prompt>
    <message role="user">Say hello.</message>
  </prompt>,
  options,
);
console.log(response.text, response.toolCalls);
```

`CallOptions` and `TextCallOptions` express provider, runtime, model and request
settings. `Provider` and `ProviderRequest` describe custom backend adapters;
`ProviderResponse` is the provider's raw normalized result, and `LLMResponse`
is the public model response. `AgentRunOptions<State>` and
`AgentRunResult<State>` preserve the caller's state type.

To validate source and public type contracts run `bunx tsc --noEmit`. This
also compiles the consumer-focused fixtures in `test/types.public.tsx` and
`test/types.test-d.ts`. Run `bun run check` for strict type checking followed
by the full Bun tests. `bun run build` generates `dist/**/*.js` and
`dist/**/*.d.ts`; the build's ESM postprocessor resolves all relative imports
to `.js` paths in both emitted JavaScript and declarations. `npm pack --dry-run`
rebuilds through `prepack` and displays the publishable file list, which is
restricted to `dist`, this README and npm's package metadata.
