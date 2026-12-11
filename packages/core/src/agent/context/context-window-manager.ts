import { Effect } from "effect";
import type { AgentConfigService } from "@/core/interfaces/agent-config";
import type { LoggerService } from "@/core/interfaces/logger";
import type { ChatMessage, ConversationMessages } from "@/core/types/message";
import { replayedReasoningMessageIndices } from "@/core/types/reasoning-replay";
import { carryEgressTaint } from "../execution/egress-taint";
import { carryUnlockedToolNames } from "../tools/unlocked-tools";
import { DEFAULT_TOKEN_COUNTER, type ModelHint, type TokenCounter } from "./token-counter";

/**
 * The compaction ladder's thresholds and `ContextWindowManager`, which decides
 * whether a conversation needs compaction or trimming before the next LLM call
 * and carries out that decision. Tool-result clearing, the rung below both,
 * is gated by `CONTEXT_CLEAR_THRESHOLD_RATIO` in the agent loop.
 */

/**
 * Fraction of the context budget below which old tool results are left verbatim.
 *
 * Clearing is only worth its cost under pressure. Below this line the model keeps
 * every result it has read, so evidence gathered three turns ago is still there when
 * it decides; above it, the oldest results are stubbed, never the last
 * `PROTECTED_TOOL_CYCLES`.
 */
export const CONTEXT_CLEAR_THRESHOLD_RATIO = 0.5;

/**
 * Fraction of the context budget a clear brings the conversation back down to.
 *
 * Clearing stubs the oldest results first and stops here, so a long run keeps the
 * evidence it read recently instead of being cut back to its last few tool cycles. The
 * gap to `CONTEXT_CLEAR_THRESHOLD_RATIO` is how far the run grows before the next clear
 * rewrites its prompt-cache prefix.
 */
export const CONTEXT_CLEAR_TARGET_RATIO = 0.4;

/**
 * Smallest reclaim, as a fraction of the context budget, a clear must reach before it runs.
 *
 * A clear invalidates the prompt cache from the first stubbed result to the end, so the
 * provider recomputes the last `PROTECTED_TOOL_CYCLES` and more. When everything older is
 * already stubbed, the run stays above `CONTEXT_CLEAR_THRESHOLD_RATIO` and each turn would
 * otherwise stub the one result that just aged out of the protected window: a 600-message
 * vLLM session (262K budget) ran 59 clears in one run, most reclaiming 200–500 tokens, each
 * adding about 4K uncached prompt tokens to its turn. 2% (about 5K tokens at that budget)
 * lets small results accumulate until one clear pays for the recompute it causes.
 */
export const CONTEXT_CLEAR_MIN_RECLAIM_RATIO = 0.02;

/**
 * Fraction of the context budget at which the user is told the window is filling up,
 * while there is still room to act on it.
 */
export const CONTEXT_WARN_THRESHOLD_RATIO = 0.7;

/** Fraction of the context budget at which history is compacted automatically. */
export const CONTEXT_COMPACT_THRESHOLD_RATIO = 0.8;

/**
 * Fraction of the context budget at which history is trimmed outright.
 *
 * Deliberately *above* the compaction threshold. Trimming discards messages without
 * summarizing them, so it must never be the mechanism that normally runs — it is the
 * floor for the cases compaction cannot fix, such as a single tool result too large
 * to summarize around. A trim budget below the compaction threshold silently converts
 * the whole design into a sliding window.
 */
export const CONTEXT_TRIM_THRESHOLD_RATIO = 0.95;

/**
 * Message `kind`s that must survive every compaction cycle verbatim: never summarized, never
 * dropped. `"task"` is the only one today (a workflow's prompt); a future kind that needs the
 * same guarantee joins this set rather than a new one-off field.
 */
export const PINNED_KINDS: ReadonlySet<NonNullable<ChatMessage["kind"]>> = new Set(["task"]);

/**
 * Kinds trimming keeps whatever their age: the pinned kinds, the compaction summary (the only
 * record of everything it replaced) and the continuation nudge that follows it. They sit right
 * after the system prompt, so an age-ordered trim would drop them first.
 */
const TRIM_KEPT_KINDS: ReadonlySet<NonNullable<ChatMessage["kind"]>> = new Set([
  ...PINNED_KINDS,
  "summary",
  "continuation",
]);

export interface ContextWindowConfig {
  /** Maximum number of tokens to keep in history */
  readonly maxTokens: number;

  /**
   * Total context the run may occupy — the effective model window, already lowered
   * by the agent's own `maxContextTokens` ceiling. Warning and compaction are
   * measured against this, not against `maxTokens`: `maxTokens` is the hard trim
   * budget applied after every LLM turn, and it is deliberately far smaller.
   * Defaults to `maxTokens` for callers that manage a single budget.
   */
  readonly contextBudgetTokens?: number;

  /** Fraction of the budget that triggers a warning. Default {@link CONTEXT_WARN_THRESHOLD_RATIO}. */
  readonly warnThresholdRatio?: number;

  /** Fraction of the budget that triggers compaction. Default {@link CONTEXT_COMPACT_THRESHOLD_RATIO}. */
  readonly compactThresholdRatio?: number;

  /**
   * Number of recent turns to always keep intact (never trim).
   * A turn is a user message plus all subsequent assistant/tool messages
   * until the next user message. This ensures complete interaction cycles
   * (including all tool calls) are preserved.
   * Default: 2
   */
  readonly protectedRecentTurns?: number;

  /**
   * Optional token counter override. Defaults to DEFAULT_TOKEN_COUNTER which
   * uses gpt-tokenizer for OpenAI families and per-model calibration for the
   * rest. Tests can inject a fake to assert deterministic behavior.
   */
  readonly tokenCounter?: TokenCounter;

  /**
   * Optional model hint used for token counting. When omitted, counts fall
   * back to the family-default ratio for an unknown family (≈ 4 chars/token).
   * The agent runner provides this from the active provider+model.
   */
  readonly modelHint?: ModelHint;
}

/**
 * Result of a trim operation
 */
export interface TrimResult {
  readonly originalCount: number;
  readonly trimmedCount: number;
  readonly messagesRemoved: number;
  /** Total request tokens after trimming, including per-request overhead. */
  readonly estimatedTokens: number;
  /** Total request tokens before trimming, for measuring what the rung reclaimed. */
  readonly estimatedTokensBefore: number;
}

/**
 * Index at which the protected recent zone begins.
 *
 * A turn starts at a "user" message and runs through every assistant/tool message
 * until the next one, so protecting whole turns keeps tool calls with their results
 * instead of severing them. Shared by trimming and tool-result clearing so both agree
 * on what counts as recent — a clearing pass that reached further back than trimming
 * would strip results the protected zone was meant to keep intact.
 *
 * Returns `messages.length` when there is nothing to protect.
 */
export function protectedZoneStartIndex(
  messages: readonly ChatMessage[],
  protectedTurns: number,
): number {
  let turnsFound = 0;
  for (let index = messages.length - 1; index >= 1; index--) {
    if (messages[index]?.role === "user") {
      turnsFound++;
      if (turnsFound >= protectedTurns) {
        return index;
      }
    }
  }

  // Fewer complete turns than requested: protect from the earliest user message.
  if (turnsFound > 0) {
    for (let index = 1; index < messages.length; index++) {
      if (messages[index]?.role === "user") {
        return index;
      }
    }
  }

  return messages.length;
}

/** Default model hint when the caller does not supply one (legacy callers). */
const FALLBACK_MODEL_HINT: ModelHint = { provider: "", modelId: "" };

/**
 * Manages conversation context window to prevent unbounded growth
 * while preserving message integrity (tool calls, system prompts, etc.)
 */
export class ContextWindowManager {
  private readonly counter: TokenCounter;
  private readonly modelHint: ModelHint;

  constructor(private readonly config: ContextWindowConfig) {
    this.counter = config.tokenCounter ?? DEFAULT_TOKEN_COUNTER;
    this.modelHint = config.modelHint ?? FALLBACK_MODEL_HINT;
  }

  /**
   * Calculate total tokens for a list of messages, routed through the
   * configured TokenCounter (provider-native tokenizer when available,
   * calibrated heuristic otherwise).
   */
  calculateTotalTokens(messages: ChatMessage[]): number {
    return this.counter.countMessages(messages, this.modelHint);
  }

  /**
   * Trim message history to fit within context window limits.
   * Returns a new array of messages and the trim metadata.
   * Preserves the system message, the compaction summary, its continuation and pinned
   * messages, the protected recent turns, and tool call/result pairing.
   *
   * @param budgetTokens - The size to trim to. Defaults to the trim budget; a caller escalating
   *   past a compaction that could not run passes a lower one.
   */
  trim(
    messages: ConversationMessages,
    logger: LoggerService,
    agentId: string,
    conversationId: string,
    budgetTokens: number = this.config.maxTokens,
  ): Effect.Effect<
    { messages: ConversationMessages; result: TrimResult | undefined },
    never,
    LoggerService | AgentConfigService
  > {
    const overheadTokens = this.requestOverheadTokens();
    const currentTokens = this.calculateTotalTokens(messages) + overheadTokens;
    if (currentTokens <= budgetTokens) {
      return Effect.succeed({ messages, result: undefined });
    }

    const originalLength = messages.length;
    const protectedTurns = this.config.protectedRecentTurns ?? 2;
    const protectedStartIndex = protectedZoneStartIndex(messages, protectedTurns);

    const protectedIndices = new Set<number>();
    for (let messageIndex = protectedStartIndex; messageIndex < messages.length; messageIndex++) {
      protectedIndices.add(messageIndex);
    }
    for (let messageIndex = 1; messageIndex < protectedStartIndex; messageIndex++) {
      const kind = messages[messageIndex]?.kind;
      if (kind !== undefined && TRIM_KEPT_KINDS.has(kind)) {
        protectedIndices.add(messageIndex);
      }
    }

    // Step 2: Build tool call ID map
    const toolCallToAssistant = new Map<string, number>();

    for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
      const msg = messages[messageIndex];
      if (msg && msg.role === "assistant" && msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          toolCallToAssistant.set(tc.id, messageIndex);
        }
      }
    }

    // Step 3: Calculate tokens for system message and protected zone
    const replayedReasoningIndices = replayedReasoningMessageIndices(
      messages,
      this.modelHint.provider,
      this.modelHint.modelId,
    );
    const countAt = (msg: ChatMessage, messageIndex: number): number =>
      this.counter.countMessage(msg, this.modelHint, {
        includeReplayedReasoning: replayedReasoningIndices.has(messageIndex),
      });
    const systemTokens = this.counter.countMessage(messages[0], this.modelHint) + overheadTokens;
    let protectedTokens = 0;
    for (const idx of protectedIndices) {
      const msg = messages[idx];
      if (msg) {
        protectedTokens += countAt(msg, idx);
      }
    }

    // Step 4: Scan backwards from the message before protected zone to collect messages until limit reached
    const recentIndices: number[] = [];
    let accumulatedTokens = systemTokens + protectedTokens;

    for (let messageIndex = protectedStartIndex - 1; messageIndex >= 1; messageIndex--) {
      const msg = messages[messageIndex];
      if (!msg || protectedIndices.has(messageIndex)) {
        continue;
      }

      const tokens = countAt(msg, messageIndex);

      if (accumulatedTokens + tokens > budgetTokens) {
        break;
      }

      recentIndices.push(messageIndex);
      accumulatedTokens += tokens;
    }

    // Reverse to get chronological order [oldest ... newest]
    recentIndices.reverse();

    // Step 5: Validate tool integrity for non-protected messages
    const keptSet = new Set([0, ...recentIndices, ...protectedIndices]);
    const finalIndices: number[] = [0]; // Always keep system

    // Process non-protected messages (validate tool integrity)
    for (const idx of recentIndices) {
      const msg = messages[idx];
      if (!msg) {
        continue;
      }

      if (msg.role === "tool" && msg.tool_call_id) {
        const assistantIdx = toolCallToAssistant.get(msg.tool_call_id);
        if (assistantIdx === undefined || !keptSet.has(assistantIdx)) {
          continue; // Drop orphan result
        }
      }
      finalIndices.push(idx);
    }

    // Add all protected messages (always kept intact)
    for (const idx of protectedIndices) {
      finalIndices.push(idx);
    }

    // Sort to maintain chronological order
    finalIndices.sort((left, right) => left - right);

    // Step 6: Rebuild messages array
    const finalIndexSet = new Set(finalIndices);
    const droppedMessages = messages.filter((_message, index) => !finalIndexSet.has(index));
    const keptMessages: ChatMessage[] = carryUnlockedToolNames(
      droppedMessages,
      carryEgressTaint(
        droppedMessages,
        finalIndices.map((index) => messages[index] as ChatMessage),
      ),
    );

    // Structural guarantee: finalIndices always contains 0,
    // and messages is ConversationMessages, so messages[0] exists.
    const resultMessages: ConversationMessages = [
      keptMessages[0],
      ...keptMessages.slice(1),
    ] as ConversationMessages;

    const trimResult: TrimResult = {
      originalCount: originalLength,
      trimmedCount: resultMessages.length,
      messagesRemoved: originalLength - resultMessages.length,
      estimatedTokens: this.totalRequestTokens(resultMessages),
      estimatedTokensBefore: currentTokens,
    };

    return logger
      .warn("Message history trimmed", {
        agentId,
        conversationId,
        limits: {
          maxTokens: budgetTokens,
          protectedRecentTurns: protectedTurns,
        },
        originalCount: trimResult.originalCount,
        trimmedCount: trimResult.trimmedCount,
        estimatedTokens: trimResult.estimatedTokens,
      })
      .pipe(Effect.map(() => ({ messages: resultMessages, result: trimResult })));
  }

  /**
   * Check if messages need trimming
   */
  needsTrimming(messages: ChatMessage[]): boolean {
    return this.totalRequestTokens(messages) > this.config.maxTokens;
  }

  /** Total context this run may occupy, after the agent's own ceiling. */
  get contextBudgetTokens(): number {
    return this.config.contextBudgetTokens ?? this.config.maxTokens;
  }

  /** Token count above which the user is warned the window is filling up. */
  get warnThresholdTokens(): number {
    const ratio = this.config.warnThresholdRatio ?? CONTEXT_WARN_THRESHOLD_RATIO;
    return Math.floor(this.contextBudgetTokens * ratio);
  }

  /** Token count above which history is compacted. */
  get compactThresholdTokens(): number {
    return Math.floor(this.contextBudgetTokens * this.thresholdRatios.compactThresholdRatio);
  }

  /** The resolved ratios, so callers can describe them without re-deriving defaults. */
  get thresholdRatios(): { warnThresholdRatio: number; compactThresholdRatio: number } {
    return {
      warnThresholdRatio: this.config.warnThresholdRatio ?? CONTEXT_WARN_THRESHOLD_RATIO,
      compactThresholdRatio: this.config.compactThresholdRatio ?? CONTEXT_COMPACT_THRESHOLD_RATIO,
    };
  }

  /**
   * Tokens every request carries beyond the messages — tool schemas above all.
   *
   * Counting messages alone understates a request by 10-30k once MCP servers are
   * attached, which is the difference between compacting at 80% and discovering
   * the window was already full.
   */
  requestOverheadTokens(): number {
    return this.counter.overheadFor?.(this.modelHint) ?? 0;
  }

  /** Messages plus the per-request overhead: what the window actually has to hold. */
  totalRequestTokens(messages: ChatMessage[]): number {
    return this.calculateTotalTokens(messages) + this.requestOverheadTokens();
  }

  /**
   * Where this conversation sits inside the budget, so callers can warn, compact,
   * or report usage from one shared accounting.
   */
  usage(messages: ChatMessage[]): {
    currentTokens: number;
    messageTokens: number;
    overheadTokens: number;
    budgetTokens: number;
    ratio: number;
    shouldWarn: boolean;
    shouldCompact: boolean;
  } {
    const messageTokens = this.calculateTotalTokens(messages);
    const overheadTokens = this.requestOverheadTokens();
    const currentTokens = messageTokens + overheadTokens;
    const budgetTokens = this.contextBudgetTokens;
    return {
      currentTokens,
      messageTokens,
      overheadTokens,
      budgetTokens,
      ratio: budgetTokens > 0 ? currentTokens / budgetTokens : 0,
      shouldWarn: currentTokens > this.warnThresholdTokens,
      shouldCompact: currentTokens > this.compactThresholdTokens,
    };
  }

  /** True once the conversation passes the warn threshold but before compaction. */
  shouldWarn(messages: ChatMessage[]): boolean {
    return this.totalRequestTokens(messages) > this.warnThresholdTokens;
  }

  /** True once the conversation passes the compaction threshold. */
  shouldCompact(messages: ChatMessage[]): boolean {
    return this.totalRequestTokens(messages) > this.compactThresholdTokens;
  }

  /**
   * Get current configuration
   */
  getConfig(): ContextWindowConfig {
    return { ...this.config };
  }
}

/**
 * Default context window manager with 50K token limit
 */
export const DEFAULT_CONTEXT_WINDOW_MANAGER = new ContextWindowManager({
  maxTokens: 50_000,
  protectedRecentTurns: 3,
});
