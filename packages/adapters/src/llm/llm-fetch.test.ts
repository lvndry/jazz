import { afterEach, describe, expect, it } from "bun:test";
import { createLlmFetch, llmFetch, type LlmFetchLogSink } from "./llm-fetch";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("llmFetch", () => {
  it("opts out of Bun's 300-second fetch timeout and keeps the caller's options", async () => {
    let seen: (RequestInit & { timeout?: boolean }) | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen = init;
      return new Response("ok");
    }) as typeof fetch;
    const controller = new AbortController();

    await llmFetch("https://llm.test/v1/chat/completions", {
      method: "POST",
      body: "{}",
      signal: controller.signal,
    });

    expect(seen?.timeout).toBe(false);
    expect(seen?.method).toBe("POST");
    expect(seen?.body).toBe("{}");
    expect(seen?.signal).toBe(controller.signal);
  });
});

interface RecordedLine {
  readonly level: "debug" | "warn";
  readonly message: string;
  readonly meta: Record<string, unknown>;
}

function stubFetch(
  implementation: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): void {
  globalThis.fetch = Object.assign(implementation, { preconnect: originalFetch.preconnect });
}

function recordingSink(): { sink: LlmFetchLogSink; lines: RecordedLine[] } {
  const lines: RecordedLine[] = [];
  return {
    lines,
    sink: {
      debug: (message, meta) => lines.push({ level: "debug", message, meta }),
      warn: (message, meta) => lines.push({ level: "warn", message, meta }),
    },
  };
}

describe("createLlmFetch logging", () => {
  it("logs an error status with the host only, never the path, query, credentials or body", async () => {
    stubFetch(
      async () =>
        new Response("upstream body that may echo the prompt", {
          status: 502,
          headers: { "retry-after": "3" },
        }),
    );
    const { sink, lines } = recordingSink();

    await createLlmFetch(sink)("https://user:hunter2@vllm.internal:8000/v1/chat?key=secret-value", {
      method: "post",
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]?.level).toBe("warn");
    expect(lines[0]?.meta).toMatchObject({
      host: "vllm.internal:8000",
      method: "POST",
      status: 502,
      retryAfterSeconds: 3,
    });
    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain("secret-value");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("/v1/chat");
    expect(serialized).not.toContain("upstream body");
  });

  it("logs a network failure with its code and without its message", async () => {
    stubFetch(async () => {
      throw Object.assign(new Error("connect ECONNREFUSED https://llm.test/v1?token=abc"), {
        code: "ECONNREFUSED",
      });
    });
    const { sink, lines } = recordingSink();

    await expect(createLlmFetch(sink)("https://llm.test/v1?token=abc")).rejects.toThrow();

    expect(lines[0]?.message).toBe("LLM HTTP request failed before response");
    expect(lines[0]?.meta).toMatchObject({ host: "llm.test", errorCode: "ECONNREFUSED" });
    expect(JSON.stringify(lines)).not.toContain("token=abc");
  });

  it("logs a caller abort at debug rather than as a failure", async () => {
    const controller = new AbortController();
    controller.abort();
    stubFetch(async () => {
      throw new DOMException("aborted", "AbortError");
    });
    const { sink, lines } = recordingSink();

    await expect(
      createLlmFetch(sink)("https://llm.test/v1", { signal: controller.signal }),
    ).rejects.toThrow();

    expect(lines.map((line) => [line.level, line.message])).toEqual([
      ["debug", "LLM HTTP request aborted before response"],
    ]);
  });
});
