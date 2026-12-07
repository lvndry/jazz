/**
 * Streaming completion strategy for the shared agent loop. Streaming and plain-request fallback
 * share one retry budget; failed attempts retain their usage, and only accepted completions
 * reach the renderer. Cancellation aborts the current provider request and preserves partial work.
 */
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Queue,
  Ref,
  Result,
  Stream,
} from "effect";
import {
  isModelOutputEvent,
  makeUserVisibleLlmRetrySchedule,
  withLongRunningLlmNotice,
} from "@/core/agent/execution/llm-retry-present";
import { isEmptyCompletion, judgeAnswer } from "@/core/agent/run/answer-outcome";
import { DEFAULT_MAX_LLM_RETRIES, LLM_TIMEOUT_SECONDS } from "@/core/constants/agent";
import type { AgentConfigService } from "@/core/interfaces/agent-config";
import { LLMServiceTag, type LLMService } from "@/core/interfaces/llm";
import { LoggerServiceTag, type LoggerService } from "@/core/interfaces/logger";
import { NotificationServiceTag } from "@/core/interfaces/notification";
import type { PresentationService } from "@/core/interfaces/presentation";
import { PresentationServiceTag } from "@/core/interfaces/presentation";
import type { ToolRegistry, ToolRequirements } from "@/core/interfaces/tool-registry";
import type { StreamEvent, StreamingConfig } from "@/core/types";
import { type ChatCompletionResponse } from "@/core/types/chat";
import {
  LLMAuthenticationError,
  LLMRateLimitError,
  LLMRequestError,
  TimeoutError,
} from "@/core/types/errors";
import { describeReasoningSelection, reasoningIsEnabled } from "@/core/types/model-capabilities";
import type { DisplayConfig } from "@/core/types/output";
import { isRetryableLLMError } from "@/core/utils/llm-error";
import type { UsageCostTokens } from "@/core/utils/usage-cost";
import type { RecursiveRunner } from "../context/summarizer";
import {
  emitLLMRetry,
  recordFailedAttempt,
  recordAttemptRetried,
  recordFirstTokenLatency,
  telemetryErrorCategory,
} from "../metrics/agent-run-metrics";
import {
  isSubstantialOutput,
  mayHaveBilledUnreportedOutput,
  type AttemptMode,
} from "../metrics/failed-attempts";
import type { AgentResponse, AgentRunContext, AgentRunnerOptions } from "../types";
import { executeAgentLoop, type CompletionStrategy } from "./agent-loop";
import { makeDefaultObserver } from "./agent-loop-observer";
import { buildCompletionOptions } from "./completion-request";
import { validateCompletion } from "./completion-validation";
import { withNonStreamingAttemptTimeout } from "./model-step-timeout";

/** A finished-run notification closes itself after this long, so unattended runs don't pile them up. */
const RUN_FINISHED_NOTIFICATION_TTL_MS = 5 * 60 * 1_000;

const DEFERRED_RESPONSE_TIMEOUT = Duration.seconds(15);

/** The provider's HTTP status for a log line; the provider's error text stays out of the log. */
function llmErrorStatus(error: unknown): { readonly statusCode?: number } {
  return error instanceof LLMRequestError && error.statusCode !== undefined
    ? { statusCode: error.statusCode }
    : {};
}

/**
 * Transient streaming failures in one step before its remaining attempts switch to a plain
 * request. More than one, because a single dropped stream is usually just a network blip;
 * few enough that a provider whose streaming is broken still gets answered well inside the
 * retry budget.
 */
const STREAMING_FAILURES_BEFORE_FALLBACK = 3;

/**
 * Streaming implementation that processes LLM responses in real-time.
 */
export function executeWithStreaming(
  options: AgentRunnerOptions,
  runContext: AgentRunContext,
  displayConfig: DisplayConfig,
  streamingConfig: StreamingConfig,
  showMetrics: boolean,
  runRecursive: RecursiveRunner,
): Effect.Effect<
  AgentResponse,
  LLMRateLimitError | Error,
  | LLMService
  | ToolRegistry
  | LoggerService
  | AgentConfigService
  | PresentationService
  | ToolRequirements
> {
  return Effect.gen(function* () {
    const llmService = yield* LLMServiceTag;
    const logger = yield* LoggerServiceTag;
    const presentationService = yield* PresentationServiceTag;
    const notificationServiceOption = yield* Effect.serviceOption(NotificationServiceTag);
    const { agent } = options;
    const { runMetrics, provider, model, actualConversationId } = runContext;
    const maxRetries = runContext.maxRetries ?? DEFAULT_MAX_LLM_RETRIES;

    const reasoning = agent.config.llm.reasoning;
    const reasoningLabel = describeReasoningSelection(reasoning);
    const shouldShowReasoning = displayConfig.showReasoning && reasoningIsEnabled(reasoning);

    // Create renderer
    const normalizedStreamingConfig: StreamingConfig = {
      enabled: true,
      ...(streamingConfig.textBufferMs !== undefined && {
        textBufferMs: streamingConfig.textBufferMs,
      }),
    };

    const renderer = yield* presentationService.createStreamingRenderer({
      displayConfig,
      streamingConfig: normalizedStreamingConfig,
      showMetrics,
      agentName: agent.name,
      reasoning: reasoningLabel,
      ...(options.ephemeralRegionId !== undefined && {
        streamTarget: { kind: "ephemeral", regionId: options.ephemeralRegionId },
      }),
    });

    // Create interruption signal
    const interruptDeferred = yield* Deferred.make<void>();
    const onInterrupt = () => {
      Effect.runSync(Deferred.succeed(interruptDeferred, void 0));
    };
    yield* renderer.setInterruptHandler(onInterrupt);

    // Ctrl+B ("background") signal: unlike interruptDeferred, a Deferred can only ever
    // resolve once, but this run may go through many tool batches and each one needs its
    // own chance to be backgrounded — so this is a queue of "detach whatever's running
    // right now" requests, one per keypress, rather than a one-shot signal. Stale entries
    // from a batch that already finished by the time the next one starts are drained away
    // before each race so a leftover press never backgrounds the wrong batch.
    const backgroundQueue = yield* Queue.unbounded<void>();
    const onBackground = () => {
      Effect.runSync(Queue.offer(backgroundQueue, void 0));
    };
    yield* renderer.setBackgroundHandler?.(onBackground) ?? Effect.void;

    // Ref to capture partial completion from stream events — hoisted to avoid per-iteration allocation
    const completionRef = yield* Ref.make<ChatCompletionResponse | undefined>(undefined);
    // Ref to accumulate streamed text so interruption can capture partial output
    const textAccumulatorRef = yield* Ref.make<string>("");

    const strategy: CompletionStrategy = {
      shouldShowReasoning,

      getCompletion(currentMessages, _iteration, toolsAllowed, contextWindow, toolHost) {
        return Effect.gen(function* () {
          // Reset for this iteration
          yield* Ref.set(completionRef, undefined);
          yield* Ref.set(textAccumulatorRef, "");

          const llmOptions = buildCompletionOptions({
            agent,
            model,
            tools: runContext.tools,
            messages: currentMessages,
            toolChoice: toolsAllowed ? "auto" : "none",
            ...(actualConversationId ? { conversationId: actualConversationId } : {}),
            ...(toolHost !== undefined ? { toolHost } : {}),
          });

          const showAgentStatus = (
            message: string,
            level: "info" | "success" | "warning" | "error" | "progress",
          ) => presentationService.presentStatus(message, level, agent.name);
          // A sub-agent's slow step belongs in its own panel; in the main transcript it
          // repeats once per step while the parent is already waiting on it.
          const subagentRegionId = options.ephemeralRegionId;
          const showSlowModelNotice: typeof showAgentStatus =
            subagentRegionId === undefined
              ? showAgentStatus
              : (message) => presentationService.appendEphemeralRegion(subagentRegionId, message);

          const retryAttemptRef = yield* Ref.make(0);
          const streamingFailuresRef = yield* Ref.make(0);
          const retrySchedule = makeUserVisibleLlmRetrySchedule(
            maxRetries,
            agent.name,
            showAgentStatus,
            retryAttemptRef,
            presentationService.presentRetry,
          );

          const outputStartedRef = yield* Ref.make(false);
          const attemptStartedAtRef = yield* Ref.make(Date.now());
          const streamedCharsRef = yield* Ref.make(0);
          const toolCallStartedRef = yield* Ref.make(false);
          const attemptUsageRef = yield* Ref.make<UsageCostTokens | undefined>(undefined);
          const completeEventRef = yield* Ref.make<
            Extract<StreamEvent, { type: "complete" }> | undefined
          >(undefined);

          let onRetry: ((retried: boolean) => Effect.Effect<void>) | undefined;
          const beginAttempt = Effect.gen(function* () {
            if (onRetry !== undefined) {
              const notify = onRetry;
              onRetry = undefined;
              yield* notify(true);
            }
            yield* Ref.set(attemptStartedAtRef, Date.now());
            yield* Ref.set(streamedCharsRef, 0);
            yield* Ref.set(toolCallStartedRef, false);
            yield* Ref.set(attemptUsageRef, undefined);
            yield* Ref.set(completeEventRef, undefined);
          });

          const emptyCompletionContext = {
            provider,
            model: agent.config.llm.model,
            agentId: agent.id,
            conversationId: actualConversationId,
            logger,
            onRejected: (completion: ChatCompletionResponse) =>
              completion.usage ? Ref.set(attemptUsageRef, completion.usage) : Effect.void,
          };

          const streamingAttempt = Effect.gen(function* () {
            yield* beginAttempt;
            yield* Ref.set(outputStartedRef, false);
            yield* Ref.set(completionRef, undefined);
            yield* Ref.set(textAccumulatorRef, "");

            const streamingResult = yield* llmService.createStreamingChatCompletion(
              provider,
              llmOptions,
            );
            const streamFiber = yield* Effect.forkChild(
              Stream.runForEach(streamingResult.stream, (event: StreamEvent) =>
                Effect.gen(function* () {
                  if (isModelOutputEvent(event)) {
                    yield* Ref.set(outputStartedRef, true);
                  }
                  if (event.type !== "complete") {
                    yield* renderer.handleEvent(
                      event.type === "stream_start" ? { ...event, contextWindow } : event,
                    );
                  } else {
                    yield* Ref.set(completeEventRef, event);
                  }
                  if (event.type === "text_chunk") {
                    yield* Ref.set(textAccumulatorRef, event.accumulated);
                    yield* Ref.update(streamedCharsRef, (chars) => chars + event.delta.length);
                  }
                  if (event.type === "thinking_chunk") {
                    yield* Ref.update(streamedCharsRef, (chars) => chars + event.content.length);
                  }
                  if (event.type === "tool_call") {
                    yield* Ref.set(toolCallStartedRef, true);
                  }
                  if (event.type === "usage_update") {
                    yield* Ref.set(attemptUsageRef, event.usage);
                  }
                  if (event.type === "complete") {
                    if (event.response.usage) {
                      yield* Ref.set(attemptUsageRef, event.response.usage);
                    }
                    yield* Ref.set(completionRef, event.response);
                    if (event.metrics?.firstTokenLatencyMs) {
                      recordFirstTokenLatency(runMetrics, event.metrics.firstTokenLatencyMs);
                    }
                  }
                  if (event.type === "error") {
                    const error = event.error as
                      LLMAuthenticationError | LLMRateLimitError | LLMRequestError;
                    yield* logger.error("Stream event error", {
                      provider,
                      model: agent.config.llm.model,
                      errorType: error._tag,
                      errorCategory: telemetryErrorCategory(error),
                      ...llmErrorStatus(error),
                      recoverable: event.recoverable,
                      agentId: agent.id,
                      conversationId: actualConversationId,
                    });
                    if (!event.recoverable) {
                      yield* streamingResult.cancel;
                    }
                  }
                }),
              ),
            );

            const exit = yield* Fiber.await(streamFiber);
            if (Exit.isFailure(exit)) {
              yield* streamingResult.cancel;
              const errorOption = Cause.findErrorOption(exit.cause);
              if (Option.isSome(errorOption)) {
                return yield* Effect.fail(errorOption.value);
              }
              const defectResult = Cause.findDefect(exit.cause);
              if (Result.isSuccess(defectResult)) {
                return yield* Effect.die(defectResult.success);
              }
            }

            const fromRef = yield* Ref.get(completionRef);
            const completion = yield* streamingResult.response.pipe(
              Effect.timeout(DEFERRED_RESPONSE_TIMEOUT),
              Effect.catch((error) =>
                Effect.gen(function* () {
                  yield* logger.warn("Streamed response did not settle; using a fallback", {
                    provider,
                    model: agent.config.llm.model,
                    fallback: fromRef ? "completion from stream events" : "non-streaming request",
                    errorCategory: telemetryErrorCategory(error),
                    agentId: agent.id,
                    conversationId: actualConversationId,
                  });
                  if (fromRef) {
                    return fromRef;
                  }
                  yield* streamingResult.cancel;
                  return yield* llmService
                    .createChatCompletion(provider, llmOptions)
                    .pipe(withNonStreamingAttemptTimeout(agent.name));
                }),
              ),
            );
            const accepted = yield* validateCompletion(
              { completion, interrupted: false },
              emptyCompletionContext,
            );
            const completeEvent = yield* Ref.get(completeEventRef);
            if (completeEvent !== undefined) {
              yield* renderer.handleEvent(completeEvent);
            }
            return accepted;
          }).pipe(
            Effect.tapError((error) =>
              Effect.gen(function* () {
                if (isRetryableLLMError(error)) {
                  yield* renderer.reset({ preserveTurn: true });
                }
                if (
                  error instanceof LLMRequestError ||
                  error instanceof LLMRateLimitError ||
                  error instanceof LLMAuthenticationError
                ) {
                  yield* logger.error("LLM request error", {
                    provider,
                    model: agent.config.llm.model,
                    errorType: error._tag,
                    errorCategory: telemetryErrorCategory(error),
                    ...llmErrorStatus(error),
                    agentId: agent.id,
                    conversationId: actualConversationId,
                  });
                }
              }),
            ),
          );

          const nonStreamingAttempt = Effect.suspend(() =>
            beginAttempt.pipe(
              Effect.andThen(
                llmService
                  .createChatCompletion(provider, llmOptions)
                  .pipe(withNonStreamingAttemptTimeout(agent.name)),
              ),
            ),
          ).pipe(
            Effect.map((completion) => ({ completion, interrupted: false })),
            Effect.flatMap((result) => validateCompletion(result, emptyCompletionContext)),
          );

          /**
           * Leaves the failed attempt's record: what it streamed and used, never what it said.
           * Completion events are rendered only after acceptance, so failed usage belongs to
           * the retry receipt rather than an apparently successful step. A failure that interrupts
           * the step (Esc) never reaches here.
           */
          const recordAttemptFailure = (error: unknown, mode: AttemptMode) =>
            Effect.gen(function* () {
              const startedAt = yield* Ref.get(attemptStartedAtRef);
              const streamedChars = yield* Ref.get(streamedCharsRef);
              const toolCallStarted = yield* Ref.get(toolCallStartedRef);
              const usage = yield* Ref.get(attemptUsageRef);
              const retriesUsed = yield* Ref.get(retryAttemptRef);
              const record = recordFailedAttempt(
                runMetrics,
                {
                  error,
                  mode,
                  provider,
                  model: agent.config.llm.model,
                  durationMs: Date.now() - startedAt,
                  streamedChars,
                  toolCallStarted,
                  usage,
                },
                false,
              );
              yield* logger.warn("Model attempt failed", {
                attempt: record.index,
                reason: record.reason,
                mode,
                provider,
                model: record.model,
                durationMs: record.durationMs,
                streamedChars,
                toolCallStarted,
                usageReported: usage !== undefined,
                usageUnknown:
                  usage === undefined &&
                  mayHaveBilledUnreportedOutput(record.reason, streamedChars, toolCallStarted),
                retryable: isRetryableLLMError(error),
                retriesRemaining: Math.max(0, maxRetries - retriesUsed),
                agentId: agent.id,
                conversationId: actualConversationId,
              });
              onRetry = (retried) =>
                Effect.gen(function* () {
                  if (retried) {
                    recordAttemptRetried(runMetrics, record);
                    yield* emitLLMRetry(runMetrics, error, record);
                  }
                  if (retried && isSubstantialOutput(streamedChars, toolCallStarted)) {
                    yield* logger.debug("Retry after substantial streamed output", {
                      count: runMetrics.retryWaste.retriesAfterSubstantialOutput,
                      reason: record.reason,
                      mode,
                      provider,
                      model: record.model,
                      streamedChars,
                      toolCallStarted,
                      usageReported: usage !== undefined,
                      agentId: agent.id,
                      conversationId: actualConversationId,
                    });
                  }
                  yield* renderer.handleEvent({
                    type: "llm_attempt_failed",
                    retried,
                    ...(usage !== undefined ? { usage } : {}),
                    usageUnknown:
                      usage === undefined &&
                      mayHaveBilledUnreportedOutput(record.reason, streamedChars, toolCallStarted),
                  });
                });
            });

          /**
           * One attempt of the shared retry loop. After STREAMING_FAILURES_BEFORE_FALLBACK
           * transient streaming failures the remaining attempts go non-streaming, which
           * survives the stalls and dropped streams a plain request does not have. A 429
           * never counts toward that: a rate limit applies to both modes alike. An idle
           * stall goes straight to the fallback: streaming again would repeat the same
           * silence, and the server may be midway through a tool call it will not send until
           * it is whole. So does a stream the SDK could not parse: the server answered, and
           * streaming again would hit the same chunk, while a non-streaming body is parsed
           * by a different schema.
           */
          const attempt = Effect.gen(function* () {
            const streamingFailures = yield* Ref.get(streamingFailuresRef);
            if (streamingFailures >= STREAMING_FAILURES_BEFORE_FALLBACK) {
              return yield* nonStreamingAttempt.pipe(
                Effect.tapError((error) => recordAttemptFailure(error, "non_streaming")),
              );
            }
            return yield* streamingAttempt.pipe(
              Effect.tapError((error) =>
                isRetryableLLMError(error) && !(error instanceof LLMRateLimitError)
                  ? Ref.updateAndGet(streamingFailuresRef, (count) =>
                      error instanceof LLMRequestError &&
                      (error.streamStalled === true || error.unreadableResponse === true)
                        ? Math.max(count + 1, STREAMING_FAILURES_BEFORE_FALLBACK)
                        : count + 1,
                    ).pipe(
                      Effect.flatMap((count) =>
                        count === STREAMING_FAILURES_BEFORE_FALLBACK
                          ? logger.warn("Streaming failed, falling back to non-streaming mode", {
                              provider,
                              model: agent.config.llm.model,
                              errorType: error._tag,
                              errorCategory: telemetryErrorCategory(error),
                              ...llmErrorStatus(error),
                              streamingFailures: count,
                              agentId: agent.id,
                              conversationId: actualConversationId,
                            })
                          : Effect.void,
                      ),
                    )
                  : Effect.void,
              ),
              Effect.tapError((error) => recordAttemptFailure(error, "streaming")),
            );
          });

          // One retry budget for the whole step, whichever mode each attempt uses.
          const completionWithRetries = Effect.retry(
            withLongRunningLlmNotice(
              agent.name,
              showSlowModelNotice,
              attempt,
              Ref.get(outputStartedRef),
            ),
            retrySchedule,
          ).pipe(
            Effect.ensuring(
              Effect.suspend(() => {
                const notify = onRetry;
                onRetry = undefined;
                return notify?.(false) ?? Effect.void;
              }),
            ),
            Effect.tapError((error) =>
              error instanceof TimeoutError
                ? logger
                    .warn("Model step gave up on a request that got no answer", {
                      provider,
                      model: agent.config.llm.model,
                      timeoutSeconds: LLM_TIMEOUT_SECONDS,
                      agentId: agent.id,
                      conversationId: actualConversationId,
                    })
                    .pipe(
                      Effect.andThen(
                        showAgentStatus(
                          `${agent.name} stopped trying: its last model request got no answer within ${String(LLM_TIMEOUT_SECONDS / 60)} minutes. Check the model provider, or try again.`,
                          "warning",
                        ),
                      ),
                    )
                : Effect.void,
            ),
          );

          /**
           * What the model had produced when Esc landed. The losing completion is
           * interrupted by the race, which aborts its provider request through the
           * stream's finalizer, whether it was streaming, sleeping between retries, or
           * waiting on the non-streaming fallback.
           */
          const interruptedCompletion = Effect.gen(function* () {
            yield* renderer
              .flush()
              .pipe(
                Effect.catch(() =>
                  logger.debug("Renderer flush failed", { errorType: "renderer_flush_failed" }),
                ),
              );
            const accumulatedText = yield* Ref.get(textAccumulatorRef);
            const fromRef = yield* Ref.get(completionRef);
            const partialCompletion: ChatCompletionResponse = fromRef ?? {
              id: "interrupted",
              model,
              content: accumulatedText,
            };
            return { completion: partialCompletion, interrupted: true };
          });

          return yield* Effect.raceFirst(
            completionWithRetries,
            Deferred.await(interruptDeferred).pipe(Effect.andThen(interruptedCompletion)),
          );
        });
      },

      presentResponse(_agentName, _content, _completion) {
        // Streaming mode: response is already rendered by the stream handler
        return Effect.void;
      },

      onComplete(agentName, completion) {
        return Effect.gen(function* () {
          if (Option.isSome(notificationServiceOption)) {
            const verdict = judgeAnswer({
              content: completion.content,
              ...(completion.artifacts ? { artifacts: completion.artifacts } : {}),
              ...(completion.finishReason ? { finishReason: completion.finishReason } : {}),
              emptyCompletion: isEmptyCompletion(completion.content, completion.usage),
            });
            const notice =
              verdict.kind === "failed"
                ? {
                    message: `${agentName} finished without an answer. ${verdict.message}`,
                    title: "Jazz Task Failed",
                  }
                : { message: `${agentName} has completed the task.`, title: "Jazz Task Complete" };
            yield* notificationServiceOption.value
              .notify(notice.message, {
                title: notice.title,
                sound: true,
                expireAfterMs: RUN_FINISHED_NOTIFICATION_TTL_MS,
              })
              .pipe(Effect.catch(() => Effect.void));
          }
        });
      },

      getRenderer() {
        return renderer;
      },

      getInterruptSignal() {
        return Deferred.await(interruptDeferred);
      },

      getBackgroundSignal() {
        return Effect.gen(function* () {
          // Discard any press that arrived while nothing was racing this queue (between
          // batches, or held over from a batch that resolved on its own first) — only a
          // press that lands while this specific race is live should count.
          yield* Queue.clear(backgroundQueue);
          yield* Queue.take(backgroundQueue);
        });
      },
    };

    const observer = makeDefaultObserver(presentationService);
    const response = yield* executeAgentLoop(
      options,
      runContext,
      displayConfig,
      strategy,
      observer,
      runRecursive,
    ).pipe(
      Effect.tapError(() => renderer.reset()),
      Effect.ensuring(renderer.setInterruptHandler(null)),
      Effect.ensuring(renderer.setBackgroundHandler?.(null) ?? Effect.void),
    );

    return response;
  });
}
