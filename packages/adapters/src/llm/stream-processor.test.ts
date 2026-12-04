import { type LoggerService } from "@jazz/core/interfaces/logger";
import { LLMRequestError } from "@jazz/core/types/errors";
import { isRetryableLLMError } from "@jazz/core/utils/llm-error";
import { describe, expect, it, mock } from "bun:test";
import { Chunk, Effect } from "effect";
import { partialFake } from "../test-support/fakes";
import { selectParser } from "./reasoning";
import {
  classifyStreamFailure,
  isContentStreamPart,
  resolveStreamIdleTimeoutMs,
  StreamIdleTimeoutError,
  StreamProcessor,
  withIdleTimeout,
} from "./stream-processor";

describe("StreamProcessor", () => {
  const logged: string[] = [];
  const mockLogger = partialFake<LoggerService>({
    debug: mock((message: string) => Effect.sync(() => logged.push(`debug:${message}`))),
    info: mock((message: string) => Effect.sync(() => logged.push(`info:${message}`))),
    warn: mock((message: string) => Effect.sync(() => logged.push(`warn:${message}`))),
  });

  it("should process text deltas and emit events", async () => {
    const events: any[] = [];
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      const chunk = Effect.runSync(eff);
      events.push(...Chunk.toArray(chunk));
    };

    const processor = new StreamProcessor(
      { providerName: "p1", modelName: "m1", hasReasoningEnabled: false, startTime: Date.now() },
      emit,
      mockLogger,
    );

    // Mock fullStream iterator
    const mockResult = {
      fullStream: (async function* () {
        yield { type: "text-delta", text: "Hello" };
        yield { type: "text-delta", text: " world" };
        yield { type: "finish", finishReason: "stop" };
      })(),
      usage: Promise.resolve({ inputTokens: 5, outputTokens: 5, totalTokens: 10 }),
    } as any;

    const finalResponse = await processor.process(mockResult);

    expect(finalResponse.content).toBe("Hello world");
    expect(events.some((event) => event.type === "stream_start")).toBe(true);
    expect(events.some((event) => event.type === "text_chunk" && event.delta === "Hello")).toBe(
      true,
    );
    expect(events.some((event) => event.type === "complete")).toBe(true);
  });

  it("reports why the stream finished, and unknown when the provider gave no reason", async () => {
    const run = async (parts: readonly Record<string, unknown>[]) => {
      const processor = new StreamProcessor(
        { providerName: "p1", modelName: "m1", hasReasoningEnabled: false, startTime: Date.now() },
        () => undefined,
        mockLogger,
      );
      return processor.process({
        fullStream: (async function* () {
          yield* parts;
        })(),
        usage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
      } as any);
    };

    const cutOff = await run([
      { type: "text-delta", text: "half" },
      { type: "finish", finishReason: "length" },
    ]);
    const filtered = await run([{ type: "finish", finishReason: "content-filter" }]);
    const unified = await run([
      { type: "text-delta", text: "half" },
      { type: "finish", finishReason: { unified: "length", raw: "max_tokens" } },
    ]);
    const silent = await run([{ type: "text-delta", text: "answer" }, { type: "finish" }]);

    expect(cutOff.finishReason).toBe("length");
    expect(filtered.finishReason).toBe("content-filter");
    expect(unified.finishReason).toBe("length");
    expect(silent.finishReason).toBe("unknown");
  });

  it("measures tokens per second over output tokens and the decode window only", async () => {
    const events: any[] = [];
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      const chunk = Effect.runSync(eff);
      events.push(...Chunk.toArray(chunk));
    };

    const prefillMs = 10_000;
    const decodeMs = 100;
    const outputTokens = 10;
    const processor = new StreamProcessor(
      {
        providerName: "p1",
        modelName: "m1",
        hasReasoningEnabled: false,
        startTime: Date.now() - prefillMs,
      },
      emit,
      mockLogger,
    );

    const mockResult = {
      fullStream: (async function* () {
        yield { type: "text-delta", text: "Hello" };
        await new Promise((resolve) => setTimeout(resolve, decodeMs));
        yield { type: "finish", finishReason: "stop" };
      })(),
      usage: Promise.resolve({
        inputTokens: 100_000,
        outputTokens,
        totalTokens: 100_000 + outputTokens,
      }),
    } as any;

    await processor.process(mockResult);

    const complete = events.find((event) => event.type === "complete");
    const upperBound = (outputTokens / decodeMs) * 1000;
    expect(complete.metrics.tokensPerSecond).toBeLessThanOrEqual(upperBound);
    expect(complete.metrics.tokensPerSecond).toBeGreaterThan(upperBound / 3);
  });

  it("takes usage from the finish part without waiting on result.usage", async () => {
    const processor = new StreamProcessor(
      { providerName: "p1", modelName: "m1", hasReasoningEnabled: false, startTime: Date.now() },
      () => {},
      mockLogger,
    );

    const mockResult = {
      fullStream: (async function* () {
        yield { type: "text-delta", text: "Hello" };
        yield {
          type: "finish",
          finishReason: "stop",
          totalUsage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
        };
      })(),
      usage: new Promise(() => {}),
      response: Promise.resolve({ messages: [] }),
    } as any;

    const startedAt = Date.now();
    const finalResponse = await processor.process(mockResult);

    expect(finalResponse.usage).toMatchObject({ promptTokens: 12, completionTokens: 3 });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("omits tokens per second when the provider reports no output tokens", async () => {
    const events: any[] = [];
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      const chunk = Effect.runSync(eff);
      events.push(...Chunk.toArray(chunk));
    };

    const processor = new StreamProcessor(
      { providerName: "p1", modelName: "m1", hasReasoningEnabled: false, startTime: Date.now() },
      emit,
      mockLogger,
    );

    const mockResult = {
      fullStream: (async function* () {
        yield { type: "text-delta", text: "Hello" };
        yield { type: "finish", finishReason: "stop" };
      })(),
      usage: Promise.resolve({}),
    } as any;

    await processor.process(mockResult);

    const complete = events.find((event) => event.type === "complete");
    expect(complete.metrics.tokensPerSecond).toBeUndefined();
  });

  it("should handle reasoning deltas when enabled", async () => {
    const events: any[] = [];
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      const chunk = Effect.runSync(eff);
      events.push(...Chunk.toArray(chunk));
    };

    const processor = new StreamProcessor(
      { providerName: "p1", modelName: "m1", hasReasoningEnabled: true, startTime: Date.now() },
      emit,
      mockLogger,
    );

    const mockResult = {
      fullStream: (async function* () {
        yield { type: "reasoning-start" };
        yield { type: "reasoning-delta", text: "thinking..." };
        yield { type: "reasoning-end" };
        yield { type: "text-delta", text: "result" };
        yield { type: "finish", finishReason: "stop" };
      })(),
      usage: Promise.resolve({}),
    } as any;

    await processor.process(mockResult);

    expect(events.some((event) => event.type === "thinking_start")).toBe(true);
    expect(
      events.some((event) => event.type === "thinking_chunk" && event.content === "thinking..."),
    ).toBe(true);
    expect(events.some((event) => event.type === "thinking_complete")).toBe(true);
  });

  it("surfaces reasoning even when reasoning was not user-enabled", async () => {
    // Local OpenAI-compatible servers (e.g. llama.cpp with --jinja) may emit
    // reasoning_content for any chat completion regardless of whether the
    // caller asked for reasoning. The processor should still capture and
    // expose that text rather than silently drop it.
    const events: any[] = [];
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      const chunk = Effect.runSync(eff);
      events.push(...Chunk.toArray(chunk));
    };

    const processor = new StreamProcessor(
      {
        providerName: "llamacpp",
        modelName: "qwen",
        hasReasoningEnabled: false,
        startTime: Date.now(),
      },
      emit,
      mockLogger,
    );

    const mockResult = {
      fullStream: (async function* () {
        yield { type: "reasoning-start" };
        yield { type: "reasoning-delta", text: "let me think... " };
        yield { type: "reasoning-delta", text: "the answer is 42." };
        yield { type: "reasoning-end" };
        yield { type: "finish", finishReason: "stop" };
      })(),
      usage: Promise.resolve({}),
    } as any;

    const finalResponse = await processor.process(mockResult);

    expect(finalResponse.content).toBe("");
    expect(finalResponse.reasoning).toBe("let me think... the answer is 42.");
    expect(events.some((event) => event.type === "thinking_start")).toBe(true);
    expect(
      events.some(
        (event) => event.type === "thinking_chunk" && event.content === "let me think... ",
      ),
    ).toBe(true);
    expect(events.some((event) => event.type === "thinking_complete")).toBe(true);
  });

  it("populates response.reasoning alongside content when both are present", async () => {
    const events: any[] = [];
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      const chunk = Effect.runSync(eff);
      events.push(...Chunk.toArray(chunk));
    };

    const processor = new StreamProcessor(
      { providerName: "p1", modelName: "m1", hasReasoningEnabled: true, startTime: Date.now() },
      emit,
      mockLogger,
    );

    const mockResult = {
      fullStream: (async function* () {
        yield { type: "reasoning-start" };
        yield { type: "reasoning-delta", text: "deliberation" };
        yield { type: "reasoning-end" };
        yield { type: "text-delta", text: "answer" };
        yield { type: "finish", finishReason: "stop" };
      })(),
      usage: Promise.resolve({}),
    } as any;

    const finalResponse = await processor.process(mockResult);

    expect(finalResponse.content).toBe("answer");
    expect(finalResponse.reasoning).toBe("deliberation");
  });

  it("with no reasoningParser, text-delta events stream as today (regression)", async () => {
    const events: any[] = [];
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      const chunk = Effect.runSync(eff);
      events.push(...Chunk.toArray(chunk));
    };

    const processor = new StreamProcessor(
      {
        providerName: "anthropic",
        modelName: "claude",
        hasReasoningEnabled: false,
        startTime: Date.now(),
      },
      emit,
      mockLogger,
    );

    const mockResult = {
      fullStream: (async function* () {
        yield { type: "text-delta", text: "Hello" };
        yield { type: "text-delta", text: " <think> not parsed </think> world" };
        yield { type: "finish", finishReason: "stop" };
      })(),
      usage: Promise.resolve({ inputTokens: 5, outputTokens: 5, totalTokens: 10 }),
    } as any;

    const finalResponse = await processor.process(mockResult);
    expect(finalResponse.content).toBe("Hello <think> not parsed </think> world");
    expect(events.some((event) => event.type === "thinking_start")).toBe(false);
  });

  it("with reasoningParser, splits inline <think> content into thinking_* and text_chunk events", async () => {
    const events: any[] = [];
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      const chunk = Effect.runSync(eff);
      events.push(...Chunk.toArray(chunk));
    };

    const { TagPairParser } = await import("./reasoning/tag-pair-parser");

    const processor = new StreamProcessor(
      {
        providerName: "llamacpp",
        modelName: "qwen3-4b",
        hasReasoningEnabled: true,
        startTime: Date.now(),
        reasoningParser: new TagPairParser(),
      },
      emit,
      mockLogger,
    );

    const mockResult = {
      fullStream: (async function* () {
        yield { type: "text-delta", text: "<think>let me think</think>The answer is 4" };
        yield { type: "finish", finishReason: "stop" };
      })(),
      usage: Promise.resolve({ inputTokens: 1, outputTokens: 5, totalTokens: 6 }),
    } as any;

    const finalResponse = await processor.process(mockResult);

    expect(finalResponse.content).toBe("The answer is 4");

    const thinkingStart = events.find((event) => event.type === "thinking_start");
    const thinkingChunks = events.filter((event) => event.type === "thinking_chunk");
    const thinkingComplete = events.find((event) => event.type === "thinking_complete");
    const textChunks = events.filter((event) => event.type === "text_chunk");

    expect(thinkingStart).toBeDefined();
    expect(thinkingChunks.map((chunk) => chunk.content).join("")).toBe("let me think");
    expect(thinkingComplete).toBeDefined();
    expect(textChunks.map((chunk) => chunk.delta).join("")).toBe("The answer is 4");
  });

  it("with reasoningParser, suppresses thinking_start for whitespace-only blocks", async () => {
    const events: any[] = [];
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      const chunk = Effect.runSync(eff);
      events.push(...Chunk.toArray(chunk));
    };
    const { TagPairParser } = await import("./reasoning/tag-pair-parser");

    const processor = new StreamProcessor(
      {
        providerName: "llamacpp",
        modelName: "qwen3-4b",
        hasReasoningEnabled: false,
        startTime: Date.now(),
        reasoningParser: new TagPairParser(),
      },
      emit,
      mockLogger,
    );

    const mockResult = {
      fullStream: (async function* () {
        yield { type: "text-delta", text: "<think>\n\n</think>The answer is 4" };
        yield { type: "finish", finishReason: "stop" };
      })(),
      usage: Promise.resolve({ inputTokens: 1, outputTokens: 5, totalTokens: 6 }),
    } as any;

    await processor.process(mockResult);
    expect(events.some((event) => event.type === "thinking_start")).toBe(false);
    expect(events.some((event) => event.type === "thinking_chunk")).toBe(false);
  });

  it("flushes the reasoningParser when the stream ends mid-thinking", async () => {
    const events: any[] = [];
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      const chunk = Effect.runSync(eff);
      events.push(...Chunk.toArray(chunk));
    };
    const { TagPairParser } = await import("./reasoning/tag-pair-parser");

    const processor = new StreamProcessor(
      {
        providerName: "llamacpp",
        modelName: "qwen3-4b",
        hasReasoningEnabled: true,
        startTime: Date.now(),
        reasoningParser: new TagPairParser(),
      },
      emit,
      mockLogger,
    );

    const mockResult = {
      fullStream: (async function* () {
        yield { type: "text-delta", text: "<think>truncated thought" };
        yield { type: "finish", finishReason: "length" };
      })(),
      usage: Promise.resolve({ inputTokens: 1, outputTokens: 5, totalTokens: 6 }),
    } as any;

    await processor.process(mockResult);

    const thinkingChunks = events.filter((event) => event.type === "thinking_chunk");
    const thinkingComplete = events.find((event) => event.type === "thinking_complete");

    expect(thinkingChunks.map((chunk) => chunk.content).join("")).toBe("truncated thought");
    expect(thinkingComplete).toBeDefined();
  });

  it("synthesises thinking_complete when text-delta arrives with reasoning still open", async () => {
    const events: any[] = [];
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      const chunk = Effect.runSync(eff);
      events.push(...Chunk.toArray(chunk));
    };
    const processor = new StreamProcessor(
      { providerName: "p1", modelName: "m1", hasReasoningEnabled: true, startTime: Date.now() },
      emit,
      mockLogger,
    );
    const mockResult = {
      fullStream: (async function* () {
        yield { type: "reasoning-start" };
        yield { type: "reasoning-delta", text: "thoughts" };
        // No reasoning-end — provider transitions straight to text-delta.
        yield { type: "text-delta", text: "answer" };
        yield { type: "finish", finishReason: "stop" };
      })(),
      usage: Promise.resolve({}),
    } as any;

    await processor.process(mockResult);

    const thinkingCompleteIdx = events.findIndex((event) => event.type === "thinking_complete");
    const firstTextChunkIdx = events.findIndex((event) => event.type === "text_chunk");
    expect(thinkingCompleteIdx).toBeGreaterThanOrEqual(0);
    expect(firstTextChunkIdx).toBeGreaterThan(thinkingCompleteIdx);
  });

  it("closes reasoning when the stream finishes without reasoning-end", async () => {
    const events: any[] = [];
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      const chunk = Effect.runSync(eff);
      events.push(...Chunk.toArray(chunk));
    };
    const processor = new StreamProcessor(
      { providerName: "p1", modelName: "m1", hasReasoningEnabled: true, startTime: Date.now() },
      emit,
      mockLogger,
    );
    const mockResult = {
      fullStream: (async function* () {
        yield { type: "reasoning-start" };
        yield { type: "reasoning-delta", text: "unfinished thought" };
        yield { type: "finish", finishReason: "length" };
      })(),
      usage: Promise.resolve({}),
    } as any;

    await processor.process(mockResult);

    const thinkingCompleteIdx = events.findIndex((event) => event.type === "thinking_complete");
    const completeIdx = events.findIndex((event) => event.type === "complete");
    expect(thinkingCompleteIdx).toBeGreaterThanOrEqual(0);
    expect(completeIdx).toBeGreaterThan(thinkingCompleteIdx);
  });

  it("captures structured reasoning parts from the SDK response messages", async () => {
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      Effect.runSync(eff);
    };

    const processor = new StreamProcessor(
      {
        providerName: "anthropic",
        modelName: "m1",
        hasReasoningEnabled: true,
        startTime: Date.now(),
      },
      emit,
      mockLogger,
    );

    const mockResult = {
      fullStream: (async function* () {
        yield { type: "reasoning-start" };
        yield { type: "reasoning-delta", text: "thinking" };
        yield { type: "reasoning-end" };
        yield { type: "text-delta", text: "answer" };
        yield { type: "finish", finishReason: "stop" };
      })(),
      usage: Promise.resolve({}),
      response: Promise.resolve({
        messages: [
          {
            role: "assistant",
            content: [
              {
                type: "reasoning",
                text: "thinking",
                providerOptions: { anthropic: { signature: "sig-xyz" } },
              },
              { type: "text", text: "answer" },
            ],
          },
        ],
      }),
    } as any;

    const finalResponse = await processor.process(mockResult);

    expect(finalResponse.reasoningParts).toEqual([
      {
        text: "thinking",
        provider: "anthropic",
        providerOptions: { anthropic: { signature: "sig-xyz" } },
      },
    ]);
  });

  it("omits reasoningParts when the result has no response promise", async () => {
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      Effect.runSync(eff);
    };

    const processor = new StreamProcessor(
      { providerName: "p1", modelName: "m1", hasReasoningEnabled: false, startTime: Date.now() },
      emit,
      mockLogger,
    );

    const mockResult = {
      fullStream: (async function* () {
        yield { type: "text-delta", text: "hi" };
        yield { type: "finish", finishReason: "stop" };
      })(),
      usage: Promise.resolve({}),
    } as any;

    const finalResponse = await processor.process(mockResult);

    expect(finalResponse.reasoningParts).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  it("runs its log effects instead of discarding them", async () => {
    logged.length = 0;
    const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>) => {
      Effect.runSync(eff);
    };

    const processor = new StreamProcessor(
      { providerName: "p1", modelName: "m1", hasReasoningEnabled: false, startTime: Date.now() },
      emit,
      mockLogger,
    );

    await processor.process({
      fullStream: (async function* () {
        yield { type: "text-delta", text: "hi" };
        yield { type: "finish", finishReason: "stop" };
      })(),
      usage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
    } as any);

    expect(logged.some((line) => line.includes("Starting to process fullStream"))).toBe(true);
    expect(logged.some((line) => line.includes("FIRST TOKEN arrived"))).toBe(true);
  });

  // Integration: selectParser → StreamProcessor end-to-end routing
  //
  // These tests cross the seam between the parser registry and the stream
  // processor. They guard the bug-class where a local model emits
  // <think>...</think> at runtime without surfacing any chat-template hint or
  // "thinking" capability — and the strict-gate registry would have left the
  // parser unwired, leaking reasoning into the response channel as literal
  // tagged text. Per-component unit tests on either side miss this seam.
  // -------------------------------------------------------------------------
  describe("selectParser → StreamProcessor integration", () => {
    function runWithParser(
      parser: ReturnType<typeof selectParser>,
      deltas: readonly (string | Record<string, unknown>)[],
      modelName = "no-metadata-local-model",
    ): Promise<{
      events: any[];
      finalContent: string;
    }> {
      const events: any[] = [];
      const emit = (eff: Effect.Effect<Chunk.Chunk<any>, any>): void => {
        const chunk = Effect.runSync(eff);
        events.push(...Chunk.toArray(chunk));
      };
      const processor = new StreamProcessor(
        {
          providerName: "llamacpp",
          modelName,
          hasReasoningEnabled: false,
          startTime: Date.now(),
          ...(parser ? { reasoningParser: parser } : {}),
        },
        emit,
        mockLogger,
      );
      const mockResult = {
        fullStream: (async function* () {
          for (const delta of deltas) {
            yield typeof delta === "string" ? { type: "text-delta", text: delta } : delta;
          }
          yield { type: "finish", finishReason: "stop" };
        })(),
        usage: Promise.resolve({}),
      } as any;
      return processor
        .process(mockResult)
        .then((response) => ({ events, finalContent: response.content ?? "" }));
    }

    it("routes <think>…</think> to reasoning even when no chatTemplate or capability hints are set", async () => {
      // The model declares no metadata that would tip off the registry. Before
      // the selectParser fallback this returned null and reasoning leaked.
      const parser = selectParser({
        provider: "llamacpp",
        modelId: "no-metadata-local-model",
      });
      expect(parser).not.toBeNull();

      const { events, finalContent } = await runWithParser(parser, [
        "<think>let me deliberate first</think>",
        "actual answer",
      ]);

      const thinkingChunks = events.filter((event) => event.type === "thinking_chunk");
      const textChunks = events.filter((event) => event.type === "text_chunk");

      // Reasoning content lands on the reasoning channel.
      expect(thinkingChunks.map((chunk) => chunk.content).join("")).toContain(
        "let me deliberate first",
      );
      // The visible response never contains the raw tags or the deliberation.
      expect(finalContent).toBe("actual answer");
      expect(textChunks.every((chunk) => !String(chunk.delta).includes("<think>"))).toBe(true);
      expect(textChunks.every((chunk) => !String(chunk.delta).includes("deliberate"))).toBe(true);
      expect(events.some((event) => event.type === "thinking_start")).toBe(true);
      expect(events.some((event) => event.type === "thinking_complete")).toBe(true);
    });

    it("passes through plain text untouched when the model emits no reasoning tags", async () => {
      // Same no-metadata context — fallback parser is wired — but the stream
      // is plain prose. The parser should be a complete no-op.
      const parser = selectParser({
        provider: "llamacpp",
        modelId: "no-metadata-local-model",
      });

      const { events, finalContent } = await runWithParser(parser, [
        "Hello",
        " there, ",
        "no reasoning here.",
      ]);

      expect(finalContent).toBe("Hello there, no reasoning here.");
      expect(events.some((event) => event.type === "thinking_start")).toBe(false);
      expect(events.some((event) => event.type === "thinking_chunk")).toBe(false);
      expect(events.some((event) => event.type === "thinking_complete")).toBe(false);
    });

    it("does not wire a parser for Harmony format (would otherwise mangle delimiters)", async () => {
      // Harmony explicitly returns null from selectParser. Any reasoning-style
      // output from such a model leaks into the response — this is the known
      // limitation pending a dedicated Harmony parser. The test pins the
      // current behaviour so a future Harmony parser landing flips this case.
      const parser = selectParser({
        provider: "llamacpp",
        modelId: "gpt-oss-style",
        chatTemplate: "messages with <|channel|>analysis<|message|>...",
      });
      expect(parser).toBeNull();

      const { events, finalContent } = await runWithParser(parser, [
        "<|channel|>analysis<|message|>raw deliberation text",
      ]);

      expect(events.some((event) => event.type === "thinking_chunk")).toBe(false);
      expect(finalContent).toContain("raw deliberation text");
    });

    it("handles tags split across multiple text-delta chunks", async () => {
      // Real streams break tags across chunk boundaries — the parser must
      // buffer the partial open/close and not emit until the tag resolves.
      const parser = selectParser({
        provider: "llamacpp",
        modelId: "no-metadata-local-model",
      });

      const { events, finalContent } = await runWithParser(parser, [
        "<thi",
        "nk>partial",
        " thought</think>visible",
      ]);

      const thinkingChunks = events.filter((event) => event.type === "thinking_chunk");
      expect(thinkingChunks.map((chunk) => chunk.content).join("")).toContain("partial thought");
      expect(finalContent).toBe("visible");
    });

    it("leaves tags in the answer alone when the server sent the reasoning separately", async () => {
      const parser = selectParser({ provider: "llamacpp", modelId: "server-split-model" });

      const { events, finalContent } = await runWithParser(parser, [
        { type: "reasoning-start", id: "r" },
        { type: "reasoning-delta", id: "r", text: "plan the answer" },
        { type: "reasoning-end", id: "r" },
        "<think> opens a block; ",
        "</think> closes it.",
      ]);

      expect(finalContent).toBe("<think> opens a block; </think> closes it.");
      const thinking = events
        .filter((event) => event.type === "thinking_chunk")
        .map((chunk) => chunk.content);
      expect(thinking.join("")).toBe("plan the answer");
    });

    it("splits a reply whose chat template opened the block in the prompt", async () => {
      const parser = selectParser({
        provider: "llamacpp",
        modelId: "prompt-opens-block",
        chatTemplate:
          "{%- if add_generation_prompt %}{{- '<|im_start|>assistant\\n<think>\\n' }}{%- endif %}",
      });

      const { events, finalContent } = await runWithParser(parser, [
        "weigh the ",
        "options</thi",
        "nk>\n\nthe answer",
      ]);

      expect(finalContent).toBe("\n\nthe answer");
      const thinking = events
        .filter((event) => event.type === "thinking_chunk")
        .map((chunk) => chunk.content);
      expect(thinking.join("")).toBe("weigh the options");
    });

    it("warns once per model when the answer has a </think> with no block opened", async () => {
      const warningsBefore = logged.filter((line) =>
        line.includes("</think> with no <think>"),
      ).length;
      for (let run = 0; run < 2; run++) {
        const parser = selectParser({ provider: "llamacpp", modelId: "leaks-reasoning" });
        const { finalContent } = await runWithParser(
          parser,
          ["reasoning the server left in</think>", "answer"],
          "leaks-reasoning",
        );
        expect(finalContent).toBe("reasoning the server left in</think>answer");
      }
      const warningsAfter = logged.filter((line) =>
        line.includes("</think> with no <think>"),
      ).length;
      expect(warningsAfter - warningsBefore).toBe(1);
    });
  });
});

describe("withIdleTimeout", () => {
  async function* neverStarts(): AsyncGenerator<number> {
    await new Promise(() => {});
    yield 0;
  }

  async function* never(): AsyncGenerator<number> {
    yield 1;
    // Stalls without closing — the shape of a provider that stops sending.
    await new Promise(() => {});
  }

  async function* slowButAlive(): AsyncGenerator<number> {
    for (const value of [1, 2, 3]) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      yield value;
    }
  }

  it("passes a healthy stream through untouched", async () => {
    const seen: number[] = [];
    for await (const value of withIdleTimeout(slowButAlive(), 1_000)) {
      seen.push(value);
    }
    expect(seen).toEqual([1, 2, 3]);
  });

  it("does not fail a stream that is slow but still producing", async () => {
    // Each gap is under the budget even though the total exceeds it.
    const seen: number[] = [];
    for await (const value of withIdleTimeout(slowButAlive(), 50)) {
      seen.push(value);
    }
    expect(seen).toEqual([1, 2, 3]);
  });

  it("gives the first content part its own, longer budget", async () => {
    async function* slowFirstToken(): AsyncGenerator<{ type: string }> {
      yield { type: "start" };
      await new Promise((resolve) => setTimeout(resolve, 80));
      yield { type: "text-delta" };
      yield { type: "finish" };
    }
    const seen: string[] = [];
    for await (const part of withIdleTimeout(slowFirstToken(), 30, 500, isContentStreamPart)) {
      seen.push(part.type);
    }
    expect(seen).toEqual(["start", "text-delta", "finish"]);
  });

  it("holds the between-parts budget once content is flowing", async () => {
    async function* stallAfterContent(): AsyncGenerator<{ type: string }> {
      yield { type: "text-delta" };
      await new Promise(() => {});
    }
    const drain = async (): Promise<void> => {
      for await (const _part of withIdleTimeout(
        stallAfterContent(),
        30,
        5_000,
        isContentStreamPart,
      )) {
        // drain
      }
    };
    await expect(drain()).rejects.toThrow(/no additional part/);
  });

  it("abandons a stream that stalls without closing", async () => {
    const seen: number[] = [];
    const drain = async (): Promise<void> => {
      for await (const value of withIdleTimeout(never(), 60)) {
        seen.push(value);
      }
    };
    await expect(drain()).rejects.toThrow(StreamIdleTimeoutError);
    // The part that did arrive was still delivered.
    expect(seen).toEqual([1]);
  });

  it("identifies a stall between stream parts", async () => {
    const drain = async (): Promise<void> => {
      for await (const _value of withIdleTimeout(never(), 60)) {
        // drain
      }
    };
    await expect(drain()).rejects.toThrow(/produced no additional part for/);
  });

  it("identifies a stream that never produces its first part", async () => {
    const drain = async (): Promise<void> => {
      for await (const _value of withIdleTimeout(neverStarts(), 60)) {
        // drain
      }
    };
    await expect(drain()).rejects.toThrow(/produced no first part for/);
  });

  it("closes the underlying iterator when it gives up", async () => {
    let returned = false;
    const source: AsyncIterable<number> = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<number>>(() => {}),
        return: async () => {
          returned = true;
          return { done: true as const, value: undefined };
        },
      }),
    };
    const drain = async (): Promise<void> => {
      for await (const _value of withIdleTimeout(source, 40)) {
        // drain
      }
    };
    await expect(drain()).rejects.toThrow(StreamIdleTimeoutError);
    expect(returned).toBe(true);
  });
});

describe("resolveStreamIdleTimeoutMs", () => {
  it("defaults to two minutes when neither config nor env is set", () => {
    expect(resolveStreamIdleTimeoutMs(undefined, {})).toBe(120_000);
    expect(resolveStreamIdleTimeoutMs(undefined, { JAZZ_STREAM_IDLE_TIMEOUT_MS: "" })).toBe(
      120_000,
    );
  });

  it("honors JAZZ_STREAM_IDLE_TIMEOUT_MS for local cold starts", () => {
    expect(resolveStreamIdleTimeoutMs(undefined, { JAZZ_STREAM_IDLE_TIMEOUT_MS: "300000" })).toBe(
      300_000,
    );
  });

  it("prefers llm.streamIdleTimeoutMs from config.json over the env var", () => {
    expect(resolveStreamIdleTimeoutMs(600_000, { JAZZ_STREAM_IDLE_TIMEOUT_MS: "300000" })).toBe(
      600_000,
    );
  });

  it("falls back to the env var when the configured value is not a usable budget", () => {
    for (const value of [undefined, null, "300000", 0, -1, 1.5, Number.NaN]) {
      expect(resolveStreamIdleTimeoutMs(value, { JAZZ_STREAM_IDLE_TIMEOUT_MS: "300000" })).toBe(
        300_000,
      );
    }
  });

  it("falls back to the default on garbage rather than disabling the watchdog", () => {
    for (const value of ["zero", "-1", "0", "1.5", "Infinity", "NaN"]) {
      expect(resolveStreamIdleTimeoutMs(undefined, { JAZZ_STREAM_IDLE_TIMEOUT_MS: value })).toBe(
        120_000,
      );
    }
  });
});

describe("StreamProcessor tool call identity", () => {
  const silentLogger = partialFake<LoggerService>({
    debug: () => Effect.void,
    info: () => Effect.void,
    warn: () => Effect.void,
  });

  async function run(
    parts: readonly Record<string, unknown>[],
    emit: (effect: Effect.Effect<Chunk.Chunk<any>, any>) => void = () => undefined,
  ) {
    const processor = new StreamProcessor(
      { providerName: "p1", modelName: "m1", hasReasoningEnabled: false, startTime: Date.now() },
      emit,
      silentLogger,
    );
    return processor.process({
      fullStream: (async function* () {
        yield* parts;
      })(),
      usage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
    } as any);
  }

  const finish = { type: "finish", finishReason: "tool-calls" };

  it("keeps a call whose id and name are intact", async () => {
    const response = await run([
      { type: "tool-input-start", id: "call_1", toolName: "read_file" },
      { type: "tool-input-delta", id: "", delta: "{}" },
      { type: "tool-call", toolCallId: "call_1", toolName: "read_file", input: {} },
      finish,
    ]);
    expect(response.toolCalls?.map((call) => call.id)).toEqual(["call_1"]);
  });

  it("restores the established identity when the completed part blanks it", async () => {
    for (const blank of ["", null, undefined, "   "]) {
      const response = await run([
        { type: "tool-input-start", id: "call_1", toolName: "read_file" },
        { type: "tool-call", toolCallId: blank, toolName: blank, input: {} },
        finish,
      ]);
      expect(response.toolCalls?.map((call) => [call.id, call.function.name])).toEqual([
        ["call_1", "read_file"],
      ]);
    }
  });

  it("does not reuse a stale start after an unmatched fully identified completion", async () => {
    const result = await run([
      { type: "tool-input-start", id: "a", toolName: "read_file" },
      { type: "tool-call", toolCallId: "b", toolName: "execute_command", input: {} },
      { type: "tool-call", toolCallId: "", toolName: "", input: {} },
      finish,
    ]).catch((error: unknown) => error);
    expect(result).toBeInstanceOf(LLMRequestError);
  });

  it("restores each call from its own input start, in order", async () => {
    const response = await run([
      { type: "tool-input-start", id: "call_1", toolName: "read_file" },
      { type: "tool-input-start", id: "call_2", toolName: "grep" },
      { type: "tool-call", toolCallId: "", toolName: "read_file", input: {} },
      { type: "tool-call", toolCallId: "call_2", toolName: "", input: {} },
      finish,
    ]);
    expect(response.toolCalls?.map((call) => [call.id, call.function.name])).toEqual([
      ["call_1", "read_file"],
      ["call_2", "grep"],
    ]);
  });

  it("matches out-of-order completions by their surviving id", async () => {
    const response = await run([
      { type: "tool-input-start", id: "a", toolName: "rm" },
      { type: "tool-input-start", id: "b", toolName: "read_file" },
      { type: "tool-call", toolCallId: "b", toolName: "", input: {} },
      { type: "tool-call", toolCallId: "a", toolName: "", input: {} },
      finish,
    ]);
    expect(response.toolCalls?.map((call) => [call.id, call.function.name])).toEqual([
      ["b", "read_file"],
      ["a", "rm"],
    ]);
  });

  it("rejects an ambiguous completion instead of guessing the tool to execute", async () => {
    for (const toolName of ["", "read_file"]) {
      const error = await run([
        { type: "tool-input-start", id: "a", toolName: "read_file" },
        { type: "tool-input-start", id: "b", toolName: "read_file" },
        { type: "tool-call", toolCallId: "", toolName, input: {} },
        finish,
      ]).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(LLMRequestError);
    }
  });

  it("fails the step with a retryable error when no identity was ever established", async () => {
    for (const blank of ["", null, undefined]) {
      for (const field of ["toolCallId", "toolName"]) {
        const part = { type: "tool-call", toolCallId: "call_1", toolName: "grep", input: {} };
        const error = await run([{ ...part, [field]: blank }, finish]).catch(
          (thrown: unknown) => thrown,
        );
        expect(error).toBeInstanceOf(LLMRequestError);
        expect((error as LLMRequestError).malformedToolCall).toBe(true);
        expect(isRetryableLLMError(error)).toBe(true);
      }
    }
  });

  it("emits no tool_call event for a malformed call", async () => {
    const events: any[] = [];
    await run([{ type: "tool-call", toolCallId: "", toolName: "", input: {} }, finish], (effect) =>
      events.push(...Chunk.toArray(Effect.runSync(effect))),
    ).catch(() => undefined);
    expect(events.some((event) => event.type === "tool_call")).toBe(false);
  });
});

describe("stream outcome logs", () => {
  it("names the timer that fired and its budget, never the provider's message", () => {
    expect(classifyStreamFailure(new StreamIdleTimeoutError(300_000, "first-part"), false)).toEqual(
      { reason: "idle_timeout", timer: "first_content", budgetMs: 300_000 },
    );
    expect(
      classifyStreamFailure(new StreamIdleTimeoutError(120_000, "between-parts"), false),
    ).toEqual({ reason: "idle_timeout", timer: "between_parts", budgetMs: 120_000 });
    expect(
      classifyStreamFailure(Object.assign(new Error("prompt echo"), { statusCode: 502 }), false),
    ).toEqual({ reason: "provider_error", errorName: "Error", statusCode: 502 });
    expect(classifyStreamFailure(new Error("prompt echo"), true)).toEqual({
      reason: "aborted",
      errorName: "Error",
    });
  });

  it("logs how far a stalled stream got when the idle timer fires", async () => {
    const lines: { level: string; message: string; meta: Record<string, unknown> }[] = [];
    const record =
      (level: string) =>
      (message: string, meta?: Record<string, unknown>): Effect.Effect<void> =>
        Effect.sync(() => {
          lines.push({ level, message, meta: meta ?? {} });
        });
    const logger = partialFake<LoggerService>({
      debug: record("debug"),
      info: record("info"),
      warn: record("warn"),
    });
    const processor = new StreamProcessor(
      {
        providerName: "nvidia",
        modelName: "slow-model",
        hasReasoningEnabled: false,
        startTime: Date.now(),
        streamIdleTimeoutMs: 30,
      },
      () => undefined,
      logger,
    );

    await expect(
      processor.process({
        fullStream: (async function* () {
          yield { type: "start" };
          yield { type: "text-delta", text: "secret answer text" };
          await new Promise(() => undefined);
        })(),
      } as any),
    ).rejects.toThrow(StreamIdleTimeoutError);

    const failure = lines.find((line) => line.message === "LLM stream failed");
    expect(failure?.level).toBe("warn");
    expect(failure?.meta).toMatchObject({
      provider: "nvidia",
      model: "slow-model",
      reason: "idle_timeout",
      timer: "between_parts",
      budgetMs: 30,
      partsReceived: 2,
      textChars: "secret answer text".length,
    });
    expect(typeof failure?.meta["firstPartMs"]).toBe("number");
    expect(typeof failure?.meta["firstContentMs"]).toBe("number");
    expect(JSON.stringify(lines)).not.toContain("secret answer text");
  });
});
