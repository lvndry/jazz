import type { ChatMessage } from "@/core/types/message";
import { messageCarriesEgressTaint } from "../execution/egress-taint";
import {
  CONTEXT_CLEAR_MIN_RECLAIM_RATIO,
  CONTEXT_CLEAR_TARGET_RATIO,
} from "./context-window-manager";
import { DEFAULT_TOKEN_COUNTER, type ModelHint, type TokenCounter } from "./token-counter";

/**
 * Reclaim context by replacing stale tool output with a pointer, the cheapest
 * rung of the ladder.
 *
 * A long run's tokens are overwhelmingly raw tool results, and most of them
 * stop mattering once the model has acted on them. The last few tool cycles
 * stay verbatim so the model can still compare what it read against what it
 * is about to change; older large results are stubbed. When the bytes were persisted, the stub names
 * `retrieve_tool_result`. When the disk would not take them (read-only CI,
 * container, Telegram host), the stub tells the model to re-run the original
 * tool instead. Either way the message and `tool_call_id` stay, so
 * assistant/tool pairing remains valid.
 */

/**
 * Smallest tool result that gets offloaded to disk and stubbed. Below this,
 * keeping it inline is cheaper than the one-time cost of a clear: a cache-miss
 * prefix rewrite plus one disk write (or a clean skip on read-only hosts).
 *
 * 256 tokens ≈ 850 chars on Claude / ~1k on GPT — about a 20-line file. The
 * bar is low because the body is persisted and `retrieve_tool_result` brings it
 * back, so a small stub is cheap to undo.
 */
export const MIN_CLEARABLE_RESULT_TOKENS = 256;

/**
 * Tool cycles kept verbatim, counting back from the live one.
 *
 * One cycle is not enough: a model that reads a file, then lists a directory,
 * then edits has already lost the file by the time it edits, and refetches it
 * every turn. Five covers a read-compare-edit sequence with room to spare.
 */
export const PROTECTED_TOOL_CYCLES = 5;

export interface ClearToolResultsOptions {
  /** Messages at this index and after must not be touched (the live tool cycle). */
  readonly protectedFromIndex: number;
  readonly modelHint: ModelHint;
  readonly tokenCounter?: TokenCounter;
  readonly minClearableTokens?: number;
  /** Tool-call ids whose original body is on disk and can be retrieved. */
  readonly retrievableIds?: ReadonlySet<string>;
  /** Tokens the whole request occupies now, overhead included. */
  readonly currentTokens: number;
  /** The run's context budget; clearing stops at `CONTEXT_CLEAR_TARGET_RATIO` of it. */
  readonly budgetTokens: number;
}

export interface ClearToolResultsOutcome {
  readonly messages: ChatMessage[];
  readonly clearedCount: number;
  readonly tokensReclaimed: number;
}

/**
 * Index from which tool results stay verbatim: the assistant message that opened
 * the `cycles`-th most recent tool cycle, through the end of the list.
 *
 * Fewer cycles than that in the transcript means every result is still recent;
 * none at all means there is nothing to clear.
 */
export function toolResultsProtectFromIndex(
  messages: readonly ChatMessage[],
  cycles = PROTECTED_TOOL_CYCLES,
): number {
  let protectFrom = messages.length;
  let seen = 0;
  for (let index = messages.length - 1; index >= 0 && seen < cycles; index--) {
    const message = messages[index];
    if (message?.role !== "assistant" || !message.tool_calls?.length) {
      continue;
    }
    protectFrom = index;
    seen++;
  }
  return protectFrom;
}

export function placeholderFor(
  toolName: string | undefined,
  tokens: number,
  toolCallId: string | undefined,
  retrievable: boolean,
): string {
  const name = toolName && toolName.length > 0 ? toolName : "tool";
  const size = `~${tokens.toLocaleString()} tokens`;
  if (retrievable && toolCallId) {
    return `[tool result offloaded — ${name}, ${size}. Call retrieve_tool_result with tool_call_id "${toolCallId}" to read the original.]`;
  }
  return `[tool result cleared — ${name}, ${size}. Re-run the tool if you need this again.]`;
}

/**
 * Replace the content of old, large tool results with a placeholder.
 *
 * Returns the original array untouched when nothing qualifies, so callers can
 * treat an unchanged reference as "nothing to do" and skip rewriting history.
 */
export function clearToolResults(
  messages: readonly ChatMessage[],
  options: ClearToolResultsOptions,
): ClearToolResultsOutcome {
  const counter = options.tokenCounter ?? DEFAULT_TOKEN_COUNTER;
  const minTokens = options.minClearableTokens ?? MIN_CLEARABLE_RESULT_TOKENS;
  const retrievableIds = options.retrievableIds;

  const toolNameByCallId = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "assistant" && message.tool_calls) {
      for (const call of message.tool_calls) {
        toolNameByCallId.set(call.id, call.function.name);
      }
    }
  }

  const replacements = new Map<number, ChatMessage>();
  const tokensToReclaim =
    options.currentTokens - Math.floor(options.budgetTokens * CONTEXT_CLEAR_TARGET_RATIO);
  let tokensReclaimed = 0;
  for (let index = 0; index < messages.length; index++) {
    if (index >= options.protectedFromIndex) {
      break;
    }
    if (tokensReclaimed >= tokensToReclaim) {
      break;
    }
    const message = messages[index];
    if (!message || message.role !== "tool") {
      continue;
    }
    if (message.cleared) {
      continue;
    }
    const originalTokens = counter.countMessage(message, options.modelHint);
    if (originalTokens < minTokens) {
      continue;
    }

    const toolCallId = message.tool_call_id;
    const toolName = toolCallId ? toolNameByCallId.get(toolCallId) : undefined;
    const retrievable = toolCallId !== undefined && retrievableIds?.has(toolCallId) === true;
    const replacement: ChatMessage = {
      ...message,
      content: placeholderFor(toolName, originalTokens, toolCallId, retrievable),
      cleared: true,
      ...(messageCarriesEgressTaint(message) ? { egressTainted: true as const } : {}),
    };
    tokensReclaimed += originalTokens - counter.countMessage(replacement, options.modelHint);
    replacements.set(index, replacement);
  }

  if (replacements.size === 0) {
    return { messages: messages as ChatMessage[], clearedCount: 0, tokensReclaimed: 0 };
  }

  const next = messages.map((message, index) => replacements.get(index) ?? message);
  return { messages: next, clearedCount: replacements.size, tokensReclaimed };
}

/** Tool-call ids whose result is stubbed in `after` but was still verbatim in `before`. */
export function newlyClearedIds(
  before: readonly ChatMessage[],
  after: readonly ChatMessage[],
): string[] {
  const alreadyCleared = new Set<string>();
  for (const message of before) {
    if (message.role === "tool" && message.cleared && message.tool_call_id) {
      alreadyCleared.add(message.tool_call_id);
    }
  }
  const ids: string[] = [];
  for (const message of after) {
    if (
      message.role === "tool" &&
      message.cleared &&
      message.tool_call_id &&
      !alreadyCleared.has(message.tool_call_id)
    ) {
      ids.push(message.tool_call_id);
    }
  }
  return ids;
}

export type ClearSkipReason = "nothing eligible" | "below minimum reclaim";

/** Smallest reclaim a clear must reach before it is applied, for a run with this budget. */
export function minimumClearReclaimTokens(budgetTokens: number): number {
  return Math.floor(budgetTokens * CONTEXT_CLEAR_MIN_RECLAIM_RATIO);
}

/**
 * Why a proposed clear (deterministic or plugin-advised) should not be applied, or undefined
 * to apply it. A clear that reclaims less than `minimumClearReclaimTokens` is dropped whole,
 * so its small results stay verbatim and are stubbed together once enough have aged out.
 */
export function clearSkipReason(
  outcome: Pick<ClearToolResultsOutcome, "clearedCount" | "tokensReclaimed">,
  budgetTokens: number,
): ClearSkipReason | undefined {
  if (outcome.clearedCount === 0) {
    return "nothing eligible";
  }
  if (outcome.tokensReclaimed < minimumClearReclaimTokens(budgetTokens)) {
    return "below minimum reclaim";
  }
  return undefined;
}
