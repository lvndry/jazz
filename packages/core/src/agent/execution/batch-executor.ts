/**
 * Non-streaming agent execution. It makes complete model calls, shares the
 * agent loop with streaming mode, and sends tool events and final responses to
 * a delegated run's region when the presentation surface can inspect one.
 */

import { Effect, Ref } from "effect";
import {
  makeUserVisibleLlmRetrySchedule,
  withLongRunningLlmNotice,
} from "@/core/agent/execution/llm-retry-present";
import { DEFAULT_MAX_LLM_RETRIES, LLM_TIMEOUT_SECONDS } from "@/core/constants/agent";
import type { AgentConfigService } from "@/core/interfaces/agent-config";
import { LLMServiceTag, type LLMService } from "@/core/interfaces/llm";
import { LoggerServiceTag, type LoggerService } from "@/core/interfaces/logger";
import type { PresentationService, StreamingRenderer } from "@/core/interfaces/presentation";
import { PresentationServiceTag } from "@/core/interfaces/presentation";
import type { ToolRegistry, ToolRequirements } from "@/core/interfaces/tool-registry";
import type { ConversationMessages } from "@/core/types";
import type { ToolHost } from "@/core/types/chat";
import { LLMRateLimitError, TimeoutError } from "@/core/types/errors";
import { describeReasoningSelection, reasoningIsEnabled } from "@/core/types/model-capabilities";
import type { DisplayConfig } from "@/core/types/output";
import { isRetryableLLMError } from "@/core/utils/llm-error";
import type { UsageCostTokens } from "@/core/utils/usage-cost";
import type { RecursiveRunner } from "../context/summarizer";
import {
  emitLLMRetry,
  recordFailedAttempt,
  recordAttemptRetried,
} from "../metrics/agent-run-metrics";
import { mayHaveBilledUnreportedOutput } from "../metrics/failed-attempts";
import type { AgentResponse, AgentRunContext, AgentRunnerOptions } from "../types";
import { executeAgentLoop, type CompletionStrategy } from "./agent-loop";
import { makeBackgroundRunObserver, makeDefaultObserver } from "./agent-loop-observer";
import { isBackgroundRun } from "./background-run";
import { buildCompletionOptions } from "./completion-request";
import { validateCompletion } from "./completion-validation";
import { withNonStreamingAttemptTimeout } from "./model-step-timeout";

/**
 * Non-streaming implementation that waits for complete LLM responses before rendering.
 */
export function executeWithoutStreaming(
  options: AgentRunnerOptions,
  runContext: AgentRunContext,
  displayConfig: DisplayConfig,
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
    const { agent } = options;
    const { runMetrics, provider, model, actualConversationId } = runContext;
    const maxRetries = runContext.maxRetries ?? DEFAULT_MAX_LLM_RETRIES;

    const reasoning = agent.config.llm.reasoning;
    const reasoningLabel = describeReasoningSelection(reasoning);
    const shouldShowReasoning = displayConfig.showReasoning && reasoningIsEnabled(reasoning);
    const backgroundRun = isBackgroundRun(options);
    const captureRun =
      options.ephemeralRegionId !== undefined &&
      presentationService.capturesEphemeralRunDetails?.() === true;

    // The one-shot event emitter and the fullscreen sub-agent inspector both
    // need tool lifecycle events in batch mode. Other visual runs keep their
    // plain `format*` rendering.
    const toolEventRenderer: StreamingRenderer | null =
      captureRun || presentationService.emitsToolEventsViaRenderer?.() === true
        ? yield* presentationService.createStreamingRenderer({
            displayConfig,
            streamingConfig: { enabled: true, ...(captureRun ? { textBufferMs: 0 } : {}) },
            showMetrics,
            agentName: agent.name,
            reasoning: reasoningLabel,
            ...(captureRun && options.ephemeralRegionId !== undefined
              ? {
                  streamTarget: { kind: "ephemeral" as const, regionId: options.ephemeralRegionId },
                }
              : {}),
          })
        : null;

    const strategy: CompletionStrategy = {
      shouldShowReasoning,

      getCompletion(
        currentMessages: ConversationMessages,
        _iteration: number,
        toolsAllowed: boolean,
        _contextWindow: number,
        toolHost?: ToolHost,
      ) {
        return Effect.gen(function* () {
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
          ) =>
            backgroundRun
              ? logger.debug("Background run status", { agentName: agent.name, level })
              : presentationService.presentStatus(message, level, agent.name);
          // A sub-agent's slow step belongs in its own panel; in the main transcript it
          // repeats once per step while the parent is already waiting on it.
          const subagentRegionId = options.ephemeralRegionId;
          const showSlowModelNotice: typeof showAgentStatus =
            subagentRegionId === undefined
              ? showAgentStatus
              : (message) => presentationService.appendEphemeralRegion(subagentRegionId, message);

          const retryAttemptRef = yield* Ref.make(0);
          const batchRetrySchedule = makeUserVisibleLlmRetrySchedule(
            maxRetries,
            agent.name,
            showAgentStatus,
            retryAttemptRef,
            backgroundRun ? undefined : presentationService.presentRetry,
          );

          let onRetry: Effect.Effect<void> | undefined;
          const completion = yield* Effect.retry(
            withLongRunningLlmNotice(
              agent.name,
              showSlowModelNotice,
              Effect.gen(function* () {
                if (onRetry !== undefined) {
                  const notify = onRetry;
                  onRetry = undefined;
                  yield* notify;
                }
                const startedAt = Date.now();
                let rejectedUsage: UsageCostTokens | undefined;
                return yield* llmService.createChatCompletion(provider, llmOptions).pipe(
                  withNonStreamingAttemptTimeout(agent.name),
                  Effect.flatMap((result) =>
                    validateCompletion(
                      { completion: result },
                      {
                        provider,
                        model: agent.config.llm.model,
                        agentId: agent.id,
                        conversationId: runMetrics.conversationId,
                        logger,
                        onRejected: (rejected) =>
                          Effect.sync(() => {
                            rejectedUsage = rejected.usage;
                          }),
                      },
                    ).pipe(Effect.map((checked) => checked.completion)),
                  ),
                  Effect.tapError((error) =>
                    Effect.gen(function* () {
                      const retriesUsed = yield* Ref.get(retryAttemptRef);
                      const record = recordFailedAttempt(
                        runMetrics,
                        {
                          error,
                          mode: "non_streaming",
                          provider,
                          model: agent.config.llm.model,
                          durationMs: Date.now() - startedAt,
                          streamedChars: 0,
                          toolCallStarted: false,
                          usage: rejectedUsage,
                        },
                        false,
                      );
                      onRetry = Effect.sync(() => recordAttemptRetried(runMetrics, record)).pipe(
                        Effect.andThen(emitLLMRetry(runMetrics, error, record)),
                      );
                      yield* logger.warn("Model attempt failed", {
                        attempt: record.index,
                        reason: record.reason,
                        mode: record.mode,
                        provider,
                        model: record.model,
                        durationMs: record.durationMs,
                        usageReported: rejectedUsage !== undefined,
                        usageUnknown:
                          rejectedUsage === undefined &&
                          mayHaveBilledUnreportedOutput(record.reason, 0, false),
                        retryable: isRetryableLLMError(error),
                        retriesRemaining: Math.max(0, maxRetries - retriesUsed),
                        agentId: agent.id,
                        conversationId: runMetrics.conversationId,
                      });
                    }),
                  ),
                );
              }),
            ),
            batchRetrySchedule,
          ).pipe(
            Effect.tapError((error) =>
              error instanceof TimeoutError
                ? logger
                    .warn("Model step gave up on a request that got no answer", {
                      provider,
                      model: agent.config.llm.model,
                      timeoutSeconds: LLM_TIMEOUT_SECONDS,
                      agentId: agent.id,
                      conversationId: runMetrics.conversationId,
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

          return { completion, interrupted: false };
        });
      },

      presentResponse(_agentName, content, completion) {
        return Effect.gen(function* () {
          if (options.internal) {
            if (
              captureRun &&
              options.ephemeralRegionId !== undefined &&
              content.trim().length > 0
            ) {
              yield* presentationService.presentAgentResponse(agent.name, content, {
                ephemeralRegionId: options.ephemeralRegionId,
              });
            }
          } else {
            // Format content only when markdown mode is enabled
            let formattedContent = content;
            if (formattedContent && displayConfig.mode === "rendered") {
              formattedContent = yield* presentationService.renderMarkdown(formattedContent);
            }

            if (formattedContent && formattedContent.trim().length > 0) {
              yield* presentationService.writeBlankLine();
              yield* presentationService.presentAgentResponse(agent.name, formattedContent);
              yield* presentationService.writeBlankLine();
            }
          }

          // Show metrics if enabled
          if (showMetrics && completion.usage) {
            const parts: string[] = [];
            if (completion.usage.totalTokens) {
              parts.push(`Total: ${completion.usage.totalTokens} tokens`);
            }
            if (completion.usage.promptTokens) {
              parts.push(`Prompt: ${completion.usage.promptTokens}`);
            }
            if (completion.usage.completionTokens) {
              parts.push(`Completion: ${completion.usage.completionTokens}`);
            }
            if (parts.length > 0) {
              yield* logger.info(`[${parts.join(" | ")}]`);
            }
          }
        });
      },

      onComplete(_agentName, _completion) {
        return Effect.void;
      },

      getRenderer() {
        return toolEventRenderer;
      },
    };

    if (backgroundRun) {
      yield* logger.debug("Background run: tool activity and model notices go to the log", {
        agentId: agent.id,
        agentName: agent.name,
        conversationId: actualConversationId,
      });
    }

    const observer = backgroundRun
      ? makeBackgroundRunObserver(logger, agent.id, actualConversationId)
      : makeDefaultObserver(presentationService);
    return yield* executeAgentLoop(
      options,
      runContext,
      backgroundRun ? { ...displayConfig, showToolExecution: false } : displayConfig,
      strategy,
      observer,
      runRecursive,
    );
  });
}
