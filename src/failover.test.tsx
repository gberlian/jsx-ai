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
