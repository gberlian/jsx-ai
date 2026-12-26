# Codex without the app server

**Decision.** jsx-ai can talk to ChatGPT-login models directly, without the Codex app server: the ChatGPT backend's Responses endpoint accepts the Codex CLI's own login, our own instructions and our own function tools. jsx-ai does not have that transport yet. Building it is a new provider of about 400 lines plus tests (one to two days), and it is not urgent: the app-server runtime works today.

## What works today

`runtime: "codex"` (src/runtimes/codex.ts) is a facade over `CodexAppServerRuntime` (src/runtimes/codex-app-server.ts). It starts `codex app-server --stdio` from the installed `@openai/codex` package and speaks JSON-RPC to it: a thread per agent session, our tools sent as dynamic tools, the Codex process doing the HTTP calls with the login in `~/.codex/auth.json`. Nothing in jsx-ai calls the ChatGPT backend over HTTP itself; the OpenAI provider (src/providers/openai.ts) sends API-key Chat Completions only.

The board uses this path for every Codex workspace: `callOptions` returns `{ runtime: "codex", provider: "openai", model }` (default `gpt-5.6-sol`), so each Codex turn spawns or reuses a Codex app-server process.

## The direct path, tested

On 8 Dec one request went straight to `https://chatgpt.com/backend-api/codex/responses` with the access token and account id from `~/.codex/auth.json` (headers `Authorization: Bearer …`, `chatgpt-account-id`, `OpenAI-Beta: responses=experimental`, `originator: codex_cli_rs`), model `gpt-5.6-sol`, our own one-line `instructions`, one custom function tool, `store: false`, `stream: true`. It answered 200 with a normal Responses event stream (`response.output_text.delta` … `response.completed`), the text "OK" and full usage (126 input tokens, of which 103 were the tool). So neither Codex's own base prompt nor the app server is required.

## Server relay

An app with its own scoped relay key can use Responses now. This does not read or refresh a local Codex login.

![[../README.md#ChatGPT through an app-scoped Responses relay]]

## What is missing for direct local login

- A `chatgpt` transport in jsx-ai: the Responses request body (instructions, input items, function tools, `function_call` / `function_call_output` items for the tool loop), SSE parsing into `LLMResponse` (text, tool calls, usage with cached tokens).
- Token refresh: the access token expires; refresh with the `refresh_token` the way the Codex CLI does, and write it back to `auth.json` without fighting a running Codex CLI (its lock file).
- The context file maps directly: system text as `instructions`, the context file plus the new message as one user input item, the turn's own tool calls as Responses items.
- Tests with recorded streams, like the Anthropic and OpenAI providers have.

Effort: one to two days. Gain: no Codex process per turn (faster start, less memory), and the Instructions tab shows exactly what is sent, because jsx-ai builds the body itself instead of the app server adding its own text.

## Switching the board, once it exists

The board would change one line in `callOptions` (board/src/harness/provider.ts): `{ runtime: "api", provider: "chatgpt", model }` instead of `{ runtime: "codex", … }`. Until then the board keeps the app-server runtime.
