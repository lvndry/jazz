/**
 * Converts unknown errors from LLM provider calls into typed `LLMError`s
 * (auth/rate-limit/request), and classifies which are worth retrying.
 */
import { APICallError, RetryError } from "ai";
import { Duration, Effect, Schedule } from "effect";
import { MAX_RETRY_DELAY_SECONDS } from "@/core/constants/agent";
import {
  isLocalServerProvider,
  LOCAL_SERVER_PROVIDERS,
  localServerAddress,
} from "@/core/constants/local-providers";
import type { ProviderName } from "@/core/constants/models";
import { apiKeyHint } from "@/core/constants/provider-env-vars";
import {
  LLMAuthenticationError,
  LLMRateLimitError,
  LLMRequestError,
  TimeoutError,
  type LLMError,
} from "@/core/types/errors";
import { formatProviderDisplayName } from "@/core/utils/provider-model";

/**
 * Keep the first request message plus the last N messages.
 * Returns undefined when no truncation is needed.
 */
function truncateContentsArray(
  contents: unknown[],
  keepLastMessages: number,
): unknown[] | undefined {
  if (contents.length <= keepLastMessages) {
    return undefined;
  }

  return [
    ...contents.slice(0, 1), // Keep first message (usually system/user prompt)
    ...contents.slice(-keepLastMessages), // Keep last N messages
  ];
}

/**
 * Truncate a provider request body's `messages` or `contents` array.
 * This prevents verbose error logs when API calls fail with large conversation histories.
 * Handles both direct errors and nested errors (e.g., AI_RetryError with errors array).
 * Returns the truncated requestBodyValues object or undefined if not found.
 */
export function truncateRequestBodyValues(
  error: unknown,
  keepLastMessages: number = 5,
): Record<string, unknown> | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }

  const errorObj = error as Record<string, unknown>;

  // Check for direct requestBodyValues
  let requestBodyValues = errorObj["requestBodyValues"];

  // If not found, check nested errors array (e.g., AI_RetryError)
  if (!requestBodyValues && Array.isArray(errorObj["errors"])) {
    const errors = errorObj["errors"] as Array<unknown>;
    for (const nestedError of errors) {
      if (nestedError && typeof nestedError === "object") {
        const nested = nestedError as Record<string, unknown>;
        if (nested["requestBodyValues"]) {
          requestBodyValues = nested["requestBodyValues"];
          break;
        }
      }
    }
  }

  if (!requestBodyValues || typeof requestBodyValues !== "object") {
    return undefined;
  }

  const bodyValues = requestBodyValues as Record<string, unknown>;
  const messageKey = Array.isArray(bodyValues["messages"])
    ? "messages"
    : Array.isArray(bodyValues["contents"])
      ? "contents"
      : undefined;
  if (messageKey === undefined) {
    return undefined;
  }
  const rawMessages = bodyValues[messageKey];
  if (!Array.isArray(rawMessages)) {
    return undefined;
  }

  const truncatedMessages = truncateContentsArray(rawMessages, keepLastMessages);

  if (!truncatedMessages) {
    return undefined;
  }

  return {
    ...bodyValues,
    [messageKey]: truncatedMessages,
    _truncated: true,
  };
}

/**
 * Extract a clean, user-friendly error message from an error.
 * Returns just the core message without verbose details.
 */
export function extractCleanErrorMessage(error: unknown): string {
  if (RetryError.isInstance(error)) {
    const lastError = error.lastError;
    if (lastError !== undefined) {
      return extractCleanErrorMessage(lastError);
    }
    return error.message;
  }

  if (error instanceof Error) {
    // For API errors, try to extract just the message without all the extra properties
    if (APICallError.isInstance(error)) {
      // APICallError.message usually contains the API error message
      // Remove any " | " separators and extra details for cleaner display
      let message = error.message;
      // Split by " | " and take the first part (the actual error message)
      if (message.includes(" | ")) {
        message = message.split(" | ")[0] || message;
      }
      // Also handle cases where the message might have "|" without spaces
      if (message.includes("|")) {
        // Try to extract just the meaningful part before any pipe
        const parts = message.split("|");
        // If the first part looks like a complete error message, use it
        if (parts[0] && parts[0].trim().length > 0) {
          message = parts[0].trim();
        }
      }
      return message;
    }
    // For other errors, clean the message similarly
    let message = error.message;
    if (message.includes(" | ")) {
      message = message.split(" | ")[0] || message;
    }
    return message;
  }

  // Handle AI SDK specific error types that might be strings or plain objects
  const errorString = String(error);
  if (errorString.includes("AI_LoadAPIKeyError")) {
    return "API key is missing. Use 'jazz config set' or the wizard to configure it.";
  }

  if (error && typeof error === "object") {
    const errorData = error as Record<string, unknown>;
    // Try to find a message property
    if (typeof errorData["message"] === "string") {
      let message = errorData["message"];
      // Clean the message
      if (message.includes(" | ")) {
        message = message.split(" | ")[0] || message;
      }
      return message;
    }
    // Try to find an error.message nested structure
    if (errorData["error"] && typeof errorData["error"] === "object") {
      const errorObj = errorData["error"] as Record<string, unknown>;
      if (typeof errorObj["message"] === "string") {
        let message = errorObj["message"];
        // Clean the message
        if (message.includes(" | ")) {
          message = message.split(" | ")[0] || message;
        }
        return message;
      }
    }
  }

  // Clean the string representation too
  if (errorString.includes(" | ")) {
    return errorString.split(" | ")[0] || errorString;
  }
  return errorString;
}

// Detects connection failures (refused/reset/DNS/`fetch failed`), walking nested
// causes since fetch wraps the underlying OS error.
export function isConnectionError(error: unknown): boolean {
  const markers = [
    "econnrefused",
    "econnreset",
    "enotfound",
    "eai_again",
    "fetch failed",
    "failed to fetch",
    "unable to connect",
    "connection refused",
    "connect etimedout",
  ];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as { message?: unknown; code?: unknown; cause?: unknown };
    const haystack = `${typeof record.message === "string" ? record.message : ""} ${
      typeof record.code === "string" ? record.code : ""
    }`.toLowerCase();
    if (markers.some((marker) => haystack.includes(marker))) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

/**
 * AI SDK errors raised while *building* a request, rather than in response to one.
 *
 * These carry no HTTP status because they never reached the provider, which is exactly what the
 * retry policy reads as "connection failure, try again". They are deterministic: the same inputs
 * fail the same way every time, so retrying burns the full backoff schedule — around 30 seconds
 * and eleven identical attempts — before surfacing the error the caller could have seen
 * immediately.
 *
 * The observed case: sending an audio attachment to Ollama, whose provider transports only
 * images, raises UnsupportedFunctionalityError and was retried eleven times.
 *
 * Deliberately excluded: `AI_LoadAPIKeyError`, so the friendlier API-key guidance below still
 * wins; response-side failures (`AI_JSONParseError`, `AI_EmptyResponseBodyError`,
 * `AI_NoContentGeneratedError`), where a retry can legitimately succeed against a flaky server;
 * and `ChatGPTSignInRequiredError`, which `isCredentialFailure` below classifies as an
 * authentication error (its name matches `AUTH_ERROR_NAME`), keeping the sign-in remedy instead
 * of the generic "provider rejected this request" message.
 */
const PERMANENT_REQUEST_ERROR_NAMES = new Set([
  "AI_UnsupportedFunctionalityError",
  "AI_UnsupportedModelVersionError",
  "AI_InvalidArgumentError",
  "AI_InvalidPromptError",
  "AI_InvalidDataContentError",
  "AI_InvalidMessageRoleError",
  "AI_MessageConversionError",
  "AI_TypeValidationError",
  "AI_NoSuchModelError",
  "AI_NoSuchProviderError",
  "AI_NoSuchToolError",
  "AI_InvalidToolInputError",
  "AI_TooManyEmbeddingValuesForCallError",
]);

/**
 * Whether this error was raised locally and will fail identically on every attempt.
 *
 * Walks the cause chain for the same reason `isConnectionError` does: a provider raises these
 * from deep inside the SDK, so by the time the error surfaces the interesting name is nested.
 */
export function isPermanentRequestError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as { name?: unknown; cause?: unknown };
    if (typeof record.name === "string" && PERMANENT_REQUEST_ERROR_NAMES.has(record.name)) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

/** 403s about plans, upgrades, or quota are not missing-key failures. */
export function isBillingOrPlanError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("upgrade") ||
    lower.includes("extra usage") ||
    /\b(pro|max|team) plan\b/.test(lower) ||
    lower.includes("quota") ||
    lower.includes("insufficient")
  );
}

/**
 * Error codes that mean the account's allowance is spent: OpenAI's `insufficient_quota`, and the
 * `usage_limit_reached` a ChatGPT subscription returns once its plan window is used up (it
 * resets hours later, so retrying within a turn cannot succeed).
 */
const QUOTA_EXHAUSTED_CODES: ReadonlySet<string> = new Set([
  "insufficient_quota",
  "usage_limit_reached",
]);

/**
 * A 429 that means "out of credits/quota" rather than "too many requests right now".
 *
 * Providers use the same HTTP status for both a throttle (retry with backoff) and an exhausted
 * balance (retrying is pointless until the account is topped up). Message text alone can't
 * reliably tell them apart, so this only trusts the structured error code providers put in the
 * response body for exactly this case — OpenAI's (and OpenAI-compatible providers') `error.code:
 * "insufficient_quota"`, distinct from their `"rate_limit_exceeded"` throttle code — via
 * `APICallError.data`. Anthropic has no equivalent code for a 429 (its low-balance case is a
 * 400, handled separately by `isBillingOrPlanError`), so this returns false there rather than
 * guess from prose and risk giving up on a request that would have succeeded on retry.
 */
export function isInsufficientBalanceError(error: unknown): boolean {
  if (!APICallError.isInstance(error) || !error.data || typeof error.data !== "object") {
    return false;
  }
  const data = error.data as { error?: { code?: unknown; type?: unknown } };
  const code = data.error?.code;
  const type = data.error?.type;
  return [code, type].some(
    (field) => typeof field === "string" && QUOTA_EXHAUSTED_CODES.has(field),
  );
}

function isProviderAuthFailure(statusCode: number | undefined, message: string): boolean {
  if (statusCode === 401) {
    return true;
  }
  if (statusCode !== 403) {
    return false;
  }
  return !isBillingOrPlanError(message);
}

/**
 * Wordings a provider or a sign-in flow uses for "you are not signed in, or your credentials
 * were refused" when there is no 401 to say so. Without a status every one of these used to
 * read as a connection failure, so a missing ChatGPT sign-in was retried ten times as a
 * "network issue" instead of failing at once with the command that fixes it.
 */
const AUTH_FAILURE_WORDING =
  /\b(not signed in|sign(?:ed)?[- ]in (?:is )?required|unauthori[sz]ed|not authenticated|authentication|api[ _]?key|login required|(?:access )?token (?:has )?expired|expired (?:access )?token|re-?authenticate)\b/i;

/** Error class names that only ever mean a credential problem. */
const AUTH_ERROR_NAME = /(?:SignInRequired|Authentication|Unauthori[sz]ed)Error$/;

/**
 * Whether an error with no usable status is a credential failure rather than a connection
 * failure. A 400 counts too: some providers answer a bad key with a plain 400.
 */
function isCredentialFailure(
  error: unknown,
  statusCode: number | undefined,
  message: string,
): boolean {
  if (statusCode !== undefined && statusCode !== 400) {
    return false;
  }
  if (error instanceof Error && AUTH_ERROR_NAME.test(error.name)) {
    return true;
  }
  return AUTH_FAILURE_WORDING.test(message);
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLoopbackUrl(url: string): boolean {
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Guidance when a provider the user runs (or that also runs remotely) does not answer.
 * `attemptedUrl` is the base URL the failed request actually used (config, env, or default),
 * so the message names what was tried, not what the default says.
 *
 * Three shapes: a remote host a provider serves from (Ollama Cloud) is a network or account
 * problem, never a daemon to start; a non-loopback server can only be checked, not started;
 * a loopback one gets the command to start it.
 */
export function localServerUnreachableMessage(
  providerName: ProviderName,
  attemptedUrl?: string,
): string | undefined {
  if (!isLocalServerProvider(providerName)) {
    return undefined;
  }
  const local = LOCAL_SERVER_PROVIDERS[providerName];
  const targetUrl = localServerAddress(
    attemptedUrl || process.env[local.envVar] || local.defaultUrl,
  );
  if (isRemoteProviderHost(local.remoteHostnames, targetUrl)) {
    return `Cannot reach ${local.name} at ${targetUrl}. This is a remote endpoint, not a local server to start: check your network connection and your ${local.name} account or API key. If the base URL was set in config, correct it with 'jazz config set llm.${providerName}.base_url <url>'.`;
  }
  if (!isLoopbackUrl(targetUrl)) {
    return `Cannot reach the ${local.name} server at ${targetUrl}. Make sure it is running and reachable from this host.`;
  }
  return `Cannot reach the ${local.name} server (expected at ${targetUrl}). Make sure it is running — start it with:\n  ${local.startHint}\nIf it listens elsewhere, set the base URL via 'jazz config set llm.${providerName}.base_url <url>'.`;
}

/** Whether the attempted URL points at a host the provider serves from remotely. */
function isRemoteProviderHost(remoteHosts: readonly string[] | undefined, url: string): boolean {
  if (!remoteHosts) {
    return false;
  }
  try {
    const host = new URL(url).hostname.toLowerCase();
    return remoteHosts.some((remote) => host === remote || host.endsWith(`.${remote}`));
  } catch {
    return false;
  }
}

/**
 * Provider wordings for "the prompt does not fit the context window". Anthropic ("prompt is too
 * long"), OpenAI and OpenAI-compatible servers ("maximum context length", `context_length_exceeded`),
 * Google ("input token count ... exceeds"), llama.cpp ("exceeds the available context size"),
 * Groq ("reduce the length of the messages"), Bedrock ("input is too long"), xAI ("maximum
 * prompt length"). Only read on a 4xx, so a rate-limit message about tokens per minute never
 * matches.
 */
const CONTEXT_OVERFLOW_PATTERN =
  /prompt is too long|context[_ ]length|maximum context|context window|exceeds the (?:available )?context|input token count|input is too long|too many (?:input )?tokens|reduce the length of the messages|maximum prompt length/i;

/** HTTP statuses a provider uses to reject an oversized prompt. */
const CONTEXT_OVERFLOW_STATUSES = new Set([400, 413, 422]);

/** Whether a rejected request failed because the prompt exceeds the model's context window. */
export function isContextOverflowError(
  error: unknown,
  statusCode: number | undefined,
  message: string,
): boolean {
  if (statusCode !== undefined && !CONTEXT_OVERFLOW_STATUSES.has(statusCode)) {
    return false;
  }
  if (APICallError.isInstance(error) && error.data && typeof error.data === "object") {
    const code = (error.data as { error?: { code?: unknown } }).error?.code;
    if (code === "context_length_exceeded") {
      return true;
    }
  }
  const body = APICallError.isInstance(error) ? (error.responseBody ?? "") : "";
  return statusCode !== undefined && CONTEXT_OVERFLOW_PATTERN.test(`${message} ${body}`);
}

/** Longest `Retry-After` honored; a provider asking for more fails the attempt instead. */
export const MAX_RETRY_AFTER_MS = 120_000;

/**
 * The wait a provider asked for, in ms: `retry-after-ms`, or `retry-after` as seconds or an
 * HTTP date. Undefined when the header is absent or unreadable.
 */
export function parseRetryAfterMs(
  headers: Record<string, string | undefined> | undefined,
  now: number = Date.now(),
): number | undefined {
  if (headers === undefined) {
    return undefined;
  }
  const lookup = (name: string): string | undefined => {
    const direct = headers[name];
    if (direct !== undefined) {
      return direct;
    }
    const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
    return entry?.[1];
  };
  const rawMilliseconds = lookup("retry-after-ms")?.trim();
  if (rawMilliseconds !== undefined && rawMilliseconds !== "") {
    const milliseconds = Number(rawMilliseconds);
    if (Number.isFinite(milliseconds) && milliseconds >= 0) {
      return milliseconds;
    }
  }
  const raw = lookup("retry-after")?.trim();
  if (raw === undefined || raw === "") {
    return undefined;
  }
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1_000;
  }
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

/** The `Retry-After` wait carried by an LLM error, when it has one. */
export function retryAfterMsOf(error: unknown): number | undefined {
  if (error instanceof LLMRateLimitError || error instanceof LLMRequestError) {
    return error.retryAfterMs;
  }
  return undefined;
}

/**
 * The message for a credential failure. A sign-in error already says what to run, so it is
 * kept as it is; anything else about a key is restated plainly with the one way to set it.
 */
function authFailureMessage(providerName: ProviderName, cleanMessage: string): string {
  if (/\brun\b|`jazz /i.test(cleanMessage)) {
    return cleanMessage;
  }
  const providerDisplayName = formatProviderDisplayName(providerName);
  return `${providerDisplayName} API key is missing or invalid. ${apiKeyHint(providerName)}`;
}

/** Caps how many schema issues an unreadable-response message lists. */
const UNREADABLE_RESPONSE_MAX_ISSUES = 3;

function isSuccessStatus(statusCode: number | undefined): boolean {
  return statusCode !== undefined && statusCode >= 200 && statusCode < 300;
}

/**
 * Error class names, Zod issue codes, type names and object keys. Anything else in a
 * diagnostic may carry response content or terminal control characters.
 */
const SAFE_IDENTIFIER = /^[A-Za-z_$][\w$]{0,63}$/;

/**
 * Names of the errors along a `cause` chain, outermost first. Class names carry no request or
 * response content, so they are safe to log; messages are not, because parse and validation
 * errors quote the chunk they rejected. A runtime error's `code` (Bun's `ECONNRESET`, a
 * decompression failure) is appended as `TypeError(CODE)` because the name alone does not say
 * which failure it was. A name or code that is not a plain identifier is dropped.
 */
export function errorCauseChainNames(error: unknown): string[] {
  const names: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    const name = SAFE_IDENTIFIER.test(current.name) ? current.name : "Error";
    const code = (current as { code?: unknown }).code;
    names.push(typeof code === "string" && SAFE_IDENTIFIER.test(code) ? `${name}(${code})` : name);
    current = current.cause;
  }
  return names;
}

/**
 * One path segment, shown only when it is an array index or a plain identifier key. Zod paths
 * hold keys directly; Standard Schema paths may hold `{ key }` objects. Keys come from the
 * response, so anything else becomes `*`.
 */
function safePathSegment(segment: unknown): string {
  const key =
    segment !== null && typeof segment === "object" && "key" in segment ? segment.key : segment;
  if (typeof key === "number" && Number.isInteger(key) && key >= 0) {
    return String(key);
  }
  return typeof key === "string" && SAFE_IDENTIFIER.test(key) ? key : "*";
}

/**
 * Schema issues from the first validation error in the chain, as `path: code (expected type)`.
 * Issue messages are not forwarded: a validator may interpolate the rejected value into them.
 */
function schemaIssueSummaries(error: unknown): string[] {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const issues = (current as { issues?: unknown }).issues;
    if (Array.isArray(issues)) {
      return issues.slice(0, UNREADABLE_RESPONSE_MAX_ISSUES).map((issue) => {
        const record = (issue ?? {}) as { path?: unknown; code?: unknown; expected?: unknown };
        const path = Array.isArray(record.path) ? record.path.map(safePathSegment).join(".") : "";
        const code =
          typeof record.code === "string" && SAFE_IDENTIFIER.test(record.code)
            ? record.code
            : "invalid";
        const expected =
          typeof record.expected === "string" && SAFE_IDENTIFIER.test(record.expected)
            ? ` (expected ${record.expected})`
            : "";
        const summary = `${code}${expected}`;
        return path ? `${path}: ${summary}` : summary;
      });
    }
    current = (current as { cause?: unknown }).cause;
  }
  return [];
}

/**
 * What failed to process, without quoting the response: the cause chain's error names, then
 * any schema issues.
 */
function describeUnreadableCause(error: unknown): string | undefined {
  const causeNames = errorCauseChainNames(error).slice(1);
  if (causeNames.length === 0) {
    return undefined;
  }
  const issues = schemaIssueSummaries(error);
  return issues.length > 0
    ? `${causeNames.join(" ← ")}: ${issues.join("; ")}`
    : causeNames.join(" ← ");
}

/**
 * Convert unknown error to appropriate LLMError type.
 * Handles API call errors, HTTP status codes, and error message parsing
 * to create the most appropriate LLM error type.
 *
 * @param error - The unknown error to convert
 * @param providerName - The LLM provider name for context
 * @param attemptedUrl - Resolved base URL used by the failed request, for local-server diagnostics
 * @returns An appropriate LLMError instance
 *
 */
export function convertToLLMError(
  error: unknown,
  providerName: ProviderName,
  attemptedUrl?: string,
): LLMError {
  // Already classified where it was raised.
  if (error instanceof LLMRequestError) {
    return error;
  }

  // Use clean message for user-facing error (keeps terminal output readable)
  const cleanMessage = extractCleanErrorMessage(error);

  // The server answered, so this is neither a connection failure nor a request rejected before
  // sending, even when the cause chain holds a validation error the permanent check matches.
  if (APICallError.isInstance(error) && isSuccessStatus(error.statusCode)) {
    const causeSummary = describeUnreadableCause(error);
    return new LLMRequestError({
      provider: providerName,
      message: causeSummary ? `${cleanMessage} (${causeSummary})` : cleanMessage,
      unreadableResponse: true,
    });
  }

  // These carry no status code, so every branch below would classify them as a transient
  // connection failure.
  if (isPermanentRequestError(error)) {
    return new LLMRequestError({
      provider: providerName,
      message: cleanMessage || "The provider rejected this request",
      permanent: true,
    });
  }

  // No statusCode keeps this retryable, so a server that starts mid-retry recovers.
  if (isConnectionError(error)) {
    const localMessage = localServerUnreachableMessage(providerName, attemptedUrl);
    if (localMessage) {
      return new LLMRequestError({ provider: providerName, message: localMessage });
    }
  }

  if (error instanceof Error && error.name === "StreamIdleTimeoutError") {
    return new LLMRequestError({
      provider: providerName,
      message: cleanMessage || error.message,
      streamStalled: true,
    });
  }

  if (APICallError.isInstance(error)) {
    if (isProviderAuthFailure(error.statusCode, cleanMessage)) {
      return new LLMAuthenticationError({
        provider: providerName,
        message: cleanMessage,
      });
    }
    if (error.statusCode === 403 && isBillingOrPlanError(cleanMessage)) {
      return new LLMRequestError({
        provider: providerName,
        message: cleanMessage,
        statusCode: 403,
        permanent: true,
      });
    }
  }
  let httpStatus: number | undefined;

  if (error instanceof Error) {
    const statusError = error as Error & { status?: number; statusCode?: number };
    httpStatus = statusError.status || statusError.statusCode;
    if (!httpStatus) {
      const statusMatch = cleanMessage.match(/(\d{3})\s/);
      if (statusMatch && statusMatch[1]) {
        httpStatus = parseInt(statusMatch[1], 10);
      }
    }
  }

  const retryAfterMs = APICallError.isInstance(error)
    ? parseRetryAfterMs(error.responseHeaders)
    : undefined;
  const retryAfter = retryAfterMs !== undefined ? { retryAfterMs } : {};

  let llmError: LLMError;
  if (isProviderAuthFailure(httpStatus, cleanMessage)) {
    llmError = new LLMAuthenticationError({ provider: providerName, message: cleanMessage });
  } else if (isCredentialFailure(error, httpStatus, cleanMessage)) {
    llmError = new LLMAuthenticationError({
      provider: providerName,
      message: authFailureMessage(providerName, cleanMessage),
    });
  } else if (httpStatus === 403 && isBillingOrPlanError(cleanMessage)) {
    llmError = new LLMRequestError({
      provider: providerName,
      message: cleanMessage,
      statusCode: 403,
      permanent: true,
    });
  } else if (httpStatus === 429) {
    llmError = new LLMRateLimitError({
      provider: providerName,
      message: cleanMessage,
      permanent: isInsufficientBalanceError(error),
      ...retryAfter,
    });
  } else if (httpStatus && httpStatus >= 400 && httpStatus < 500) {
    llmError = new LLMRequestError({
      provider: providerName,
      message: cleanMessage,
      statusCode: httpStatus,
      ...(isContextOverflowError(error, httpStatus, cleanMessage) ? { contextOverflow: true } : {}),
    });
  } else if (httpStatus && httpStatus >= 500) {
    llmError = new LLMRequestError({
      provider: providerName,
      message: `Server error (${httpStatus}): ${cleanMessage}`,
      statusCode: httpStatus,
      ...retryAfter,
    });
  } else {
    llmError = new LLMRequestError({
      provider: providerName,
      message: cleanMessage || "Unknown LLM request error",
    });
  }

  return llmError;
}

/**
 * Determine whether an LLM error is transient and therefore safe to retry.
 *
 * Retryable errors include:
 * - Rate-limit responses (HTTP 429), unless the account is simply out of credits/quota
 * - Connection / network errors (no HTTP status — the request never reached the server)
 * - Server-side errors (HTTP 5xx)
 * - A non-streaming request that got no answer within `LLM_TIMEOUT_SECONDS` (`TimeoutError`):
 *   a server busy with other requests answers a later attempt
 *
 * Non-retryable errors include:
 * - Authentication failures (HTTP 401 / 403)
 * - Client request errors (HTTP 4xx other than 429)
 * - Out-of-credits / quota-exhausted 429s (backoff cannot fix a billing problem)
 */
export function isRetryableLLMError(error: unknown): boolean {
  if (error instanceof TimeoutError) {
    return true;
  }
  if (error instanceof LLMRateLimitError) {
    return error.permanent !== true;
  }
  if (error instanceof LLMRequestError) {
    // Rejected locally: the same request will be rejected the same way next time.
    if (error.permanent === true) {
      return false;
    }
    // No status code means the request never got a response (connection / DNS / timeout).
    // 5xx means the server had a transient failure.
    // Both are worth retrying.
    return error.statusCode === undefined || error.statusCode >= 500;
  }
  return false;
}

/**
 * Short, user-facing description of why a retryable LLM error occurred
 * (rate limit / server error / network issue), for surfacing in retry notices.
 */
export function describeRetryableLLMError(error: unknown): string {
  if (error instanceof TimeoutError) {
    return "timeout";
  }
  if (error instanceof LLMRateLimitError) {
    return "rate limit";
  }
  if (error instanceof LLMRequestError) {
    // A locally-rejected request is not a network issue, and calling it one sent users looking
    // for a connectivity problem that did not exist.
    if (error.permanent === true) {
      return "rejected request";
    }
    if (error.unreadableResponse === true) {
      return "unreadable response";
    }
    if (error.emptyResponse === true) {
      return "empty response";
    }
    if (error.malformedToolCall === true) {
      return "malformed tool call";
    }
    if (error.statusCode === undefined) {
      return "network issue";
    }
    return `server error (${error.statusCode})`;
  }
  return "unknown issue";
}

/**
 * Exponential backoff schedule for LLM retries, delay capped at MAX_RETRY_DELAY_SECONDS.
 * Only retries on transient errors (rate limits, connection failures, 5xx).
 */
export function makeLLMRetrySchedule(maxRetries: number) {
  return llmRetryDelays().pipe(Schedule.upTo({ times: maxRetries }));
}

/**
 * The delays between LLM retries, with no attempt limit: exponential from one second and
 * capped at MAX_RETRY_DELAY_SECONDS, jittered so agents that hit the same 429 together do not
 * retry in lockstep, and replaced by the provider's `Retry-After` when it sent one. Continues
 * only on transient errors, and stops when the provider asks for a wait above
 * MAX_RETRY_AFTER_MS rather than sleeping that long.
 */
export function llmRetryDelays() {
  return Schedule.exponential("1 second").pipe(
    Schedule.jittered,
    Schedule.modifyDelay(({ duration }) =>
      Effect.succeed(Duration.min(duration, Duration.seconds(MAX_RETRY_DELAY_SECONDS))),
    ),
    Schedule.setInputType<unknown>(),
    Schedule.modifyDelay(({ input, duration }) => {
      const retryAfterMs = retryAfterMsOf(input);
      return Effect.succeed(retryAfterMs === undefined ? duration : Duration.millis(retryAfterMs));
    }),
    Schedule.while(
      ({ input }) =>
        isRetryableLLMError(input) && (retryAfterMsOf(input) ?? 0) <= MAX_RETRY_AFTER_MS,
    ),
  );
}
