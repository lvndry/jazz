/**
 * ChatService implementation: drives an interactive chat session with an
 * agent — the message loop, slash-command dispatch, and session lifecycle
 * (persistence, working directory) glue live here.
 */

import {
  loadCommandApprovals,
  recordCommandApproval,
  removeCommandApproval,
  bumpPromotionThreshold,
  type CommandApprovals,
} from "@jazz/adapters/command-approval-tracker";
import { getOwnedGoal } from "@jazz/adapters/goals/goal-actions";
import {
  chargeLateGoalSpend,
  claimChatGoalTurn,
  settleChatGoalTurn,
} from "@jazz/adapters/goals/goal-worker";
import {
  ConversationChangedError,
  conversationRevision,
  EMPTY_CONVERSATION_REVISION,
  loadConversationOrNull,
  type ConversationRevision,
  type ConversationUiEntry,
  sameRevision,
  saveConversationApprovalMode,
  savedConversationRevision,
} from "@jazz/adapters/history/conversation-history-service";
import {
  ConversationBusyError,
  withConversationTurn,
} from "@jazz/adapters/history/conversation-lease";
import { moveConversationToAgent } from "@jazz/adapters/history/move-conversation";
import { makeFileRunStoreLayer } from "@jazz/adapters/storage/run-store";
import {
  DEFAULT_TOOL_RESULT_RETENTION_DAYS,
  openConversationKey,
  scheduleToolResultSweep,
} from "@jazz/adapters/tool-result-retention";
import { AgentRunner, type AgentRunnerOptions } from "@jazz/core/agent/agent-runner";
import {
  finishMemoryPassesBeforeExit,
  onMemoryPassesChange,
  runningMemoryPasses,
} from "@jazz/core/agent/context/background-memory-passes";
import { formatExchangeForNamer } from "@jazz/core/agent/conversation-title";
import { processDetachedCalls } from "@jazz/core/agent/detach/auto-detach";
import { carryEgressTaint } from "@jazz/core/agent/execution/egress-taint";
import { frameMidTurnUserMessage } from "@jazz/core/agent/execution/mid-turn-message";
import type { RunCost, RunSpendReport } from "@jazz/core/agent/metrics/agent-run-metrics";
import type { RunOutcome } from "@jazz/core/agent/run/park-signal";
import { createBlackboard } from "@jazz/core/agent/subagents/blackboard";
import {
  createSubagentSupervisor,
  subagentWakeMessage,
} from "@jazz/core/agent/subagents/supervisor";
import type { AgentResponse, ChatTurnOptions } from "@jazz/core/agent/types";
import { apiKeyHint } from "@jazz/core/constants/provider-env-vars";
import { AgentConfigServiceTag, type AgentConfigService } from "@jazz/core/interfaces/agent-config";
import type { AgentService } from "@jazz/core/interfaces/agent-service";
import type { ChatService, ChatSessionEnd } from "@jazz/core/interfaces/chat-service";
import {
  FileSystemContextServiceTag,
  type FileSystemContextService,
} from "@jazz/core/interfaces/fs";
import { JazzStateServiceTag, type JazzStateService } from "@jazz/core/interfaces/jazz-state";
import { JobQueueServiceTag } from "@jazz/core/interfaces/job-queue-service";
import { LLMServiceTag, type LLMService } from "@jazz/core/interfaces/llm";
import { LoggerServiceTag, type LoggerService } from "@jazz/core/interfaces/logger";
import { MCPServerManagerTag, type MCPServerManager } from "@jazz/core/interfaces/mcp-server";
import { type PersonaService } from "@jazz/core/interfaces/persona-service";
import { PluginRuntimeServiceTag } from "@jazz/core/interfaces/plugin-runtime";
import { type PresentationService } from "@jazz/core/interfaces/presentation";
import { TerminalServiceTag, type TerminalService } from "@jazz/core/interfaces/terminal";
import { type ToolRegistry, type ToolRequirements } from "@jazz/core/interfaces/tool-registry";
import { resolveDisplayConfig } from "@jazz/core/presentation/display-config";
import type { SkillService } from "@jazz/core/skills/skill-service";
import {
  type CapCheck,
  capWindowKey,
  checkSpendCaps,
  describeCapCheck,
} from "@jazz/core/spend/caps";
import { localDayKey, localMonthKey } from "@jazz/core/spend/ledger";
import type { ChatApprovalMode, DaemonConfig } from "@jazz/core/types/config";
import {
  GenerationInterruptedError,
  LLMAuthenticationError,
  LLMRateLimitError,
  LLMRequestError,
} from "@jazz/core/types/errors";
import type { Agent } from "@jazz/core/types/index";
import { type ChatMessage } from "@jazz/core/types/message";
import type { JsonValue, LifecycleEventId } from "@jazz/core/types/plugin";
import type { AutoApprovePolicy } from "@jazz/core/types/tools";
import { generateConversationId } from "@jazz/core/utils/conversation-id";
import { toError } from "@jazz/core/utils/errors";
import { isRetryableLLMError } from "@jazz/core/utils/llm-error";
import { conversationLogGroup } from "@jazz/core/utils/log-group";
import { getJazzHomeDirectory } from "@jazz/core/utils/paths";
import { reportProgramCwd } from "@jazz/core/utils/program-status";
import { storageSafeSegment } from "@jazz/core/utils/storage-id";
import type { WorkflowService } from "@jazz/core/workflows/workflow-service";
import chalk from "chalk";
import { Effect, Fiber, FileSystem, Layer, Option } from "effect";
import {
  chatModeForPolicy,
  lastUsedChatMode,
  policyForChatMode,
  rememberLastUsedChatMode,
  startingChatMode,
} from "@/cli/chat/approval-mode";
import { reasoningEffortLabel } from "@/cli/helpers/reasoning";
import {
  attachPaneStateReporting,
  detachPaneStateReporting,
} from "@/cli/integrations/pane-state-registry";
import {
  hydrateInputHistoryFromMessages,
  hydrateTranscriptFromHistory,
  hydrateTranscriptFromUiEntries,
} from "@/cli/ui/hydrate-transcript";
import { resolveLocalModelHosts } from "@/cli/ui/local-model-hosts";
import { followUpCount, sendsQueueUnprompted } from "@/cli/ui/message-queue";
import { backgroundItems } from "@/cli/ui/models/background-work";
import { store } from "@/cli/ui/store";
import { announcePendingSuggestions } from "./chat/announce-pending-suggestions";
import { classifyChatInput } from "./chat/chat-input";
import { handleSpecialCommand, isCommandInput, parseSpecialCommand } from "./chat/commands";
import {
  announceGoalTurn,
  announceWaitingGoals,
  goalLayers,
  offerGoalHandoffs,
  offerProposedGoals,
  pauseOnExit,
  settledHere,
} from "./chat/commands/goal";
import { announceAgentSwitch } from "./chat/commands/handler";
import { commandPanelTerminal, runsImmediately } from "./chat/commands/immediate";
import { snapshotMemoryState } from "./chat/commands/learn";
import { announceWaitingLoops } from "./chat/commands/loop";
import {
  confirmSessionLimitOverage,
  estimateSessionCostUSD,
  findExceededSessionLimits,
  addRetryWasteToSession,
} from "./chat/commands/session-limits";
import type {
  CommandContext,
  CommandResult,
  SessionLimits,
  SessionUsage,
} from "./chat/commands/types";
import {
  attachConversation,
  awaitOwedDelivery,
  chatDeliveryOutcome,
  claimOwedDelivery,
  detachConversation,
  type ConversationDelivery,
} from "./chat/conversation-deliveries";
import {
  createDetachedResultInbox,
  detachedResultsMessage,
  detachedResultsNotice,
  pushWhileOpen,
  stoppedDetachedMessage,
} from "./chat/detached-results";
import { announceMemoryPassNotice } from "./chat/memory-pass-notices";
import { inlineMentionedTextFiles } from "./chat/mentioned-files";
import {
  nameConversationInDetachedProcess,
  nameSavedConversation,
  namingFailureReason,
  shouldNameConversation,
} from "./chat/name-conversation";
import { persistConversationIfNeeded, shouldSaveTurn } from "./chat/persist-conversation";
import { reflectInBackground } from "./chat/reflect-in-background";
import { registerExtensionCommands } from "./chat/register-extension-commands";
import {
  initializeSession,
  logMessageToSession,
  setupAgent,
  updateWorkingDirectoryInStore,
} from "./chat/session";
import { chatTabTitle } from "./chat/tab-title";
import { causeTypeOf, errorTypeOf } from "./utils/error-type";

/**
 * Chat service implementation for managing interactive chat sessions with AI agents
 */
/**
 * Most messages kept between chat turns. The agent's own ContextWindowManager handles per-turn
 * trimming with tool-call integrity; this outer cap only stops the between-turn array from
 * growing without limit.
 */
export const MAX_CHAT_HISTORY_MESSAGES = 2000;

/** Shown when a conversation opens in yolo mode it was last in, or a switch changes the mode. */
const YOLO_CONVERSATION_NOTICE =
  "This conversation is in yolo mode: tool calls run without asking. Shift+Tab switches to safe mode.";
const SAFE_CONVERSATION_NOTICE =
  "This conversation is in safe mode: high-risk tool calls ask first.";

/** How often the footer re-reads this conversation's unfinished waits and jobs from disk. */
const BACKGROUND_WORK_POLL_INTERVAL_MS = 3000;

/** The newest compaction checkpoint in `messages`, scanning back from the end. */
function latestCheckpoint(messages: readonly ChatMessage[]): ChatMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.kind === "summary") {
      return message;
    }
  }
  return undefined;
}

/** The newest `limit` messages, still marked as having read external content if any dropped one was. */
export function capChatHistory(
  history: readonly ChatMessage[],
  limit: number = MAX_CHAT_HISTORY_MESSAGES,
): ChatMessage[] {
  if (history.length <= limit) {
    return [...history];
  }
  return carryEgressTaint(history.slice(0, -limit), history.slice(-limit));
}

/**
 * What to tell the user once a transient LLM error has used up its retries. Only a failure with
 * no response at all is a connectivity problem; a provider that answered 2xx or 5xx was reached.
 */
export function exhaustedRetryLines(
  error: LLMRequestError,
  cleanMessage: string,
): ReadonlyArray<{ readonly level: "warn" | "log"; readonly text: string }> {
  if (error.unreadableResponse === true) {
    return [
      {
        level: "warn",
        text: `The provider answered, but Jazz couldn't read its response (retries exhausted): ${cleanMessage}`,
      },
      {
        level: "log",
        text: "   The server is reachable. Its response format may not match what Jazz expects; check the server's version and model settings.",
      },
    ];
  }
  if (error.statusCode !== undefined && error.statusCode >= 500) {
    return [
      { level: "warn", text: `The LLM API kept failing (retries exhausted): ${cleanMessage}` },
      { level: "log", text: "   The provider is having trouble. Try again in a moment." },
    ];
  }
  return [
    { level: "warn", text: `Could not reach the LLM API (retries exhausted): ${cleanMessage}` },
    { level: "log", text: "   Check your network connection and try again." },
  ];
}

export class ChatServiceImpl implements ChatService {
  constructor(private readonly configPath?: string) {}

  startChatSession(
    agent: Agent,
    options?: {
      stream?: boolean;
      conversationId?: string;
      initialHistory?: ChatMessage[];
      initialUiTranscript?: readonly ConversationUiEntry[];
      /** The approval mode the resumed conversation was last in. */
      initialApprovalMode?: ChatApprovalMode;
      initialMessage?: string;
      maxIterations?: number;
      maxSubagentIterations?: number;
      ephemeral?: boolean;
    },
  ): Effect.Effect<
    ChatSessionEnd,
    never,
    | TerminalService
    | LoggerService
    | FileSystemContextService
    | FileSystem.FileSystem
    | AgentConfigService
    | JazzStateService
    | ToolRegistry
    | AgentService
    | LLMService
    | PresentationService
    | MCPServerManager
    | ToolRequirements
    | SkillService
    | WorkflowService
    | PersonaService
  > {
    const configPath = this.configPath;
    /** Leaves the conversation this chat holds; run however the session ends, interrupts too. */
    let releaseConversation: Effect.Effect<void> = Effect.void;
    /**
     * Hands every title namer still running to a detached process; run however the session ends,
     * interrupts and signals too, so a pending title is never lost.
     */
    let handOffPendingTitleNamings: Effect.Effect<void> = Effect.void;
    let stopShowingMemoryPasses: () => void = () => {};
    return Effect.gen(function* () {
      const terminal = yield* TerminalServiceTag;
      const logger = yield* LoggerServiceTag;

      let conversationId: string = options?.conversationId ?? generateConversationId();

      // Logs and todos are keyed by the conversation, so this is re-pointed whenever the
      // conversation changes rather than bound once for the whole sitting.
      yield* logger.setLogGroup(conversationLogGroup(agent.id, conversationId));
      /**
       * A plain callback runs its effect in a fresh fiber, which carries no log scope; this
       * points that fiber at the open conversation's log so its lines do not land in jazz.log.
       */
      const inConversationLog = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.andThen(logger.setLogGroup(conversationLogGroup(agent.id, conversationId)), effect);

      // Initialize session before the loop
      const fileSystemContext = yield* FileSystemContextServiceTag;
      yield* initializeSession(agent, conversationId).pipe(
        Effect.catch(() =>
          Effect.gen(function* () {
            yield* logger.error("Session initialization error");
          }),
        ),
      );

      // The interface needs to know which conversation it is showing so history search can
      // be narrowed to it. Set here and wherever the id changes, so the two never drift.
      store.setCurrentConversation({ agentId: agent.id, conversationId });

      // When this chat runs inside a tiling workspace that embeds agents
      // (Herdr and the like), mirror its state to that product. Deliberately
      // one line: discovery, wiring, and pane release live in the pane-state
      // registry, and outside such a workspace this is a no-op.
      attachPaneStateReporting(store);

      updateWorkingDirectoryInStore(
        agent.id,
        conversationId,
        fileSystemContext,
        store.setWorkingDirectory,
      );

      // Agent setup phase: Connect to MCP servers and register tools before first message
      // Errors are handled gracefully inside setupAgent - conversation continues even if some MCPs fail
      yield* setupAgent(agent, conversationId);

      yield* registerExtensionCommands(agent.id);

      const configService = yield* AgentConfigServiceTag;
      const appConfig = yield* configService.appConfig;
      const llmService = yield* LLMServiceTag;
      const reasoning = reasoningEffortLabel(agent.config.llm.reasoning);
      store.resetRunStats({
        agentName: agent.name,
        provider: agent.config.llm.provider,
        model: agent.config.llm.model,
        ...(reasoning === undefined ? {} : { reasoning }),
        localModelHosts: resolveLocalModelHosts(llmService, appConfig.llm),
      });

      const ephemeral = options?.ephemeral === true;

      scheduleToolResultSweep({
        jazzHomes: () => [getJazzHomeDirectory()],
        retentionDays: () =>
          appConfig.history?.toolResultRetentionDays ?? DEFAULT_TOOL_RESULT_RETENTION_DAYS,
        openConversations: () =>
          new Set([
            openConversationKey(storageSafeSegment(agent.id), storageSafeSegment(conversationId)),
          ]),
        logger: {
          debug: (message, fields) => void Effect.runFork(logger.debug(message, fields)),
          warn: (message, fields) => void Effect.runFork(logger.warn(message, fields)),
        },
      });

      let chatActive = true;
      store.setMemoryPassesRunning(runningMemoryPasses().length);
      stopShowingMemoryPasses = onMemoryPassesChange((passes) =>
        store.setMemoryPassesRunning(passes.length),
      );
      const jobQueueOption = yield* Effect.serviceOption(JobQueueServiceTag);
      if (Option.isSome(jobQueueOption) && !ephemeral) {
        const jobQueue = jobQueueOption.value;
        const fileSystemForWatch = yield* FileSystem.FileSystem;
        store.setBackgroundCancelHandler((batchId) => {
          void Effect.runPromise(
            jobQueue.cancelBatch(agent.id, batchId).pipe(
              Effect.andThen(jobQueue.listActiveBatches(agent.id)),
              Effect.tap((batches) =>
                Effect.sync(() =>
                  store.setBackgroundItems(backgroundItems(batches, conversationId)),
                ),
              ),
              Effect.ignore,
              Effect.provideService(FileSystem.FileSystem, fileSystemForWatch),
            ),
          );
        });
        yield* Effect.gen(function* () {
          while (chatActive) {
            const batches = yield* jobQueue.listActiveBatches(agent.id).pipe(
              Effect.catch((error) =>
                logger
                  .debug("Background work poll failed; showing none", {
                    conversationId,
                    errorType: errorTypeOf(error),
                  })
                  .pipe(Effect.as([])),
              ),
            );
            store.setBackgroundItems(backgroundItems(batches, conversationId));
            yield* Effect.sleep(BACKGROUND_WORK_POLL_INTERVAL_MS);
          }
          store.setBackgroundItems([]);
          store.setBackgroundCancelHandler(null);
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystemForWatch),
          Effect.forkDetach,
        );
      }
      // What comes back to this conversation later (a finished wait, a due wake trigger) runs
      // here, in front of the user, while the chat has it open. A piped chat cannot be woken
      // between lines, so its conversation is left to the unattended deliverers.
      const takesDeliveries = !ephemeral && terminal.isInteractive;
      let attached: { agentId: string; conversationId: string } | undefined;
      const attachTo = (nextConversationId: string): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (
            !takesDeliveries ||
            (attached?.agentId === agent.id && attached.conversationId === nextConversationId)
          ) {
            return;
          }
          if (attached !== undefined) {
            yield* detachConversation(attached.agentId, attached.conversationId);
          }
          attached = { agentId: agent.id, conversationId: nextConversationId };
          yield* attachConversation(agent.id, nextConversationId);
        });
      releaseConversation = Effect.suspend(() => {
        const leaving = attached;
        attached = undefined;
        return leaving === undefined
          ? Effect.void
          : detachConversation(leaving.agentId, leaving.conversationId);
      });
      yield* attachTo(conversationId);

      // The chat's sub-agents keep working after the turn that started them, and finishing while
      // the chat waits for the user starts a turn. They belong to one conversation: leaving it
      // or ending the session stops them.
      let subagents = yield* createSubagentSupervisor({ outlivesRuns: true });
      let blackboard = createBlackboard();
      /**
       * What goal turns' sub-agents spent after their turn, held until the chat is between turns:
       * writing it to the goal while a turn settles would make that settle conflict.
       */
      const lateGoalSpend: { readonly goalId: string; readonly spend: RunCost }[] = [];
      const chargeHeldGoalSpend = Effect.suspend(() =>
        Effect.forEach(
          lateGoalSpend.splice(0),
          ({ goalId, spend }) =>
            goalLayers(chargeLateGoalSpend(goalId, spend)).pipe(
              Effect.catch((error) =>
                logger.warn("Could not add late sub-agent spend to the goal", {
                  conversationId,
                  goalId,
                  errorType: errorTypeOf(error),
                }),
              ),
            ),
          { discard: true },
        ),
      );
      const stopBackgroundWork = Effect.gen(function* () {
        const live = subagents.liveCount();
        yield* subagents.close();
        yield* chargeHeldGoalSpend;
        if (live > 0) {
          yield* terminal.warn(
            `Stopped ${String(live)} sub-agent${live === 1 ? "" : "s"} that ${live === 1 ? "was" : "were"} still working.`,
          );
        }
        const detachedCommands = processDetachedCalls.running();
        if (detachedCommands.length > 0) {
          yield* processDetachedCalls.stopAll();
          yield* terminal.warn(
            `Stopped ${String(detachedCommands.length)} background command${detachedCommands.length === 1 ? "" : "s"} that ${detachedCommands.length === 1 ? "was" : "were"} still running: ${detachedCommands.map((entry) => entry.description).join("; ")}`,
          );
        }
      });
      let conversationHistory: ChatMessage[] = options?.initialHistory ?? [];
      /** Detached calls already closed out in a saved history, so leaving twice notes each once. */
      const closedOutDetachedCalls = new Set<string>();
      let detachedResults = createDetachedResultInbox();
      let acceptingDetachedResults = true;
      /**
       * Ends the conversation being left honestly: each background command still running is
       * stopped by the caller next, so its history gets a stopped result in place of the
       * "still running" placeholder the model was last given.
       */
      const closeOutRunningDetached = Effect.gen(function* () {
        acceptingDetachedResults = false;
        const finished = detachedResults.take();
        if (finished.length > 0) {
          conversationHistory = [
            ...conversationHistory,
            { role: "user", content: detachedResultsMessage(finished) },
          ];
        }
        const running = processDetachedCalls
          .running()
          .filter((entry) => !closedOutDetachedCalls.has(entry.toolCallId));
        if (running.length === 0) {
          return;
        }
        for (const entry of running) {
          closedOutDetachedCalls.add(entry.toolCallId);
        }
        conversationHistory = [...conversationHistory, stoppedDetachedMessage(running)];
        yield* logger.debug(
          "Closed the history of a conversation with stopped background commands",
          {
            conversationId,
            stopped: running.length,
          },
        );
      });
      let historyCompactedSinceLastTurn = false;
      // The saved transcript this session builds on. Every save names it, so the session can
      // only replace history it has read; a log saved elsewhere since makes the save fork.
      let savedRevision: ConversationRevision = conversationRevision(conversationHistory);
      let conversationTitle = ephemeral
        ? undefined
        : (yield* loadConversationOrNull(agent.id, conversationId))?.title;
      /** Conversations the title namer started for this session, so each is named once. */
      const titleNamedConversationIds = new Set<string>();
      /**
       * Namers still running, by conversation; `/new` can start one while another is in flight.
       * Each is handed to a detached process if the chat closes first.
       */
      const pendingTitleNamings = new Map<
        string,
        { readonly agentId: string; readonly fiber: Fiber.Fiber<void> }
      >();
      handOffPendingTitleNamings = Effect.gen(function* () {
        const unfinishedNamings = [...pendingTitleNamings.entries()];
        pendingTitleNamings.clear();
        for (const [namedConversationId, naming] of unfinishedNamings) {
          yield* Fiber.interrupt(naming.fiber);
          yield* nameConversationInDetachedProcess(naming.agentId, namedConversationId, configPath);
        }
      }).pipe(Effect.provideService(LoggerServiceTag, logger));
      const showTabTitle = () => terminal.setTitle(chatTabTitle(agent.name, conversationTitle));
      yield* showTabTitle();

      /** The compaction checkpoint the shown title already reflects. */
      let titledCheckpoint = latestCheckpoint(conversationHistory);
      /**
       * A compaction checkpoint renames a conversation nobody named by hand. When one is new since
       * the title was last read, re-read the saved title, which applies that precedence, and show
       * it in the tab.
       */
      const showTitleAfterCompaction = Effect.gen(function* () {
        const checkpoint = latestCheckpoint(conversationHistory);
        if (ephemeral || checkpoint === undefined || checkpoint === titledCheckpoint) {
          return;
        }
        titledCheckpoint = checkpoint;
        const saved = yield* loadConversationOrNull(agent.id, conversationId).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        );
        if (saved?.title === undefined || saved.title === conversationTitle) {
          return;
        }
        conversationTitle = saved.title;
        yield* logger.debug("Conversation retitled by compaction", { conversationId });
        yield* showTabTitle();
      });

      /**
       * Name a new conversation from its first answered exchange without holding up the next
       * prompt, then show the title in the terminal tab. A person's `/rename` still wins, and a
       * later compaction checkpoint's title replaces this one.
       */
      const nameConversationInBackground = (namedConversationId: string) =>
        Effect.gen(function* () {
          titleNamedConversationIds.add(namedConversationId);
          const namedAgentId = agent.id;
          yield* logger.debug("Naming conversation", { conversationId: namedConversationId });
          const fiber = yield* Effect.forkDetach(
            nameSavedConversation(agent, namedConversationId).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.flatMap((naming) => {
                if (naming.kind === "skipped") {
                  if (naming.reason === "not-saved") {
                    titleNamedConversationIds.delete(namedConversationId);
                  }
                  return Effect.void;
                }
                const sideCostUSD = naming.spend.costUSD;
                if (sideCostUSD !== undefined && conversationId === namedConversationId) {
                  sessionUsage = {
                    ...sessionUsage,
                    sideCostUSD: (sessionUsage.sideCostUSD ?? 0) + sideCostUSD,
                  };
                }
                const title = naming.title;
                if (title === undefined || conversationId !== namedConversationId) {
                  return Effect.void;
                }
                conversationTitle = title;
                return showTabTitle();
              }),
              Effect.catch((error) =>
                logger.debug("Conversation left unnamed", {
                  conversationId: namedConversationId,
                  reason: namingFailureReason(error),
                }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  pendingTitleNamings.delete(namedConversationId);
                }),
              ),
            ),
          );
          pendingTitleNamings.set(namedConversationId, { agentId: namedAgentId, fiber });
        });

      // Notify enabled plugins of chat lifecycle events (a Warp-style notifier rides these).
      // Fire-and-forget and fail-open so a plugin can never delay or break the loop.
      const emitLifecycle = (
        event: LifecycleEventId,
        data?: Readonly<Record<string, JsonValue>>,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          const runtimeOption = yield* Effect.serviceOption(PluginRuntimeServiceTag);
          if (Option.isNone(runtimeOption)) {
            return;
          }
          yield* runtimeOption.value.emitLifecycleEvent({
            event,
            agentId: agent.id,
            conversationId,
            cwd: process.cwd(),
            ...(data !== undefined ? { data } : {}),
          });
        }).pipe(
          Effect.catch((error) =>
            logger.warn("Plugin lifecycle event failed", {
              event,
              conversationId,
              errorType: errorTypeOf(error),
            }),
          ),
          Effect.forkDetach,
          Effect.asVoid,
        );

      yield* emitLifecycle("session-start");
      // Recall always draws from the saved model history, whichever transcript
      // repaints the screen. A fresh conversation seeds an empty list so it
      // does not leak the previous session's recall.
      // A saved snapshot repaints the screen even when empty (`/clear` saved it so); only a
      // conversation that never saved scrollback is repainted from its messages.
      if (options?.initialUiTranscript !== undefined) {
        hydrateTranscriptFromUiEntries(options.initialUiTranscript, `${conversationId}:main`);
      } else if (conversationHistory.length > 0) {
        hydrateTranscriptFromHistory(conversationHistory, `${conversationId}:main`);
      }
      hydrateInputHistoryFromMessages(conversationHistory);
      let pendingSuggestionCount = 0;
      if (!ephemeral) {
        pendingSuggestionCount = yield* announcePendingSuggestions().pipe(
          Effect.catchCause((cause) =>
            logger
              .warn("Could not check pending memory suggestions", {
                conversationId,
                errorType: causeTypeOf(cause),
              })
              .pipe(Effect.as(pendingSuggestionCount)),
          ),
        );
      }
      const memoryAtSessionStart = ephemeral
        ? undefined
        : yield* snapshotMemoryState().pipe(
            Effect.catchCause((cause) =>
              logger
                .warn("Could not snapshot memory at session start; /memory diff is unavailable", {
                  conversationId,
                  errorType: causeTypeOf(cause),
                })
                .pipe(Effect.as(undefined)),
            ),
          );
      if (!ephemeral && conversationHistory.length > 0) {
        yield* announceWaitingGoals(conversationId).pipe(Effect.ignore);
        yield* announceWaitingLoops(conversationId).pipe(Effect.ignore);
      }
      let loggedMessageCount = 0;
      let sessionUsage: SessionUsage = { requests: 0, promptTokens: 0, completionTokens: 0 };
      let sessionTurnCount = 0;
      /** Spend caps already warned about this session, by window, so each warns once. */
      const warnedSpendCaps = new Set<string>();
      let sessionLimits: SessionLimits =
        appConfig.chat?.defaultCostLimitUSD !== undefined
          ? { maxCostUSD: appConfig.chat.defaultCostLimitUSD }
          : {};
      const jazzState = yield* JazzStateServiceTag;
      const lastUsedApprovalMode = yield* lastUsedChatMode();
      const initialApprovalMode = startingChatMode(
        { recorded: options?.initialApprovalMode, lastUsed: lastUsedApprovalMode },
        appConfig.chat,
      );
      let autoApprovePolicy: AutoApprovePolicy = policyForChatMode(initialApprovalMode);
      yield* logger.info("Chat session started", {
        agentId: agent.id,
        conversationId,
        resumed: conversationHistory.length > 0,
        historyMessages: conversationHistory.length,
        ephemeral,
        interactive: terminal.isInteractive,
        takesDeliveries,
        hasInitialMessage: options?.initialMessage !== undefined,
        approvalMode: initialApprovalMode,
        recordedApprovalMode: options?.initialApprovalMode ?? null,
        lastUsedApprovalMode: lastUsedApprovalMode ?? null,
        configuredDefaultApprovalMode: appConfig.chat?.defaultApprovalMode ?? null,
      });
      let autoApprovedCommands: string[] = [];
      const autoApprovedTools: string[] = [];
      const sessionStartedAt = new Date();
      let startedAt = sessionStartedAt.toISOString();

      /** What the turn under way has done so far, saved if the session is torn down mid-turn. */
      let inFlightTranscript: readonly ChatMessage[] | undefined;
      const reportedSaveFailures = new Set<string>();
      /**
       * Save this conversation for /resume. A failure is logged every time and shown once per
       * distinct error, so a save that keeps failing is visible instead of losing work silently.
       */
      let lastSaveError: string | undefined;
      const saveSession = (
        history: readonly ChatMessage[],
        saveOptions: {
          readonly uiTranscript?: readonly ConversationUiEntry[];
          readonly housekeeping?: boolean;
        } = {},
      ): Effect.Effect<void> =>
        persistConversationIfNeeded(
          {
            ephemeral,
            conversationHistory: history,
            conversationId,
            agentId: agent.id,
            startedAt,
            title: conversationTitle,
            ...(saveOptions.uiTranscript !== undefined
              ? { uiTranscript: saveOptions.uiTranscript }
              : {}),
            approvalMode: chatModeForPolicy(autoApprovePolicy),
            basedOn: savedRevision,
          },
          undefined,
          saveOptions.housekeeping === false ? { housekeeping: false } : undefined,
        ).pipe(
          Effect.tap((revision) =>
            Effect.sync(() => {
              if (revision !== null) {
                savedRevision = revision;
              }
            }),
          ),
          Effect.asVoid,
          Effect.catchIf(
            (error) => error instanceof ConversationChangedError,
            () =>
              Effect.gen(function* () {
                const changedId = conversationId;
                conversationId = generateConversationId();
                savedRevision = EMPTY_CONVERSATION_REVISION;
                store.setCurrentConversation({ agentId: agent.id, conversationId });
                yield* logger.setLogGroup(conversationLogGroup(agent.id, conversationId));
                yield* logger.warn("Conversation saved elsewhere; continuing as a new one", {
                  changedConversationId: changedId,
                  conversationId,
                });
                yield* terminal.warn(
                  "This conversation was also saved from somewhere else, so this session " +
                    "continues as a new conversation. Nothing was overwritten.",
                );
                yield* saveSession(history, saveOptions);
              }),
          ),
          Effect.catch((error) =>
            Effect.gen(function* () {
              lastSaveError = error.message;
              yield* logger.error("Conversation save failed", {
                conversationId,
                error: error.message,
              });
              if (reportedSaveFailures.has(error.message)) {
                return;
              }
              reportedSaveFailures.add(error.message);
              yield* terminal.warn(
                `This conversation could not be saved, so /resume may miss recent messages: ${error.message}`,
              );
            }),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        );

      /**
       * Another session may have continued this conversation while this one waited for its
       * turn. Reload what it saved, so the next turn builds on it rather than forking beside it.
       */
      const pickUpTurnsSavedElsewhere = Effect.gen(function* () {
        if (ephemeral) {
          return;
        }
        const onDisk = yield* savedConversationRevision(agent.id, conversationId).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.option,
        );
        if (Option.isNone(onDisk) || sameRevision(onDisk.value, savedRevision)) {
          return;
        }
        const latest = yield* loadConversationOrNull(agent.id, conversationId).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        );
        if (latest === null) {
          return;
        }
        conversationHistory = [
          ...conversationHistory.filter((message) => message.role === "system"),
          ...latest.messages,
        ];
        loggedMessageCount = conversationHistory.length;
        savedRevision = conversationRevision(latest.messages);
        yield* logger.info("Picked up turns another session saved to this conversation", {
          conversationId,
          savedMessages: latest.messages.length,
        });
        yield* terminal.info("Picked up what another session added to this conversation.");
      });

      // Load persistent auto-approved commands from config
      if (appConfig.autoApprovedCommands?.length) {
        autoApprovedCommands = [...appConfig.autoApprovedCommands];
      }

      const fileSystem = yield* FileSystem.FileSystem;
      const fileSystemLayer = Layer.succeed(FileSystem.FileSystem, fileSystem);
      /**
       * What every run this chat starts shares, built fresh per run because the remembered
       * approvals are replaced as the user edits them: the chat's own turns and a goal's cycles
       * run in front of the user both use it, so a cycle behaves like any turn here.
       */
      const chatTurnOptions = (): ChatTurnOptions => ({
        ...(options?.stream !== undefined ? { stream: options.stream } : {}),
        // A getter, so a Shift+Tab switch applies to a run already under way.
        autoApprovePolicy: () => autoApprovePolicy,
        autoApprovedCommands,
        autoApprovedTools,
        offersShellEscape: true,
        hostIsUserDevice: true,
        onAutoApproveCommand: (command: string) =>
          Effect.gen(function* () {
            if (!autoApprovedCommands.includes(command)) {
              autoApprovedCommands.push(command);
            }
            yield* Effect.forkDetach(
              recordCommandApproval(command, conversationId).pipe(
                Effect.catch((error) =>
                  logger.warn("Could not record a command approval", {
                    conversationId,
                    errorType: errorTypeOf(error),
                  }),
                ),
                Effect.provide(fileSystemLayer),
              ),
            );
          }),
        onAutoApproveTool: (toolName: string) => {
          if (!autoApprovedTools.includes(toolName)) {
            autoApprovedTools.push(toolName);
          }
        },
        checkQueuedMessage: () => {
          const steering = store.takeQueuedProse();
          const queued = steering.join("\n");
          const detached = detachedResults.take();
          if (steering.length > 0 || detached.length > 0) {
            Effect.runSync(
              inConversationLog(
                logger.info("Queued input delivered into the running turn", {
                  conversationId,
                  turn: sessionTurnCount,
                  userMessages: steering.length,
                  backgroundResults: detached.length,
                  heldForAfterTurn: followUpCount(store.getMessageQueueSnapshot()),
                }),
              ),
            );
          }
          if (queued.length > 0) {
            Effect.runSync(terminal.user(queued));
          }
          if (detached.length > 0) {
            Effect.runSync(terminal.info(detachedResultsNotice(detached)));
          }
          const framed = queued.length > 0 ? frameMidTurnUserMessage(queued) : "";
          const parts = detached.length > 0 ? [framed, detachedResultsMessage(detached)] : [framed];
          const message = parts.filter((part) => part.length > 0).join("\n\n");
          if (message.length === 0) {
            return undefined;
          }
          return queued.length > 0 ? { content: message, typed: queued } : { content: message };
        },
        awaitQueuedMessage: () =>
          Effect.callback<void>((resume) => {
            const cancel = store.onceQueuedProse(() => resume(Effect.void));
            return Effect.sync(cancel);
          }),
        onDetachedToolComplete: pushWhileOpen(
          detachedResults,
          conversationId,
          () => (acceptingDetachedResults ? conversationId : ""),
          (result) =>
            Effect.runSync(
              inConversationLog(
                logger.debug(
                  "Dropped a background result for a conversation that is no longer open",
                  {
                    conversationId,
                    toolName: result.toolName,
                  },
                ),
              ),
            ),
        ),
      });

      // Load last-used agent from runtime state for sorting /agents and /switch
      const lastUsedAgentId = yield* jazzState.get("wizard.lastUsedAgentId").pipe(
        Effect.map((value) => (typeof value === "string" ? value : null)),
        Effect.catch((error) =>
          logger
            .debug("Could not read the last-used agent; /agents keeps its default order", {
              errorType: errorTypeOf(error),
            })
            .pipe(Effect.as(null)),
        ),
      );

      let rememberedApprovalMode = lastUsedApprovalMode;
      /**
       * Remember `mode` in `state.json` as the one new chats start in. An ephemeral chat leaves no
       * trace, so it never changes what the next chat starts in.
       */
      const rememberApprovalModeForNewChats = (mode: ChatApprovalMode): Effect.Effect<void> => {
        if (ephemeral || mode === rememberedApprovalMode) {
          return Effect.void;
        }
        rememberedApprovalMode = mode;
        return rememberLastUsedChatMode(mode).pipe(
          Effect.tap(() => logger.debug("Remembered the approval mode for new chats", { mode })),
          Effect.catch((error) =>
            logger.warn("Could not remember the approval mode for new chats", {
              mode,
              error: error.message,
            }),
          ),
          Effect.provideService(JazzStateServiceTag, jazzState),
        );
      };

      /**
       * Put this conversation in `mode` and record it in the conversation's log, so resuming it
       * starts in the same mode, and in `state.json`, so the next new chat does too. A
       * conversation not saved yet records it with its first save.
       */
      const switchApprovalMode = (mode: ChatApprovalMode): void => {
        autoApprovePolicy = policyForChatMode(mode);
        store.setModeIsYolo(mode === "yolo");
        if (ephemeral) {
          return;
        }
        Effect.runFork(rememberApprovalModeForNewChats(mode));
        const recordedFor = conversationId;
        Effect.runFork(
          inConversationLog(
            saveConversationApprovalMode({
              agentId: agent.id,
              conversationId: recordedFor,
              mode,
            }),
          ).pipe(
            Effect.tap((written) =>
              logger.debug(
                written
                  ? "Recorded the conversation's approval mode"
                  : "Approval mode left for the first save: conversation not saved yet or unchanged",
                { conversationId: recordedFor, mode },
              ),
            ),
            Effect.catch((error) =>
              logger.warn("Could not record the conversation's approval mode", {
                conversationId: recordedFor,
                mode,
                error: error.message,
              }),
            ),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          ),
        );
      };

      store.setModeIsYolo(chatModeForPolicy(autoApprovePolicy) === "yolo");
      if (initialApprovalMode === "yolo") {
        yield* terminal.info(YOLO_CONVERSATION_NOTICE);
      }
      yield* rememberApprovalModeForNewChats(initialApprovalMode);
      // The keyboard toggle and approval menu both change this session's live policy.
      store.registerModeSwitchHandler((mode) => {
        if (chatModeForPolicy(autoApprovePolicy) !== mode) {
          switchApprovalMode(mode);
          const message =
            mode === "yolo"
              ? "🚀 Switched to yolo mode for this conversation"
              : "🛡️ Switched to safe mode: high-risk tool calls require approval";
          store.showModeToast(message);
        }
      });

      /** The session as a command sees it, read when the command runs. */
      const commandContext = (
        persistedAutoApprovedCommands?: readonly string[],
      ): CommandContext => ({
        agent,
        conversationId,
        conversationTitle,
        conversationRevision: savedRevision,
        ephemeral,
        conversationHistory,
        queuedAfterCommand: store.peekQueue().length > 0,
        sessionUsage,
        sessionTurnCount,
        sessionLimits,
        sessionStartedAt,
        memoryAtSessionStart,
        lastUsedAgentId,
        autoApprovePolicy,
        ...(autoApprovedCommands.length > 0 ? { autoApprovedCommands } : {}),
        ...(persistedAutoApprovedCommands?.length
          ? { persistedAutoApprovedCommands: [...persistedAutoApprovedCommands] }
          : {}),
        ...(autoApprovedTools.length > 0 ? { autoApprovedTools } : {}),
      });

      // A command that only reads answers in the command panel the moment it is entered,
      // alongside a running turn or the idle prompt, instead of waiting its turn in the queue.
      const commandServices =
        yield* Effect.context<Effect.Services<ReturnType<typeof handleSpecialCommand>>>();
      store.registerImmediateCommandRunner((text) => {
        if (!isCommandInput(text) || text.includes("\n")) {
          return false;
        }
        const command = parseSpecialCommand(text);
        if (!runsImmediately(command)) {
          return false;
        }
        store.pushInputHistory(text);
        const panelTerminal = commandPanelTerminal(terminal, text);
        Effect.runForkWith(commandServices)(
          logger
            .info("Slash command ran beside the turn", { command: command.type, conversationId })
            .pipe(
              Effect.andThen(handleSpecialCommand(command, commandContext())),
              Effect.catch((error) =>
                logger
                  .warn("Slash command failed", {
                    command: command.type,
                    conversationId,
                    errorType: errorTypeOf(error),
                  })
                  .pipe(Effect.andThen(panelTerminal.error(toError(error).message))),
              ),
              Effect.provideService(TerminalServiceTag, panelTerminal),
            ),
        );
        return true;
      });

      // True after a turn ended in a caught error. Decides whether queued
      // text auto-flushes (clean-finish path) or seeds the next prompt for
      // editing (error path).
      let lastTurnErrored = false;

      /** A mistyped command, put back in the composer at the next prompt. */
      let draftToRestore: string | undefined;

      /** The message the session was opened with, sent as its first turn. */
      let firstMessage =
        options?.initialMessage !== undefined && options.initialMessage.trim().length > 0
          ? options.initialMessage
          : undefined;

      // The goal this chat is working toward, and whether its next turn is due. A goal turn is
      // an ordinary turn whose prompt comes from the goal instead of the user.
      let attendedGoalId: string | undefined;
      let goalContinues = false;
      /**
       * Set when a goal turn ended with sub-agents still working: the goal's next turn waits
       * until one finishes, instead of running only to find them still at it.
       */
      let goalWaitsForSubagents = false;

      /** Set when the idle prompt gave way because something was owed to the conversation. */
      let deliveryOwedAtLastLook = false;
      /** That look saw an item the claim after it could not take; wait before looking again. */
      let claimCameBackEmpty = false;
      /**
       * Set when a delivery turn failed: whatever broke it (a provider that is down, most often)
       * would break the next one the same way, each after its full retry ladder, so the chat
       * stops taking deliveries until a turn the user starts succeeds.
       */
      let deliveriesHeld = false;
      /**
       * Set when the idle prompt gave way to work finishing (sub-agents, a Ctrl+B background
       * call); the next turn's message comes from the host, not the user.
       */
      let hostWake = false;

      let endReason: ChatSessionEnd["reason"] = "exit";
      let messagesReceived = 0;

      while (chatActive) {
        yield* chargeHeldGoalSpend;
        let userMessage: string | undefined;
        let turnOrigin: ChatTurnOrigin = "typed";
        const queued = store.peekQueue();
        // A flush (Esc with queued messages during a run) takes priority over the
        // error path: even though the prior turn was interrupted, the user asked
        // for the queue to go into the chat now, not to be re-edited.
        const flushRequested = store.consumeFlushQueue();

        // What the user typed meanwhile goes first; the goal picks up again after it.
        let goalTurn: Effect.Success<ReturnType<typeof claimChatGoalTurn>> = undefined;
        let deliveryTurn: ConversationDelivery | undefined;
        const deliveriesOpen = takesDeliveries && !deliveriesHeld;
        if (firstMessage === undefined && queued.length === 0 && deliveriesOpen) {
          deliveryTurn = yield* claimOwedDelivery(agent.id, conversationId);
          claimCameBackEmpty = deliveryTurn === undefined && deliveryOwedAtLastLook;
          deliveryOwedAtLastLook = false;
        }
        if (deliveryTurn !== undefined) {
          turnOrigin = "delivery";
          yield* logger.info("Took a delivery owed to this conversation", {
            conversationId,
            origin: deliveryTurn.origin.source,
          });
          yield* terminal.info(deliveryTurn.announcement);
          userMessage = deliveryTurn.prompt;
        } else if (firstMessage !== undefined) {
          turnOrigin = "initial-message";
          // Typed on home before the session existed: it goes exactly as a typed message would,
          // echoed into the transcript and recallable with ↑.
          userMessage = firstMessage;
          firstMessage = undefined;
          store.pushInputHistory(userMessage);
          yield* terminal.user(userMessage);
        } else if (
          queued.length === 0 &&
          attendedGoalId !== undefined &&
          goalContinues &&
          !(goalWaitsForSubagents && subagents.workContinues())
        ) {
          goalContinues = false;
          goalWaitsForSubagents = false;
          const goalId = attendedGoalId;
          goalTurn = yield* goalLayers(claimChatGoalTurn(goalId)).pipe(
            Effect.catch((error) =>
              logger
                .warn("Could not claim the goal's next turn", {
                  conversationId,
                  goalId,
                  errorType: errorTypeOf(error),
                })
                .pipe(Effect.as(undefined)),
            ),
          );
          if (goalTurn === undefined) {
            const next = yield* goalLayers(Effect.flatMap(getOwnedGoal(goalId), settledHere)).pipe(
              Effect.catch((error) =>
                logger
                  .warn("Could not re-read the goal; leaving it", {
                    conversationId,
                    goalId,
                    errorType: errorTypeOf(error),
                  })
                  .pipe(Effect.as(undefined)),
              ),
            );
            yield* logger.info("Goal turn not claimed", {
              conversationId,
              goalId,
              stillAttending: next !== undefined,
            });
            attendedGoalId = next;
            goalContinues = next !== undefined;
            continue;
          }
          turnOrigin = "goal";
          yield* announceGoalTurn(goalTurn.goal);
          userMessage = goalTurn.prompt;
        } else if (
          sendsQueueUnprompted({ queueLength: queued.length, lastTurnErrored, flushRequested })
        ) {
          // Clean prior turn → drain the next queued turn without re-prompting.
          // A command at the head runs alone through the command path below;
          // prose entries are combined. Anything left is picked up next loop.
          // Record entries in input history for ↑ recall parity with
          // interactively typed messages.
          const nextLane = store.getMessageQueueSnapshot()[0]?.lane;
          const entries = store.takeQueuedTurn();
          turnOrigin = "queued";
          yield* logger.info("Queued messages start a turn", {
            conversationId,
            lane: nextLane,
            entries: entries.length,
            afterInterruptedOrFailedTurn: flushRequested && lastTurnErrored,
            stillQueued: store.getMessageQueueSnapshot().length,
          });
          for (const entry of entries) {
            store.pushInputHistory(entry);
          }
          userMessage = entries.join("\n");
          // Echo "You: <prompt>" to scrollback so the user can see when their
          // queued message was actually popped (vs when the LLM started
          // responding to it). The interactive ask() path emits the same
          // echo from terminal.ts on resolve; this path bypasses ask, so we
          // call terminal.user() — the shared helper that owns rendering.
          yield* terminal.user(userMessage);
        } else {
          const draft = queued.length > 0 ? queued : draftToRestore;
          if (queued.length > 0) {
            yield* logger.info("Queued messages returned to the composer after a failed turn", {
              conversationId,
              entries: store.getMessageQueueSnapshot().length,
              followUps: followUpCount(store.getMessageQueueSnapshot()),
            });
          }
          draftToRestore = undefined;
          const askOptions: { commandSuggestions: true; defaultValue?: string } = {
            commandSuggestions: true,
            ...(draft !== undefined ? { defaultValue: draft } : {}),
          };
          yield* emitLifecycle("awaiting-input");
          const asked = terminal.ask("You:", askOptions).pipe(
            Effect.catch((error: unknown) => {
              // Handle ExitPromptError from inquirer when user presses Ctrl+C
              if (
                error instanceof Error &&
                (error.name === "ExitPromptError" || error.message.includes("SIGINT"))
              ) {
                // Exit gracefully on Ctrl+C - return /exit to trigger normal exit flow
                // The exit check below will handle the goodbye message and cleanup
                return logger
                  .info("Prompt cancelled; leaving the chat", {
                    conversationId,
                    reason: error.name === "ExitPromptError" ? "prompt-exit" : "sigint",
                  })
                  .pipe(Effect.as("/exit"));
              }
              // Re-throw other errors, ensuring it's an Error instance
              return Effect.fail(toError(error));
            }),
          );
          // A draft seeded from the queue is the user's to edit and send; nothing preempts it.
          // Otherwise the prompt gives way to sub-agents or a Ctrl+B background call finishing,
          // and, in a chat that takes deliveries, to a finished wait or a due wake trigger for
          // this conversation.
          const goalHeld = goalContinues && goalWaitsForSubagents;
          // Piped input has nobody to prompt, and its end would close the chat under the goal.
          const typed =
            goalHeld && !terminal.isInteractive
              ? Effect.never
              : Effect.map(asked, (text) => ({ kind: "typed", text }) as const);
          const subagentsFinished = Effect.as(
            goalHeld ? subagents.awaitParentNeeded() : subagents.awaitFinished(),
            { kind: "subagents-finished" } as const,
          );
          const detachedFinished = Effect.callback<{ readonly kind: "detached-finished" }>(
            (resume) => {
              const cancel = detachedResults.once(() =>
                resume(Effect.succeed({ kind: "detached-finished" } as const)),
              );
              return Effect.sync(cancel);
            },
          );
          const deliveryOwed = Effect.as(
            awaitOwedDelivery(agent.id, conversationId, BACKGROUND_WORK_POLL_INTERVAL_MS, {
              waitFirst: claimCameBackEmpty,
            }),
            { kind: "delivery-owed" } as const,
          );
          const idle =
            queued.length > 0
              ? yield* typed
              : yield* Effect.raceFirst(
                  typed,
                  Effect.raceFirst(
                    detachedFinished,
                    deliveriesOpen
                      ? Effect.raceFirst(subagentsFinished, deliveryOwed)
                      : subagentsFinished,
                  ),
                );
          if (idle.kind !== "typed") {
            yield* logger.info("Idle prompt gave way", { conversationId, reason: idle.kind });
          }
          if (idle.kind === "subagents-finished" && goalHeld) {
            // The goal's next turn announces what finished at its first step.
            continue;
          } else if (idle.kind === "subagents-finished") {
            turnOrigin = "subagents-finished";
            const finished = subagents.takeFinished();
            yield* terminal.info(
              `${finished.map((child) => `${child.name} ${child.status}`).join(", ")}; back to the agent.`,
            );
            userMessage = subagentWakeMessage(finished);
            hostWake = true;
          } else if (idle.kind === "detached-finished") {
            turnOrigin = "background-results";
            const finished = detachedResults.take();
            yield* terminal.info(detachedResultsNotice(finished));
            userMessage = detachedResultsMessage(finished);
            hostWake = true;
          } else if (idle.kind === "delivery-owed") {
            deliveryOwedAtLastLook = true;
            continue;
          } else {
            userMessage = idle.text;
          }
          // Whatever the user submitted supersedes the seeded queue content.
          if (queued.length > 0) {
            store.clearQueue();
          }
        }
        lastTurnErrored = false;
        const wokenByHost = hostWake;
        hostWake = false;

        const input = classifyChatInput(userMessage, terminal.isInteractive);
        const trimmedMessage = (userMessage ?? "").trim();
        if (input.kind === "exit" || input.kind === "end-of-input") {
          endReason = input.kind;
          yield* logger.info("Chat session ending", {
            conversationId,
            reason: input.kind,
            turns: sessionTurnCount,
            messagesReceived,
            attendingGoal: attendedGoalId !== undefined,
          });
          if (attendedGoalId !== undefined) {
            yield* pauseOnExit(attendedGoalId).pipe(Effect.ignore);
          }
          yield* offerGoalHandoffs().pipe(
            Effect.catch((error) =>
              logger
                .warn("Could not hand paused goals to the daemon", {
                  conversationId,
                  errorType: errorTypeOf(error),
                })
                .pipe(
                  Effect.andThen(
                    terminal.warn(`Could not hand paused goals to the daemon: ${error.message}`),
                  ),
                ),
            ),
          );
          yield* closeOutRunningDetached;
          yield* stopBackgroundWork;
          yield* terminal.log(chalk.dim.italic("— fin —"));

          // Cleanup: Disconnect all MCP servers and unregister mode handler before exiting
          store.registerModeSwitchHandler(null);
          try {
            const mcpManager = yield* MCPServerManagerTag;
            yield* mcpManager.disconnectAllServers().pipe(
              Effect.catch(() =>
                Effect.gen(function* () {
                  const logger = yield* LoggerServiceTag;
                  yield* logger.debug("MCP cleanup failed", { errorType: "cleanup_failed" });
                  // Continue with exit even if cleanup fails
                }),
              ),
            );
          } catch {
            // Ignore errors during cleanup - we're exiting anyway
          }

          chatActive = false;
          continue;
        }

        if (input.kind === "blank" || userMessage === undefined) {
          if (terminal.isInteractive) {
            yield* terminal.log(
              "(Tip) Type a message and press Enter, '/help' for commands, or '/exit' to quit.",
            );
          }
          continue;
        }
        messagesReceived += 1;

        let messageForAgent = userMessage;
        let trustMessageAsMemorySource =
          goalTurn === undefined && deliveryTurn === undefined && !wokenByHost;

        // A message with interior newlines (multi-line composition or a
        // combined prose drain) is prose even when it starts with "/" or "! ":
        // command parsing would silently discard everything after line one.
        if (
          goalTurn === undefined &&
          deliveryTurn === undefined &&
          !wokenByHost &&
          isCommandInput(trimmedMessage) &&
          (!trimmedMessage.includes("\n") || parseSpecialCommand(trimmedMessage).type === "rename")
        ) {
          const specialCommand = parseSpecialCommand(userMessage);

          // Commands that support pass-through: trailing text is sent as a message to the agent
          const passThroughMessage =
            specialCommand.type === "workflows" && specialCommand.args.length > 0
              ? specialCommand.args.join(" ").trim()
              : null;

          if (specialCommand.type === "prose") {
            // A leading file path (a dragged file) is a message, not a command.
          } else if (passThroughMessage !== null) {
            // Send the trailing text (e.g. "create") as the user message so the agent can guide
            messageForAgent = passThroughMessage;
            turnOrigin = "command";
            // Fall through to agent run below (do not continue)
          } else {
            trustMessageAsMemorySource = false;
            const latestConfig = yield* configService.appConfig;
            const context = commandContext(latestConfig.autoApprovedCommands);
            const uiTranscriptBeforeCommand = uiTranscriptFromStore();
            const commandStartedAt = Date.now();
            const commandResult: CommandResult = yield* handleSpecialCommand(
              specialCommand,
              context,
            );
            yield* logger.info("Slash command ran", {
              command: specialCommand.type,
              conversationId,
              durationMs: Date.now() - commandStartedAt,
              switchesConversation: commandResult.newConversationId !== undefined,
              replacesHistory: commandResult.newHistory !== undefined,
              historyCompacted: commandResult.historyCompacted === true,
              switchesAgent: commandResult.newAgent !== undefined,
              sendsToAgent:
                commandResult.resendMessage !== undefined ||
                commandResult.messageForAgent !== undefined,
              endsChat: !commandResult.shouldContinue,
            });

            // A command that switches conversations brings the next conversation's title; it is
            // applied with the switch below, so the conversation being left is saved under its own.
            if (commandResult.newConversationId === undefined) {
              if (commandResult.newConversationTitle !== undefined) {
                conversationTitle = commandResult.newConversationTitle;
                yield* showTabTitle();
              }
              if (commandResult.conversationRevision !== undefined) {
                savedRevision = commandResult.conversationRevision;
              }
            }

            // Slash commands are UI interactions, not model turns. Snapshot the rendered
            // text separately so resume restores their invocation and result without
            // inserting operational output into the next LLM request. A command that switches
            // conversations (/new clears the screen) has already drawn the next conversation, so
            // the one being left keeps the screen it had before the command ran.
            const uiTranscript =
              commandResult.newConversationId === undefined
                ? uiTranscriptFromStore()
                : uiTranscriptBeforeCommand;
            // A command that reshaped this conversation (`/tree`, `/compact`, `/retry`) is saved
            // with its new history: the revision it returned already describes that history,
            // so saving the old one on top of it would undo the command.
            if (commandResult.newConversationId !== undefined) {
              yield* closeOutRunningDetached;
            }
            const historyAfterCommand =
              commandResult.newConversationId === undefined &&
              commandResult.newHistory !== undefined
                ? commandResult.newHistory
                : conversationHistory;
            yield* saveSession(historyAfterCommand, { uiTranscript });

            if (commandResult.saveCurrentHistory) {
              yield* saveSession(conversationHistory);
            }

            /** Printed once the switched-to conversation is on screen, so its repaint keeps it. */
            let approvalModeNotice: string | undefined;
            if (commandResult.newConversationId !== undefined) {
              // A goal belongs to its conversation; leaving it pauses the goal there.
              if (attendedGoalId !== undefined && commandResult.attendGoal === undefined) {
                yield* pauseOnExit(attendedGoalId).pipe(Effect.ignore);
                attendedGoalId = undefined;
                goalContinues = false;
              }
              if (!ephemeral && sessionTurnCount > 0) {
                yield* reflectInBackground(agent.id, conversationId, configPath);
              }
              const previousConversationId = conversationId;
              yield* logger.info("Leaving conversation", {
                conversationId,
                toConversationId: commandResult.newConversationId,
                command: specialCommand.type,
                turns: sessionTurnCount,
              });
              conversationId = commandResult.newConversationId;
              const previousApprovalMode = chatModeForPolicy(autoApprovePolicy);
              const switchedApprovalMode = startingChatMode(
                {
                  recorded: commandResult.conversationApprovalMode,
                  lastUsed: previousApprovalMode,
                },
                latestConfig.chat,
              );
              autoApprovePolicy = policyForChatMode(switchedApprovalMode);
              store.setModeIsYolo(switchedApprovalMode === "yolo");
              yield* rememberApprovalModeForNewChats(switchedApprovalMode);
              yield* logger.debug("Chat approval mode after switching conversations", {
                fromConversationId: previousConversationId,
                conversationId,
                mode: switchedApprovalMode,
                previousMode: previousApprovalMode,
                recordedMode: commandResult.conversationApprovalMode ?? null,
                configuredDefault: latestConfig.chat?.defaultApprovalMode ?? null,
              });
              if (switchedApprovalMode !== previousApprovalMode) {
                approvalModeNotice =
                  switchedApprovalMode === "yolo"
                    ? YOLO_CONVERSATION_NOTICE
                    : SAFE_CONVERSATION_NOTICE;
              }
              // Plugins turned on or off with `/plugins` for "this conversation" stay with it.
              const pluginRuntime = yield* Effect.serviceOption(PluginRuntimeServiceTag);
              if (Option.isSome(pluginRuntime)) {
                yield* pluginRuntime.value.clearConversationOverrides();
                yield* registerExtensionCommands(agent.id);
              }
              yield* stopBackgroundWork;
              detachedResults = createDetachedResultInbox();
              acceptingDetachedResults = true;
              closedOutDetachedCalls.clear();
              subagents = yield* createSubagentSupervisor({ outlivesRuns: true });
              blackboard = createBlackboard();
              yield* attachTo(conversationId);
              conversationTitle = commandResult.newConversationTitle;
              yield* showTabTitle();
              savedRevision = commandResult.conversationRevision ?? EMPTY_CONVERSATION_REVISION;
              if (!ephemeral) {
                yield* announceWaitingGoals(conversationId).pipe(Effect.ignore);
                yield* announceWaitingLoops(conversationId).pipe(Effect.ignore);
              }
              store.setCurrentConversation({ agentId: agent.id, conversationId });
              // Logs follow the conversation, so /start starts a new file rather than
              // appending the next conversation to the previous one's.
              yield* logger.setLogGroup(conversationLogGroup(agent.id, conversationId));
              yield* logger.info("Conversation switched", {
                agentId: agent.id,
                conversationId,
                fromConversationId: previousConversationId,
                command: specialCommand.type,
                historyMessages: commandResult.newHistory?.length ?? 0,
                approvalMode: switchedApprovalMode,
              });
              startedAt = new Date().toISOString();
              sessionUsage = { requests: 0, promptTokens: 0, completionTokens: 0 };
              sessionTurnCount = 0;
              // Initialize the new conversation
              const fileSystemContext = yield* FileSystemContextServiceTag;
              yield* initializeSession(agent, conversationId).pipe(
                Effect.catch(() =>
                  Effect.gen(function* () {
                    yield* logger.error("Session initialization error");
                  }),
                ),
              );
              // Update working directory in store after conversation change
              updateWorkingDirectoryInStore(
                agent.id,
                conversationId,
                fileSystemContext,
                store.setWorkingDirectory,
              );
            }
            const nextAgent = commandResult.newAgent;
            let agentChanged = false;
            if (nextAgent !== undefined && nextAgent.id === agent.id) {
              agent = nextAgent;
              agentChanged = true;
            } else if (nextAgent !== undefined) {
              const handOver = yield* moveConversationToAgent(
                agent.id,
                nextAgent.id,
                conversationId,
              ).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem), Effect.result);
              if (handOver._tag === "Failure") {
                yield* logger.warn("Agent switch refused", {
                  fromAgentId: agent.id,
                  toAgentId: nextAgent.id,
                  conversationId,
                  reason: handOver.failure.message,
                });
                yield* terminal.warn(
                  `Still on ${agent.name}: this conversation can't move to ${nextAgent.name}. ${handOver.failure.message}`,
                );
                yield* terminal.log("");
              } else {
                const fileSystemContext = yield* FileSystemContextServiceTag;
                const workingDirectory = yield* fileSystemContext.getCwd({
                  agentId: agent.id,
                  conversationId,
                });
                yield* fileSystemContext
                  .setCwd({ agentId: nextAgent.id, conversationId }, workingDirectory)
                  .pipe(Effect.ignore);
                agent = nextAgent;
                agentChanged = true;
                yield* attachTo(conversationId);
                store.setCurrentConversation({ agentId: agent.id, conversationId });
                yield* logger.setLogGroup(conversationLogGroup(agent.id, conversationId));
                yield* logger.info("Agent switched", {
                  toAgentId: agent.id,
                  conversationId,
                  conversationMoved: handOver.success,
                });
                yield* announceAgentSwitch(terminal, agent);
                yield* showTabTitle();
                const movedNaming = pendingTitleNamings.get(conversationId);
                if (movedNaming !== undefined) {
                  yield* Fiber.interrupt(movedNaming.fiber);
                  yield* logger.debug("Restarting the title namer under the new agent", {
                    conversationId,
                  });
                  yield* nameConversationInBackground(conversationId);
                }
              }
            }
            if (agentChanged) {
              store.updateRunStats({
                agentName: agent.name,
                provider: agent.config.llm.provider,
                model: agent.config.llm.model,
                reasoning: reasoningEffortLabel(agent.config.llm.reasoning),
              });
              const fileSystemContext = yield* FileSystemContextServiceTag;
              updateWorkingDirectoryInStore(
                agent.id,
                conversationId,
                fileSystemContext,
                store.setWorkingDirectory,
              );
            }
            if (commandResult.newHistory !== undefined) {
              conversationHistory = commandResult.newHistory;
              historyCompactedSinceLastTurn = commandResult.historyCompacted === true;
              if (commandResult.historyCompacted === true) {
                yield* showTitleAfterCompaction;
              }
              // The transcript is the user's picture of what the agent knows.
              // Most commands that replace the history — /start, /fork, /resume — have to
              // repaint it, or the screen keeps showing turns the agent can no longer see.
              // /compact opts out (skipTranscriptRepaint): it only shrinks the model's
              // context, and the user's scrollback stays as their record of the session.
              if (!commandResult.skipTranscriptRepaint) {
                if (commandResult.newUiTranscript !== undefined) {
                  hydrateTranscriptFromUiEntries(
                    commandResult.newUiTranscript,
                    `${conversationId}:main`,
                  );
                } else {
                  hydrateTranscriptFromHistory(conversationHistory, `${conversationId}:main`);
                }
                // The agent now sees a different history, so ↑ must recall it —
                // /new recalls nothing, /resume recalls the resumed turns.
                hydrateInputHistoryFromMessages(conversationHistory);
              }
              if (commandResult.resendMessage !== undefined) {
                // /retry replays the SAME conversation — clamp the session-log
                // cursor instead of resetting it (a reset would re-log the
                // entire pre-retry history as duplicate events).
                loggedMessageCount = Math.min(loggedMessageCount, conversationHistory.length);
              } else {
                // Reset logged message count when history is cleared (e.g., /new command)
                loggedMessageCount = 0;
              }
            }
            if (approvalModeNotice !== undefined) {
              yield* terminal.info(approvalModeNotice);
            }
            if (commandResult.newApprovalMode !== undefined) {
              switchApprovalMode(commandResult.newApprovalMode);
            }
            if (commandResult.newSessionLimits !== undefined) {
              sessionLimits = commandResult.newSessionLimits;
            }

            if (commandResult.addAutoApprovedCommand) {
              if (!autoApprovedCommands.includes(commandResult.addAutoApprovedCommand)) {
                autoApprovedCommands.push(commandResult.addAutoApprovedCommand);
              }

              yield* Effect.forkDetach(
                recordCommandApproval(commandResult.addAutoApprovedCommand, conversationId).pipe(
                  Effect.catch((error) =>
                    logger.warn("Could not record a command approval", {
                      conversationId,
                      errorType: errorTypeOf(error),
                    }),
                  ),
                  Effect.provide(fileSystemLayer),
                ),
              );
            }
            if (commandResult.removeAutoApprovedCommand) {
              autoApprovedCommands = autoApprovedCommands.filter(
                (command) => command !== commandResult.removeAutoApprovedCommand,
              );
            }

            if (commandResult.keepDraft === true && terminal.isInteractive) {
              draftToRestore = userMessage;
            }
            if (commandResult.composerDraft !== undefined && terminal.isInteractive) {
              draftToRestore = commandResult.composerDraft;
            }

            if (commandResult.attendGoal !== undefined) {
              attendedGoalId = commandResult.attendGoal;
              goalContinues = true;
              goalWaitsForSubagents = false;
            }

            if (commandResult.resendMessage !== undefined) {
              // /retry — fall through to the agent run with the replayed
              // message instead of prompting again.
              messageForAgent = commandResult.resendMessage;
              turnOrigin = "retry";
              yield* terminal.user(messageForAgent);
            } else if (commandResult.messageForAgent !== undefined) {
              // A leading `!` executes locally first; only the command result is
              // sent into the model turn, not the shell escape syntax itself.
              messageForAgent = commandResult.messageForAgent;
              turnOrigin = "command";
            } else {
              if (!commandResult.shouldContinue) {
                chatActive = false;
                yield* logger.info("Chat session ending", {
                  conversationId,
                  reason: "command",
                  command: specialCommand.type,
                  turns: sessionTurnCount,
                  messagesReceived,
                });
                store.registerModeSwitchHandler(null);
                const mcpManager = yield* MCPServerManagerTag;
                yield* mcpManager
                  .disconnectAllServers()
                  .pipe(
                    Effect.catch((error) =>
                      logger.debug("MCP cleanup failed", { errorType: errorTypeOf(error) }),
                    ),
                  );
              }
              continue;
            }
          }
        }

        if (
          goalTurn === undefined &&
          deliveryTurn === undefined &&
          !wokenByHost &&
          messageForAgent === userMessage
        ) {
          const typedMessage = messageForAgent;
          const workingDirectory = yield* (yield* FileSystemContextServiceTag).getCwd({
            agentId: agent.id,
            conversationId,
          });
          const inlined = yield* Effect.tryPromise(() =>
            inlineMentionedTextFiles(typedMessage, workingDirectory),
          ).pipe(
            Effect.catch((error) =>
              logger
                .warn("Could not inline mentioned files; sending the message as typed", {
                  conversationId,
                  errorType: errorTypeOf(error.cause),
                })
                .pipe(Effect.as({ message: typedMessage, skipped: [] })),
            ),
          );
          for (const note of inlined.skipped) {
            yield* terminal.warn(note);
          }
          messageForAgent = inlined.message;
        }

        if (Object.keys(sessionLimits).length > 0) {
          const costUSD = yield* estimateSessionCostUSD(sessionUsage, agent);
          const exceeded = findExceededSessionLimits(sessionLimits, {
            turns: sessionTurnCount,
            costUSD,
            tokens: sessionUsage.promptTokens + sessionUsage.completionTokens,
          });
          if (exceeded.length > 0) {
            const proceed = yield* confirmSessionLimitOverage(terminal, exceeded);
            yield* logger.info("Session limit reached before a turn", {
              conversationId,
              limits: exceeded.map((overage) => overage.metric),
              proceed,
            });
            if (!proceed) {
              if (deliveryTurn !== undefined) {
                yield* deliveryTurn
                  .settle({
                    delivered: false,
                    error: "The user declined to run it past the session limit.",
                    retryable: false,
                  })
                  .pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
              }
              yield* terminal.log("Turn cancelled. Use /limit to raise or clear the cap.");
              yield* terminal.log("");
              continue;
            }
          }
        }
        yield* warnWhenSpendCapReached(
          terminal,
          (yield* configService.appConfig).daemon,
          { agentId: agent.id, agentName: agent.name },
          warnedSpendCaps,
        );
        sessionTurnCount += 1;

        const turnGoalId = goalTurn?.goal.goalId;
        const chatTurn = Effect.gen(function* () {
          yield* pickUpTurnsSavedElsewhere;
          // Set only when the turn fails: its work so far, so "continue" doesn't revert to
          // the pre-turn history.
          let failedTurnMessages: ChatMessage[] | undefined;
          let turnSpend: RunSpendReport | undefined;

          const runnerOptions: AgentRunnerOptions = {
            ...chatTurnOptions(),
            agent,
            userInput: messageForAgent,
            trustUserInputAsMemorySource: trustMessageAsMemorySource,
            conversationId,
            conversationHistory,
            ...(historyCompactedSinceLastTurn ? { historyCompacted: true } : {}),
            origin: deliveryTurn?.origin ?? { source: goalTurn === undefined ? "chat" : "goal" },
            subagents,
            blackboard,
            onRunSpend: (spend) => {
              turnSpend = spend;
            },
            ...(turnGoalId !== undefined
              ? {
                  onLateChildSpend: (spend: RunCost) => {
                    lateGoalSpend.push({ goalId: turnGoalId, spend });
                  },
                }
              : {}),
            onFailedTurn: (messages) => {
              failedTurnMessages = [...messages];
            },
            onCheckpoint: (messages) => {
              inFlightTranscript = messages;
              return Effect.suspend(() => {
                lastSaveError = undefined;
                return saveSession(messages, { housekeeping: false });
              }).pipe(
                Effect.flatMap(() =>
                  lastSaveError === undefined ? Effect.void : Effect.fail(new Error(lastSaveError)),
                ),
              );
            },
            ...(options?.maxIterations !== undefined
              ? { maxIterations: options.maxIterations }
              : {}),
            ...(options?.maxSubagentIterations !== undefined
              ? { maxSubagentIterations: options.maxSubagentIterations }
              : {}),
            ...(ephemeral
              ? { disablePersistence: true }
              : goalTurn === undefined
                ? { offersGoalProposals: true }
                : {}),
            ...(goalTurn !== undefined ? goalTurn.runOptions : {}),
          };

          // Run the agent with proper error handling
          const turnStartedAt = Date.now();
          let turnErrorType: string | undefined;
          yield* logger.info("Chat turn started", {
            agentId: agent.id,
            conversationId,
            turn: sessionTurnCount,
            origin: turnOrigin,
            historyMessages: conversationHistory.length,
            approvalMode: chatModeForPolicy(autoApprovePolicy),
            queuedAfter: store.getMessageQueueSnapshot().length,
          });
          yield* emitLifecycle("user-prompt", { prompt: trimmedMessage.slice(0, 2000) });
          // The tab title and cwd-aware terminal tooling track where the run lives;
          // idempotent per turn, skipped when stdout is piped.
          reportProgramCwd();
          store.setChatBusy(true);
          historyCompactedSinceLastTurn = false;
          const turn = AgentRunner.run(runnerOptions);
          // A goal turn is recorded as a run, which is how the goal is charged for it.
          const response = yield* (
            goalTurn === undefined ? turn : turn.pipe(Effect.provide(makeFileRunStoreLayer()))
          ).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                lastTurnErrored = true;
                // Stop the thinking spinner — the agent run failed before
                // streaming started, so nothing else will reset the activity.
                store.setActivity({ phase: "idle" });

                turnErrorType = errorTypeOf(error);
                const errorDetails: Record<string, unknown> = {
                  conversationId,
                  turn: sessionTurnCount,
                  errorType: turnErrorType,
                };
                if (
                  error instanceof LLMRateLimitError ||
                  error instanceof LLMRequestError ||
                  error instanceof LLMAuthenticationError
                ) {
                  errorDetails["provider"] = error.provider;
                }

                if (error instanceof GenerationInterruptedError) {
                  yield* logger.info("Agent run interrupted", {
                    conversationId,
                    turn: sessionTurnCount,
                    reason: error.reason,
                  });
                } else {
                  yield* logger.error("Agent execution error", errorDetails);
                }
                yield* emitLifecycle("run-failed", { error: String(error).slice(0, 2000) });

                yield* terminal.log("");

                // Handle different error types with appropriate user feedback
                if (error instanceof LLMRateLimitError) {
                  yield* terminal.warn(
                    `Rate limit exceeded. The request was too large or you've hit your API limits.`,
                  );
                  yield* terminal.log(
                    "   Please try again in a moment or consider using a smaller context.",
                  );
                  yield* terminal.log(`   Error details: ${error.message}`);
                } else if (error instanceof LLMRequestError) {
                  // Extract clean error message without verbose details
                  const cleanMessage = error.message.split(" | ")[0] || error.message;
                  if (isRetryableLLMError(error)) {
                    for (const line of exhaustedRetryLines(error, cleanMessage)) {
                      yield* line.level === "warn"
                        ? terminal.warn(line.text)
                        : terminal.log(line.text);
                    }
                  } else {
                    yield* terminal.error(`LLM request failed: ${cleanMessage}`);
                    if (error.permanent !== true) {
                      yield* terminal.log("   This might be a temporary issue. Please try again.");
                    }
                  }
                } else if (error instanceof LLMAuthenticationError) {
                  yield* terminal.error(`Authentication failed: ${error.message}`);
                  if (error.provider === "ollama") {
                    yield* terminal.log(
                      `   Cloud models need a key from https://ollama.com/settings/keys. ${apiKeyHint("ollama")} Or run \`ollama signin\` to proxy through a local daemon.`,
                    );
                  } else if (!error.message.includes(apiKeyHint(error.provider))) {
                    // The message already carries the hint when the key was reported missing.
                    yield* terminal.log(`   ${apiKeyHint(error.provider)}`);
                  }
                } else if (error instanceof GenerationInterruptedError) {
                  store.setActivity({ phase: "idle" });
                } else {
                  yield* terminal.error(`Error: ${String(error)}`);
                }
                if (failedTurnMessages !== undefined) {
                  yield* terminal.log(
                    "   The work from this turn is kept: send a message to pick up where it stopped.",
                  );
                }
                yield* terminal.log("");

                // Minimal response so the loop continues; a failed turn hands back its work.
                return {
                  conversationId: conversationId || "",
                  messages: failedTurnMessages ?? conversationHistory,
                  content: "",
                  ...(turnSpend?.usage !== undefined ? { usage: turnSpend.usage } : {}),
                  ...(turnSpend?.retryWaste !== undefined
                    ? { retryWaste: turnSpend.retryWaste }
                    : {}),
                };
              }),
            ),
            Effect.ensuring(Effect.sync(() => store.setChatBusy(false))),
          );

          const cancelCause = "cancelCause" in response ? response.cancelCause : undefined;
          yield* logger.info("Chat turn finished", {
            conversationId: response.conversationId,
            turn: sessionTurnCount,
            outcome: chatTurnOutcome({
              interrupted: "interrupted" in response && response.interrupted === true,
              errored: lastTurnErrored,
              errorType: turnErrorType,
            }),
            ...(cancelCause !== undefined ? { cancelCause } : {}),
            ...(turnErrorType !== undefined ? { errorType: turnErrorType } : {}),
            keptFailedWork: failedTurnMessages !== undefined,
            durationMs: Date.now() - turnStartedAt,
            messages: response.messages?.length ?? 0,
          });

          // Store the conversation ID for continuity
          conversationId = response.conversationId;
          yield* attachTo(conversationId);
          store.setCurrentConversation({ agentId: agent.id, conversationId });

          // A finished turn — the event a task-completion notifier (e.g. Warp) rides.
          if (!lastTurnErrored) {
            yield* emitLifecycle("run-complete", {
              prompt: trimmedMessage.slice(0, 2000),
              summary: (response.content ?? "").slice(0, 2000),
            });
          }

          // A failed turn reports its spend through onRunSpend before the catch restores the loop.
          if ("usage" in response && response.usage) {
            sessionUsage = {
              ...sessionUsage,
              requests: sessionUsage.requests + (response.usage.requests ?? 0),
              promptTokens: sessionUsage.promptTokens + response.usage.promptTokens,
              completionTokens: sessionUsage.completionTokens + response.usage.completionTokens,
              ...addRetryWasteToSession(sessionUsage, response.retryWaste),
            };
          }

          // Persist conversation history for next turn and log new messages.
          // The in-memory bookkeeping (conversationHistory/loggedMessageCount)
          // still runs for ephemeral sessions — only the on-disk session log
          // (logMessageToSession) is skipped.
          if (response.messages) {
            // Log all new messages that haven't been logged yet
            const newMessages = response.messages.slice(loggedMessageCount);
            if (!ephemeral) {
              for (const message of newMessages) {
                yield* logMessageToSession(agent.id, conversationId, message);
              }
            }
            loggedMessageCount = response.messages.length;
            conversationHistory = response.messages;

            // Trim if history exceeds the outer safety cap
            if (conversationHistory.length > MAX_CHAT_HISTORY_MESSAGES) {
              conversationHistory = capChatHistory(conversationHistory);
              loggedMessageCount = conversationHistory.length;
            }
          } else if (response.content) {
            // If we have content but no messages array, log both user and assistant messages
            if (!ephemeral) {
              const userChatMessage: ChatMessage = {
                role: "user",
                content: userMessage,
              };
              yield* logMessageToSession(agent.id, conversationId, userChatMessage);

              const assistantMessage: ChatMessage = {
                role: "assistant",
                content: response.content,
              };
              yield* logMessageToSession(agent.id, conversationId, assistantMessage);
            }
            loggedMessageCount += 2; // user message + assistant message
          } else {
            // If no messages array and no content, still log the user message
            if (!ephemeral) {
              const userChatMessage: ChatMessage = {
                role: "user",
                content: userMessage,
              };
              yield* logMessageToSession(agent.id, conversationId, userChatMessage);
            }
            loggedMessageCount += 1;
          }

          // A failed turn that kept its work is saved too, so it survives a restart.
          if (
            shouldSaveTurn({
              lastTurnErrored,
              turnKeptFailedWork: failedTurnMessages !== undefined,
            })
          ) {
            yield* saveSession(conversationHistory, { uiTranscript: uiTranscriptFromStore() });
          }
          inFlightTranscript = undefined;
          yield* showTitleAfterCompaction;

          if (
            shouldNameConversation({
              ephemeral,
              turnErrored: lastTurnErrored,
              conversationId,
              namerStartedFor: titleNamedConversationIds,
            }) &&
            formatExchangeForNamer(conversationHistory) !== undefined
          ) {
            yield* nameConversationInBackground(conversationId);
          }

          if (deliveryTurn !== undefined && lastTurnErrored) {
            deliveriesHeld = true;
            yield* logger.warn("Delivery turn failed; holding further deliveries", {
              conversationId,
            });
          } else if (deliveryTurn === undefined && !lastTurnErrored && deliveriesHeld) {
            deliveriesHeld = false;
            yield* logger.info("Turn succeeded; taking deliveries again", { conversationId });
          }
          if (deliveryTurn !== undefined) {
            yield* deliveryTurn
              .settle(
                chatDeliveryOutcome({
                  errored: lastTurnErrored,
                  keptWork: failedTurnMessages !== undefined,
                }),
              )
              .pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
          }

          if (goalTurn !== undefined) {
            const outcome: RunOutcome<AgentResponse> = lastTurnErrored
              ? { kind: "failed", error: "The turn failed." }
              : { kind: "finished", response };
            const claimed = goalTurn;
            const next = yield* goalLayers(
              Effect.flatMap(settleChatGoalTurn(claimed.goal, claimed.runId, outcome), settledHere),
            ).pipe(
              Effect.catch((error) =>
                logger
                  .warn("Could not settle the goal turn; leaving the goal", {
                    conversationId,
                    goalId: claimed.goal.goalId,
                    runId: claimed.runId,
                    errorType: errorTypeOf(error),
                  })
                  .pipe(Effect.as(undefined)),
              ),
            );
            yield* logger.info("Goal turn settled", {
              conversationId,
              goalId: claimed.goal.goalId,
              runId: claimed.runId,
              outcome: outcome.kind,
              continues: next !== undefined,
            });
            attendedGoalId = next ?? attendedGoalId;
            goalContinues = next !== undefined;
            goalWaitsForSubagents = goalContinues && subagents.workContinues();
            if (goalWaitsForSubagents) {
              const live = subagents.liveCount();
              yield* logger.info("Goal waits for sub-agents before its next turn", {
                conversationId,
                goalId: claimed.goal.goalId,
                liveSubagents: live,
              });
              yield* terminal.info(
                `Goal continues when a sub-agent finishes (${String(live)} still working). You can keep chatting.`,
              );
            }
          } else if (!ephemeral) {
            const accepted = yield* offerProposedGoals(conversationId).pipe(
              Effect.catch((error) =>
                logger
                  .warn("Could not offer the goals this turn proposed", {
                    conversationId,
                    errorType: errorTypeOf(error),
                  })
                  .pipe(Effect.as(undefined)),
              ),
            );
            if (accepted !== undefined) {
              attendedGoalId = accepted;
              goalContinues = true;
            }
          }

          // Display is handled entirely by AgentRunner (both streaming and non-streaming)
          // No need to display here - AgentRunner takes care of it

          // Update working directory in store after agent run (in case cd was called)
          const fileSystemContext = yield* FileSystemContextServiceTag;
          updateWorkingDirectoryInStore(
            agent.id,
            conversationId,
            fileSystemContext,
            store.setWorkingDirectory,
          );

          // Check for commands ready to promote to persistent config
          const currentConfig = yield* configService.appConfig;
          const persistedSet = new Set(currentConfig.autoApprovedCommands ?? []);
          const emptyApprovals: CommandApprovals = {};
          const approvals = yield* loadCommandApprovals().pipe(
            Effect.catch((error) =>
              logger
                .warn("Could not load command approvals; skipping the always-approve offer", {
                  conversationId,
                  errorType: errorTypeOf(error),
                })
                .pipe(Effect.as(emptyApprovals)),
            ),
          );

          for (const cmd of autoApprovedCommands) {
            if (persistedSet.has(cmd)) {
              continue;
            }
            const record = approvals[cmd];
            if (!record || record.sessionCount < record.nextPromptAt) {
              continue;
            }

            const promote = yield* terminal.confirm(
              `You've approved "${cmd}" in ${record.sessionCount} sessions. Always approve it?`,
              true,
            );
            if (promote) {
              const persisted = [...(currentConfig.autoApprovedCommands ?? [])];
              if (!persisted.includes(cmd)) {
                persisted.push(cmd);
                yield* configService.set("autoApprovedCommands", persisted);
              }
              yield* removeCommandApproval(cmd).pipe(
                Effect.catch((error) =>
                  logger.warn("Could not clear a promoted command approval", {
                    errorType: errorTypeOf(error),
                  }),
                ),
              );
              yield* terminal.success(`"${cmd}" will be auto-approved in all future sessions.`);
            } else {
              // Exponential backoff — bump threshold so we don't nag again soon
              yield* bumpPromotionThreshold(cmd).pipe(
                Effect.catch((error) =>
                  logger.warn("Could not postpone the always-approve offer", {
                    errorType: errorTypeOf(error),
                  }),
                ),
              );
            }
          }
        }).pipe(
          // A real SIGINT/SIGTERM interrupts the session fiber mid-turn, skipping the save at
          // the end of the turn; the newest checkpoint and the scrollback are saved instead.
          Effect.onInterrupt(() =>
            logger
              .info("Chat turn stopped by shutdown", {
                conversationId,
                turn: sessionTurnCount,
                savesCheckpoint: inFlightTranscript !== undefined,
              })
              .pipe(
                Effect.andThen(
                  inFlightTranscript === undefined
                    ? Effect.void
                    : saveSession(inFlightTranscript, { uiTranscript: uiTranscriptFromStore() }),
                ),
              ),
          ),
        );
        // A turn holds the conversation from before it runs until it is saved, so a turn from
        // another session (a second terminal, a goal cycle, a delivery) waits and then
        // continues this conversation instead of forking it.
        yield* ephemeral
          ? chatTurn
          : withConversationTurn(agent.id, conversationId, chatTurn, {
              onBusy: terminal.info(
                "This conversation is busy in another session; your message goes once it finishes.",
              ),
            }).pipe(
              Effect.catchIf(
                (error): error is ConversationBusyError => error instanceof ConversationBusyError,
                (error) => Effect.die(error),
              ),
            );
        // A compaction during the turn may have queued suggestions; say so once it ends rather
        // than interrupting the turn.
        if (!ephemeral) {
          pendingSuggestionCount = yield* announcePendingSuggestions({
            onlyIfMoreThan: pendingSuggestionCount,
          }).pipe(
            Effect.catchCause((cause) =>
              logger
                .warn("Could not check pending memory suggestions", {
                  conversationId,
                  errorType: causeTypeOf(cause),
                })
                .pipe(Effect.as(pendingSuggestionCount)),
            ),
          );
        }
      }

      yield* closeOutRunningDetached;
      yield* stopBackgroundWork;
      yield* emitLifecycle("session-end");
      yield* saveSession(conversationHistory, { uiTranscript: uiTranscriptFromStore() });
      yield* finishMemoryPassesBeforeExit(
        announceMemoryPassNotice(terminal, {
          quiet: resolveDisplayConfig(appConfig).mode === "quiet",
        }),
      );
      if (!ephemeral && sessionTurnCount > 0) {
        yield* reflectInBackground(agent.id, conversationId, configPath);
      }
      // Stop mirroring state to the pane product once the session is over;
      // the exit hooks handle the pane release.
      detachPaneStateReporting();
      yield* logger.info("Chat session ended", {
        conversationId,
        reason: endReason,
        turns: sessionTurnCount,
        messagesReceived,
      });
      return { reason: endReason, messagesReceived } satisfies ChatSessionEnd;
    }).pipe(
      Effect.ensuring(Effect.suspend(() => handOffPendingTitleNamings)),
      Effect.ensuring(Effect.sync(() => stopShowingMemoryPasses())),
      Effect.ensuring(
        Effect.suspend(() => releaseConversation).pipe(
          Effect.andThen(
            Effect.sync(() => {
              store.registerModeSwitchHandler(null);
              store.registerImmediateCommandRunner(null);
              store.closeCommandPanel();
            }),
          ),
        ),
      ),
      Effect.catch((error) =>
        Effect.gen(function* () {
          const logger = yield* LoggerServiceTag;
          yield* logger.error("Chat session failed; returning to the caller as an exit", {
            errorType: errorTypeOf(error),
          });
          return { reason: "exit", messagesReceived: 0 } satisfies ChatSessionEnd;
        }),
      ),
    );
  }
}

/** Where a chat turn's message came from, as the turn-start log line records it. */
type ChatTurnOrigin =
  | "typed"
  | "queued"
  | "initial-message"
  | "delivery"
  | "goal"
  | "subagents-finished"
  | "background-results"
  | "retry"
  | "command";

/** How a chat turn ended, for the turn-finish log line. */
function chatTurnOutcome(turn: {
  readonly interrupted: boolean;
  readonly errored: boolean;
  readonly errorType: string | undefined;
}): "completed" | "failed" | "interrupted" {
  if (turn.interrupted || turn.errorType === "GenerationInterruptedError") {
    return "interrupted";
  }
  return turn.errored ? "failed" : "completed";
}

/** Persist accepted source facts, including interrupted partial answers, without live state. */
function uiTranscriptFromStore(): readonly ConversationUiEntry[] {
  store.flushOutputBatchNow();
  return store.getDocumentSnapshot().entries;
}

/**
 * Chat never counts toward the `daemon` spend caps and is never stopped by them, but the person
 * is told once per cap and window when one covering this agent is reached: the unattended work
 * it covers refuses to start until then (see `run-accounting.ts`).
 */
function warnWhenSpendCapReached(
  terminal: TerminalService,
  caps: DaemonConfig | undefined,
  agent: { readonly agentId: string; readonly agentName: string },
  warned: Set<string>,
) {
  return Effect.gen(function* () {
    const now = Date.now();
    const check = yield* checkSpendCaps(caps, { ...agent, source: "chat" }, { now }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const logger = yield* LoggerServiceTag;
          yield* logger.warn("Could not check the daemon spend caps; not warning this turn", {
            agentId: agent.agentId,
            errorType: errorTypeOf(error),
          });
          return { kind: "clear" } satisfies CapCheck;
        }),
      ),
    );
    if (check.kind === "clear") {
      return;
    }
    const key = capWindowKey(check, { day: localDayKey(now), monthKey: localMonthKey(now) });
    if (warned.has(key)) {
      return;
    }
    warned.add(key);
    yield* terminal.warn(
      `${describeCapCheck(check)} Chat is not capped; the unattended work it covers waits.`,
    );
  });
}
