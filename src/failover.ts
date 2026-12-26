import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  HttpError,
  JsxAiError,
  LimitReachedError,
  TransportError,
  isCreditExhausted,
  isJsxAiError,
  providerStreamError,
} from "./errors";
import { Ledger, type FailoverRoute, type LedgerLimit, type SubscriptionStep } from "./failover/ledger";
import { costNano, priceOf, worstCase, type ModelPrice, type TokenCount } from "./failover/prices";
import { abortReason, errorMessage } from "./internal/errors";
import { number, record } from "./internal/json";
import { ROUTE_PROVIDER, type RouteCarrier } from "./internal/route";
import type { RequestOptions } from "./internal/transport";
import { callLLM, callText, render, streamLLM, type CallOptions, type TextCallOptions, type TextMessage } from "./llm";
import { AnthropicProvider } from "./providers/anthropic";
import { ResponsesRelay, type ResponsesOptions } from "./providers/responses";
import type { ProviderRequest } from "./providers/provider";
import type { JsonObject, PreparedPrompt, ProviderResponse } from "./types";

export type { FailoverRoute, ModelPrice, ResponsesOptions, SubscriptionStep };

/** The most this app may spend on the paid API in any period of windowMs. */
export interface PaidLimit {
  windowMs: number;
  usd: number;
}

/** The most this app may take from the subscription in any period of windowMs. */
export interface SubscriptionLimit {
  windowMs: number;
  requests?: number;
  /** Prompt and answer tokens together. */
  tokens?: number;
}

/** subscription_out: the Claude subscription is out of quota or unavailable. */
export type FallbackReason = "credit_exhausted" | "api_limit" | "subscription_out";

/** Never contains prompts, answers or keys. */
export type FailoverEvent = { app: string; at: number } & (
  | { type: "usage"; route: FailoverRoute; model: string; inputTokens: number; outputTokens: number; usd: number;
      /** True when the real usage is unknown and the worst case was booked. */ estimated: boolean }
  | { type: "fallback"; reason: FallbackReason; retryAt?: number;
      /** Set when the call goes on from the Claude subscription to ChatGPT. */ to?: "chatgpt" }
  | { type: "recovered";
      /** The subscription that answers again; absent for the paid API. */ step?: SubscriptionStep }
  | { type: "limit_reached"; route: FailoverRoute; reason: FallbackReason; retryAt?: number }
  | { type: "ledger_error"; message: string }
);

/** ChatGPT after the Claude subscription, with the same relay key and the same subscription limits. */
export interface ChatGPTStep extends ResponsesOptions {
  /** The part of the address before /chatgpt/v1/responses. Default: subscription.relayUrl. */
  relayUrl?: string;
}

export interface FailoverOptions {
  /** Identity the limits belong to. Set it in server configuration, never from a request. */
  app: string;
  /** Absolute path of the SQLite file that keeps the usage, outside the folder a release replaces. */
  ledger: string;
  /** Rest of the paid API after its credit ran out, before one call tries it again. Default: 10 minutes. */
  cooldownMs?: number;
  api: {
    /** Optional only when ChatGPT is configured and a paid limit is zero. */
    apiKey?: string;
    baseUrl?: string;
    limits: readonly PaidLimit[];
    /** USD per million tokens, for models jsx-ai has no price for. */
    prices?: Readonly<Record<string, ModelPrice>>;
  };
  /** The approved subscription relay. Without it the app stops when the paid API is used up. */
  subscription?: {
    relayUrl: string;
    /** Opt in to /chatgpt/v1/responses instead of /v1/messages. */
    responses?: ResponsesOptions;
    /** Third step after Claude, only for calls with allowChatGPT. Not together with responses. */
    chatgpt?: ChatGPTStep;
    /** The key itself, or relayKeyFile: a file only this app's account can read. */
    relayKey?: string;
    relayKeyFile?: string;
    limits: readonly SubscriptionLimit[];
  };
  onEvent?: (event: FailoverEvent) => void;
}

export interface FailoverWindow {
  windowMs: number;
  requests: number;
  /** Requests counted at their worst case: still running, or their real usage never became known. */
  unsettled: number;
  inputTokens: number;
  outputTokens: number;
  /** Paid: spent. Subscription: always 0. */
  usd: number;
  limit: { usd?: number; requests?: number; tokens?: number };
}

export interface FailoverUsage {
  app: string;
  at: number;
  /** When the paid API is tried again after its credit ran out. */
  apiRestingUntil?: number;
  /** With subscription.chatgpt: the models that are not asked before until. */
  subscriptionResting?: { step: SubscriptionStep; model: string; until: number }[];
  api: FailoverWindow[];
  subscription: FailoverWindow[];
}

export interface Failover {
  readonly app: string;
  callLLM: typeof callLLM;
  callText: typeof callText;
  streamLLM: typeof streamLLM;
  usage(): FailoverUsage;
  close(): void;
}

const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const invalid = (message: string) => new JsxAiError("INVALID_ARGUMENT", `Failover: ${message}`);

function period(ms: number): string {
  for (const unit of ["d", "h", "m"] as const) if (ms % UNITS[unit] === 0) return `${ms / UNITS[unit]} ${unit}`;
  return `${ms / 1000} s`;
}

function address(name: string, value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid(`${name} is not a valid address`);
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:"))
    throw invalid(`${name} must use https, or http on this machine`);
  if (url.username || url.password || url.search || url.hash) throw invalid(`${name} must be a plain address`);
  return url.href.replace(/[/]+$/, "");
}

function ledgerLimits(
  name: string,
  limits: readonly (Partial<PaidLimit> & SubscriptionLimit)[],
  units: readonly ("usd" | "requests" | "tokens")[],
): LedgerLimit[] {
  if (!limits?.length) throw invalid(`${name} needs at least one limit`);
  return limits.map((limit) => {
    if (!Number.isSafeInteger(limit.windowMs) || limit.windowMs <= 0) throw invalid(`${name}: windowMs must be positive`);
    const set = units.filter((unit) => limit[unit] !== undefined);
    if (!set.length) throw invalid(`${name}: set ${units.join(" or ")}`);
    for (const unit of set)
      if (!Number.isFinite(limit[unit]) || limit[unit]! < 0) throw invalid(`${name}: ${unit} must be zero or more`);
    return {
      windowMs: limit.windowMs,
      ...(limit.usd !== undefined ? { nano: Math.floor(limit.usd * 1e9) } : {}),
      ...(limit.requests !== undefined ? { requests: limit.requests } : {}),
      ...(limit.tokens !== undefined ? { tokens: limit.tokens } : {}),
    };
  });
}

function limitText(limit: LedgerLimit): string {
  const parts = [
    limit.nano !== undefined ? `${limit.nano / 1e9} USD` : ``,
    limit.requests !== undefined ? `${limit.requests} requests` : ``,
    limit.tokens !== undefined ? `${limit.tokens} tokens` : ``,
  ];
  return `${parts.filter(Boolean).join(" / ")} per ${period(limit.windowMs)}`;
}

interface Books {
  reserve(route: FailoverRoute, model: string, body: JsonObject, outputCeiling?: number): string;
  began(route: FailoverRoute): void;
  settle(route: FailoverRoute, id: string, model: string, count: TokenCount): void;
}

/** Runs before a request is booked, and throws when this model must not be asked yet. */
type Gate = (model: string) => void;

/** One request on one route: books it before it is sent and settles it from the usage in the answer. */
class RoutedProvider extends AnthropicProvider {
  /** The provider started to answer, so the request may have been billed. */
  began = false;
  /** The refusal came inside an answer that had already started with status 200. */
  late = false;
  get delivered(): boolean { return this.began; }
  /** The reservation, until it is settled. */
  open?: { id: string; model: string };
  private readonly count: TokenCount = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  constructor(readonly route: FailoverRoute, baseUrl: string, private readonly books: Books, private readonly gate?: Gate) {
    super({ baseUrl });
  }

  override buildRequest(prepared: PreparedPrompt, model: string, apiKey: string): ProviderRequest {
    this.gate?.(model);
    const request = super.buildRequest(prepared, model, apiKey);
    this.open = { id: this.books.reserve(this.route, model, request.body), model };
    return request;
  }

  override parseResponse(data: unknown): ProviderResponse {
    const root = record(data);
    // A relay that had already started its answer reports a late refusal inside it.
    if (root?.type === "error") {
      this.late = true;
      throw providerStreamError(`anthropic ${this.route}`, root);
    }
    this.start();
    if (this.read(root?.usage)) this.settle();
    return super.parseResponse(data);
  }

  override parseStreamEvent(data: unknown): string {
    const root = record(data);
    if (root?.type === "error") this.late = true;
    if (root?.type === "message_start") {
      this.start();
      this.read(record(root.message)?.usage);
    } else if (root?.type === "message_delta") { this.start(); this.read(root.usage); }
    else if (root?.type === "content_block_start" || root?.type === "content_block_delta") this.start();
    else if (root?.type === "message_stop" && this.count.output > 0) this.settle();
    return super.parseStreamEvent(data);
  }

  private start(): void {
    if (this.began) return;
    this.began = true;
    this.books.began(this.route);
  }

  private read(value: unknown): boolean {
    const usage = record(value);
    if (!usage) return false;
    this.count.input = number(usage.input_tokens) ?? this.count.input;
    this.count.output = number(usage.output_tokens) ?? this.count.output;
    this.count.cacheRead = number(usage.cache_read_input_tokens) ?? this.count.cacheRead;
    this.count.cacheWrite = number(usage.cache_creation_input_tokens) ?? this.count.cacheWrite;
    return true;
  }

  private settle(): void {
    if (!this.open) return;
    const { id, model } = this.open;
    this.open = undefined;
    this.books.settle(this.route, id, model, this.count);
  }
}

class RoutedResponses extends ResponsesRelay {
  readonly route = "subscription";
  open?: { id: string; model: string };

  /** Some text of the answer reached the app. */
  delivered = false;
  get late(): boolean { return this.began; }

  constructor(url: string, config: ResponsesOptions, private readonly books: Books, private readonly gate?: Gate) { super(url, config); }

  override async *read(url: string, init: RequestInit, options?: RequestOptions): AsyncGenerator<string> {
    for await (const delta of super.read(url, init, options)) {
      this.delivered = true;
      yield delta;
    }
  }

  override buildRequest(prepared: PreparedPrompt, model: string, key: string): ProviderRequest {
    this.gate?.(model);
    const request = super.buildRequest(prepared, model, key);
    const output = number(request.body.max_output_tokens) ?? this.config.maxOutputTokens;
    this.open = { id: this.books.reserve(this.route, model, request.body, output), model };
    return request;
  }

  override parseResponse(data: unknown): ProviderResponse {
    const usage = record(record(data)?.usage);
    const input = number(usage?.input_tokens), output = number(usage?.output_tokens);
    if (this.open && input !== undefined && output !== undefined && Number.isSafeInteger(input) && input >= 0 &&
        Number.isSafeInteger(output) && output >= 0) {
      // Responses counts cache hits in input and reasoning in output already.
      this.books.settle(this.route, this.open.id, this.open.model, { input, output, cacheRead: 0, cacheWrite: 0 });
      this.open = undefined;
    }
    return super.parseResponse(data);
  }
}

type Attempt = RoutedProvider | RoutedResponses;

/** This model of a subscription must not be asked yet. Nothing was sent. */
class Resting extends Error {
  constructor(readonly until: number, readonly known: boolean) { super("resting"); }
}

function saysRateLimit(error: HttpError): boolean {
  try {
    const root = record(JSON.parse(error.responseBody));
    const detail = record(root?.error) ?? root;
    return detail?.type === "rate_limit_error" || detail?.code === "rate_limit_error";
  } catch {
    return false;
  }
}

/** True when the relay says, before any of the answer reached the app, that this subscription is out of quota or has no
 * working sign-in. The app's own allowance, a busy app, an overload and every other failure are not that. */
function subscriptionIsOut(provider: Attempt, error: unknown): error is HttpError {
  if (!(error instanceof HttpError) || provider.delivered) return false;
  if (error.relayReason) return ["subscription_quota", "subscription_reserve", "subscription_unavailable"].includes(error.relayReason);
  // A relay that had already sent its headers can only name the refusal in the body.
  return provider.late ? saysRateLimit(error) : error.status === 503;
}

function allowsChatGPT(call: CallOptions | undefined): boolean {
  const allow = call?.allowChatGPT;
  return (typeof allow === "function" ? allow() : allow) === true;
}

function responsesConfig(name: string, config: ResponsesOptions | undefined): ResponsesOptions | undefined {
  if (!config) return undefined;
  if (!/^[a-zA-Z0-9_.:-]+$/.test(config.model ?? "") || !Number.isSafeInteger(config.maxOutputTokens) || config.maxOutputTokens <= 0)
    throw invalid(`${name} needs a model and a positive maxOutputTokens`);
  return { ...config };
}

const NOT_CONNECTED = new Set(["ECONNREFUSED", "ConnectionRefused", "FailedToOpenSocket", "ENOTFOUND", "EAI_AGAIN"]);

/** True only when the request certainly used nothing: it was refused, or never reached the provider. */
function usedNothing(error: unknown): boolean {
  if (error instanceof HttpError) return error.status < 500 || error.status === 503 || error.status === 529;
  if (error instanceof TransportError) {
    const cause = error.cause as { code?: unknown; cause?: { code?: unknown } } | undefined;
    return [cause?.code, cause?.cause?.code].some((code) => NOT_CONNECTED.has(String(code)));
  }
  return isJsxAiError(error, "INVALID_ARGUMENT");
}

function readKey(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw invalid(`subscription.relayKeyFile cannot be read`);
  }
}

function checkOptions(options?: CallOptions): void {
  if (options?.runtime !== undefined && options.runtime !== "api") throw invalid(`only the API runtime is supported`);
  if (options?.provider !== undefined && options.provider !== "anthropic") throw invalid(`only Anthropic models are supported`);
  if (options?.apiKey) throw invalid(`the key comes from the policy, remove apiKey from the call`);
  if (options?.retries) throw invalid(`a request is sent once per route, remove retries from the call`);
}

/**
 * Model calls of one app with hard limits: the paid Anthropic API first, and the approved subscription relay only when
 * the credit is used up or the paid limit of the app is reached. With subscription.chatgpt, a call that allows it goes on
 * to ChatGPT when the Claude subscription is out. Any other error reaches the caller unchanged, and nothing is sent again
 * once an answer has begun.
 */
export function createFailover(options: FailoverOptions): Failover {
  const { app, onEvent } = options;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(app ?? "")) throw invalid(`app must be a short name of letters, digits, dots and dashes`);
  if (!isAbsolute(options.ledger ?? "")) throw invalid(`ledger must be an absolute file path`);
  const cooldownMs = options.cooldownMs ?? 600_000;
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs <= 0) throw invalid(`cooldownMs must be positive`);
  if (!options.api) throw invalid(`api settings are missing`);
  const responses = responsesConfig("subscription.responses", options.subscription?.responses);
  const third = options.subscription?.chatgpt;
  const chatgptConfig = responsesConfig("subscription.chatgpt", third);
  if (responses && chatgptConfig) throw invalid(`set subscription.responses (ChatGPT instead of Claude) or subscription.chatgpt (after Claude), not both`);
  const chatgpt = chatgptConfig && {
    config: chatgptConfig,
    url: address("subscription.chatgpt.relayUrl", third?.relayUrl ?? options.subscription!.relayUrl),
  };
  const api = {
    key: options.api.apiKey?.trim(),
    url: address("api.baseUrl", options.api.baseUrl ?? "https://api.anthropic.com"),
    limits: ledgerLimits("api.limits", options.api.limits, ["usd"]),
  };
  const relayOnly = !!(responses || chatgpt) && api.limits.some(limit => limit.nano === 0);
  if (!relayOnly && !api.key) throw invalid(`api.apiKey is missing`);
  const relay = options.subscription && {
    key: (options.subscription.relayKey ?? (options.subscription.relayKeyFile ? readKey(options.subscription.relayKeyFile) : "")).trim(),
    url: address("subscription.relayUrl", options.subscription.relayUrl),
    limits: ledgerLimits("subscription.limits", options.subscription.limits, ["requests", "tokens"]),
  };
  if (relay && !relay.key) throw invalid(`subscription.relayKey is missing`);
  if (relay && ([relay.url, chatgpt?.url].includes(api.url) || relay.key === api.key)) throw invalid(`the relay must not be the paid API`);

  const windows = [...api.limits, ...(relay?.limits ?? [])].map((limit) => limit.windowMs);
  const ledger = new Ledger(options.ledger, app, Math.max(31 * UNITS.d, ...windows));

  type Detail<E = FailoverEvent> = E extends FailoverEvent ? Omit<E, "app" | "at"> : never;
  const emit = (detail: Detail) => {
    try {
      onEvent?.({ app, at: Date.now(), ...detail } as FailoverEvent);
    } catch {
      // An observer must not change the call.
    }
  };
  /** After a request was sent, a ledger failure must not lose its answer: the worst case stays booked. */
  const quietly = (work: () => void) => {
    try {
      work();
    } catch (error) {
      emit({ type: "ledger_error", message: errorMessage(error) });
    }
  };

  const price = (model: string) => {
    const found = priceOf(model, options.api.prices);
    if (!found) throw invalid(`no price is known for ${model}, set it in api.prices`);
    return found;
  };
  const booked = new Map<string, { inputTokens: number; outputTokens: number; usd: number }>();
  const books: Books = {
    reserve(route, model, body, outputCeiling) {
      const { prompt, output: requested } = worstCase(body);
      const output = outputCeiling ?? requested;
      const none = { input: 0, output, cacheRead: 0, cacheWrite: 0 };
      const nano = route === "subscription" ? 0 : Math.max(
        costNano(price(model), { ...none, input: prompt }),
        costNano(price(model), { ...none, cacheWrite: prompt }),
      );
      const { limits } = route === "api" ? api : relay!;
      const result = ledger.reserve(route, limits, { model, input: prompt, output, nano });
      if ("refused" in result) {
        const name = route === "api" ? "paid API" : "subscription";
        throw new LimitReachedError(app, route, `${name} limit of ${limitText(result.refused)} is reached`, result.retryAt);
      }
      booked.set(result.id, { inputTokens: prompt, outputTokens: output, usd: nano / 1e9 });
      return result.id;
    },
    began(route) {
      if (route === "api") quietly(() => {
        if (ledger.wake()) emit({ type: "recovered" });
      });
    },
    settle(route, id, model, count) {
      booked.delete(id);
      const input = count.input + count.cacheRead + count.cacheWrite;
      const nano = route === "api" ? costNano(price(model), count) : 0;
      quietly(() => ledger.settle(id, { input, output: count.output, nano }));
      emit({ type: "usage", route, model, inputTokens: input, outputTokens: count.output, usd: nano / 1e9, estimated: false });
    },
  };

  /** A request that ended without a settled answer: give the reservation back, or keep it when it may have been billed. */
  const close = (provider: Attempt, error?: unknown) => {
    const { open, route } = provider;
    if (!open) return;
    provider.open = undefined;
    const worst = booked.get(open.id);
    booked.delete(open.id);
    if (error !== undefined && !provider.began && usedNothing(error)) quietly(() => ledger.release(open.id));
    else if (worst) emit({ type: "usage", route, model: open.model, ...worst, estimated: true });
  };

  type Run<T> = (options: CallOptions & RouteCarrier) => AsyncIterable<T>;

  async function* onRoute<T>(provider: Attempt, call: CallOptions | undefined, run: Run<T>): AsyncGenerator<T> {
    if (call?.signal?.aborted) throw abortReason(call.signal);
    let failure: unknown;
    try {
      yield* run({
        ...call,
        runtime: "api",
        ...(provider instanceof RoutedResponses ? { model: provider.config.model, provider: "openai" } : {}),
        apiKey: provider.route === "api" ? api.key : relay!.key,
        retries: 0,
        [ROUTE_PROVIDER]: provider,
      });
    } catch (error) {
      failure = error;
      if (provider.route === "subscription" && error instanceof HttpError && error.relayReason === "app_allowance") {
        throw new LimitReachedError(app, "subscription", "the subscription allowance of the app is used up", error.retryAt, { cause: error }, "app_allowance");
      }
      throw error;
    } finally {
      close(provider, failure);
    }
  }

  type Stop = (route: FailoverRoute, detail: string, at: number | undefined, from: unknown, relayReason?: string) => LimitReachedError;

  /** The Claude subscription, then ChatGPT when this call allows it. Both count against the same limits of the app, so a
   * limit or allowance that is used up ends the call. A subscription that is out rests until the time the relay named, or
   * for a minute when it named none. */
  async function* subscriptions<T>(call: CallOptions | undefined, run: Run<T>, paid: { detail: string; again: number | undefined },
    stop: Stop, claudeOnly?: () => boolean): AsyncGenerator<T> {
    const out = [paid.detail];
    let times = [paid.again];
    let last: unknown;
    for (const step of ["claude", "chatgpt"] as const) {
      // Permission is asked last, right before the text would be sent.
      if (step === "chatgpt" && (!call?.allowChatGPT || claudeOnly?.() || !allowsChatGPT(call))) break;
      let model = "";
      const gate: Gate = (asked) => {
        model = asked;
        const pause = ledger.paused(step, asked);
        if (pause) throw new Resting(pause.until, pause.known);
        const claudeAgain = times.at(-1);
        if (step === "chatgpt") emit({ type: "fallback", reason: "subscription_out", to: step, ...(claudeAgain === undefined ? {} : { retryAt: claudeAgain }) });
      };
      const provider = step === "claude"
        ? new RoutedProvider("subscription", relay!.url, books, gate)
        : new RoutedResponses(chatgpt!.url, chatgpt!.config, books, gate);
      try {
        yield* onRoute(provider, call, run);
        quietly(() => {
          if (ledger.resume(step, model)) emit({ type: "recovered", step });
        });
        return;
      } catch (error) {
        if (call?.signal?.aborted) throw error;
        if (error instanceof LimitReachedError) {
          out.push(error.detail);
          // The relay's allowance covers both subscriptions, so Claude's own time no longer helps; a local limit may only
          // be too small for the larger ChatGPT booking.
          if (error.relayReason) times = [paid.again, error.retryAt];
          else times.push(error.retryAt);
          last = error;
          break;
        }
        if (error instanceof Resting) times.push(error.known ? error.until : undefined);
        else if (subscriptionIsOut(provider, error)) {
          const now = Date.now();
          const named = error.retryAt !== undefined && error.retryAt > now ? error.retryAt : undefined;
          quietly(() => ledger.pause(step, model, named ?? now + Math.min(cooldownMs, 60_000), named !== undefined));
          times.push(named);
          last = error;
        } else throw error;
        out.push(`the ${step === "claude" ? "Claude" : "ChatGPT"} subscription is out of quota or unavailable`);
      }
    }
    const known = times.filter((at): at is number => at !== undefined);
    const relayReason = last instanceof LimitReachedError || last instanceof HttpError ? last.relayReason : undefined;
    throw stop("subscription", out.join(", "), known.length ? Math.min(...known) : undefined, last, relayReason);
  }

  async function* attempts<T>(call: CallOptions | undefined, run: Run<T>, claudeOnly?: () => boolean): AsyncGenerator<T> {
    checkOptions(call);
    let reason: FallbackReason = relayOnly ? "api_limit" : "credit_exhausted";
    const resting = relayOnly ? undefined : ledger.claimPaid(cooldownMs);
    // With the ChatGPT step an app hears only times a provider or a limit named, never our own cooldown.
    let retryAt = resting !== undefined && chatgpt ? ledger.paused("api", "")?.until : resting;
    let cause: unknown;
    if (!relayOnly && resting === undefined) {
      const provider = new RoutedProvider("api", api.url, books);
      try {
        yield* onRoute(provider, call, run);
        return;
      } catch (error) {
        if (provider.began || call?.signal?.aborted) throw error;
        if (error instanceof LimitReachedError) {
          reason = "api_limit";
          retryAt = error.retryAt;
        } else if (isCreditExhausted(error) || (error instanceof HttpError && error.status === 401)) {
          const now = Date.now(), at = (error as HttpError).retryAt;
          const named = chatgpt && at !== undefined && at > now ? at : undefined;
          const until = named ?? now + cooldownMs;
          quietly(() => {
            ledger.rest(until);
            if (named !== undefined) ledger.pause("api", "", named, true);
          });
          retryAt = chatgpt ? named : until;
        } else throw error;
        cause = error;
      }
    }

    const stop: Stop = (route, detail, at, from, relayReason) => {
      emit({ type: "limit_reached", route, reason, ...(at === undefined ? {} : { retryAt: at }) });
      return new LimitReachedError(app, route, detail, at, { cause: from }, relayReason);
    };
    const paid = reason === "api_limit" ? "paid API limit is reached" : "paid API credit is used up";
    if (!relay) throw stop("api", paid, retryAt, cause);
    emit({ type: "fallback", reason, ...(retryAt === undefined ? {} : { retryAt }) });
    if (chatgpt) {
      yield* subscriptions(call, run, { detail: paid, again: retryAt }, stop, claudeOnly);
      return;
    }
    // Without the option a ChatGPT-only setup works as before; an explicit refusal always holds.
    if (responses && call?.allowChatGPT !== undefined && !allowsChatGPT(call))
      throw stop("subscription", `${paid} and this call does not allow ChatGPT`, retryAt, cause);
    try {
      const provider = responses ? new RoutedResponses(relay.url, responses, books) : new RoutedProvider("subscription", relay.url, books);
      yield* onRoute(provider, call, run);
    } catch (error) {
      if (!(error instanceof LimitReachedError)) throw error;
      const times = [retryAt, error.retryAt].filter((at): at is number => at !== undefined);
      throw stop("subscription", `${paid} and ${error.detail}`, times.length ? Math.min(...times) : undefined, error, error.relayReason);
    }
  }

  async function once<T>(call: CallOptions | undefined, run: (options: CallOptions) => Promise<T>, claudeOnly?: () => boolean): Promise<T> {
    const results: T[] = [];
    for await (const result of attempts(call, async function* (routed) {
      yield await run(routed);
    }, claudeOnly)) results.push(result);
    return results[0]!;
  }

  type TextArguments = [string | readonly TextMessage[], (readonly TextMessage[] | TextCallOptions)?, TextCallOptions?];
  const textCall = ([first, second, third]: TextArguments) =>
    typeof first === "string"
      ? { messages: second as readonly TextMessage[], call: { ...third, model: first } }
      : { messages: first, call: second as TextCallOptions | undefined };

  const report = (route: FailoverRoute, limits: readonly LedgerLimit[], now: number): FailoverWindow[] =>
    limits.map(({ windowMs, nano, requests, tokens }) => {
      const used = ledger.totals(route, now - windowMs);
      return {
        windowMs,
        requests: used.requests,
        unsettled: used.unsettled,
        inputTokens: used.input,
        outputTokens: used.output,
        usd: used.nano / 1e9,
        limit: {
          ...(nano !== undefined ? { usd: nano / 1e9 } : {}),
          ...(requests !== undefined ? { requests } : {}),
          ...(tokens !== undefined ? { tokens } : {}),
        },
      };
    });

  return {
    app,
    // The ChatGPT route takes no images, so such a prompt waits for Claude.
    callLLM: (tree, call) => once(call, (routed) => callLLM(tree, routed),
      () => render(tree).messages.some((message) => message.attachments?.length)),
    callText: ((...args: TextArguments) => {
      const { messages, call } = textCall(args);
      return once(call, (routed) => callText(messages, routed));
    }) as typeof callText,
    streamLLM: ((...args: TextArguments) => {
      const { messages, call } = textCall(args);
      return attempts(call, (routed) => streamLLM(messages, routed));
    }) as typeof streamLLM,
    usage() {
      const now = Date.now();
      const until = ledger.restingUntil();
      return {
        app,
        at: now,
        ...(until !== undefined ? { apiRestingUntil: until } : {}),
        api: report("api", api.limits, now),
        subscription: relay ? report("subscription", relay.limits, now) : [],
        ...(chatgpt ? { subscriptionResting: ledger.pauses() } : {}),
      };
    },
    close: () => ledger.close(),
  };
}

function limitsFromEnv(name: string, text: string) {
  return text.split(",").map((part) => {
    const match = /^ *([0-9.]+) *(usd|requests|tokens) *[/] *([0-9]+) *([mhd]) *$/i.exec(part);
    if (!match) throw invalid(`${name} must look like 5 usd/24h or 200 requests/1h, separated by commas`);
    const windowMs = Number(match[3]) * UNITS[match[4]!.toLowerCase() as keyof typeof UNITS];
    return { windowMs, [match[2]!.toLowerCase()]: Number(match[1]) } as Partial<PaidLimit> & SubscriptionLimit;
  });
}

/** The same policy from server settings: JSX_AI_APP, JSX_AI_LEDGER, ANTHROPIC_API_KEY, JSX_AI_API_LIMITS and, for the
 * fallback, JSX_AI_RELAY_URL, JSX_AI_RELAY_KEY, JSX_AI_SUBSCRIPTION_LIMITS. JSX_AI_CHATGPT_MODEL and
 * JSX_AI_CHATGPT_MAX_OUTPUT_TOKENS add ChatGPT after Claude. JSX_AI_COOLDOWN_MS is optional. */
export function failoverFromEnv(
  extra: Pick<FailoverOptions, "onEvent"> = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): Failover {
  const need = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw invalid(`${name} is not set`);
    return value;
  };
  const responses = ["JSX_AI_RESPONSES_MODEL", "JSX_AI_RESPONSES_MAX_OUTPUT_TOKENS", "JSX_AI_RESPONSES_SEND_MAX_OUTPUT_TOKENS"]
    .some(name => env[name]?.trim());
  const chatgpt = ["JSX_AI_CHATGPT_MODEL", "JSX_AI_CHATGPT_MAX_OUTPUT_TOKENS", "JSX_AI_CHATGPT_RELAY_URL", "JSX_AI_CHATGPT_SEND_MAX_OUTPUT_TOKENS"]
    .some(name => env[name]?.trim());
  const usesRelay = responses || chatgpt || ["JSX_AI_RELAY_URL", "JSX_AI_RELAY_KEY", "JSX_AI_RELAY_KEY_FILE", "JSX_AI_SUBSCRIPTION_LIMITS"].some((name) => env[name]?.trim());
  return createFailover({
    app: need("JSX_AI_APP"),
    ledger: need("JSX_AI_LEDGER"),
    ...(env.JSX_AI_COOLDOWN_MS?.trim() ? { cooldownMs: Number(env.JSX_AI_COOLDOWN_MS) } : {}),
    api: {
      apiKey: responses || chatgpt ? env.ANTHROPIC_API_KEY : need("ANTHROPIC_API_KEY"),
      limits: limitsFromEnv("JSX_AI_API_LIMITS", need("JSX_AI_API_LIMITS")) as PaidLimit[],
    },
    ...(usesRelay ? { subscription: {
      relayUrl: need("JSX_AI_RELAY_URL"),
      ...(responses ? { responses: {
        model: need("JSX_AI_RESPONSES_MODEL"),
        maxOutputTokens: Number(need("JSX_AI_RESPONSES_MAX_OUTPUT_TOKENS")),
        sendMaxOutputTokens: env.JSX_AI_RESPONSES_SEND_MAX_OUTPUT_TOKENS?.trim() === "true",
      } } : {}),
      ...(chatgpt ? { chatgpt: {
        model: need("JSX_AI_CHATGPT_MODEL"),
        maxOutputTokens: Number(need("JSX_AI_CHATGPT_MAX_OUTPUT_TOKENS")),
        sendMaxOutputTokens: env.JSX_AI_CHATGPT_SEND_MAX_OUTPUT_TOKENS?.trim() === "true",
        ...(env.JSX_AI_CHATGPT_RELAY_URL?.trim() ? { relayUrl: env.JSX_AI_CHATGPT_RELAY_URL.trim() } : {}),
      } } : {}),
      ...(env.JSX_AI_RELAY_KEY_FILE?.trim() ? { relayKeyFile: env.JSX_AI_RELAY_KEY_FILE.trim() } : { relayKey: need("JSX_AI_RELAY_KEY") }),
      limits: limitsFromEnv("JSX_AI_SUBSCRIPTION_LIMITS", need("JSX_AI_SUBSCRIPTION_LIMITS")),
    } } : {}),
    ...extra,
  });
}
