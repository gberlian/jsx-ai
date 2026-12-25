export type JsxAiErrorCode =
  | "INVALID_ARGUMENT"
  | "UNKNOWN_PROVIDER"
  | "UNKNOWN_STRATEGY"
  | "MISSING_API_KEY"
  | "HTTP_ERROR"
  | "INVALID_RESPONSE"
  | "REQUEST_TIMEOUT"
  | "NETWORK_ERROR"
  | "ABORTED"
  | "UNSUPPORTED_CAPABILITY"
  | "MISSING_RUNTIME_DEPENDENCY"
  | "RUNTIME_ERROR"
  | "LIMIT_REACHED";

/** Stable base error for failures originating inside jsx-ai. */
export class JsxAiError extends Error {
  readonly code: JsxAiErrorCode;

  constructor(code: JsxAiErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "JsxAiError";
    this.code = code;
  }
}

/** Non-2xx HTTP response from an LLM provider. */
export class HttpError extends JsxAiError {
  readonly status: number;
  readonly responseBody: string;
  /** The x-relay-reason header of the approved subscription relay, when it sent one. */
  relayReason?: string;
  /** Epoch milliseconds from the retry-after header, when the answer had one. */
  retryAt?: number;

  constructor(label: string, status: number, responseBody: string) {
    super(
      "HTTP_ERROR",
      `${label} failed (${status}): ${responseBody.slice(0, 500)}`,
    );
    this.name = "HttpError";
    this.status = status;
    this.responseBody = responseBody;
  }
}

/** Provider HTTP failures retain the same stable HTTP_ERROR code as HttpError. */
export class RateLimitError extends HttpError {
  constructor(label: string, status: number, body: string) {
    super(label, status, body);
    this.name = "RateLimitError";
  }
}

export class OverloadedError extends HttpError {
  constructor(label: string, status: number, body: string) {
    super(label, status, body);
    this.name = "OverloadedError";
  }
}

export class InvalidRequestError extends HttpError {
  constructor(label: string, status: number, body: string) {
    super(label, status, body);
    this.name = "InvalidRequestError";
  }
}

export class ContextLengthError extends HttpError {
  constructor(label: string, status: number, body: string) {
    super(label, status, body);
    this.name = "ContextLengthError";
  }
}

/** Map the error JSON dialects of OpenAI, Anthropic, and Gemini without
 * changing the existing HTTP_ERROR code or masking status/body details. */
export function providerHttpError(
  label: string,
  status: number,
  body: string,
  headers?: Headers,
): HttpError {
  const error = mapHttpError(label, status, body);
  const reason = headers?.get("x-relay-reason");
  if (reason) error.relayReason = reason;
  const wait = headers?.get("retry-after");
  if (wait) {
    const seconds = Number(wait);
    const at = Number.isFinite(seconds) ? Date.now() + seconds * 1000 : Date.parse(wait);
    if (Number.isFinite(at)) error.retryAt = at;
  }
  return error;
}

function mapHttpError(label: string, status: number, body: string): HttpError {
  let code = "";
  let message = "";
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object") {
      const envelope = parsed as Record<string, unknown>;
      const detail =
        envelope.error && typeof envelope.error === "object"
          ? (envelope.error as Record<string, unknown>)
          : envelope;
      code = [detail.type, detail.code, detail.status]
        .filter((value): value is string => typeof value === "string")
        .join(" ").toLowerCase();
      message = typeof detail.message === "string"
        ? detail.message.toLowerCase()
        : "";
    }
  } catch {
    // An HTML/plain-text error body still carries a usable HTTP status.
    message = body.toLowerCase();
  }
  const context = /context[_ -]?(length|window)|too many tokens|token limit|input (is |was )?too long|prompt (is |was )?too long|maximum context|exceeds.*(context|token)/.test(
    `${code} ${message}`,
  );
  if (context) return new ContextLengthError(label, status, body);
  if (status === 429 || /rate[_ -]?limit|resource_exhausted/.test(code)) {
    return new RateLimitError(label, status, body);
  }
  if (status === 503 || status === 529 || /overloaded|unavailable/.test(code)) {
    return new OverloadedError(label, status, body);
  }
  if (
    status === 400 ||
    status === 413 ||
    status === 422 ||
    /invalid[_ -]?request|invalid_argument/.test(code)
  ) return new InvalidRequestError(label, status, body);
  return new HttpError(label, status, body);
}

/** Some SSE protocols surface HTTP-style errors *after* a 200 response. */
export function providerStreamError(label: string, payload: unknown): HttpError {
  const root =
    payload && typeof payload === "object"
      ? payload as Record<string, unknown>
      : {};
  const error =
    root.error && typeof root.error === "object"
      ? root.error as Record<string, unknown>
      : root;
  const kind = String(error.type ?? error.status ?? error.code ?? "").toLowerCase();
  const status = typeof error.code === "number" && Number.isInteger(error.code)
    ? error.code
    : /rate[_ -]?limit|resource_exhausted/.test(kind) ? 429
    : /overloaded/.test(kind) ? 529
    : /unavailable/.test(kind) ? 503 : 400;
  return providerHttpError(label, status, JSON.stringify(payload));
}

/** Provider returned a body that could not be decoded as the expected response type. */
export class ResponseParseError extends JsxAiError {
  constructor(label: string, cause: unknown) {
    super("INVALID_RESPONSE", `${label} returned an invalid JSON response`, {
      cause,
    });
    this.name = "ResponseParseError";
  }
}

/** One HTTP attempt exceeded its configured timeout. */
export class RequestTimeoutError extends JsxAiError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super("REQUEST_TIMEOUT", `Request timed out after ${timeoutMs}ms`);
    this.name = "RequestTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/** Network/transport failure after retry policy has been exhausted. */
export class TransportError extends JsxAiError {
  constructor(label: string, cause: unknown) {
    super(
      "NETWORK_ERROR",
      `${label} failed after exhausting its retry policy`,
      { cause },
    );
    this.name = "TransportError";
  }
}

export function isJsxAiError(
  error: unknown,
  code?: JsxAiErrorCode,
): error is JsxAiError {
  return (
    error instanceof JsxAiError && (code === undefined || error.code === code)
  );
}

/** An app used up an allowance set for it with createFailover. Nothing was sent. */
export class LimitReachedError extends JsxAiError {
  constructor(
    readonly app: string,
    readonly route: "api" | "subscription",
    readonly detail: string,
    /** Epoch milliseconds when a call may work again; undefined when no waiting helps. */
    readonly retryAt?: number,
    options?: ErrorOptions,
    /** x-relay-reason of the relay refusal, e.g. app_allowance. */
    readonly relayReason?: string,
  ) {
    super("LIMIT_REACHED", `${app}: ${detail}`, options);
    this.name = "LimitReachedError";
  }
}

/** True only when Anthropic says that the credit or the spend limit of the account is used up; an ordinary rate limit,
 * a refused key and an overload are not. The two 400 answers have no code of their own, only their fixed sentence. */
export function isCreditExhausted(error: unknown): boolean {
  if (!(error instanceof HttpError)) return false;
  let detail: { type?: unknown; message?: unknown; details?: { error_code?: unknown } | null } | undefined;
  try {
    detail = JSON.parse(error.responseBody)?.error;
  } catch {
    return false;
  }
  if (detail?.type === "billing_error") return true;
  if (detail?.details?.error_code === "enforced_spend_limit_reached") return true;
  return (
    error.status === 400 &&
    detail?.type === "invalid_request_error" &&
    /^(your credit balance is too low|you have reached your specified (workspace )?api usage limits)/i.test(String(detail.message))
  );
}
