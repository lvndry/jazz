import { logDebug, logWarning } from "../logger";

/** Where {@link createLlmFetch} reports each HTTP exchange; the default writes to jazz.log. */
export interface LlmFetchLogSink {
  readonly debug: (message: string, meta: Record<string, unknown>) => void;
  readonly warn: (message: string, meta: Record<string, unknown>) => void;
}

const defaultLogSink: LlmFetchLogSink = { debug: logDebug, warn: logWarning };

/** Node/Bun network error codes are upper-case identifiers such as `ECONNREFUSED`. */
const NETWORK_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/**
 * The request's host and port, never its path, query or userinfo: a path can carry a deployment
 * name and a query string can carry a key.
 */
export function requestHost(input: RequestInfo | URL): string {
  try {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new URL(href).host;
  } catch {
    return "unknown";
  }
}

function requestMethod(input: RequestInfo | URL, init: RequestInit | undefined): string {
  if (init?.method !== undefined) {
    return init.method.toUpperCase();
  }
  return typeof input === "object" && "method" in input ? input.method.toUpperCase() : "GET";
}

function networkErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && NETWORK_ERROR_CODE_PATTERN.test(code) ? code : undefined;
}

function retryAfterSeconds(response: Response): number | undefined {
  const raw = response.headers.get("retry-after");
  if (raw === null) {
    return undefined;
  }
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

/**
 * Build the `fetch` every LLM provider is built with.
 *
 * Bun aborts a `fetch` that has not finished after 300 seconds unless it passes
 * `timeout: false`. A queued hosted model (NVIDIA NIM often takes over three minutes to its
 * first token) or a local model prefilling a long prompt runs past that, and the request died
 * with `TimeoutError` regardless of `llm.streamIdleTimeoutMs`. Jazz bounds each call itself:
 * the stream idle timeout while streaming, and `LLM_TIMEOUT_SECONDS` for a non-streaming
 * request, whose interruption aborts it through its signal.
 *
 * Every exchange is logged with the host, status and time to response headers, so an AI SDK
 * retry loop over 5xx answers, or a server that never answers, shows up in jazz.log as one
 * line per attempt rather than as silence.
 */
export function createLlmFetch(log: LlmFetchLogSink = defaultLogSink): typeof fetch {
  return Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const startedAt = Date.now();
      const host = requestHost(input);
      const method = requestMethod(input, init);
      let response: Response;
      try {
        response = await fetch(input, { ...init, timeout: false });
      } catch (error) {
        const elapsedMs = Date.now() - startedAt;
        if (init?.signal?.aborted === true) {
          log.debug("LLM HTTP request aborted before response", { host, method, elapsedMs });
        } else {
          const code = networkErrorCode(error);
          log.warn("LLM HTTP request failed before response", {
            host,
            method,
            elapsedMs,
            errorName: error instanceof Error ? error.name : typeof error,
            ...(code === undefined ? {} : { errorCode: code }),
          });
        }
        throw error;
      }
      const headersMs = Date.now() - startedAt;
      if (response.ok) {
        log.debug("LLM HTTP response", { host, method, status: response.status, headersMs });
      } else {
        const retryAfter = retryAfterSeconds(response);
        log.warn("LLM HTTP error status", {
          host,
          method,
          status: response.status,
          headersMs,
          ...(retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter }),
        });
      }
      return response;
    },
    { preconnect: fetch.preconnect },
  );
}

export const llmFetch: typeof fetch = createLlmFetch();
