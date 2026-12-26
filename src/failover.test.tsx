/** @jsxImportSource jsx-ai */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent } from "./agent";
import { LimitReachedError } from "./errors";
import { createFailover, failoverFromEnv, type FailoverEvent, type FailoverOptions } from "./failover";

type Handler = (body: any, request: Request) => Response | Promise<Response>;
const MODEL = "claude-haiku-5-5";
const HOUR = 3_600_000;
const usage = { input_tokens: 10, output_tokens: 5 };
const answer = (text = "ok"): Response =>
  Response.json({ type: "message", content: [{ type: "text", text }], stop_reason: "end_turn", usage });
const refuse = (status: number, type: string, message: string, extra = {}): Response =>
  Response.json({ type: "error", error: { type, message, ...extra } }, { status });
const noCredit = () => refuse(400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API.");
const sse = (...events: { type: string; [key: string]: unknown }[]): Response =>
  new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(``),
    { headers: { "content-type": "text/event-stream" } });
const begin = { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } };
const say = (text: string) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
const end = [{ type: "message_delta", delta: {}, usage: { output_tokens: 5 } }, { type: "message_stop" }];

function host() {
  const seen: { body: any; headers: Headers }[] = [];
  const state = { seen, handler: answer as Handler };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const body = await request.json();
      seen.push({ body, headers: request.headers });
      return state.handler(body, request);
    },
  });
  return Object.assign(state, { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) });
}
const api = host();
const relay = host();
afterAll(() => {
  api.stop();
  relay.stop();
});

let folder = "";
let events: FailoverEvent[] = [];
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "failover-"));
  events = [];
  for (const side of [api, relay]) {
    side.seen.length = 0;
    side.handler = () => answer();
  }
});

interface Setup {
  app?: string;
  usd?: number;
  requests?: number;
  windowMs?: number;
  cooldownMs?: number;
  prices?: FailoverOptions["api"]["prices"];
  relay?: false;
}
function policy(setup: Setup = {}) {
  const windowMs = setup.windowMs ?? HOUR;
  return createFailover({
    app: setup.app ?? "app-a",
    ledger: join(folder, "usage.sqlite"),
    cooldownMs: setup.cooldownMs ?? 60_000,
    api: { apiKey: "paid-key", baseUrl: api.url, limits: [{ windowMs, usd: setup.usd ?? 1 }],
      ...(setup.prices ? { prices: setup.prices } : {}) },
    ...(setup.relay === false ? {} : { subscription: {
      relayUrl: relay.url, relayKey: "relay-key", limits: [{ windowMs, requests: setup.requests ?? 50 }] } }),
    onEvent: (event) => events.push(event),
  });
}
const hi = [{ role: "user" as const, content: "private words" }];
const ask = (app: ReturnType<typeof policy>, options = {}) =>
  app.callText(MODEL, hi, options).then((text) => text, (error) => error.code ?? String(error));

describe("when the paid API is used up", () => {
  const refusals: [string, () => Response][] = [
    ["credit balance", noCredit],
    ["billing error", () => refuse(402, "billing_error", "Payment problem")],
    ["spend cap", () => refuse(429, "rate_limit_error", "You have reached your API usage limits: ...", { details: { error_code: "enforced_spend_limit_reached" } })],
    ["own spend limit", () => refuse(400, "invalid_request_error", "You have reached your specified API usage limits. You will regain access later.")],
  ];
  for (const [name, refusal] of refusals)
    test(`${name}: the same request goes to the relay with the relay key`, async () => {
      api.handler = refusal;
      const app = policy();
      expect(await ask(app)).toBe("ok");
      expect(relay.seen[0]!.body).toEqual(api.seen[0]!.body);
      expect(api.seen[0]!.headers.get("x-api-key")).toBe("paid-key");
      expect(relay.seen[0]!.headers.get("x-api-key")).toBe("relay-key");
      expect(await ask(app)).toBe("ok");
      expect([api.seen.length, relay.seen.length]).toEqual([1, 2]);
      expect(app.usage().api[0]).toMatchObject({ requests: 0, usd: 0 });
    });

  test("one call probes after the cooldown and success brings the paid API back", async () => {
    let credit = false;
    api.handler = async () => {
      if (!credit) return noCredit();
      await Bun.sleep(80);
      return answer("paid");
    };
    relay.handler = () => answer("relay");
    const app = policy({ cooldownMs: 150 });
    expect(await ask(app)).toBe("relay");
    credit = true;
    expect(await ask(app)).toBe("relay");
    await Bun.sleep(170);
    const both = await Promise.all([ask(app), ask(app), ask(app)]);
    expect(both.sort()).toEqual(["paid", "relay", "relay"]);
    expect(await ask(app)).toBe("paid");
    expect(events.filter((event) => event.type === "recovered")).toHaveLength(1);
    expect(app.usage().apiRestingUntil).toBeUndefined();
  });

  test("without a relay it stops with a limit error", async () => {
    api.handler = noCredit;
    const app = policy({ relay: false });
    expect(await ask(app)).toBe("LIMIT_REACHED");
    expect(await ask(app)).toBe("LIMIT_REACHED");
    expect(api.seen).toHaveLength(1);
  });
});

test("unrelated errors reach the caller and are sent once", async () => {
  const errors = [
    refuse(400, "invalid_request_error", "messages: your credit balance is too low is what the user wrote"),
    refuse(403, "permission_error", "no access"),
    refuse(429, "rate_limit_error", "Slow down"),
    refuse(500, "api_error", "Internal error"),
    refuse(529, "overloaded_error", "Overloaded"),
  ];
  const app = policy();
  for (const error of errors) {
    api.handler = () => error;
    expect(await ask(app)).toBe("HTTP_ERROR");
  }
  api.handler = async () => {
    await Bun.sleep(300);
    return answer();
  };
  expect(await ask(app, { timeoutMs: 40 })).toBe("REQUEST_TIMEOUT");
  expect(api.seen).toHaveLength(6);
  expect(relay.seen).toHaveLength(0);
  // The 500 and the timeout may have been billed, so both stay booked at their worst case.
  expect(app.usage().api[0]).toMatchObject({ requests: 2, unsettled: 2 });
});

describe("limits", () => {
  const prices = { [MODEL]: { input: 0, output: 1000 } };

  test("parallel calls cannot pass the paid limit together", async () => {
    api.handler = async () => {
      await Bun.sleep(60);
      return answer("paid");
    };
    relay.handler = () => answer("relay");
    // 100 answer tokens cost at most 0.10 USD, so three fit into 0.35 USD at once.
    const app = policy({ usd: 0.35, prices });
    const got = await Promise.all(Array.from({ length: 10 }, () => ask(app, { maxTokens: 100 })));
    expect(got.filter((text) => text === "paid")).toHaveLength(3);
    expect(got.filter((text) => text === "relay")).toHaveLength(7);
    expect(app.usage().api[0]).toMatchObject({ requests: 3, unsettled: 0, usd: 0.015 });
    expect(await ask(app, { maxTokens: 100 })).toBe("paid");
  });

  test("separate processes share the limit of their app", async () => {
    const code = `import { createFailover } from ${JSON.stringify(join(import.meta.dir, "failover.ts"))};
      const app = createFailover({ app: "shared", ledger: process.env.LEDGER, api: { apiKey: "p", baseUrl: process.env.API, limits: [{ windowMs: 3600000, usd: 0 }] },
        subscription: { relayUrl: process.env.RELAY, relayKey: "r", limits: [{ windowMs: 3600000, requests: 7 }] } });
      const got = await Promise.all(Array.from({ length: 5 }, () => app.callText("${MODEL}", [{ role: "user", content: "hi" }]).catch(e => e.code)));
      console.log(got.join());`;
    const runs = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, "-e", code], {
      env: { ...process.env, LEDGER: join(folder, "usage.sqlite"), API: api.url, RELAY: relay.url }, stdout: "pipe", stderr: "inherit" }));
    const got = (await Promise.all(runs.map((run) => new Response(run.stdout).text()))).join(`,`).split(/[^A-Za-z_]+/).filter(Boolean);
    expect(got.filter((text) => text === "ok")).toHaveLength(7);
    expect(got.filter((text) => text === "LIMIT_REACHED")).toHaveLength(13);
    expect([api.seen.length, relay.seen.length]).toEqual([0, 7]);
  }, 20_000);

  test("usage survives a restart and belongs to one app", async () => {
    const first = policy({ usd: 0, requests: 1 });
    expect(await ask(first)).toBe("ok");
    first.close();
    const again = policy({ usd: 0, requests: 1 });
    expect(await ask(again)).toBe("LIMIT_REACHED");
    const other = policy({ app: "app-b", usd: 0, requests: 1 });
    expect(await ask(other)).toBe("ok");
    expect(again.usage().subscription[0]!.requests).toBe(1);
  });

  test("the allowance returns when the window has passed, at the time the error names", async () => {
    const app = policy({ usd: 0, requests: 1, windowMs: 300 });
    expect(await ask(app)).toBe("ok");
    const error = await app.callText(MODEL, hi).catch((caught) => caught);
    expect(error).toBeInstanceOf(LimitReachedError);
    expect(error).toMatchObject({ app: "app-a", route: "subscription" });
    await Bun.sleep(error.retryAt - Date.now() + 5);
    expect(await ask(app)).toBe("ok");
  });

  test("a model without a price is refused before anything is sent", async () => {
    const app = policy();
    expect(await app.callText("claude-unknown-9", hi).catch((error) => error.code)).toBe("INVALID_ARGUMENT");
    expect(api.seen.length + relay.seen.length).toBe(0);
  });
});

test("a stream moves to the relay before its first word and never after it", async () => {
  const read = async (app: ReturnType<typeof policy>) => {
    let text = "";
    try {
      for await (const chunk of app.streamLLM(MODEL, hi)) text += chunk;
      return text;
    } catch (error) {
      return `${text}|${(error as { code?: string }).code}`;
    }
  };
  relay.handler = () => sse(begin, say("re"), say("lay"), ...end);
  api.handler = noCredit;
  const moved = policy();
  expect(await read(moved)).toBe("relay");
  expect(moved.usage().subscription[0]).toMatchObject({ requests: 1, unsettled: 0, inputTokens: 10, outputTokens: 5 });

  api.handler = () => sse(begin, say("half"), { type: "error", error: { type: "billing_error", message: "Payment problem" } });
  const broken = policy({ app: "app-b" });
  expect(await read(broken)).toBe("half|HTTP_ERROR");
  expect(relay.seen).toHaveLength(1);
  expect(broken.usage().api[0]).toMatchObject({ requests: 1, unsettled: 1 });
});

test("an agent keeps its tool results when the route changes, and stops at the limit", async () => {
  const toolUse = (id: string) => Response.json({ type: "message", stop_reason: "tool_use", usage,
    content: [{ type: "tool_use", id, name: "pay", input: {} }] });
  api.handler = (body) => (body.messages.length === 1 ? toolUse("one") : noCredit());
  relay.handler = () => toolUse("two");
  const app = policy({ requests: 1 });
  let paid = 0;
  const result = await runAgent({
    history: [{ role: "user", content: "Pay once" }],
    call: app.callLLM,
    callOptions: { model: MODEL, strategy: "native" },
    buildPrompt: (history) => (
      <>
        <tool name="pay" description="Pay" />
        {history.map((message) => <message role={message.role} toolCalls={message.toolCalls} toolCallId={message.toolCallId} toolName={message.toolName}>{message.content}</message>)}
      </>
    ),
    executeTool: () => {
      paid++;
      return "paid";
    },
  });
  expect(result.reason).toBe("limit_reached");
  expect(paid).toBe(2);
  expect(result.history).toHaveLength(5);
  expect(relay.seen[0]!.body.messages).toHaveLength(3);
});

test("a refusal the relay sends inside a started answer is an error, not an empty answer", async () => {
  relay.handler = () => refuse(200, "rate_limit_error", "Every subscription is out of quota");
  const app = policy({ usd: 0 });
  const error = await app.callText(MODEL, hi).catch((caught) => caught);
  expect(error).toMatchObject({ name: "RateLimitError", status: 429 });
  expect(app.usage().subscription[0]!.requests).toBe(0);
});

test("usage and events carry no words or keys", async () => {
  api.handler = noCredit;
  relay.handler = () => answer("secret reply");
  const app = policy({ requests: 1 });
  await ask(app);
  await ask(app);
  expect(events.map((event) => event.type)).toEqual(["fallback", "usage", "fallback", "limit_reached"]);
  const shown = JSON.stringify([events, app.usage()]);
  for (const secret of ["private words", "secret reply", "paid-key", "relay-key"]) expect(shown).not.toContain(secret);
});

test("machine-wide sign-in and address settings do not change the route", async () => {
  const names = ["JSX_AI_ANTHROPIC_AUTH", "JSX_AI_ANTHROPIC_BASE_URL", "JSX_AI_RUNTIME"] as const;
  const saved = names.map((name) => process.env[name]);
  Object.assign(process.env, { JSX_AI_ANTHROPIC_AUTH: "claude-code", JSX_AI_ANTHROPIC_BASE_URL: "http://127.0.0.1:1", JSX_AI_RUNTIME: "codex" });
  try {
    expect(await ask(policy())).toBe("ok");
    expect(api.seen[0]!.headers.get("x-api-key")).toBe("paid-key");
    expect(api.seen[0]!.headers.get("authorization")).toBeNull();
  } finally {
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
});

test("settings come from the server and unsafe ones are refused", async () => {
  const env = { JSX_AI_APP: "app-a", JSX_AI_LEDGER: join(folder, "env.sqlite"), ANTHROPIC_API_KEY: "paid-key", JSX_AI_API_LIMITS: "0.5 usd/1h, 2 usd/7d",
    JSX_AI_RELAY_URL: relay.url, JSX_AI_RELAY_KEY: "relay-key", JSX_AI_SUBSCRIPTION_LIMITS: "20 requests/1h,900000 tokens/24h" };
  const shown = failoverFromEnv({}, env).usage();
  expect(shown.api.map((row) => [row.windowMs, row.limit])).toEqual([[HOUR, { usd: 0.5 }], [168 * HOUR, { usd: 2 }]]);
  expect(shown.subscription.map((row) => row.limit)).toEqual([{ requests: 20 }, { tokens: 900_000 }]);
  const bad = [{ JSX_AI_APP: "" }, { JSX_AI_LEDGER: "usage.sqlite" }, { JSX_AI_API_LIMITS: "" }, { JSX_AI_API_LIMITS: "5 requests/1h" },
    { JSX_AI_RELAY_URL: "http://relay.example" }, { JSX_AI_RELAY_KEY: "" }, { JSX_AI_SUBSCRIPTION_LIMITS: "" }];
  for (const change of bad) expect(() => failoverFromEnv({}, { ...env, ...change })).toThrow("Failover");
  expect(await ask(policy(), { apiKey: "another" })).toBe("INVALID_ARGUMENT");
});

describe("the approved relay's answers", () => {
  test("an used-up app allowance is a limit error with the reason and the reset time", async () => {
    api.handler = noCredit;
    relay.handler = () => new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "used up" } }),
      { status: 429, headers: { "x-relay-reason": "app_allowance", "retry-after": "3600", "x-should-retry": "false" } });
    const app = policy();
    const error: any = await app.callText(MODEL, hi).catch((e) => e);
    expect(error).toBeInstanceOf(LimitReachedError);
    expect(error.relayReason).toBe("app_allowance");
    expect(error.retryAt).toBeGreaterThan(Date.now());
    expect(relay.seen).toHaveLength(1);
  });

  test("a refused paid key moves the call to the relay once", async () => {
    api.handler = () => refuse(401, "authentication_error", "invalid x-api-key");
    expect(await ask(policy())).toBe("ok");
    expect([api.seen.length, relay.seen.length]).toEqual([1, 1]);
  });

  test("the relay key can be read from a file", async () => {
    const file = join(folder, "key");
    writeFileSync(file, "file-key\n");
    api.handler = noCredit;
    const app = createFailover({ app: "app-f", ledger: join(folder, "u.sqlite"),
      api: { apiKey: "paid-key", baseUrl: api.url, limits: [{ windowMs: HOUR, usd: 1 }] },
      subscription: { relayUrl: relay.url, relayKeyFile: file, limits: [{ windowMs: HOUR, requests: 5 }] } });
    expect(await ask(app)).toBe("ok");
    expect(relay.seen[0]!.headers.get("x-api-key")).toBe("file-key");
  });
});

describe("app-scoped Responses relay", () => {
  const config = { model: "gpt-fixture", maxOutputTokens: 500 };
  const app = (paid = false, sendMaxOutputTokens = false, requests = 4, name = "chat") => createFailover({
    app: name, ledger: join(folder, "chat.sqlite"),
    api: { baseUrl: api.url, apiKey: paid ? "paid" : undefined, limits: [{ windowMs: HOUR, usd: paid ? 1 : 0 }] },
    subscription: { relayUrl: relay.url, relayKey: `key-${name}`, limits: [{ requests, windowMs: HOUR }],
      responses: { ...config, sendMaxOutputTokens } },
    onEvent: e => events.push(e),
  });
  const delta = (text: string) => ({ type: "response.output_text.delta", delta: text });
  const message = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
  const completed = (...output: unknown[]) => ({ type: "response.completed", response: { status: "completed", output,
    usage: { ...usage, input_tokens_details: { cached_tokens: 6 }, output_tokens_details: { reasoning_tokens: 2 } } } });
  const tool = { type: "function_call", call_id: "call_a", name: "lookup", arguments: '{"id":2}' };
  const failed = { type: "response.failed", response: { error: { type: "billing_error" } } };

  test("a paid refusal moves to the configured Responses model once, with no paid secret or raw chat payload", async () => {
    api.handler = noCredit;
    let path = "";
    relay.handler = (_, r) => { path = new URL(r.url).pathname; return sse(completed(message("ok"))); };
    const p = app(true, true);
    expect(await ask(p, { maxTokens: 100 })).toBe("ok");
    expect(path).toBe("/chatgpt/v1/responses");
    expect(api.seen[0]!.headers.get("x-api-key")).toBe("paid");
    const { headers, body } = relay.seen[0]!;
    expect(headers.get("authorization")).toBe("Bearer key-chat");
    expect(headers.get("x-api-key")).toBeNull();
    expect(body).toMatchObject({ model: config.model, stream: true, store: false, max_output_tokens: 100,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: hi[0]!.content }] }] });
    expect(body.messages).toBeUndefined();
    expect(p.usage().subscription[0]).toMatchObject({ inputTokens: 10, outputTokens: 5, requests: 1, unsettled: 0 });
    expect(events.at(-1)).toMatchObject({ model: config.model, usd: 0, estimated: false });
    expect(JSON.stringify(events)).not.toContain("key-chat");
    expect(JSON.stringify(events)).not.toContain(hi[0]!.content);
  });

  test("zero paid cap, streamed function arguments, call ID round trip and agent text without repeats", async () => {
    relay.handler = () => relay.seen.length === 1 ? sse(
      { type: "response.output_item.added", output_index: 1, item: { ...tool, arguments: "" } },
      { type: "response.function_call_arguments.delta", output_index: 1, delta: '{"id":' },
      { type: "response.function_call_arguments.delta", output_index: 1, delta: '2}' },
      { type: "response.function_call_arguments.done", output_index: 1 }, completed(),
    ) : sse(delta("al"), delta("l"), completed(message("all")));
    const p = app();
    const called: unknown[] = [], chunks: string[] = [];
    await runAgent({
      state: {}, call: p.callLLM, callOptions: { strategy: "native" }, history: hi, maxSteps: 2,
      onTextDelta: d => { chunks.push(d.delta); },
      buildPrompt: history => <><system>test</system><tool name="lookup" description="look"><param name="id" type="number" required /></tool>
        {history.map(m => <message role={m.role} toolCalls={m.toolCalls} toolCallId={m.toolCallId} toolName={m.toolName}>{m.content}</message>)}
      </>,
      executeTool: call => { called.push(call.args); return "found"; },
    });
    expect(called).toEqual([{ id: 2 }]);
    expect(chunks).toEqual(["al", "l"]);
    expect(api.seen).toHaveLength(0);
    const { body } = relay.seen[1]!;
    expect(body.instructions).toBe("test");
    expect(body.max_output_tokens).toBeUndefined();
    expect(body.tools[0]).toMatchObject({ type: "function", name: "lookup", parameters: { required: ["id"] } });
    expect(body.input.slice(-2)).toEqual([tool, { type: "function_call_output", call_id: tool.call_id, output: "found" }]);
    expect(p.usage().subscription[0]).toMatchObject({ requests: 2, inputTokens: 20, outputTokens: 10 });
  });

  test("server-only settings pin the model, keep cached usage and enforce reservations", async () => {
    const file = join(folder, "key");
    writeFileSync(file, "test-key\n");
    const env = { JSX_AI_APP: "test", JSX_AI_LEDGER: join(folder, "env.sqlite"), JSX_AI_API_LIMITS: "0 usd/24h",
      JSX_AI_RELAY_URL: relay.url, JSX_AI_RELAY_KEY_FILE: file, JSX_AI_SUBSCRIPTION_LIMITS: "3000 tokens/1h",
      JSX_AI_RESPONSES_MODEL: config.model, JSX_AI_RESPONSES_MAX_OUTPUT_TOKENS: "500" };
    expect(() => failoverFromEnv({}, { ...env, JSX_AI_API_LIMITS: "1 usd/24h" })).toThrow("apiKey");
    expect(() => failoverFromEnv({}, { ...env, JSX_AI_RESPONSES_MODEL: "" })).toThrow("MODEL");
    const tooBig = failoverFromEnv({}, { ...env, JSX_AI_RESPONSES_MAX_OUTPUT_TOKENS: "3000" });
    expect(await ask(tooBig, { maxTokens: 1 })).toBe("LIMIT_REACHED");
    const p = failoverFromEnv({}, env);
    relay.handler = () => sse(completed(message("ok")));
    const r = await p.callLLM(<message role="user">test</message>, { model: "untrusted" });
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 6, thinkingTokens: 2 });
    expect(r.request?.body.model).toBe(config.model);
    expect(relay.seen[0]!.headers.get("authorization")).toBe("Bearer test-key");
    expect(await ask(p, { retries: 2 })).toBe("INVALID_ARGUMENT");
    expect(await ask(p, { apiKey: "other" })).toBe("INVALID_ARGUMENT");
    expect(relay.seen).toHaveLength(1);
  });

  test("text streams settle once; separate apps and concurrent calls cannot share reservations", async () => {
    relay.handler = () => sse(delta("one"), delta("two"), completed(message("onetwo")));
    const first = app(false, false, 1), other = app(false, false, 1, "other");
    const chunks: string[] = [];
    for await (const chunk of first.streamLLM(hi)) chunks.push(chunk);
    expect(chunks).toEqual(["one", "two"]);
    expect(first.usage().subscription[0]).toMatchObject({ requests: 1, unsettled: 0, outputTokens: 5 });
    expect(await ask(first)).toBe("LIMIT_REACHED");
    expect((await Promise.all([ask(other), ask(other)])).sort()).toEqual(["LIMIT_REACHED", "onetwo"]);
    expect(relay.seen.map(r => r.headers.get("authorization"))).toEqual(["Bearer key-chat", "Bearer key-other"]);
  });

  test("never switch after paid output even without message_start, never retry after relay output", async () => {
    api.handler = () => sse(say("paid"), { type: "error", error: { type: "billing_error" } });
    relay.handler = () => sse(delta("relay"), failed);
    for (const paid of [true, false]) {
      const p = app(paid);
      const s = p.streamLLM(MODEL, hi);
      expect((await s.next()).value).toBe(paid ? "paid" : "relay");
      expect(await s.next().catch(e => e.code)).toBe("HTTP_ERROR");
      expect(p.usage()[paid ? "api" : "subscription"][0]!.unsettled).toBe(1);
    }
    expect([api.seen.length, relay.seen.length]).toEqual([1, 1]);
  });

  test("truncated, incomplete or duplicate calls cannot execute; unknown usage stays booked", async () => {
    const p = app();
    const done = { type: "response.output_item.done", item: tool };
    for (const tail of [[], [{ type: "response.incomplete" }], [completed(tool, tool)]]) {
      relay.handler = () => sse(done, ...tail);
      expect(await p.callLLM(<message role="user">hi</message>).catch(e => e.code)).toBe("INVALID_RESPONSE");
    }
    relay.handler = () => sse({ type: "response.output_item.added", item: tool }, completed());
    expect(await p.callLLM(<message role="user">hi</message>).catch(e => e.code)).toBe("INVALID_RESPONSE");
    expect(p.usage().subscription[0]).toMatchObject({ requests: 4, unsettled: 4, outputTokens: 2000 });
  });

  test("an allowance refusal returns reset time and releases the booking; redirects never carry the key", async () => {
    const p = app();
    relay.handler = () => new Response("denied", { status: 429, headers: { "x-relay-reason": "app_allowance", "retry-after": "10" } });
    const e = await p.callText(hi).catch(error => error);
    expect(e).toMatchObject({ code: "LIMIT_REACHED", relayReason: "app_allowance" });
    expect(e.retryAt).toBeGreaterThan(Date.now());
    relay.handler = () => Response.redirect(api.url, 307);
    expect(await ask(p)).toBe("HTTP_ERROR");
    expect(api.seen).toHaveLength(0);
    expect(p.usage().subscription[0]!.requests).toBe(0);
  });

  test("timeout and cancellation interrupt the response body, including after a text delta", async () => {
    const p = app();
    relay.handler = () => new Response(new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta("go"))}\n\n`));
    } }), { headers: { "content-type": "text/event-stream" } });
    expect(await ask(p, { timeoutMs: 100 })).toBe("REQUEST_TIMEOUT");
    const ctrl = new AbortController();
    const it = p.streamLLM(hi, { timeoutMs: 1000, signal: ctrl.signal });
    expect((await it.next()).value).toBe("go");
    ctrl.abort(new Error("stop"));
    expect(await it.next().catch(e => e.message)).toBe("stop");
    expect(p.usage().subscription[0]).toMatchObject({ requests: 2, unsettled: 2 });
  });
});

describe("paid API, then Claude, then ChatGPT", () => {
  const said = (text: string) => ({ type: "response.completed", response: { status: "completed", usage,
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] } });
  const declined = (reason?: string, seconds?: number, status = 429) =>
    new Response(JSON.stringify({ type: "error", error: { type: status === 429 ? "rate_limit_error" : "api_error", message: "declined" } }),
      { status, headers: { ...(reason ? { "x-relay-reason": reason } : {}), ...(seconds ? { "retry-after": String(seconds) } : {}) } });
  let claude: Handler;
  let chatgpt: Handler;
  let asked = { claude: 0, chatgpt: 0 };
  beforeEach(() => {
    asked = { claude: 0, chatgpt: 0 };
    api.handler = noCredit;
    claude = () => answer("Claude");
    chatgpt = () => sse(said("ChatGPT"));
    relay.handler = (body, request) => {
      const path = new URL(request.url).pathname;
      if (path === "/v1/messages") {
        asked.claude++;
        return claude(body, request);
      }
      if (path !== "/app/chatgpt/v1/responses") return refuse(404, "not_found_error", path);
      asked.chatgpt++;
      return chatgpt(body, request);
    };
  });
  const chain = (extra: { app?: string; tokens?: number; requests?: number; cooldownMs?: number; output?: number } = {}) => createFailover({
    app: extra.app ?? "chain", ledger: join(folder, "chain.sqlite"), cooldownMs: extra.cooldownMs ?? 60_000,
    api: { apiKey: "paid-key", baseUrl: api.url, limits: [{ windowMs: HOUR, usd: 1 }] },
    subscription: { relayUrl: relay.url, relayKey: "relay-key",
      limits: [{ windowMs: HOUR, requests: extra.requests ?? 50, ...(extra.tokens ? { tokens: extra.tokens } : {}) }],
      chatgpt: { relayUrl: `${relay.url}/app`, model: "gpt-fixture", maxOutputTokens: extra.output ?? 500 } },
    onEvent: (event) => events.push(event),
  });
  const yes = { allowChatGPT: true };
  const failure = (app: ReturnType<typeof chain>, options = {}): Promise<any> => app.callText(MODEL, hi, options).then(() => undefined, (error) => error);
  const secondsLeft = (error: any) => Math.round((error.retryAt - Date.now()) / 1000);

  test("each route is asked once, in order, and both subscriptions count against one limit", async () => {
    claude = () => declined("subscription_quota", 30);
    const app = chain();
    expect(await ask(app, yes)).toBe("ChatGPT");
    expect([api.seen.length, asked.claude, asked.chatgpt]).toEqual([1, 1, 1]);
    const sent = relay.seen.at(-1)!;
    expect(sent.body.model).toBe("gpt-fixture");
    expect(sent.headers.get("authorization")).toBe("Bearer relay-key");
    expect(app.usage().subscription[0]).toMatchObject({ requests: 1, unsettled: 0, inputTokens: 10, outputTokens: 5 });
    expect(app.usage().subscriptionResting).toMatchObject([{ step: "claude", model: MODEL }]);
    expect(events.filter((event) => event.type === "fallback")).toMatchObject([{ reason: "credit_exhausted" }, { reason: "subscription_out", to: "chatgpt" }]);
    expect(JSON.stringify(events)).not.toContain(hi[0]!.content);
  });

  test("only a subscription that is out moves the call on", async () => {
    const out: [string, () => Response][] = [
      ["quota", () => declined("subscription_quota", 30)],
      ["reserve", () => declined("subscription_reserve", 30)],
      ["unavailable", () => declined("subscription_unavailable", undefined, 503)],
      ["no-sign-in", () => declined(undefined, undefined, 503)],
      ["late", () => new Response(`  ${JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "out of quota" } })}`)],
    ];
    for (const [app, refusal] of out) {
      claude = refusal;
      expect([app, await ask(chain({ app }), yes)]).toEqual([app, "ChatGPT"]);
    }
    expect(asked).toEqual({ claude: 5, chatgpt: 5 });
    const other: [string, () => Response, string][] = [
      ["allowance", () => declined("app_allowance", 30), "LIMIT_REACHED"],
      ["busy", () => declined("app_busy", 2), "HTTP_ERROR"],
      ["policy", () => declined("app_policy", undefined, 400), "HTTP_ERROR"],
      ["key", () => declined(undefined, undefined, 401), "HTTP_ERROR"],
      ["rate", () => declined(), "HTTP_ERROR"],
      ["broken", () => declined(undefined, undefined, 502), "HTTP_ERROR"],
      ["overloaded", () => declined(undefined, undefined, 529), "HTTP_ERROR"],
    ];
    for (const [app, refusal, code] of other) {
      claude = refusal;
      expect([app, await ask(chain({ app }), yes)]).toEqual([app, code]);
    }
    claude = async () => { await Bun.sleep(300); return answer(); };
    expect(await ask(chain({ app: "slow" }), { ...yes, timeoutMs: 60 })).toBe("REQUEST_TIMEOUT");
    expect(asked.chatgpt).toBe(5);
  });

  test("without permission nothing goes to ChatGPT, and permission is asked only when it is needed", async () => {
    let questions = 0;
    const answerWith = (value: boolean) => ({ allowChatGPT: () => { questions++; return value; } });
    const app = chain();
    expect(await ask(app, answerWith(true))).toBe("Claude");
    expect(questions).toBe(0);
    claude = () => declined("subscription_quota", 30);
    for (const options of [{}, { allowChatGPT: false }, answerWith(false)]) {
      const error = await failure(app, options);
      expect(error).toBeInstanceOf(LimitReachedError);
      expect(secondsLeft(error)).toBe(30);
    }
    expect([questions, asked.chatgpt]).toEqual([1, 0]);
    expect(await ask(app, answerWith(true))).toBe("ChatGPT");
    expect([questions, asked.claude]).toEqual([2, 2]);
  });

  test("a resting subscription is not asked, also by another process, until its time has passed", async () => {
    claude = () => declined("subscription_quota", 1);
    const first = chain(), second = chain();
    expect(await ask(first, yes)).toBe("ChatGPT");
    claude = () => answer("Claude");
    expect(await ask(second, yes)).toBe("ChatGPT");
    expect(asked).toEqual({ claude: 1, chatgpt: 2 });
    await Bun.sleep(1050);
    expect(await ask(second, yes)).toBe("Claude");
    expect(asked).toEqual({ claude: 2, chatgpt: 2 });
    expect(events.filter((event) => event.type === "recovered")).toMatchObject([{ step: "claude" }]);
    expect(first.usage().subscriptionResting).toEqual([]);
  });

  test("a stream moves on before its first word and never after it", async () => {
    const late = { type: "error", error: { type: "rate_limit_error", message: "out of quota" } };
    const read = async (app: ReturnType<typeof chain>) => {
      let text = "";
      try {
        for await (const chunk of app.streamLLM(MODEL, hi, yes)) text += chunk;
      } catch (error: any) { text += `|${error.code}`; }
      return text;
    };
    claude = () => sse({ type: "ping" }, late);
    expect(await read(chain({ app: "before" }))).toBe("ChatGPT");
    claude = () => sse(begin, say("half"), late);
    expect(await read(chain({ app: "after" }))).toBe("half|HTTP_ERROR");
    expect(asked).toEqual({ claude: 2, chatgpt: 1 });
  });

  test("an agent goes on with ChatGPT after a Claude tool call, repeats nothing, and returns to Claude", async () => {
    claude = () => asked.claude === 1
      ? Response.json({ type: "message", content: [{ type: "tool_use", id: "toolu_1", name: "lookup", input: { id: 2 } }], stop_reason: "tool_use", usage })
      : declined("subscription_quota", 1);
    const app = chain();
    let runs = 0;
    const result = await runAgent({
      state: {}, call: app.callLLM, callOptions: { strategy: "native", model: MODEL, ...yes }, history: hi, maxSteps: 3,
      buildPrompt: (history) => <><system>test</system><tool name="lookup" description="look"><param name="id" type="number" required /></tool>
        {history.map((m) => <message role={m.role} toolCalls={m.toolCalls} toolCallId={m.toolCallId} toolName={m.toolName}>{m.content}</message>)}</>,
      executeTool: () => { runs++; return "found"; },
    });
    expect([runs, asked.claude, asked.chatgpt]).toEqual([1, 2, 1]);
    expect(relay.seen.at(-1)!.body.input.slice(-2)).toEqual([
      { type: "function_call", call_id: "toolu_1", name: "lookup", arguments: JSON.stringify({ id: 2 }) },
      { type: "function_call_output", call_id: "toolu_1", output: "found" },
    ]);
    expect(JSON.stringify(result)).toContain("ChatGPT");
    claude = () => answer("Claude");
    await Bun.sleep(1050);
    expect(await ask(app, yes)).toBe("Claude");
  });

  test("when every route is out one limit error names the earliest known time, or none", async () => {
    claude = () => declined("subscription_quota", 40);
    chatgpt = () => declined("subscription_quota", 20);
    const app = chain();
    for (let round = 0; round < 2; round++) {
      const error = await failure(app, yes);
      expect(error).toBeInstanceOf(LimitReachedError);
      expect(secondsLeft(error)).toBe(20);
    }
    expect(asked).toEqual({ claude: 1, chatgpt: 1 });
    claude = chatgpt = () => declined("subscription_unavailable", undefined, 503);
    const unknown = chain({ app: "unknown" });
    for (let round = 0; round < 2; round++) {
      const error = await failure(unknown, yes);
      expect(error).toBeInstanceOf(LimitReachedError);
      expect(error.retryAt).toBeUndefined();
    }
    expect(asked).toEqual({ claude: 2, chatgpt: 2 });
  });

  test("the app's own limit holds on the ChatGPT step too", async () => {
    claude = () => declined("subscription_quota", 30);
    const small = await failure(chain({ app: "small", tokens: 3000, output: 5000 }), { ...yes, maxTokens: 10 });
    expect(small).toBeInstanceOf(LimitReachedError);
    expect(secondsLeft(small)).toBe(30);
    expect(asked).toEqual({ claude: 1, chatgpt: 0 });
    const one = chain({ app: "one", requests: 1 });
    expect(await ask(one, yes)).toBe("ChatGPT");
    expect(await ask(one, yes)).toBe("LIMIT_REACHED");
    chatgpt = () => declined("app_allowance", 90);
    const used = await failure(chain({ app: "used" }), yes);
    expect([used.code, used.relayReason, secondsLeft(used)]).toEqual(["LIMIT_REACHED", "app_allowance", 90]);
  });

  test("a prompt with an image waits for Claude", async () => {
    const path = join(folder, "dot.png");
    writeFileSync(path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
    claude = () => declined("subscription_quota", 30);
    const error: any = await chain().callLLM(<message role="user" attachments={[{ type: "image", path }]}>look</message>, { model: MODEL, ...yes }).catch((e) => e);
    expect(error).toBeInstanceOf(LimitReachedError);
    expect(asked).toEqual({ claude: 1, chatgpt: 0 });
  });

  test("an explicit refusal also holds when ChatGPT is the only subscription", async () => {
    const app = createFailover({ app: "only", ledger: join(folder, "only.sqlite"), api: { limits: [{ windowMs: HOUR, usd: 0 }] },
      subscription: { relayUrl: `${relay.url}/app`, relayKey: "relay-key", limits: [{ windowMs: HOUR, requests: 5 }],
        responses: { model: "gpt-fixture", maxOutputTokens: 500 } } });
    expect(await ask(app)).toBe("ChatGPT");
    expect(await ask(app, { allowChatGPT: false })).toBe("LIMIT_REACHED");
    expect(await ask(app, { allowChatGPT: () => false })).toBe("LIMIT_REACHED");
    expect(asked.chatgpt).toBe(1);
  });

  test("a two-step setup ignores the permission and keeps its errors", async () => {
    claude = () => declined("subscription_quota", 30);
    const app = policy();
    for (let round = 0; round < 2; round++) expect(await ask(app, yes)).toBe("HTTP_ERROR");
    expect(asked).toEqual({ claude: 2, chatgpt: 0 });
    expect(app.usage().subscriptionResting).toBeUndefined();
  });

  test("server settings add the ChatGPT step", async () => {
    claude = () => declined("subscription_quota", 30);
    const env = { JSX_AI_APP: "env", JSX_AI_LEDGER: join(folder, "env.sqlite"), JSX_AI_API_LIMITS: "0 usd/24h",
      JSX_AI_RELAY_URL: relay.url, JSX_AI_RELAY_KEY: "relay-key", JSX_AI_SUBSCRIPTION_LIMITS: "20 requests/1h",
      JSX_AI_CHATGPT_MODEL: "gpt-env", JSX_AI_CHATGPT_MAX_OUTPUT_TOKENS: "500", JSX_AI_CHATGPT_RELAY_URL: `${relay.url}/app` };
    expect(await ask(failoverFromEnv({}, env), yes)).toBe("ChatGPT");
    expect([api.seen.length, relay.seen.at(-1)!.body.model]).toEqual([0, "gpt-env"]);
    const bad = [{ JSX_AI_CHATGPT_MODEL: "" }, { JSX_AI_CHATGPT_MAX_OUTPUT_TOKENS: "none" }, { JSX_AI_RELAY_URL: "" }, { JSX_AI_CHATGPT_RELAY_URL: "http://relay.example" },
      { JSX_AI_RESPONSES_MODEL: "gpt-env", JSX_AI_RESPONSES_MAX_OUTPUT_TOKENS: "500" }];
    for (const change of bad) expect(() => failoverFromEnv({}, { ...env, ...change })).toThrow("Failover");
  });
});
