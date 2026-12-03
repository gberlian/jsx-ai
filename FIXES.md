# FIXES — jsx-ai provider and Codex suite

The supplied baseline was **130 pass / 12 fail** (142 tests, 23 files). All 142 original tests remain; none were deleted, skipped, or marked TODO. The completed Linux/Bun 1.3.0 run is **148 pass / 0 fail / 512 assertions** (25 files). The six additional tests cover three provider contracts and three subprocess Codex cases. See `test-output-final.txt` for the verbatim runner log.

## Failure → cause → classification → fix → files

| Failing test | Cause and classification | Fix | Changed files |
| --- | --- | --- | --- |
| XML strategy: `parseResponse: legacy <invocation> format` | **Code regression:** parser accepted only newer `<tool_calls><call>` syntax. | Restore parsing of legacy `<tool_invocations><invocation>` including nested named `<params>` while retaining the new format and the original test. | `src/strategies/xml.ts` |
| GeminiProvider: `buildRequest merges consecutive same-role messages` | **Outdated test:** Gemini correctly keeps each merged message as a separate `parts[]` entry of one `contents` message, rather than concatenating both into part 0. | Keep all role, count, and merge assertions; assert the second message in `parts[1]`. | `src/index.test.ts` |
| OpenAIProvider: `parseResponse gracefully handles malformed JSON arguments` | **Outdated test:** treating invalid tool-call JSON as `{}` would invent a possibly unsafe tool invocation. Parser correctly raises an explicit error. | Assert that malformed arguments throw the precise parser error instead of expecting `{}`. | `src/index.test.ts` |
| OpenAIProvider: `buildRequest uses max_completion_tokens for o4-* reasoning models` | **Outdated test:** reasoning models require `max_completion_tokens` and do not support normal sampling temperature. The implementation already omitted it, while test expected `temperature: 1`. | Continue checking `max_completion_tokens`, absence of `max_tokens`, and now absence of `temperature`. | `src/index.test.ts` |
| `callLLM runtime configuration > fails clearly when API runtime has no intentional model selection` | **Code regression:** silent default `gemini-2.5-flash` contradicted the README's explicit-model requirement for API calls. | Remove default; throw `INVALID_ARGUMENT` with usable guidance for API runtime; preserve Codex's intentionally unspecified model. Update runtime-config unit expectation. | `src/internal/runtime-config.ts`, `src/internal/runtime-config.test.ts` |
| `package version > runtime diagnostics stay in sync with package.json` | **Code regression:** diagnostics said `0.21.0`; package.json is `0.21.4`. | Update `JSX_AI_VERSION` to `0.21.4`, without changing package.json. | `src/version.ts` |
| Codex: `round-trips canonical tools, usage, auth environment, and structured output` | **Mixed:** Codex dynamic-tool spec incorrectly contained OpenAI Chat Completions `type: "function"`; old fake asserted tool calls embedded in assistant JSON, not native `item/tool/call`. | Register `{name,description,inputSchema}` in `thread/start.dynamicTools`; make fake speak bidirectional native JSON-RPC and retain checks for canonical calls, usage, environment isolation, thread/turn and process cleanup. Rename test to describe the current native contract. | `src/runtimes/codex.ts`, `src/runtimes/codex-app-server.ts`, `src/runtimes/codex.test.ts` |
| Codex: `rejects undeclared tools returned by Codex` | **Mixed:** outdated fake produced assistant JSON and native runtime needed strict rejection/propagation. | Reject undeclared native tools and non-object arguments with `INVALID_RESPONSE`; wake the turn notification loop if handler errors to prevent a hang. Test via `item/tool/call` RPC. | `src/runtimes/codex.ts`, `src/runtimes/codex-app-server.ts`, `src/runtimes/codex.test.ts` |
| Codex: `routes callLLM through Codex from environment without requiring an API key or model` | **Outdated fake plus model-default regression:** fake expected old assistant-JSON envelope; model selection for API and Codex needed distinct defaults. | Exercise real app-server event format through the original fake, preserve unset model for Codex, and add a separate fake subprocess test with API-key sanitization. | `src/internal/runtime-config.ts`, `src/runtimes/codex.test.ts`, `test/codex-stdio.test.ts` |
| Codex: `forwards progress, reuses one thread within runAgent, sends deltas, and closes the process` | **Mixed:** obsolete per-turn `applicationTools` fixture; runtime restarted a thread after a deferred tool acknowledgment, duplicating history. | Register tools at thread start, process native progress/text events, skip already-known assistant tool-call history, and pass only incremental tool-result messages through the same thread. Preserve progress, usage, cleanup and history assertions. | `src/runtimes/codex.ts`, `src/runtimes/codex.test.ts`, `test/codex-stdio.test.ts` |
| Codex: `feeds tool-result image attachments into the next Codex turn without resending old images` | **Mixed:** obsolete assistant-JSON fake and resync behavior did not model native dynamic tools correctly. | Emit native dynamic-tool RPC; assert next turn contains `localImage` without resending prior user image or restarting thread. | `src/runtimes/codex.ts`, `src/runtimes/codex.test.ts`, `test/codex-stdio.test.ts` |
| Codex: `streams assistant text and semantic tool construction while execution stays atomic` | **Outdated test fixture:** real app-server streams `item/agentMessage/delta` and sends native `item/tool/call`, not streamed JSON tool construction. | Preserve streaming, tool-detection/field-ready, and atomic deferred host-execution checks using native app-server events. | `src/runtimes/codex.test.ts`, `test/codex-stdio.test.ts` |

## New deterministic tests and fixture

`test/fixtures/fake-codex.ts` launches as a separate Bun process and speaks newline-delimited JSON-RPC over stdio: `initialize`, `thread/start`, `turn/start`, `turn/started`, `turn/completed`, native `item/tool/call`, tool replies, `item/agentMessage/delta`, progress, and usage. Fixture turns are supplied via `JSX_AI_FAKE_TURNS`, with wire traces logged to `JSX_AI_FAKE_LOG`; there are no network, API key or real-Codex dependencies. Unsupported RPC methods return errors.

`test/codex-stdio.test.ts` adds three tests using the existing `__setCodexAppServerLauncherForTests` test-only seam: Codex environment routing without provider credentials or a model; subprocess round-tripping native tools, progress, streaming, images, usage and same-thread reuse; and undeclared-tool rejection. The normal runtime launcher is unchanged and continues to run the actual `codex app-server --stdio` by default.

`test/contract.test.ts` adds three recorded-sample, no-network provider contract tests. They lower the **same JSX program** (system instruction, user message, one JSON-schema tool) for OpenAI Chat Completions, Gemini generateContent, and Anthropic Messages, assert each documented wire request shape, and normalize each sample response into the same text/tool-call/token-usage result. An official API docs URL appears in a comment for each provider.

## Documented protocols reviewed

- OpenAI **Chat Completions** request/response, `tools[].function.parameters`, and reasoning-token parameter rules: https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
- OpenAI **Responses** API (a distinct endpoint and function-tool envelope; this library's OpenAI contract test intentionally exercises its existing *Chat Completions* provider): https://developers.openai.com/api/reference/resources/responses/methods/create
- Google Gemini `generateContent`: roles, per-message parts and `functionDeclarations`: https://ai.google.dev/api/generate-content
- Anthropic Messages, top-level `system`, `tools[].input_schema`, and `tool_use`: https://platform.claude.com/docs/en/api/http/messages/create
- OpenAI Codex app-server README, experimental `dynamicTools` registration and `item/tool/call` JSON-RPC: https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md

## Actual verification and limits

`bun test` **passed** on Linux with Bun 1.3.0. A standalone Bun executable was invoked through `BUN_BE_BUN=1 /mnt/data/work/bun test` because the ordinary `bun` command was not installed. The full final runner output is saved in `test-output-final.txt`.

The import-only smoke test **passed** with `OPENAI_API_KEY`, `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, and `GOOGLE_API_KEY` removed:

```sh
env -u OPENAI_API_KEY -u GEMINI_API_KEY -u ANTHROPIC_API_KEY -u GOOGLE_API_KEY \
  BUN_BE_BUN=1 /mnt/data/work/bun \
  -e "import {callLLM} from './src/index.ts'; if (typeof callLLM !== 'function') throw Error('missing callLLM');"
```

`bun install` was **attempted but could not complete** because the sandbox refused dependency registry connections (including `@openai/codex`, `@types/bun`, TypeScript). Thus the precise `bun install && bun test` command cannot be claimed as an end-to-end pass here, though the test runner itself completed green. `tsc --noEmit` also could not be verified because development dependencies and Node/Bun typings are missing. This Linux environment cannot verify **Windows-specific subprocess spawning or path handling**, the actual installed Codex binary, Codex login, or live remote provider behavior. Those limitations do not affect the deterministic fake-stdio and no-key import results.

No package.json version or dependency was changed, and no original test was removed, skipped or replaced with TODO.
