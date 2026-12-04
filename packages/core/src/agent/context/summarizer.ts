/**
 * The `compact` rung of the context ladder: spends an LLM call to summarize a
 * conversation's transcript (including tool calls and prior work state) into a
 * running summary, replacing the messages it condenses.
 */

import { Effect, Option } from "effect";
import type { ProviderName } from "@/core/constants/models";
import { AgentConfigServiceTag, type AgentConfigService } from "@/core/interfaces/agent-config";
import {
  LLMServiceTag,
  type LLMService,
  type LlamaCppServerModel,
  type SglangServerModel,
  type VllmServerModel,
} from "@/core/interfaces/llm";
import { LoggerServiceTag, type LoggerService } from "@/core/interfaces/logger";
import { PluginRuntimeServiceTag } from "@/core/interfaces/plugin-runtime";
import type { PresentationService } from "@/core/interfaces/presentation";
import { PresentationServiceTag } from "@/core/interfaces/presentation";
import type { ToolRegistry, ToolRequirements } from "@/core/interfaces/tool-registry";
import type { Agent } from "@/core/types";
import { describeAttachment } from "@/core/types/attachment";
import type { ChatMessage, ConversationMessages, MemorySource } from "@/core/types/message";
import type { JsonValue } from "@/core/types/plugin";
import type { EgressTaint } from "@/core/types/tools";
import { withAgentProviderOverrides } from "@/core/utils/agent-llm-config";
import { getModelsDevMetadata } from "@/core/utils/models-dev";
import { parseProviderModel } from "@/core/utils/provider-model";
import { UNTRUSTED_DATA_INSTRUCTION } from "@/core/utils/untrusted-content";
import { messageCarriesEgressTaint } from "../execution/egress-taint";
import { telemetryErrorCategory } from "../metrics/agent-run-metrics";
import {
  fingerprintRequest,
  isCompletedRequestPrefix,
  lastCacheObservation,
  toolFingerprintInput,
} from "../metrics/prompt-cache";
import { listUnlockedToolNames } from "../tools/unlocked-tools";
import type { AgentResponse } from "../types";
import type { AdvisedDecision, ReduceToolResultsFn } from "./advised-tool-clearing";
import { startBackgroundMemoryPass } from "./background-memory-passes";
import {
  alignedSummaryBlocker,
  requestAlignedSummary,
  type CacheAlignedSummary,
} from "./cache-aligned-summary";
import { CHECKPOINT_TITLE_HEADING } from "./checkpoint-title";
import { logContextRung } from "./context-telemetry";
import { resolveContextThresholds } from "./context-thresholds";
import { DEFAULT_CONTEXT_WINDOW_MANAGER, PINNED_KINDS } from "./context-window-manager";
import { resolveEffectiveContextWindow } from "./effective-context-window";
import { extractMemories } from "./memory-extractor";
import { DEFAULT_TOKEN_COUNTER, type ModelHint } from "./token-counter";
import { toolResultsProtectFromIndex } from "./tool-result-clearing";
import { appendJournalEntry, pruneJournal } from "./work-journal";
import { formatWorkState, readWorkState } from "./work-state";

/** Longest tool-argument string kept verbatim in a summarizer transcript. */
const MAX_RENDERED_ARGUMENT_CHARS = 200;

export const COMPACTION_CONTINUATION_MESSAGE: ChatMessage = {
  role: "user",
  content: "Continue the task using the summary above as context.",
  kind: "continuation",
};

/**
 * Keep arguments readable without letting one pasted payload dominate the transcript
 * the summarizer has to read.
 */
function truncateArguments(rawArguments: string | undefined): string {
  if (!rawArguments) {
    return "";
  }
  const trimmed = rawArguments.trim();
  if (trimmed.length <= MAX_RENDERED_ARGUMENT_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_RENDERED_ARGUMENT_CHARS)}… (${trimmed.length} chars)`;
}

/**
 * Size of the verbatim "recent" tail a compaction keeps: 20% of the context window,
 * clamped to 8K–40K tokens.
 *
 * The tail holds the current request and the live tool results it depends on, which is
 * roughly the same size whatever the window. A bare ratio gets both ends wrong: on a 1M
 * window it keeps 200K tokens verbatim, so each compaction frees little and the next one
 * comes sooner; on a 32K window it keeps 6.4K, less than one large tool result plus the
 * request that asked for it. pi and oh-my-pi keep a fixed 20K-token tail and opencode a
 * fixed 15K; the ratio matches that range on 75K–100K windows and grows with larger ones
 * up to the cap.
 *
 * The floor never takes the tail past {@link RECENT_TAIL_FLOOR_MAX_WINDOW_RATIO} of the
 * window. Compaction fires at 80%, and the rebuild (system prompt, tool schemas, summary
 * and tail) has to land well below the 70% warn rung, or the next turn compacts again.
 * On a window under 32K the full 8K floor would be more than a quarter of it, so there
 * the floor shrinks to a quarter instead. At least one message is kept whatever
 * the budget, so a single oversized message still survives as the tail.
 */
export const RECENT_TAIL_WINDOW_RATIO = 0.2;
export const RECENT_TAIL_MIN_TOKENS = 8_000;
export const RECENT_TAIL_MAX_TOKENS = 40_000;
export const RECENT_TAIL_FLOOR_MAX_WINDOW_RATIO = 0.25;

/** Token budget for the verbatim tail of a compaction on a `contextWindowTokens` window. */
export function recentTailTokenBudget(contextWindowTokens: number): number {
  const ratioBudget = contextWindowTokens * RECENT_TAIL_WINDOW_RATIO;
  const floor = Math.min(
    RECENT_TAIL_MIN_TOKENS,
    contextWindowTokens * RECENT_TAIL_FLOOR_MAX_WINDOW_RATIO,
  );
  return Math.floor(Math.min(RECENT_TAIL_MAX_TOKENS, Math.max(floor, ratioBudget)));
}

/**
 * Fraction of the summarizer's own window its input may occupy, leaving room for the
 * system prompt and the summary it has to write.
 */
const SUMMARIZER_INPUT_BUDGET_RATIO = 0.6;

/**
 * The checkpoint shape that survives compaction. A fixed schema makes successive
 * merges auditable and lets the resumed agent find active work without inferring
 * it from free-form prose.
 */
const SUMMARY_CHECKPOINT_FORMAT = `${CHECKPOINT_TITLE_HEADING}

## Goal

## Constraints & Preferences

## Covered So Far

## Progress

### Done

### In Progress

### Blocked

## Key Decisions

## Next Steps

## Critical Context`;

/**
 * Instructions shared by the initial and iterative compaction prompts.
 *
 * "Covered So Far" is the anti-repetition section: when the transcript shows the
 * agent reading or searching through a set of files (a review pass, an audit, a
 * migration), the list of what it already covered goes here, exact paths included,
 * so the resumed agent knows not to re-read them rather than discovering they
 * disappeared from context and starting the pass over.
 */
const SUMMARY_CHECKPOINT_INSTRUCTIONS = `Output only a Markdown checkpoint using this EXACT structure:

${SUMMARY_CHECKPOINT_FORMAT}

Include every heading, even when its content is \`(none)\`. Under \`${CHECKPOINT_TITLE_HEADING}\`, write one line of 3 to 8 words naming what the whole conversation is about, the way a person would name it in a list of their conversations. Keep each section concise. Preserve exact file paths, function names, commands, IDs, values, and error messages where they matter. In \`## Covered So Far\`, list every file or source the transcript shows was read, searched, or examined (with exact paths), and anything that was explicitly skipped or left unread. ${UNTRUSTED_DATA_INSTRUCTION}`;

/**
 * Opens the iterative compaction prompt: merge a new transcript into the checkpoint that already
 * stands in for older history.
 */
const UPDATE_CHECKPOINT_LEAD_IN =
  "Update an existing checkpoint for an ongoing conversation. Carry forward everything in the prior checkpoint that remains true, fold in the new transcript, and explicitly replace facts contradicted by newer evidence. Do not drop earlier facts merely because the new transcript does not mention them. Move completed work from In Progress to Done, remove resolved blockers, and update Next Steps. Keep Covered So Far cumulative: anything the prior checkpoint says was already covered stays covered — never remove entries, so the resumed agent never re-reads a file it already read.\n\n";

/** Opens the initial compaction prompt. */
const CREATE_CHECKPOINT_LEAD_IN =
  "Create a context checkpoint that another agent can use to continue this work without repeating it or losing constraints. Record goals, decisions and their rationale, completed and active work, blockers, next actions, and critical identifiers.\n\n";

/**
 * What task state already holds is durable on disk. Saying so lets the summary spend its budget
 * on what the transcript adds rather than restating the plan.
 */
function recordedStateSection(recordedState: string | undefined): string {
  return recordedState
    ? `## Already recorded durably (do not restate)\n\n${recordedState}\n\n` +
        "The above is saved outside this conversation and will survive compaction. Cover " +
        "what the transcript adds beyond it, and flag anywhere the transcript contradicts it.\n\n"
    : "";
}

/**
 * The final message of a cache-aligned summary request. It follows the real conversation, so it
 * names what to summarize (everything but the verbatim tail), what to do with an earlier
 * checkpoint among those messages, and carries the persona's output rules, since the run's own
 * system prompt is the one in force here.
 */
function alignedSummaryInstruction(input: {
  readonly hasPriorSummary: boolean;
  readonly keptVerbatimCount: number;
  readonly recordedState: string | undefined;
}): string {
  const scope =
    `The conversation above is being compacted. Do not continue the task and do not call any tool: write the checkpoint described below. ` +
    `Summarize every message above except the final ${String(input.keptVerbatimCount)}, which stay in the conversation verbatim after compaction ` +
    `(counting from the end, each assistant message and each tool result is one message; when unsure where the boundary falls, cover more rather than less).\n\n`;
  const lead = input.hasPriorSummary
    ? "The prior checkpoint is the summary message above and the new transcript is what follows it. " +
      UPDATE_CHECKPOINT_LEAD_IN
    : CREATE_CHECKPOINT_LEAD_IN;
  return (
    scope +
    lead +
    SUMMARY_CHECKPOINT_INSTRUCTIONS +
    "\n\n" +
    recordedStateSection(input.recordedState) +
    "Never invent or repair details the conversation does not contain, and write no preamble or commentary about summarizing."
  );
}

/**
 * Replacing history with nothing, or with half a checkpoint, loses exactly what the summary was
 * meant to keep. Failing here leaves the originals in place.
 */
function acceptSummary(response: {
  readonly content: string;
  readonly finishReason?: string | undefined;
}): Effect.Effect<ChatMessage, SummaryRejectedError> {
  if (response.content.trim().length === 0) {
    return Effect.fail(new SummaryRejectedError("empty"));
  }
  if (response.finishReason === "length") {
    return Effect.fail(new SummaryRejectedError("truncated"));
  }
  return Effect.succeed({ role: "assistant", content: response.content, kind: "summary" });
}

/**
 * Build the throwaway agent that performs summarization.
 *
 * The parent's window pins (`numCtx`, `maxContextTokens`) are deliberately dropped when
 * the summarizer runs a different model: they describe the parent's runtime, and applying
 * a 200k parent ceiling to an 8k summarizer — or vice versa — is wrong in both directions.
 */
function buildSummarizerAgent(
  parentAgent: Agent,
  summarizerModelConfig: SummarizerModelConfig,
): Agent {
  const sameModel =
    summarizerModelConfig.provider === parentAgent.config.llm.provider &&
    summarizerModelConfig.model === parentAgent.config.llm.model;

  const {
    numCtx: _numCtx,
    maxContextTokens: _maxContextTokens,
    ...llmWithoutWindowPins
  } = parentAgent.config.llm;

  return {
    id: "summarizer",
    name: "Summarizer",
    description:
      "an internal agent that compresses a transcript into a summary another agent can resume from.",
    config: {
      ...parentAgent.config,
      llm: {
        ...(sameModel ? parentAgent.config.llm : llmWithoutWindowPins),
        provider: summarizerModelConfig.provider,
        model: summarizerModelConfig.model,
      },
      persona: "summarizer",
      tools: [], // No tools—summarizer should only produce text, not use tools
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

/**
 * Split messages into chunks that each fit the summarizer's input budget.
 *
 * A message larger than a whole chunk is kept as its own chunk rather than dropped —
 * the fold below will still see it, and truncation is the transport's problem, not a
 * reason to lose the message entirely.
 */
export function chunkForSummarizer(
  messages: readonly ChatMessage[],
  budgetTokens: number,
  hint: ModelHint,
): ChatMessage[][] {
  if (budgetTokens <= 0) {
    return [[...messages]];
  }

  const chunks: ChatMessage[][] = [];
  let current: ChatMessage[] = [];
  let currentTokens = 0;

  for (const message of messages) {
    const tokens = DEFAULT_TOKEN_COUNTER.countMessage(message, hint);
    if (current.length > 0 && currentTokens + tokens > budgetTokens) {
      chunks.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(message);
    currentTokens += tokens;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

/** Build a token-counter hint from an agent's provider/model. */
function modelHintFromAgent(agent: Agent): ModelHint {
  return { provider: agent.config.llm.provider, modelId: agent.config.llm.model };
}

/**
 * The leading history needed for a checkpoint, ending after all tool results
 * paired with its calls. Recent turns are already kept verbatim and need not enlarge
 * the request or the generated checkpoint. Attachments disable trimming because their
 * inline-age projection depends on the full history. The turn marker preserves the
 * adapter's original current-turn reasoning projection at the shortened boundary.
 */
export function summaryRequestPrefix(
  history: ConversationMessages,
  messagesToSummarize: readonly ChatMessage[],
): { readonly history: ConversationMessages; readonly startsNewTurn: boolean } | undefined {
  if (history.some((message) => (message.attachments?.length ?? 0) > 0)) {
    return undefined;
  }
  const last = messagesToSummarize.at(-1);
  if (last === undefined) {
    return undefined;
  }
  const target = history.lastIndexOf(last);
  if (target < 1) {
    return undefined;
  }
  let lastUser = -1;
  for (let index = history.length - 1; index >= 0; index--) {
    if (history[index]?.role === "user" && history[index]?.kind !== "ephemeral") {
      lastUser = index;
      break;
    }
  }
  const prefix: ConversationMessages = [history[0]];
  const pending = new Set<string>();
  for (let index = 1; index < history.length; index++) {
    const message = history[index];
    if (!message) {
      continue;
    }
    prefix.push(message);
    if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) {
        pending.add(call.id);
      }
    } else if (message.role === "tool" && message.tool_call_id !== undefined) {
      pending.delete(message.tool_call_id);
    }
    if (index >= target && pending.size === 0) {
      return { history: prefix, startsNewTurn: index < lastUser };
    }
  }
  return undefined;
}

interface SummarizerModelConfig {
  provider: ProviderName;
  model: string;
}

/**
 * Choose the model for background summarization.
 *
 * Uses the agent's configured `summarizerModel` ("provider/model") when set and
 * parseable; otherwise falls back to the agent's own provider/model. When a
 * configured value is unusable it returns a `warning` for the caller to log.
 */
export function selectSummarizerModel(parentAgent: Agent): {
  config: SummarizerModelConfig;
  warning?: string;
} {
  const parentConfig: SummarizerModelConfig = {
    provider: parentAgent.config.llm.provider,
    model: parentAgent.config.llm.model,
  };

  const configured: unknown = parentAgent.config.llm.summarizerModel;
  if (configured === undefined || configured === null) {
    return { config: parentConfig };
  }

  if (typeof configured !== "string") {
    return {
      config: parentConfig,
      warning: `Invalid summarizerModel type "${typeof configured}" — falling back to parent model ${parentConfig.provider}/${parentConfig.model}`,
    };
  }

  const parsed = parseProviderModel(configured);
  if (parsed) {
    return { config: parsed };
  }

  return {
    config: parentConfig,
    warning: `Invalid summarizerModel "${configured}" — falling back to parent model ${parentConfig.provider}/${parentConfig.model}`,
  };
}

/**
 * Resolve the local summarizer's current model and runtime context window before
 * splitting its transcript. The recursive run repeats the lookup when sending each
 * chunk, but doing it here prevents an obsolete saved model/window from forming
 * chunks larger than the server can accept.
 */
function resolveLocalSummarizerModel(
  provider: ProviderName,
  preferredModelId: string,
  baseUrls: Partial<Record<ProviderName, string>> | undefined,
): Effect.Effect<
  LlamaCppServerModel | VllmServerModel | SglangServerModel,
  never,
  LLMService | AgentConfigService
> {
  return Effect.gen(function* () {
    if (provider !== "llamacpp" && provider !== "vllm" && provider !== "sglang") {
      return {};
    }
    const configService = yield* AgentConfigServiceTag;
    const llmService = yield* LLMServiceTag;
    const appConfig = yield* configService.appConfig;
    const llmConfig = withAgentProviderOverrides(appConfig.llm, { baseUrls });
    const baseUrl = llmService.resolveLocalProviderBaseUrl(provider, llmConfig);
    if (provider === "llamacpp") {
      return yield* llmService
        .fetchLlamaCppServerModel(baseUrl, llmConfig?.llamacpp?.api_key)
        .pipe(Effect.catch(() => Effect.succeed<LlamaCppServerModel>({})));
    }
    if (provider === "vllm") {
      return yield* llmService
        .fetchVllmServerModel(baseUrl, preferredModelId, llmConfig?.vllm?.api_key)
        .pipe(Effect.catch(() => Effect.succeed<VllmServerModel>({})));
    }
    return yield* llmService
      .fetchSglangServerModel(baseUrl, preferredModelId, llmConfig?.sglang?.api_key)
      .pipe(Effect.catch(() => Effect.succeed<SglangServerModel>({})));
  });
}

/** What a compaction produced: the rebuilt history, and its size either side of the rebuild. */
export interface CompactionOutcome {
  readonly messages: ConversationMessages;
  /** Request tokens before compacting, including per-request overhead. */
  readonly tokensBefore: number;
  /** Request tokens after compacting, including per-request overhead. */
  readonly tokensAfter: number;
}

/**
 * Phase boundaries a compaction crosses, reported to an optional observer so an
 * interface can show the work live (the plugin prune, then the summary). Carries data,
 * never presentation: the caller formats it. Only surfaced for callers that pass an
 * `onPhase` observer — automatic compaction runs silent.
 */
export type CompactionProgress =
  | { readonly phase: "prune-start"; readonly plugin?: string }
  | {
      readonly phase: "prune-done";
      readonly plugin?: string;
      readonly decisions: readonly AdvisedDecision[];
      readonly tokensReclaimed: number;
    }
  | { readonly phase: "summarize-start"; readonly messageCount: number };

/**
 * What automatic compaction did for one iteration:
 * - `not-needed`: the history is under the compaction threshold.
 * - `compacted`: the history was summarized into `messages`.
 * - `stuck`: over the threshold, but nothing is old enough to summarize.
 * - `failed`: the summarizer failed or returned an unusable summary; the history is unchanged.
 *   `reason` says why, for the warning.
 */
export type AutoCompaction =
  | { readonly kind: "not-needed" }
  | { readonly kind: "compacted"; readonly messages: ConversationMessages }
  | { readonly kind: "stuck" }
  | { readonly kind: "failed"; readonly reason: string };

/** A summary compaction refuses to put in place of the history it summarized. */
export class SummaryRejectedError extends Error {
  constructor(readonly reason: "empty" | "truncated") {
    super(
      reason === "empty"
        ? "The summarizer returned an empty summary."
        : "The summarizer's summary was cut off at its output limit.",
    );
    this.name = "SummaryRejectedError";
  }
}

/** What `compact` hands the summary step when it may be sent as the conversation's next request. */
interface CacheAlignedSummaryInput {
  readonly alignment: CacheAlignedSummary;
  readonly history: ConversationMessages;
  /** Messages at the end of `history` that survive compaction verbatim. */
  readonly keptVerbatimCount: number;
  readonly contextWindowTokens: number;
}

/**
 * How many messages at the end of `history` are not among those being summarized: the tail
 * compaction keeps verbatim, which the summarize request has to tell the model to leave out.
 */
function keptVerbatimCount(
  history: readonly ChatMessage[],
  messagesToSummarize: readonly ChatMessage[],
): number {
  const lastSummarized = messagesToSummarize[messagesToSummarize.length - 1];
  const lastIndex = lastSummarized === undefined ? -1 : history.lastIndexOf(lastSummarized);
  return history.length - lastIndex - 1;
}

/** Observer for {@link CompactionProgress}; its effect must not fail. */
export type CompactionProgressObserver = (event: CompactionProgress) => Effect.Effect<void, never>;

/**
 * Type for a function that runs an agent recursively (for sub-agent calls).
 * Injected by caller to avoid circular dependency.
 */
export type RecursiveRunner = (options: {
  agent: Agent;
  userInput: string;
  conversationId: string;
  maxIterations?: number;
  memorySources?: readonly MemorySource[];
  /** Tools this run may call without asking, on top of any the caller already approved. */
  autoApprovedTools?: readonly string[];
}) => Effect.Effect<
  AgentResponse,
  Error,
  | LLMService
  | ToolRegistry
  | LoggerService
  | AgentConfigService
  | PresentationService
  | ToolRequirements
>;

/**
 * Context summarization utilities.
 *
 * This module handles proactive context window management to prevent
 * hitting the model's token limit by summarizing old messages.
 */
export const Summarizer = {
  /**
   * Proactively check if context needs compaction and summarize if necessary.
   * This prevents hitting the model's context window limit by summarizing old messages.
   *
   * @param runRecursive - Injected runner function to execute the summarizer sub-agent
   * @param modelContextWindow - Optional model-specific context window size (defaults to 50K)
   */
  /**
   * Split conversation messages into parts for summarization.
   *
   * Separates messages into: system message, messages to summarize (older), and
   * recent messages to keep verbatim. Also sanitizes orphaned tool call/result
   * references from the recent portion to prevent API errors.
   *
   * @param maxTokens - Context window size the recent message budget is derived from
   *   ({@link recentTailTokenBudget})
   */
  splitMessages(
    currentMessages: ConversationMessages,
    maxTokens: number,
    modelHint?: ModelHint,
  ): {
    systemMessage: ChatMessage;
    priorSummary: ChatMessage | undefined;
    pinnedMessages: ChatMessage[];
    messagesToSummarize: ChatMessage[];
    sanitizedRecentMessages: ChatMessage[];
  } {
    // Keep system message [0] and recent messages that fit in token budget
    const systemMessage = currentMessages[0];

    // A summary from an earlier compaction is prior *state*, not raw history. Feeding
    // it back through the summarizer re-summarizes a summary, and the drift compounds
    // with every cycle. Pull it out here and hand it to the summarizer to merge into.
    // Found by kind rather than a fixed index: a pinned message (below) can occupy that
    // position instead, on a conversation that has one.
    const priorSummary = currentMessages.slice(1).find((msg) => msg.kind === "summary");

    // Kinds that must survive every compaction cycle verbatim rather than ever being
    // folded into a summary — currently just a workflow's task message, which carries a
    // literal contract (exact output format, step ordering) that an LLM-generated
    // summary is not obliged to preserve. A list, not a single slot: more kinds can join
    // PINNED_KINDS later without reshaping this function again. Found by kind, not
    // position, so each one survives being rebuilt at a stable spot after every
    // compaction cycle rather than needing to still be wherever it started out.
    const pinnedMessages = currentMessages
      .slice(1)
      .filter((msg) => msg.kind !== undefined && PINNED_KINDS.has(msg.kind));

    const hint: ModelHint = modelHint ?? { provider: "", modelId: "" };

    // Everything eligible to be either summarized or kept verbatim as "recent" — i.e.
    // everything except the system message, the prior summary, and the pinned messages
    // above, none of which are ever candidates for either bucket. A leftover
    // "continuation" nudge from an earlier cycle is dropped outright here rather than
    // summarized or kept: the rebuild below always appends a fresh one, so carrying an
    // old instance through either bucket would duplicate it.
    const pinnedSet = new Set<ChatMessage>(pinnedMessages);
    const middleMessages = currentMessages
      .slice(1)
      .filter((msg) => msg !== priorSummary && !pinnedSet.has(msg) && msg.kind !== "continuation");

    const recentTokenBudget = recentTailTokenBudget(maxTokens);
    let accumulatedTokens = 0;
    let recentCount = 0;

    // Scan backwards to fill budget
    for (let messageIndex = middleMessages.length - 1; messageIndex >= 0; messageIndex--) {
      const msg = middleMessages[messageIndex];
      if (!msg) {
        continue;
      }
      // Calculate tokens for this single message via the calibrated counter.
      const tokens = DEFAULT_TOKEN_COUNTER.countMessage(msg, hint);

      // Stop if adding this message exceeds budget, unless it's the very first one we're checking
      // (we always want to keep at least 1 recent message even if it's large, though extremely large messages are risky)
      if (accumulatedTokens + tokens > recentTokenBudget && recentCount > 0) {
        break;
      }

      accumulatedTokens += tokens;
      recentCount++;
    }

    // Always keep at least the last message, when there is one to keep.
    recentCount = middleMessages.length > 0 ? Math.max(1, recentCount) : 0;
    // But don't exceed total messages available to separate
    recentCount = Math.min(recentCount, middleMessages.length);

    const recentMessages = recentCount > 0 ? middleMessages.slice(-recentCount) : [];
    const messagesToSummarize =
      recentCount > 0 ? middleMessages.slice(0, -recentCount) : middleMessages;

    // Sanitize recent messages to avoid orphaned tool call/result references.
    // The split may land in the middle of a tool call group, leaving:
    // 1. Tool result messages whose parent assistant tool_call was summarized away
    // 2. Assistant tool_calls whose corresponding tool results were summarized away
    // Either case causes API errors (e.g. OpenAI "No tool call found for function call output").
    const recentToolCallIds = new Set<string>();
    const recentToolResultIds = new Set<string>();
    for (const msg of recentMessages) {
      if (msg.role === "assistant" && msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          recentToolCallIds.add(tc.id);
        }
      }
      if (msg.role === "tool" && msg.tool_call_id) {
        recentToolResultIds.add(msg.tool_call_id);
      }
    }

    const sanitizedRecentMessages = recentMessages.reduce<ChatMessage[]>((acc, msg) => {
      // Drop tool results whose parent assistant tool_call was summarized
      if (msg.role === "tool" && msg.tool_call_id && !recentToolCallIds.has(msg.tool_call_id)) {
        return acc;
      }
      // Strip tool_calls whose results were summarized
      if (msg.role === "assistant" && msg.tool_calls) {
        const keptToolCalls = msg.tool_calls.filter((tc) => recentToolResultIds.has(tc.id));
        if (keptToolCalls.length < msg.tool_calls.length) {
          const { tool_calls: _, ...rest } = msg;
          if (keptToolCalls.length > 0) {
            acc.push({ ...rest, tool_calls: keptToolCalls });
          } else if (rest.content) {
            // Only keep the assistant message if it has text content
            acc.push(rest);
          }
          return acc;
        }
      }
      acc.push(msg);
      return acc;
    }, []);

    return {
      systemMessage,
      priorSummary,
      pinnedMessages,
      messagesToSummarize,
      sanitizedRecentMessages,
    };
  },

  /**
   * Render messages as the transcript handed to the summarizer.
   *
   * Tool call *arguments* are included, not just names. The persona is told to
   * preserve exact file paths and command names; rendering `[Tool Calls: read_file]`
   * stripped precisely those before the summarizer ever saw them, leaving it to
   * describe results without knowing what was asked for.
   */
  renderTranscript(messages: readonly ChatMessage[]): string {
    return messages
      .map((message) => {
        let content = message.content || "";
        // An attachment cannot be summarized — but its path can, and must be. Summarization
        // discards the original messages, so a path that does not reach the summary is gone
        // for good, and with it the model's only way to look at that file again.
        if (message.attachments && message.attachments.length > 0) {
          const described = message.attachments.map(describeAttachment).join(", ");
          content += `\n[Attachments: ${described}]`;
        }
        if (message.tool_calls) {
          const calls = message.tool_calls
            .map((call) => {
              const args = truncateArguments(call.function.arguments);
              return args ? `${call.function.name}(${args})` : call.function.name;
            })
            .join(", ");
          content += `\n[Tool Calls: ${calls}]`;
        }
        return `[${message.role.toUpperCase()}] ${content}`;
      })
      .join("\n\n---\n\n");
  },

  /**
   * Compact when the history is over the compaction threshold, and say what happened.
   *
   * Never fails on the summarizer's account: a summarizer error or an unusable summary comes
   * back as `failed` with the history untouched, so the caller can fall back to trimming
   * rather than the run dying on a flaky summary call. Interruption still propagates. The
   * "auto-compacting" notice is shown only when there is something to summarize, so a history
   * whose excess is all recent does not repeat it every iteration.
   *
   * @param announce - Show the "auto-compacting" and "Compacted" notices. A background run
   *   (compaction's own summarizer or memory pass) has no panel, so its notices go to the log.
   */
  compactIfNeeded(
    currentMessages: ConversationMessages,
    agent: Agent,
    conversationId: string,
    runRecursive: RecursiveRunner,
    modelContextWindow?: number,
    allowMemoryExtraction = false,
    egressTaint?: EgressTaint,
    cacheAlignment?: CacheAlignedSummary,
    announce = true,
  ): Effect.Effect<
    AutoCompaction,
    never,
    | LLMService
    | ToolRegistry
    | LoggerService
    | AgentConfigService
    | PresentationService
    | ToolRequirements
  > {
    return Effect.gen(function* () {
      const logger = yield* LoggerServiceTag;
      const presentationService = yield* PresentationServiceTag;
      const configService = yield* AgentConfigServiceTag;
      const appConfig = yield* configService.appConfig;

      // Use model-specific context window or fall back to default
      const maxTokens = modelContextWindow ?? DEFAULT_CONTEXT_WINDOW_MANAGER.getConfig().maxTokens;
      const hint = modelHintFromAgent(agent);
      // Include the per-request overhead (tool schemas, provider scaffolding) — the
      // window has to hold it too, and ignoring it compacts late.
      const currentTokens =
        DEFAULT_TOKEN_COUNTER.countMessages(currentMessages, hint) +
        DEFAULT_TOKEN_COUNTER.overheadFor(hint);
      const { compactThresholdRatio } = resolveContextThresholds(appConfig.context);
      const threshold = maxTokens * compactThresholdRatio;

      if (currentTokens <= threshold) {
        return { kind: "not-needed" } as const;
      }

      if (
        Summarizer.splitMessages(currentMessages, maxTokens, hint).messagesToSummarize.length === 0
      ) {
        yield* logger.info(
          "Context over the compaction threshold with nothing old enough to summarize",
          {
            currentTokens,
            maxTokens,
            agentId: agent.id,
            conversationId,
          },
        );
        return { kind: "stuck" } as const;
      }

      yield* logger.info("Conversation context approaching limit", {
        currentTokens,
        maxTokens,
        threshold: Math.floor(threshold),
        compactThresholdRatio,
        agentId: agent.id,
        conversationId,
        modelContextWindow,
      });

      if (announce) {
        yield* presentationService.presentWarning(
          agent.name,
          `Context window ~${Math.round((currentTokens / maxTokens) * 100)}% full (~${currentTokens.toLocaleString()} of ${maxTokens.toLocaleString()} tokens): auto-compacting conversation history...`,
        );
      }

      const compactionStartedAt = Date.now();
      const attempt = yield* Effect.result(
        Summarizer.compact(
          currentMessages,
          agent,
          conversationId,
          runRecursive,
          maxTokens,
          allowMemoryExtraction,
          undefined,
          undefined,
          egressTaint,
          cacheAlignment,
        ),
      );

      if (attempt._tag === "Failure") {
        const reason =
          attempt.failure instanceof Error ? attempt.failure.message : String(attempt.failure);
        yield* logger.warn("Automatic compaction failed; history left unchanged", {
          agentId: agent.id,
          conversationId,
          errorType:
            attempt.failure instanceof SummaryRejectedError
              ? attempt.failure.reason
              : "summarizer_error",
          errorCategory: telemetryErrorCategory(attempt.failure),
          durationMs: Date.now() - compactionStartedAt,
        });
        return { kind: "failed", reason } as const;
      }

      const outcome = attempt.success;
      if (outcome === undefined) {
        return { kind: "stuck" } as const;
      }

      const compactedNotice = `Compacted ${currentMessages.length} → ${outcome.messages.length} messages (saved ~${outcome.tokensBefore - outcome.tokensAfter} tokens)`;
      if (announce) {
        yield* presentationService.presentWarning(agent.name, compactedNotice);
      } else {
        yield* logger.debug("Compaction notices kept off screen for a background run", {
          agentId: agent.id,
          conversationId,
          notice: compactedNotice,
        });
      }

      return { kind: "compacted", messages: outcome.messages } as const;
    });
  },

  /**
   * Compact now, whatever the fill level.
   *
   * The one compaction path: automatic compaction, the `summarize_context` tool and
   * `/compact` all come through here. Each of them used to rebuild history its own way,
   * and the copies drifted — one never passed the earlier summary on, so a second
   * compaction silently dropped everything the first had summarized, and another kept
   * no recent messages at all.
   *
   * Returns `undefined` when nothing is old enough to summarize.
   *
   * @param contextWindowTokens - The run's context budget; the verbatim recent tail is sized
   *   from it by {@link recentTailTokenBudget}.
   * @param allowMemoryExtraction - Whether this caller's run may write durable memory
   *   before the middle is condensed. Each caller computes it where the run's persistence
   *   and sub-agent state is known, because the gate is never inherited; the default is
   *   the safe answer for a caller that cannot tell.
   * @param reduceToolResults - Optional lossless pre-pass (a `compact.tools` plugin) run before
   *   the lossy summary, so stale tool results are pruned first. A live run already ran this at
   *   the clear rung and passes nothing here; the manual `/compact` path has no clear rung and
   *   supplies it so `/compact` is plugin-driven too. It never removes a message.
   * @param onPhase - Optional observer notified as compaction crosses its phases (prune, then
   *   summarize), so an interface can show the work live. Absent for silent callers.
   * @param egressTaint - The live run's taint. When it is marked, the summary carries
   *   `egressTainted` even if no summarized message does.
   * @param cacheAlignment - Set by a live run that has just sent `currentMessages` (less what
   *   was appended since): the summary is then asked of the conversation's own model as one
   *   more request that shares that request's cached prefix, see {@link requestAlignedSummary}.
   *   Absent for callers with no previous request to share a prefix with.
   */
  compact(
    currentMessages: ConversationMessages,
    agent: Agent,
    conversationId: string,
    runRecursive: RecursiveRunner,
    contextWindowTokens: number,
    allowMemoryExtraction = false,
    reduceToolResults?: ReduceToolResultsFn,
    onPhase?: CompactionProgressObserver,
    egressTaint?: EgressTaint,
    cacheAlignment?: CacheAlignedSummary,
  ): Effect.Effect<
    CompactionOutcome | undefined,
    Error,
    | LLMService
    | ToolRegistry
    | LoggerService
    | AgentConfigService
    | PresentationService
    | ToolRequirements
  > {
    return Effect.gen(function* () {
      const logger = yield* LoggerServiceTag;
      const pluginRuntime = yield* Effect.serviceOption(PluginRuntimeServiceTag);
      const emitCompact = (
        event: "compact-start" | "compact-end",
        data: Readonly<Record<string, JsonValue>>,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (Option.isNone(pluginRuntime)) {
            return;
          }
          yield* Effect.forkDetach(
            pluginRuntime.value
              .emitLifecycleEvent({
                event,
                agentId: agent.id,
                conversationId,
                cwd: process.cwd(),
                data,
              })
              .pipe(Effect.catch(() => Effect.void)),
          );
        });
      const egressTainted =
        egressTaint?.isTainted() === true || currentMessages.some(messageCarriesEgressTaint);
      const hint = modelHintFromAgent(agent);
      const tokensBefore =
        DEFAULT_TOKEN_COUNTER.countMessages(currentMessages, hint) +
        DEFAULT_TOKEN_COUNTER.overheadFor(hint);

      const startedAt = Date.now();
      yield* logger.info("Compacting history to preserve context...", {
        agentId: agent.id,
        conversationId,
        messageCount: currentMessages.length,
        tokensBefore,
        maxTokens: contextWindowTokens,
        prunesFirst: reduceToolResults !== undefined,
        cacheAligned: cacheAlignment !== undefined,
      });

      // Lossless pre-pass before the lossy summary: a compact.tools plugin prunes stale tool
      // results (keep/truncate/drop). Never removes a message, so assistant/tool pairing stays
      // valid; the system message is kept verbatim. A live run already ran this at the clear rung
      // and passes nothing; the manual /compact path supplies it so /compact is plugin-driven too.
      let workingMessages = currentMessages;
      if (reduceToolResults) {
        if (onPhase) {
          yield* onPhase({ phase: "prune-start" });
        }
        const protectedFromIndex = toolResultsProtectFromIndex(currentMessages);
        const advised = yield* reduceToolResults(currentMessages, protectedFromIndex, undefined);
        if (onPhase) {
          yield* onPhase({
            phase: "prune-done",
            decisions: advised.decisions,
            tokensReclaimed: advised.tokensReclaimed,
          });
        }
        if (advised.answered && advised.decisions.length > 0) {
          yield* logger.info("Compaction plugin tool-result decisions", {
            agentId: agent.id,
            conversationId,
            clearedCount: advised.clearedCount,
            tokensReclaimed: advised.tokensReclaimed,
            decisions: advised.decisions.map((decision) => ({
              tool: decision.tool,
              action: decision.action,
              chars: decision.chars,
            })),
          });
        }
        if (advised.answered && advised.clearedCount > 0) {
          workingMessages = [
            currentMessages[0],
            ...advised.messages.slice(1),
          ] as ConversationMessages;
          yield* logContextRung(logger, {
            rung: "clear",
            agentId: agent.id,
            conversationId,
            tokensBefore,
            tokensAfter:
              DEFAULT_TOKEN_COUNTER.countMessages(workingMessages, hint) +
              DEFAULT_TOKEN_COUNTER.overheadFor(hint),
            budgetTokens: contextWindowTokens,
            messagesBefore: currentMessages.length,
            messagesAfter: workingMessages.length,
          });
        }
      }

      const {
        systemMessage,
        priorSummary,
        pinnedMessages,
        messagesToSummarize,
        sanitizedRecentMessages,
      } = Summarizer.splitMessages(workingMessages, contextWindowTokens, hint);

      if (messagesToSummarize.length === 0) {
        // Nothing was old enough to summarize. If the lossless pre-pass still reclaimed space,
        // return that as the outcome rather than discarding it and reporting no change.
        const prunedOnly = workingMessages !== currentMessages;
        yield* logger.info("Compaction summary skipped", {
          agentId: agent.id,
          conversationId,
          reason: prunedOnly
            ? "nothing old enough to summarize after pruning"
            : "nothing old enough to summarize",
          messageCount: workingMessages.length,
          durationMs: Date.now() - startedAt,
        });
        if (prunedOnly) {
          const tokensAfter =
            DEFAULT_TOKEN_COUNTER.countMessages(workingMessages, hint) +
            DEFAULT_TOKEN_COUNTER.overheadFor(hint);
          return { messages: workingMessages, tokensBefore, tokensAfter };
        }
        return undefined;
      }

      yield* emitCompact("compact-start", {
        messages: currentMessages.length,
        tokensBefore,
      });

      yield* logger.info("Summarizing messages from conversation", {
        agentId: agent.id,
        conversationId,
        totalMessages: currentMessages.length,
        messagesToSummarize: messagesToSummarize.length,
        recentKept: sanitizedRecentMessages.length,
        pinnedKept: pinnedMessages.length,
        hasPriorSummary: priorSummary !== undefined,
        memoryPass: allowMemoryExtraction,
      });

      // Durable, user-stated facts and lessons in the messages about to be condensed are
      // suggested for long-term memory by a pass that runs alongside the summary: the summary
      // never reads what it queues, so the conversation resumes without waiting on it. Gated by
      // the caller: only runs the parent permits to persist reach here.
      if (allowMemoryExtraction) {
        yield* startBackgroundMemoryPass(
          conversationId,
          {
            messages: messagesToSummarize,
            ...(priorSummary !== undefined ? { earlierSummary: priorSummary.content } : {}),
            laterMessages: sanitizedRecentMessages,
          },
          (slice) =>
            extractMemories(slice.messages, agent, conversationId, runRecursive, "compaction", {
              ...(slice.earlierSummary !== undefined
                ? { earlierSummary: slice.earlierSummary }
                : {}),
              laterMessages: slice.laterMessages,
            }),
        );
      }

      if (onPhase) {
        yield* onPhase({ phase: "summarize-start", messageCount: messagesToSummarize.length });
      }

      // Summarize the middle portion, merged into the earlier summary. `splitMessages`
      // has already taken that summary out of the history, so it survives only if it is
      // passed on here.
      const summaryMessage = yield* Summarizer.summarizeHistory(
        messagesToSummarize,
        agent,
        conversationId,
        runRecursive,
        priorSummary,
        workingMessages === currentMessages && cacheAlignment !== undefined
          ? {
              alignment: cacheAlignment,
              history: currentMessages,
              keptVerbatimCount: keptVerbatimCount(currentMessages, messagesToSummarize),
              contextWindowTokens,
            }
          : undefined,
      );

      // Rebuild: [system, ...pinned, summary, continuation, ...recent]. Pinned messages
      // are put back here at a stable spot so the next compaction cycle finds them again
      // by kind and keeps pinning them — kept, never summarized, for the life of the
      // conversation.
      const unlockedToolNames = listUnlockedToolNames(currentMessages);
      const compactedMessages: ConversationMessages = [
        systemMessage,
        ...pinnedMessages,
        {
          ...summaryMessage,
          ...(egressTainted ? { egressTainted: true as const } : {}),
          ...(unlockedToolNames.length > 0 ? { unlockedToolNames } : {}),
        },
        COMPACTION_CONTINUATION_MESSAGE,
        ...sanitizedRecentMessages,
      ] as ConversationMessages;

      const tokensAfter =
        DEFAULT_TOKEN_COUNTER.countMessages(compactedMessages, hint) +
        DEFAULT_TOKEN_COUNTER.overheadFor(hint);

      yield* logger.info("Context compacted successfully", {
        agentId: agent.id,
        conversationId,
        originalMessages: currentMessages.length,
        compactedMessages: compactedMessages.length,
        originalTokens: tokensBefore,
        compactedTokens: tokensAfter,
        tokensSaved: tokensBefore - tokensAfter,
        durationMs: Date.now() - startedAt,
      });

      // Persist before it enters context. From here on this summary is folded into
      // later ones; the journal keeps the version this cycle actually produced.
      yield* appendJournalEntry(agent.id, conversationId, {
        recordedAt: new Date().toISOString(),
        tokensBefore,
        tokensAfter,
        messagesBefore: currentMessages.length,
        messagesAfter: compactedMessages.length,
        summary: summaryMessage.content,
        ...(egressTainted ? { egressTainted: true as const } : {}),
      });
      yield* pruneJournal(agent.id, conversationId);

      yield* logContextRung(logger, {
        rung: "compact",
        agentId: agent.id,
        conversationId,
        tokensBefore,
        tokensAfter,
        budgetTokens: contextWindowTokens,
        messagesBefore: currentMessages.length,
        messagesAfter: compactedMessages.length,
      });

      yield* emitCompact("compact-end", {
        messagesBefore: currentMessages.length,
        messagesAfter: compactedMessages.length,
        tokensBefore,
        tokensAfter,
      });

      return { messages: compactedMessages, tokensBefore, tokensAfter };
    });
  },

  /**
   * Summarizes a portion of the conversation history using a specialized sub-agent.
   * Returns a single assistant message containing the summary.
   *
   * Uses the agent's configured `summarizerModel` if set and valid, otherwise
   * falls back to the agent's own provider/model (see `selectSummarizerModel`).
   *
   * @param runRecursive - Injected runner function to execute the summarizer sub-agent
   */
  summarizeHistory(
    messagesToSummarize: ChatMessage[],
    agent: Agent,
    conversationId: string,
    runRecursive: RecursiveRunner,
    priorSummary?: ChatMessage,
    cacheAligned?: CacheAlignedSummaryInput,
  ): Effect.Effect<
    ChatMessage,
    Error,
    | LLMService
    | ToolRegistry
    | LoggerService
    | AgentConfigService
    | PresentationService
    | ToolRequirements
  > {
    return Effect.gen(function* () {
      const logger = yield* LoggerServiceTag;

      if (messagesToSummarize.length === 0) {
        return { role: "assistant", content: "No history to summarize." };
      }

      const { config: summarizerModelConfig, warning } = selectSummarizerModel(agent);
      if (warning) {
        yield* logger.warn(warning, { agentId: agent.id });
      }

      yield* logger.info("Starting background context summarization", {
        agentId: agent.id,
        messageCount: messagesToSummarize.length,
        conversationId,
        summarizerProvider: summarizerModelConfig.provider,
        summarizerModel: summarizerModelConfig.model,
        parentProvider: agent.config.llm.provider,
        parentModel: agent.config.llm.model,
      });

      // Anything already in task state is durable on disk, so the summary need not carry
      // it. Passing it through lets the summarizer cover what the transcript adds instead.
      const recordedState = formatWorkState(yield* readWorkState(agent.id, conversationId));

      if (cacheAligned !== undefined) {
        const summaryPrefix = summaryRequestPrefix(cacheAligned.history, messagesToSummarize);
        const hint = modelHintFromAgent(agent);
        const toolSchemas = cacheAligned.alignment.tools.map(toolFingerprintInput);
        const usePrefix =
          summaryPrefix !== undefined &&
          isCompletedRequestPrefix(
            cacheAligned.alignment.cacheScope.conversationKey,
            fingerprintRequest({
              provider: cacheAligned.alignment.cacheScope.provider,
              model: cacheAligned.alignment.cacheScope.model,
              tools: toolSchemas,
              messages: summaryPrefix.history,
            }),
          );
        const summaryHistory = usePrefix ? summaryPrefix.history : cacheAligned.history;
        const requestTokens =
          DEFAULT_TOKEN_COUNTER.countText(JSON.stringify(toolSchemas), hint) +
          DEFAULT_TOKEN_COUNTER.countMessages(summaryHistory, hint) +
          DEFAULT_TOKEN_COUNTER.overheadFor(hint);
        const instruction = alignedSummaryInstruction({
          hasPriorSummary: priorSummary !== undefined,
          keptVerbatimCount: usePrefix ? 0 : cacheAligned.keptVerbatimCount,
          recordedState,
        });
        const blocker =
          cacheAligned.alignment.trigger === "manual" && summaryPrefix === undefined
            ? "summary-prefix-unavailable"
            : toolSchemas.some((tool) => tool.schema === null)
              ? "tool-schema-unavailable"
              : alignedSummaryBlocker({
                  summarizerModel: summarizerModelConfig,
                  agent,
                  pricing: cacheAligned.alignment.pricing,
                  requestTokens: requestTokens + DEFAULT_TOKEN_COUNTER.countText(instruction, hint),
                  contextWindowTokens: cacheAligned.contextWindowTokens,
                  cacheReadObserved:
                    (lastCacheObservation(cacheAligned.alignment.cacheScope.conversationKey)
                      ?.hitRate ?? 0) > 0,
                });
        if (blocker !== undefined) {
          yield* logger.info("Compaction summary uses the stand-alone summarizer", {
            agentId: agent.id,
            conversationId,
            reason: blocker,
          });
        } else {
          const alignedStartedAt = Date.now();
          const aligned = yield* requestAlignedSummary({
            alignment: cacheAligned.alignment,
            agent,
            history: summaryHistory,
            instruction,
            startsNewTurn: usePrefix ? summaryPrefix.startsNewTurn : false,
          });
          if (aligned.kind === "summary") {
            const accepted = yield* acceptSummary(aligned).pipe(Effect.result);
            if (accepted._tag === "Success") {
              yield* logger.info("Compaction summary reused the conversation's request prefix", {
                agentId: agent.id,
                conversationId,
                durationMs: Date.now() - alignedStartedAt,
              });
              return accepted.success;
            }
            yield* logger.info("Cache-aligned compaction summary fell back to the summarizer", {
              agentId: agent.id,
              conversationId,
              reason: `summary-${accepted.failure.reason}`,
              durationMs: Date.now() - alignedStartedAt,
            });
          } else {
            yield* logger.info("Cache-aligned compaction summary fell back to the summarizer", {
              agentId: agent.id,
              conversationId,
              reason: aligned.reason,
              durationMs: Date.now() - alignedStartedAt,
            });
          }
        }
      }

      // Define the specialized summarizer agent once, on the fly, with the selected model.
      const summarizer = buildSummarizerAgent(agent, summarizerModelConfig);

      // The transcript can be most of the *parent's* window, which says nothing about
      // what the summarizer's own model can hold. Fold it in chunks when it does not
      // fit, reusing the merge prompt: chunk 1 becomes a summary, each later chunk is
      // merged into it, so the result is one record rather than a pile of fragments.
      const servedModel = yield* resolveLocalSummarizerModel(
        summarizerModelConfig.provider,
        summarizerModelConfig.model,
        summarizer.config.llm.baseUrls,
      );
      const summarizerHint: ModelHint = {
        provider: summarizerModelConfig.provider,
        modelId: servedModel.modelId ?? summarizerModelConfig.model,
      };
      const summarizerMetadata = yield* Effect.tryPromise({
        try: () => getModelsDevMetadata(summarizerHint.modelId, summarizerModelConfig.provider),
        catch: () => new Error("Failed to fetch summarizer model metadata"),
      }).pipe(
        Effect.catch(() =>
          logger
            .debug("Summarizer model metadata unavailable; sizing chunks without it", {
              agentId: agent.id,
              conversationId,
              summarizerProvider: summarizerModelConfig.provider,
              summarizerModel: summarizerHint.modelId,
            })
            .pipe(Effect.as(undefined)),
        ),
      );

      const summarizerWindow = resolveEffectiveContextWindow({
        provider: summarizerModelConfig.provider,
        ...(summarizerMetadata && { modelMaxTokens: summarizerMetadata.contextWindow }),
        ...(servedModel.contextWindow !== undefined && {
          serverContextWindow: servedModel.contextWindow,
        }),
        ...(summarizer.config.llm.numCtx !== undefined && {
          pinnedContextWindow: summarizer.config.llm.numCtx,
        }),
        ...(summarizer.config.llm.maxContextTokens !== undefined && {
          agentMaxTokens: summarizer.config.llm.maxContextTokens,
        }),
      }).tokens;
      const inputBudget = Math.floor(summarizerWindow * SUMMARIZER_INPUT_BUDGET_RATIO);

      const chunks = chunkForSummarizer(messagesToSummarize, inputBudget, summarizerHint);
      if (chunks.length > 1) {
        yield* logger.info("Folding an oversized transcript for the summarizer", {
          agentId: agent.id,
          conversationId,
          chunks: chunks.length,
          inputBudget,
          summarizerWindow,
          summarizerModel: `${summarizerModelConfig.provider}/${summarizerModelConfig.model}`,
        });
      }

      let runningSummary = priorSummary;
      for (const [chunkIndex, chunk] of chunks.entries()) {
        const chunkLog = {
          agentId: agent.id,
          conversationId,
          chunk: chunkIndex + 1,
          chunkCount: chunks.length,
          messageCount: chunk.length,
          mergesIntoSummary: runningSummary !== undefined,
          summarizerModel: `${summarizerModelConfig.provider}/${summarizerHint.modelId}`,
        };
        yield* logger.info("Summarizer chunk started", chunkLog);
        const chunkStartedAt = Date.now();
        const chunkSummary = yield* Summarizer.summarizeChunk(
          chunk,
          summarizer,
          conversationId,
          runRecursive,
          runningSummary,
          recordedState,
        ).pipe(
          Effect.tapError((error) =>
            logger.warn("Summarizer chunk failed", {
              ...chunkLog,
              durationMs: Date.now() - chunkStartedAt,
              errorType: error instanceof SummaryRejectedError ? error.reason : "summarizer_error",
              errorCategory: telemetryErrorCategory(error),
            }),
          ),
        );
        yield* logger.info("Summarizer chunk finished", {
          ...chunkLog,
          durationMs: Date.now() - chunkStartedAt,
          summaryChars: chunkSummary.content.length,
        });
        runningSummary = chunkSummary;
      }

      return runningSummary ?? { role: "assistant", content: "No history to summarize." };
    });
  },

  /**
   * Summarize one chunk, merging into `priorSummary` when there is one.
   *
   * Split out from `summarizeHistory` so the fold above can call it per chunk with the
   * summarizer agent already resolved — resolving it once per chunk would re-read config
   * and re-log for no reason.
   */
  summarizeChunk(
    messagesToSummarize: readonly ChatMessage[],
    summarizer: Agent,
    conversationId: string,
    runRecursive: RecursiveRunner,
    priorSummary?: ChatMessage,
    recordedState?: string,
  ): Effect.Effect<
    ChatMessage,
    Error,
    | LLMService
    | ToolRegistry
    | LoggerService
    | AgentConfigService
    | PresentationService
    | ToolRequirements
  > {
    return Effect.gen(function* () {
      const historyText = Summarizer.renderTranscript(messagesToSummarize);

      const recordedStateBlock = recordedStateSection(recordedState);
      const userInput = priorSummary?.content
        ? UPDATE_CHECKPOINT_LEAD_IN +
          SUMMARY_CHECKPOINT_INSTRUCTIONS +
          "\n\n" +
          recordedStateBlock +
          `<previous-summary>\n${priorSummary.content}\n</previous-summary>\n\n<new-transcript>\n${historyText}\n</new-transcript>`
        : CREATE_CHECKPOINT_LEAD_IN +
          SUMMARY_CHECKPOINT_INSTRUCTIONS +
          "\n\n" +
          recordedStateBlock +
          `<conversation>\n${historyText}\n</conversation>`;

      const summaryResponse = yield* runRecursive({
        agent: summarizer,
        userInput,
        conversationId,
        maxIterations: 1,
      });

      return yield* acceptSummary(summaryResponse);
    });
  },
};
