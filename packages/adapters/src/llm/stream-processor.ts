/**
 * Stream Processing Utilities
 *
 * Clean separation of concerns for AI SDK streaming:
 * - Handles AI SDK StreamText responses
 * - Emits Effect Stream events
 * - Manages completion signals
 * - Tracks reasoning and text streams
 */

import type { Context } from "@ai-sdk/provider-utils";
import { isUsableToolCallField } from "@jazz/core/agent/context/tool-call-identity";
import type { LoggerService } from "@jazz/core/interfaces/logger";
import type { ChatCompletionResponse, StreamEvent } from "@jazz/core/types";
import { toFinishReason, type FinishReason } from "@jazz/core/types/chat";
import { type LLMError } from "@jazz/core/types/errors";
import type { ToolCall } from "@jazz/core/types/tools";
import type {
  LanguageModelUsage,
  OutputInterface,
  StreamTextResult as AiStreamTextResult,
  ToolSet,
} from "ai";
import { Chunk, Effect, Option } from "effect";
import { isBridgedToolName } from "./claude-code/tool-bridge";
import type { ParseChunk, ReasoningParser } from "./reasoning";
import { extractReasoningParts } from "./reasoning-parts";
import { routerBilledCostUSD } from "./router-cost";
import { hasToolCallIdentity, malformedToolCallError, toJazzToolCall } from "./tool-call-parts";

/** The full `streamText` result; Jazz never passes `experimental_lowMemory`, which returns a narrower one. */
export type StreamTextResult = AiStreamTextResult<ToolSet, Context, OutputInterface>;

/**
 * Default for how long the stream may go without producing anything before it
 * is treated as dead.
 *
 * A provider that stops sending without closing the connection would otherwise
 * block `for await` indefinitely, which no layer below the caller's wall-clock
 * timeout can detect. Two minutes exceeds any legitimate gap between parts on
 * hosted providers — generation emits tens of tokens a second, and first-part
 * latency stays under twenty seconds — so exceeding it means the connection is
 * dead, not slow.
 *
 * Local providers are different: before the first part arrives, the server may
 * still be loading model weights from disk and prefilling a long prompt, which
 * on a cold start can legitimately run past two minutes. That is what
 * `llm.streamIdleTimeoutMs` in config.json and JAZZ_STREAM_IDLE_TIMEOUT_MS
 * raise; they do not change what the timeout is for. Tool execution happens
 * between streams, not inside one, so a slow tool cannot trip this either way.
 */
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;

/**
 * Resolve the stream idle budget: an explicit `llm.streamIdleTimeoutMs` from
 * config.json wins, then `JAZZ_STREAM_IDLE_TIMEOUT_MS`, then the default.
 *
 * Both override paths set the whole budget in milliseconds (not a delta), and
 * must be a positive integer — anything else falls back to the next source
 * rather than silently disabling the watchdog or zeroing it.
 */
export function resolveStreamIdleTimeoutMs(
  configured: unknown,
  env: Record<string, string | undefined> = process.env,
): number {
  if (typeof configured === "number" && Number.isInteger(configured) && configured > 0) {
    return configured;
  }
  const raw = env["JAZZ_STREAM_IDLE_TIMEOUT_MS"];
  if (raw === undefined || raw === "") {
    return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_STREAM_IDLE_TIMEOUT_MS;
}

/**
 * Floor for how long a stream may take to produce its first content part (text, reasoning, a
 * tool call, or the finish). Some hosted models (NVIDIA NIM, large reasoning models) take
 * minutes to prefill before the first token, well past the gap allowed between parts once
 * output is flowing. Keeping the two budgets apart lets those finish instead of failing every
 * attempt at the first-token wait. A configured idle budget above this wins.
 */
export const FIRST_CONTENT_TIMEOUT_MS = 300_000;

/** Stream part types that carry model output, as opposed to bookkeeping (`start`, `start-step`). */
const CONTENT_PART_TYPES: ReadonlySet<string> = new Set([
  "text-delta",
  "reasoning-delta",
  "tool-input-start",
  "tool-input-delta",
  "tool-call",
  "tool-result",
  "file",
  "source",
  "finish-step",
  "finish",
  "error",
]);

/** Whether a stream part is model output, which ends the first-content wait. */
export function isContentStreamPart(part: unknown): boolean {
  const type = (part as { type?: unknown } | null)?.type;
  return typeof type === "string" && CONTENT_PART_TYPES.has(type);
}

/** Raised when a provider stream stops producing without closing. */
export class StreamIdleTimeoutError extends Error {
  constructor(
    readonly idleMs: number,
    readonly phase: "first-part" | "between-parts",
  ) {
    const missing = phase === "first-part" ? "no first part" : "no additional part";
    super(
      `Provider stream produced ${missing} for ${Math.round(idleMs / 1000)}s and was abandoned. ` +
        `The connection stalled without closing.`,
    );
    this.name = "StreamIdleTimeoutError";
  }
}

/**
 * Re-yield `source`, failing if any single step takes longer than `idleMs`.
 *
 * The timer is per part rather than for the whole stream: a long answer is
 * healthy, a long *silence* is not. Until `isContent` accepts a part, the wait
 * is `firstContentMs` instead, which covers a model's prefill before its first
 * token; bookkeeping parts that arrive during it do not end it.
 */
export async function* withIdleTimeout<T>(
  source: AsyncIterable<T>,
  idleMs: number,
  firstContentMs: number = idleMs,
  isContent: (part: T) => boolean = () => true,
): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  let receivedContent = false;
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waitMs = receivedContent ? idleMs : firstContentMs;
      const idle = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new StreamIdleTimeoutError(waitMs, receivedContent ? "between-parts" : "first-part"),
            ),
          waitMs,
        );
      });
      let step: IteratorResult<T>;
      try {
        step = await Promise.race([iterator.next(), idle]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
      if (step.done === true) {
        return;
      }
      if (!receivedContent && isContent(step.value)) {
        receivedContent = true;
      }
      yield step.value;
    }
  } finally {
    // Signal the provider we are done so a stalled connection is torn down, but
    // never wait for it: `return()` on an iterator suspended mid-await resolves
    // only when that await does, so awaiting here would hang on exactly the
    // stream this function exists to escape.
    void iterator.return?.()?.catch(() => undefined);
  }
}

/**
 * Emit function type for Effect streams
 */
type EmitFunction = (
  effect: Effect.Effect<Chunk.Chunk<StreamEvent>, Option.Option<LLMError>>,
) => void;

/** Indexed pending identities; an unmatched completion invalidates older unattached starts. */
class ToolInputIdentities {
  private readonly all = new Set<{ id: string; toolName: string }>();
  private readonly byId = new Map<string, Set<{ id: string; toolName: string }>>();
  private readonly byName = new Map<string, Set<{ id: string; toolName: string }>>();
  add(start: { id: string; toolName: string }): void {
    this.all.add(start);
    for (const [index, key] of [
      [this.byId, start.id],
      [this.byName, start.toolName],
    ] as const) {
      let matches = index.get(key);
      if (matches === undefined) {
        matches = new Set();
        index.set(key, matches);
      }
      matches.add(start);
    }
  }
  take(
    id: string | undefined,
    name: string | undefined,
  ): { id: string; toolName: string } | undefined {
    const matches =
      id !== undefined ? this.byId.get(id) : name !== undefined ? this.byName.get(name) : this.all;
    const match = matches?.size === 1 ? matches.values().next().value : undefined;
    if (match === undefined || (name !== undefined && match.toolName !== name)) {
      this.all.clear();
      this.byId.clear();
      this.byName.clear();
      return undefined;
    }
    this.all.delete(match);
    for (const [index, key] of [
      [this.byId, match.id],
      [this.byName, match.toolName],
    ] as const) {
      const entries = index.get(key);
      entries?.delete(match);
      if (entries?.size === 0) {
        index.delete(key);
      }
    }
    return match;
  }
}

/**
 * Configuration for stream processor
 */
interface StreamProcessorConfig {
  readonly providerName: string;
  readonly modelName: string;
  /** `llm.streamIdleTimeoutMs` from config.json, when set — wins over the env var. */
  readonly streamIdleTimeoutMs?: unknown;
  readonly hasReasoningEnabled: boolean;
  readonly startTime: number;
  readonly toolsDisabled?: boolean;
  readonly providerNativeToolNames?: Set<string>;
  /** Estimated character count of tool definitions for telemetry. */
  readonly toolDefinitionChars?: number;
  /** Number of tool definitions sent to the LLM. */
  readonly toolDefinitionCount?: number;
  /**
   * Optional client-side parser for reasoning tags in text-delta content.
   * When set, text-delta chunks flow through parser.feed() instead of being
   * emitted directly. Used for local providers (llamacpp, sometimes ollama)
   * where reasoning arrives inline rather than as structured events.
   */
  readonly reasoningParser?: ReasoningParser;
  /** Called with every `fullStream` part before it is handled; used to record golden fixtures. */
  readonly observePart?: (part: unknown) => void;
}

/**
 * How long to wait for `result.usage` when the stream's `finish` part carried none. Usage
 * normally settles with the stream; a provider that never reports it would otherwise hold the
 * completion open, so past this the response goes out marked as missing usage.
 */
const USAGE_SETTLE_TIMEOUT_MS = 2_000;

/** Models already warned about a stray `</think>`; the fix is a server setting, so once is enough. */
const STRAY_CLOSE_WARNED_FOR = new Set<string>();

/**
 * Stream processor state
 */
interface StreamProcessorState {
  // Text accumulation
  accumulatedText: string;
  textSequence: number;
  hasStartedText: boolean;
  /** The parser has seen this response's text, so it keeps parsing to the end. */
  inlineTextParsed: boolean;
  /**
   * Reasoning arrived on its own channel before any text: the server split it, so the text is
   * all answer and tags in it are quoted, not parsed.
   */
  reasoningArrivedSeparately: boolean;

  // Reasoning tracking
  reasoningSequence: number;
  reasoningTokens: number | undefined;
  reasoningStreamActive: boolean;
  /**
   * Reasoning text accumulated across reasoning-delta events. Always captured
   * (regardless of whether the user enabled reasoning) so a response that
   * emits only reasoning — e.g. llama.cpp models with `--jinja` routing
   * everything into `reasoning_content` — can still be surfaced to the user
   * instead of looking empty.
   */
  accumulatedReasoning: string;

  // Tool calls
  collectedToolCalls: ToolCall[];
  /** Identity each `tool-input-start` established, in stream order, for blanked completions. */
  startedToolInputs: ToolInputIdentities;
  /** Provider-native tool calls waiting for tool-result to arrive with enriched data (e.g. query) */
  pendingNativeToolCalls: Map<string, { toolCall: ToolCall; sequence: number }>;

  // Timing
  firstTokenTime: number | null;
  firstTextTime: number | null;
  firstReasoningTime: number | null;
  /** Any `fullStream` part, bookkeeping included: proof the provider answered at all. */
  firstPartTime: number | null;
  /** The first part {@link isContentStreamPart} accepts: the end of the model's prefill. */
  firstContentTime: number | null;
  partsReceived: number;

  // Completion tracking
  finishEventReceived: boolean;
  finishReason: FinishReason | undefined;
  /** Usage the `finish` part carried, which arrives in-stream before `result.usage` settles. */
  finishUsage: LanguageModelUsage | undefined;

  // Interruption
  cancelled: boolean;
}

/**
 * Create initial processor state
 */
function createInitialState(): StreamProcessorState {
  return {
    accumulatedText: "",
    textSequence: 0,
    hasStartedText: false,
    inlineTextParsed: false,
    reasoningArrivedSeparately: false,
    reasoningSequence: 0,
    reasoningTokens: undefined,
    reasoningStreamActive: false,
    accumulatedReasoning: "",
    collectedToolCalls: [],
    startedToolInputs: new ToolInputIdentities(),
    pendingNativeToolCalls: new Map(),
    firstTokenTime: null,
    firstTextTime: null,
    firstReasoningTime: null,
    firstPartTime: null,
    firstContentTime: null,
    partsReceived: 0,
    finishEventReceived: false,
    finishReason: undefined,
    finishUsage: undefined,
    cancelled: false,
  };
}

/** Why a provider stream ended early, as log fields that carry no provider text. */
type StreamFailure =
  | {
      readonly reason: "idle_timeout";
      readonly timer: "first_content" | "between_parts";
      readonly budgetMs: number;
    }
  | { readonly reason: "aborted"; readonly errorName: string }
  | {
      readonly reason: "validation_error" | "provider_error";
      readonly errorName: string;
      readonly statusCode?: number;
    };

/** Lowest and highest valid HTTP status codes, to keep a stray numeric field out of the log. */
const HTTP_STATUS_MIN = 100;
const HTTP_STATUS_MAX = 599;

export function classifyStreamFailure(error: unknown, cancelled: boolean): StreamFailure {
  if (error instanceof StreamIdleTimeoutError) {
    return {
      reason: "idle_timeout",
      timer: error.phase === "first-part" ? "first_content" : "between_parts",
      budgetMs: error.idleMs,
    };
  }
  const errorName = error instanceof Error ? error.name : typeof error;
  if (cancelled || errorName === "AbortError") {
    return { reason: "aborted", errorName };
  }
  if (errorName === "AI_TypeValidationError") {
    return { reason: "validation_error", errorName };
  }
  const record = (error ?? {}) as { status?: unknown; statusCode?: unknown };
  const status = record.statusCode ?? record.status;
  return typeof status === "number" &&
    Number.isInteger(status) &&
    status >= HTTP_STATUS_MIN &&
    status <= HTTP_STATUS_MAX
    ? { reason: "provider_error", errorName, statusCode: status }
    : { reason: "provider_error", errorName };
}

/**
 * Stream Processor
 * Handles AI SDK streaming responses and emits Effect stream events
 */
export class StreamProcessor {
  private state: StreamProcessorState;
  private completionResolver: (() => void) | null = null;
  private completionPromise: Promise<void>;

  constructor(
    private readonly config: StreamProcessorConfig,
    private readonly emit: EmitFunction,
    private readonly logger: LoggerService,
  ) {
    this.state = createInitialState();

    // Create completion promise
    this.completionPromise = new Promise<void>((resolve) => {
      this.completionResolver = resolve;
    });
  }

  /**
   * Signal that the stream has been cancelled externally
   */
  cancel(): void {
    this.state.cancelled = true;
  }

  /**
   * Get the completion promise
   */
  get completion(): Promise<void> {
    return this.completionPromise;
  }

  /**
   * How far the stream got, as counts and latencies only, never text. Every stream outcome log
   * carries it, so a stalled, failed or abandoned request shows whether the provider answered
   * at all, whether the model started producing, and how much it produced.
   */
  progress(): Record<string, unknown> {
    const { startTime } = this.config;
    return {
      provider: this.config.providerName,
      model: this.config.modelName,
      elapsedMs: Date.now() - startTime,
      partsReceived: this.state.partsReceived,
      ...(this.state.firstPartTime === null
        ? {}
        : { firstPartMs: this.state.firstPartTime - startTime }),
      ...(this.state.firstContentTime === null
        ? {}
        : { firstContentMs: this.state.firstContentTime - startTime }),
      textChars: this.state.accumulatedText.length,
      reasoningChars: this.state.accumulatedReasoning.length,
      toolCallCount: this.state.collectedToolCalls.length,
    };
  }

  private recordPartArrival(part: unknown): void {
    const now = Date.now();
    this.state.partsReceived += 1;
    if (this.state.firstPartTime === null) {
      this.state.firstPartTime = now;
    }
    if (this.state.firstContentTime === null && isContentStreamPart(part)) {
      this.state.firstContentTime = now;
      Effect.runFork(this.logger.debug("LLM stream first content part", this.progress()));
    }
  }

  /**
   * Process AI SDK StreamText result
   * Returns the final ChatCompletionResponse
   */
  async process(result: StreamTextResult): Promise<ChatCompletionResponse> {
    // Emit stream start
    void this.emitEvent({
      type: "stream_start",
      provider: this.config.providerName,
      model: this.config.modelName,
      timestamp: this.config.startTime,
    });

    // Start processing stream
    Effect.runFork(this.logger.debug(`[LLM Timing] 🔄 Starting to process fullStream...`));
    const streamProcessStart = Date.now();
    await this.processFullStream(result);

    if (this.config.reasoningParser && this.state.inlineTextParsed) {
      this.routeParsedChunk(this.config.reasoningParser.flush());
    }
    this.closeReasoningStream();

    Effect.runFork(
      this.logger.debug(
        `[LLM Timing] ✓ Stream processing completed in ${Date.now() - streamProcessStart}ms`,
      ),
    );

    // Wait for completion
    await this.completionPromise;

    // Validate that we received finish event
    if (!this.state.finishEventReceived && !this.state.cancelled) {
      Effect.runFork(
        this.logger.warn("LLM stream ended without a finish part", {
          ...this.progress(),
          reason: "no_finish_part",
        }),
      );
      const error = new Error("Stream completed without finish event");
      throw error;
    }

    // Build final response
    const finalResponse = await this.buildFinalResponse(result);
    const usage = finalResponse.usage;
    Effect.runFork(
      this.logger.info("LLM stream finished", {
        ...this.progress(),
        finishReason: finalResponse.finishReason,
        ...(this.state.cancelled ? { cancelled: true } : {}),
        ...(usage === undefined
          ? { usageMissing: true }
          : {
              inputTokens: usage.promptTokens,
              outputTokens: usage.completionTokens,
              ...(usage.cacheReadTokens === undefined
                ? {}
                : { cacheReadTokens: usage.cacheReadTokens }),
              ...(usage.reasoningTokens === undefined
                ? {}
                : { reasoningTokens: usage.reasoningTokens }),
            }),
      }),
    );

    // Emit complete event
    this.emitCompleteEvent(finalResponse);

    return finalResponse;
  }

  /**
   * Process full stream for all events (text, reasoning, tools)
   */
  private async processFullStream(result: StreamTextResult): Promise<void> {
    const idleMs = resolveStreamIdleTimeoutMs(this.config.streamIdleTimeoutMs);
    try {
      for await (const part of withIdleTimeout(
        result.fullStream,
        idleMs,
        Math.max(idleMs, FIRST_CONTENT_TIMEOUT_MS),
        isContentStreamPart,
      )) {
        // Stop if we've finished
        if (this.state.finishEventReceived) {
          break;
        }
        this.recordPartArrival(part);
        this.config.observePart?.(part);

        switch (part.type) {
          case "text-delta": {
            this.closeReasoningStream();
            let textChunk: string;
            if (typeof part.text === "string") {
              textChunk = part.text;
            } else if (Array.isArray(part.text)) {
              const textArray = part.text as Array<unknown>;
              textChunk = textArray
                .map((item: unknown) => {
                  if (typeof item === "object" && item !== null) {
                    const itemData = item as Record<string, unknown>;
                    if (itemData["type"] === "text" && "text" in itemData) {
                      return String(itemData["text"]);
                    }
                    if (itemData["type"] === "reference") {
                      return "";
                    }
                  }
                  return typeof item === "string" ? item : "";
                })
                .join("");
            } else {
              textChunk = String(part.text ?? "");
            }

            if (textChunk.length === 0) {
              break;
            }

            if (this.config.reasoningParser && !this.state.reasoningArrivedSeparately) {
              this.state.inlineTextParsed = true;
              this.routeParsedChunk(this.config.reasoningParser.feed(textChunk));
            } else {
              this.emitVisibleText(textChunk);
            }
            break;
          }

          case "reasoning-start": {
            if (!this.state.inlineTextParsed) {
              this.state.reasoningArrivedSeparately = true;
            }
            // Emit thinking start on reasoning-start event. Reasoning is always
            // surfaced when the provider sends it: providers that respect
            // disabled reasoning won't emit these parts, and providers that
            // emit reasoning anyway (e.g. llama-server with --jinja) should
            // remain visible to the user rather than be silently dropped.
            if (!this.state.reasoningStreamActive) {
              const firstReasoningLatency = Date.now() - this.config.startTime;
              Effect.runFork(
                this.logger.debug(
                  `[LLM Timing] 🧠 REASONING START arrived after ${firstReasoningLatency}ms`,
                ),
              );
              void this.emitEvent({ type: "thinking_start", provider: this.config.providerName });
              this.state.reasoningStreamActive = true;
              this.recordFirstToken("reasoning");
            }
            break;
          }

          case "reasoning-delta": {
            if (!this.state.inlineTextParsed) {
              this.state.reasoningArrivedSeparately = true;
            }
            const textDelta = part.text;

            if (textDelta && textDelta.length > 0) {
              this.state.accumulatedReasoning += textDelta;

              // Emit thinking start if we haven't received reasoning-start event
              if (!this.state.reasoningStreamActive) {
                const firstReasoningLatency = Date.now() - this.config.startTime;
                Effect.runFork(
                  this.logger.debug(
                    `[LLM Timing] 🧠 FIRST REASONING TOKEN arrived after ${firstReasoningLatency}ms`,
                  ),
                );
                void this.emitEvent({ type: "thinking_start", provider: this.config.providerName });
                this.state.reasoningStreamActive = true;
                this.recordFirstToken("reasoning");
              }

              void this.emitEvent({
                type: "thinking_chunk",
                content: textDelta,
                sequence: this.state.reasoningSequence++,
              });
            }
            break;
          }

          case "reasoning-end": {
            // Extract reasoning tokens from metadata
            const totalUsage = "totalUsage" in part ? part.totalUsage : undefined;
            const usage = "usage" in part ? part.usage : undefined;

            const reasoningTokens =
              totalUsage && typeof totalUsage === "object" && "reasoningTokens" in totalUsage
                ? (totalUsage as { reasoningTokens?: number }).reasoningTokens
                : usage && typeof usage === "object" && "reasoningTokens" in usage
                  ? (usage as { reasoningTokens?: number }).reasoningTokens
                  : undefined;

            if (reasoningTokens !== undefined) {
              this.state.reasoningTokens = reasoningTokens;
            }

            // Emit thinking complete whenever a reasoning stream was opened
            // (matches reasoning-start / reasoning-delta: not gated on
            // hasReasoningEnabled so provider-emitted reasoning always closes).
            this.closeReasoningStream();
            break;
          }

          case "tool-input-start": {
            this.state.startedToolInputs.add({ id: part.id, toolName: part.toolName });
            break;
          }

          case "tool-call": {
            const hasId = isUsableToolCallField(part.toolCallId);
            const hasName = isUsableToolCallField(part.toolName);
            const established = this.state.startedToolInputs.take(
              hasId ? part.toolCallId : undefined,
              hasName ? part.toolName : undefined,
            );
            const completed = {
              ...part,
              toolCallId: isUsableToolCallField(part.toolCallId)
                ? part.toolCallId
                : (established?.id ?? ""),
              toolName: isUsableToolCallField(part.toolName)
                ? part.toolName
                : (established?.toolName ?? ""),
            };
            if (!hasToolCallIdentity(completed)) {
              Effect.runFork(
                this.logger.warn("Tool call completed without an id or name, failing the step", {
                  provider: this.config.providerName,
                  model: this.config.modelName,
                  hasId: isUsableToolCallField(completed.toolCallId),
                  hasName: isUsableToolCallField(completed.toolName),
                  establishedIdentity: established !== undefined,
                }),
              );
              throw malformedToolCallError(this.config.providerName);
            }
            if (completed.toolCallId !== part.toolCallId || completed.toolName !== part.toolName) {
              Effect.runFork(
                this.logger.debug("Restored a blanked tool call identity from its input start", {
                  provider: this.config.providerName,
                  toolName: completed.toolName,
                }),
              );
            }
            if (isBridgedToolName(completed.toolName)) {
              break;
            }
            const isProviderNative =
              this.config.providerNativeToolNames?.has(completed.toolName) ?? false;

            const toolCall = toJazzToolCall(completed);

            if (isProviderNative) {
              // Buffer provider-native tool calls (e.g. OpenAI web_search).
              // The AI SDK hardcodes empty input for these; the real data (e.g.
              // search query) arrives in the subsequent tool-result event.
              // We wait for tool-result to emit a single, complete tool_call.
              this.state.pendingNativeToolCalls.set(toolCall.id, {
                toolCall,
                sequence: this.state.textSequence++,
              });
            } else {
              void this.emitEvent({
                type: "tool_call",
                toolCall,
                sequence: this.state.textSequence++,
              });
              this.state.collectedToolCalls.push(toolCall);
            }
            break;
          }

          // Provider-native tool results (e.g. OpenAI web_search).
          // The AI SDK emits tool-result after tool-call for provider-executed tools.
          // For web_search the query is NOT in tool-call input (hardcoded {})
          // but IS in tool-result output as action.query.
          case "tool-result": {
            const pending = this.state.pendingNativeToolCalls.get(part.toolCallId);
            if (!pending) {
              break;
            }
            this.state.pendingNativeToolCalls.delete(part.toolCallId);

            // Enrich the buffered tool call with data from the result
            const output = part.output as Record<string, unknown> | undefined;
            const action = output?.["action"] as Record<string, unknown> | undefined;
            if (action?.["type"] === "search" && typeof action["query"] === "string") {
              pending.toolCall.function.arguments = JSON.stringify({ query: action["query"] });
            }

            void this.emitEvent({
              type: "tool_call",
              toolCall: pending.toolCall,
              sequence: pending.sequence,
              providerNative: true,
            });
            break;
          }

          case "finish": {
            // Flush any buffered provider-native tool calls that never got a tool-result
            for (const [id, pending] of this.state.pendingNativeToolCalls) {
              void this.emitEvent({
                type: "tool_call",
                toolCall: pending.toolCall,
                sequence: pending.sequence,
                providerNative: true,
              });
              this.state.pendingNativeToolCalls.delete(id);
            }

            const finishReason = toFinishReason(part.finishReason);
            this.state.finishEventReceived = true;
            this.state.finishReason = finishReason;
            if ("totalUsage" in part && part.totalUsage) {
              this.state.finishUsage = part.totalUsage;
            }

            // Handle error finish reason
            if (finishReason === "error") {
              const error = new Error(
                `Unexpected error during stream processing: ${JSON.stringify(part)}`,
              );
              throw error;
            }

            if (
              finishReason !== "stop" &&
              finishReason !== "length" &&
              finishReason !== "tool-calls"
            ) {
              Effect.runFork(
                this.logger.warn("Unexpected LLM stream finish reason", {
                  provider: this.config.providerName,
                  model: this.config.modelName,
                  finishReason,
                  errorType: "unexpected_finish_reason",
                }),
              );
            }
            break;
          }

          case "error": {
            throw part.error;
          }
        }
      }
    } catch (error) {
      const failure = classifyStreamFailure(error, this.state.cancelled);
      const meta = { ...this.progress(), ...failure };
      Effect.runFork(
        failure.reason === "aborted"
          ? this.logger.info("LLM stream aborted", meta)
          : this.logger.warn("LLM stream failed", meta),
      );
      throw error;
    } finally {
      this.resolveCompletion();
    }
  }

  private emitVisibleText(textChunk: string): void {
    if (!this.state.hasStartedText) {
      const firstTokenLatency = Date.now() - this.config.startTime;
      Effect.runFork(
        this.logger.debug(`[LLM Timing] 🎯 FIRST TOKEN arrived after ${firstTokenLatency}ms`),
      );
      void this.emitEvent({ type: "text_start" });
      this.state.hasStartedText = true;
      this.recordFirstToken("text");
    }
    this.state.accumulatedText += textChunk;
    void this.emitEvent({
      type: "text_chunk",
      delta: textChunk,
      accumulated: this.state.accumulatedText,
      sequence: this.state.textSequence++,
    });
  }

  private routeParsedChunk(chunk: ParseChunk): void {
    if (chunk.thinkingStarted && !this.state.reasoningStreamActive) {
      const firstReasoningLatency = Date.now() - this.config.startTime;
      Effect.runFork(
        this.logger.debug(
          `[LLM Timing] 🧠 PARSER REASONING START after ${firstReasoningLatency}ms`,
        ),
      );
      void this.emitEvent({ type: "thinking_start", provider: this.config.providerName });
      this.state.reasoningStreamActive = true;
      this.recordFirstToken("reasoning");
    }
    if (chunk.thinkingText.length > 0) {
      this.state.accumulatedReasoning += chunk.thinkingText;
      void this.emitEvent({
        type: "thinking_chunk",
        content: chunk.thinkingText,
        sequence: this.state.reasoningSequence++,
      });
    }
    if (chunk.thinkingEnded) {
      this.closeReasoningStream();
    }
    if (chunk.strayCloseTag && !STRAY_CLOSE_WARNED_FOR.has(this.config.modelName)) {
      STRAY_CLOSE_WARNED_FOR.add(this.config.modelName);
      Effect.runFork(
        this.logger.warn(
          "The answer has a </think> with no <think> before it: if it is this model's reasoning, " +
            "start the server with a reasoning parser (vLLM/SGLang --reasoning-parser, " +
            "llama-server --reasoning-format auto) so it arrives separately",
          { provider: this.config.providerName, model: this.config.modelName },
        ),
      );
    }
    if (chunk.visibleText.length > 0) {
      this.emitVisibleText(chunk.visibleText);
    }
  }

  private closeReasoningStream(): void {
    if (!this.state.reasoningStreamActive) {
      return;
    }
    this.state.reasoningStreamActive = false;
    void this.emitEvent({
      type: "thinking_complete",
      ...(this.state.reasoningTokens !== undefined && {
        totalTokens: this.state.reasoningTokens,
      }),
    });
    this.state.reasoningSequence = 0;
  }

  /**
   * Build final response
   */
  private async buildFinalResponse(result: StreamTextResult): Promise<ChatCompletionResponse> {
    const finalText = this.state.accumulatedText;
    const toolCalls =
      this.state.collectedToolCalls.length > 0 ? this.state.collectedToolCalls : undefined;

    let usage: ChatCompletionResponse["usage"];
    try {
      const usageResult =
        this.state.finishUsage ??
        (await Promise.race([
          result.usage,
          new Promise<undefined>((resolve) =>
            setTimeout(() => resolve(undefined), USAGE_SETTLE_TIMEOUT_MS),
          ),
        ]));

      if (usageResult) {
        const providerMetadata = await result.providerMetadata;
        const reportedCost = routerBilledCostUSD(this.config.providerName, providerMetadata);
        usage = {
          promptTokens: usageResult.inputTokens ?? 0,
          completionTokens: usageResult.outputTokens ?? 0,
          totalTokens: usageResult.totalTokens ?? 0,
          ...(this.state.reasoningTokens !== undefined && {
            reasoningTokens: this.state.reasoningTokens,
          }),
          ...(usageResult.outputTokenDetails?.reasoningTokens != null &&
            this.state.reasoningTokens === undefined && {
              reasoningTokens: usageResult.outputTokenDetails.reasoningTokens,
            }),
          ...(usageResult.inputTokenDetails?.cacheReadTokens != null && {
            cacheReadTokens: usageResult.inputTokenDetails.cacheReadTokens,
          }),
          ...(usageResult.inputTokenDetails?.cacheWriteTokens != null && {
            cacheWriteTokens: usageResult.inputTokenDetails.cacheWriteTokens,
          }),
          ...(reportedCost !== undefined ? { billedCostUSD: reportedCost } : {}),
        };

        // Emit usage update
        void this.emitEvent({ type: "usage_update", usage });
      }
    } catch (error) {
      Effect.runFork(
        this.logger.debug("LLM usage unavailable", {
          provider: this.config.providerName,
          model: this.config.modelName,
          reason: "usage_rejected",
          errorName: error instanceof Error ? error.name : typeof error,
        }),
      );
    }

    let reasoningParts: ChatCompletionResponse["reasoningParts"];
    try {
      const responseData = await Promise.race([
        result.response,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 50)),
      ]);
      if (responseData?.messages) {
        reasoningParts = extractReasoningParts(responseData.messages, this.config.providerName);
      }
    } catch (error) {
      // Best-effort: never fail the completion over reasoning capture
      Effect.runFork(
        this.logger.debug("LLM reasoning parts not captured", {
          provider: this.config.providerName,
          model: this.config.modelName,
          reason: "response_rejected",
          errorName: error instanceof Error ? error.name : typeof error,
        }),
      );
    }

    const reasoningText = this.state.accumulatedReasoning;

    return {
      id: "",
      model: this.config.modelName,
      content: finalText,
      ...(reasoningText.length > 0 && { reasoning: reasoningText }),
      ...(reasoningParts ? { reasoningParts } : {}),
      ...(toolCalls && { toolCalls }),
      ...(usage && { usage }),
      ...(this.config.toolsDisabled ? { toolsDisabled: true } : {}),
      finishReason: this.state.finishReason ?? "unknown",
      ...(this.config.toolDefinitionChars != null
        ? { toolDefinitionChars: this.config.toolDefinitionChars }
        : {}),
      ...(this.config.toolDefinitionCount != null
        ? { toolDefinitionCount: this.config.toolDefinitionCount }
        : {}),
    };
  }

  /**
   * Emit complete event with metrics
   */
  private emitCompleteEvent(response: ChatCompletionResponse): void {
    const endTime = Date.now();
    const totalDurationMs = endTime - this.config.startTime;

    let metrics:
      | {
          firstTokenLatencyMs: number;
          firstTextLatencyMs?: number;
          firstReasoningLatencyMs?: number;
          tokensPerSecond?: number;
          totalTokens?: number;
        }
      | undefined;

    if (this.state.firstTokenTime) {
      const firstTokenLatencyMs = this.state.firstTokenTime - this.config.startTime;
      metrics = { firstTokenLatencyMs };

      if (this.state.firstTextTime) {
        metrics.firstTextLatencyMs = this.state.firstTextTime - this.config.startTime;
      }

      if (this.state.firstReasoningTime) {
        metrics.firstReasoningLatencyMs = this.state.firstReasoningTime - this.config.startTime;
      }

      const generationMs = endTime - this.state.firstTokenTime;
      const completionTokens = response.usage?.completionTokens ?? 0;
      if (completionTokens > 0 && generationMs > 0) {
        metrics.tokensPerSecond = (completionTokens / generationMs) * 1000;
      }

      if (response.usage?.totalTokens) {
        metrics.totalTokens = response.usage.totalTokens;
      }
    }

    this.emitEvent({
      type: "complete",
      response,
      totalDurationMs,
      ...(metrics && { metrics }),
    });
  }

  /**
   * Record first token time
   */
  private recordFirstToken(type: "text" | "reasoning"): void {
    const now = Date.now();
    if (!this.state.firstTokenTime) {
      this.state.firstTokenTime = now;
    }

    if (type === "text" && !this.state.firstTextTime) {
      this.state.firstTextTime = now;
    } else if (type === "reasoning" && !this.state.firstReasoningTime) {
      this.state.firstReasoningTime = now;
    }
  }

  /**
   * Resolve completion
   */
  private resolveCompletion(): void {
    if (this.completionResolver) {
      this.completionResolver();
      this.completionResolver = null;
    }
  }

  /**
   * Emit a stream event
   */
  private emitEvent(event: StreamEvent): void {
    this.emit(Effect.succeed(Chunk.of(event)));
  }

  /**
   * Close the stream
   */
  close(): void {
    // Signal end of stream
    this.emit(Effect.fail(Option.none()));
  }
}
