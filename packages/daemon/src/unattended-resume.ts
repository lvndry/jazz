/**
 * @fileoverview One turn on an existing conversation with nobody at the keyboard — the daemon's
 * two reasons to start one being a job batch finishing and a wake trigger firing.
 *
 * `AgentRunner.run` signals a park by *failing* with `RunParkRequested`, which is not an error:
 * the run stopped on an approval, was persisted, and finishes later via `jazz runs approve <id>` or `jazz runs reject <id>`.
 * Both callers used to catch it as a failure, which logged an empty message, skipped the save so
 * the transcript was lost, and told nobody a run was waiting. A park is its own outcome here.
 */

import {
  loadConversationOrNull,
  saveRunTranscript,
  type Conversation,
} from "@jazz/adapters/history/conversation-history-service";
import {
  ConversationBusyError,
  withConversationTurn,
} from "@jazz/adapters/history/conversation-lease";
import { AgentRunner } from "@jazz/core/agent/agent-runner";
import { getAgentByIdentifier } from "@jazz/core/agent/agent-service";
import {
  isRetryableAnswerFailure,
  judgeAnswer,
  ranTools,
  type AnswerFailureCode,
} from "@jazz/core/agent/run/answer-outcome";
import { classifyRunError } from "@jazz/core/agent/run/park-signal";
import type { AgentResponse } from "@jazz/core/agent/types";
import { AgentConfigServiceTag } from "@jazz/core/interfaces/agent-config";
import { LoggerServiceTag } from "@jazz/core/interfaces/logger";
import { RunStoreTag } from "@jazz/core/interfaces/run-store";
import { enqueueNotification, notifyTargets } from "@jazz/core/notify/outbox";
import type { SpendSource } from "@jazz/core/spend/sources";
import type { ChatMessage } from "@jazz/core/types/message";
import type { DeliveryOutcome } from "@jazz/core/utils/delivery";
import { Effect, Option } from "effect";
import { daemonLog, errorFields } from "@/daemon/daemon-log";

export type UnattendedTurnSource = "job batch" | "wake trigger";

/** Where a turn's spend lands in the ledger, and how the notify channel names it. */
const TURN_SPEND_SOURCES: Readonly<Record<UnattendedTurnSource, SpendSource>> = {
  "job batch": "job",
  "wake trigger": "wake-trigger",
};

export interface UnattendedTurn {
  readonly agentId: string;
  readonly conversationId: string;
  readonly prompt: string;
  readonly fallbackTitle: string;
  /** Human-readable, for logs and the notification. */
  readonly source: UnattendedTurnSource;
  readonly sourceId: string;
}

function logSource(source: string): "job_batch" | "wake_trigger" | "other" {
  if (source === "job batch") {
    return "job_batch";
  }
  if (source === "wake trigger") {
    return "wake_trigger";
  }
  return "other";
}

/** The ids that tie an unattended turn's log lines to its trigger or batch and conversation. */
function turnLogFields(turn: UnattendedTurn) {
  return {
    source: logSource(turn.source),
    sourceId: turn.sourceId,
    agentId: turn.agentId,
    conversationId: turn.conversationId,
  };
}

/**
 * A parked turn produced real messages up to the approval; dropping them leaves the next turn
 * with no memory of having been woken.
 */
function persist(
  turn: UnattendedTurn,
  prior: Conversation | null,
  messages: readonly ChatMessage[],
) {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    yield* saveRunTranscript({
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      prior,
      fallbackTitle: turn.fallbackTitle,
      messages,
    }).pipe(
      Effect.catch((error) =>
        logger.warn("Unattended conversation save failed", {
          ...turnLogFields(turn),
          errorType: "save_failed",
          ...errorFields(error),
        }),
      ),
    );
  });
}

/**
 * A park arrives as a *failure*. Telling it apart from a real one is why this is its own
 * function: reading `parked` as `failed` is what lost the transcript and hid the waiting run.
 */
export type TurnOutcome =
  | { readonly kind: "finished"; readonly messages: readonly ChatMessage[] }
  | {
      readonly kind: "parked";
      readonly runId: string;
      readonly waitingOn: string;
      readonly expiresAt: string | undefined;
      readonly messages: readonly ChatMessage[] | undefined;
    }
  /** Parked, but never persisted, so there is no run to point anybody at. */
  | { readonly kind: "unresumable" }
  /**
   * The run ended without a usable answer (see `judgeAnswer`). `ranTools` says whether it
   * called tools before that, which makes running the prompt again repeat their effects.
   */
  | {
      readonly kind: "unanswered";
      readonly code: AnswerFailureCode;
      readonly error: string;
      readonly ranTools: boolean;
      readonly messages: readonly ChatMessage[];
    }
  | { readonly kind: "failed"; readonly error: string };

/** A run that returned normally, judged: finished with an answer, or unanswered. */
export function classifyTurnResponse(
  response: Pick<
    AgentResponse,
    | "content"
    | "artifacts"
    | "finishReason"
    | "emptyCompletion"
    | "interrupted"
    | "iterationLimited"
    | "costCapped"
    | "tokenCapped"
    | "durationCapped"
    | "toolCalls"
    | "messages"
  >,
): TurnOutcome {
  const messages = response.messages ?? [];
  const verdict = judgeAnswer(response);
  if (verdict.kind === "failed") {
    return {
      kind: "unanswered",
      code: verdict.code,
      error: verdict.message,
      ranTools: ranTools(response),
      messages,
    };
  }
  return classifyTurnOutcome({ ok: true, messages });
}

export function classifyTurnOutcome(
  result:
    | { readonly ok: true; readonly messages?: readonly ChatMessage[] }
    | { readonly ok: false; readonly error: unknown },
): TurnOutcome {
  if (result.ok) {
    return { kind: "finished", messages: result.messages ?? [] };
  }
  const ending = classifyRunError(result.error);
  if (ending.kind === "failed") {
    return ending;
  }
  const { park } = ending;
  if (park.runId === undefined) {
    return { kind: "unresumable" };
  }
  return {
    kind: "parked",
    runId: park.runId,
    waitingOn:
      park.pending.kind === "tool-approval" ? park.pending.request.toolName : park.pending.kind,
    expiresAt: park.expiresAt,
    messages: park.messages,
  };
}

/**
 * What a turn's outcome means for the item that caused it (a wake trigger, a batch's fan-in):
 * finishing and parking both delivered it (a park is persisted and the daemon announces it), while
 * a failure keeps the item for a retry, with the error text. A run that called tools and then
 * gave no answer counts as delivered, because a retry would repeat what those tools did; its
 * transcript is saved so the conversation shows what ran. A content-filtered answer is kept
 * without a retry, since the filter withholds it every time.
 */
export function turnDeliveryOutcome(outcome: TurnOutcome): DeliveryOutcome {
  switch (outcome.kind) {
    case "finished":
    case "parked":
      return { delivered: true };
    case "unresumable":
      return {
        delivered: false,
        error: "The run stopped for an approval, but its state could not be saved to resume it.",
        retryable: true,
      };
    case "unanswered":
      if (outcome.ranTools) {
        return { delivered: true };
      }
      return {
        delivered: false,
        error: outcome.error,
        retryable: isRetryableAnswerFailure(outcome.code),
      };
    case "failed":
      return { delivered: false, error: outcome.error, retryable: true };
  }
}

/**
 * Tell the person a turn ended without delivering its item. A failed run is reported by the run's
 * own accounting; the endings that reach no run exit (an approval that could not be saved, an
 * answer that never came) would otherwise leave a wake trigger or batch failed in silence, and
 * nothing may be running to retry it. One notice per item, however often it is retried.
 */
function notifyTurnNotDelivered(turn: UnattendedTurn, error: string) {
  return Effect.gen(function* () {
    const config = yield* AgentConfigServiceTag;
    const appConfig = yield* config.appConfig;
    yield* enqueueNotification(
      notifyTargets(appConfig),
      {
        kind: "unattended-failed",
        source: TURN_SPEND_SOURCES[turn.source],
        name: turn.sourceId,
        agentId: turn.agentId,
        error,
      },
      { dedupeKey: `undelivered:${turn.source}:${turn.agentId}:${turn.sourceId}` },
    );
  }).pipe(
    Effect.catch((failure) =>
      daemonLog("warn", "Undelivered-turn notice could not be queued", {
        ...turnLogFields(turn),
        ...errorFields(failure),
      }),
    ),
  );
}

/**
 * Run one unattended turn and report whether it delivered the item that caused it. A missing
 * agent fails without retrying, since there is nothing to resume into.
 */
/**
 * How long an unattended turn waits for another turn on its conversation (a chat turn, a goal
 * cycle) before giving the item back for a later retry.
 */
const UNATTENDED_LEASE_MAX_WAIT_MS = 30 * 60_000;

/**
 * Exported for test: whether a run on this conversation is parked on an approval. Its resume
 * builds on the history it parked with, so a turn run meanwhile would make that resume fork; the
 * turn waits for it.
 */
export function hasParkedRun(conversationId: string) {
  return Effect.gen(function* () {
    const store = yield* Effect.serviceOption(RunStoreTag);
    if (Option.isNone(store)) {
      return false;
    }
    const runs = yield* store.value.list({ conversationId });
    return runs.some((run) => run.state.kind === "input-required");
  });
}

export function runUnattendedTurn(turn: UnattendedTurn) {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    const fields = turnLogFields(turn);
    const startedAt = Date.now();
    const agentResult = yield* getAgentByIdentifier(turn.agentId).pipe(Effect.result);
    if (agentResult._tag === "Failure") {
      yield* logger.warn("Unattended run skipped: agent not found", {
        ...fields,
        errorType: "agent_not_found",
      });
      const missingAgent: DeliveryOutcome = {
        delivered: false,
        error: `Agent "${turn.agentId}" was not found.`,
        retryable: false,
      };
      return missingAgent;
    }
    const agent = agentResult.success;

    // The lease spans the load and the save, so the turn builds on whatever the turn before it
    // saved instead of forking beside it.
    const leaseRequestedAt = Date.now();
    const leased = yield* withConversationTurn(
      turn.agentId,
      turn.conversationId,
      Effect.gen(function* () {
        if (yield* hasParkedRun(turn.conversationId)) {
          return { kind: "behind-park" } as const;
        }
        const priorRecord = yield* loadConversationOrNull(turn.agentId, turn.conversationId);
        yield* logger.info("Unattended run started", {
          ...fields,
          leaseWaitMs: Date.now() - leaseRequestedAt,
          priorMessages: priorRecord?.messages.length ?? 0,
        });

        const outcome = yield* AgentRunner.run({
          agent,
          userInput: turn.prompt,
          conversationId: turn.conversationId,
          parkWhenUnattended: true,
          origin: { source: TURN_SPEND_SOURCES[turn.source], name: turn.sourceId },
          ...(priorRecord !== null ? { conversationHistory: priorRecord.messages } : {}),
        }).pipe(
          Effect.map(classifyTurnResponse),
          Effect.catch((error) => Effect.succeed(classifyTurnOutcome({ ok: false, error }))),
        );

        switch (outcome.kind) {
          case "failed":
            yield* logger.warn("Unattended run failed", {
              ...fields,
              errorType: "run_failed",
              error: outcome.error,
            });
            break;

          case "unanswered":
            yield* logger.warn(
              outcome.ranTools
                ? "Unattended run called tools but gave no answer; not retrying"
                : "Unattended run gave no answer",
              {
                ...fields,
                errorType: outcome.code,
                error: outcome.error,
              },
            );
            if (outcome.ranTools && outcome.messages.length > 0) {
              yield* persist(turn, priorRecord, outcome.messages);
            }
            break;

          case "unresumable":
            yield* logger.warn("Unattended run could not save required approval", {
              ...fields,
              errorType: "approval_save_failed",
            });
            break;

          case "parked": {
            yield* logger.info("Unattended run parked waiting for approval", {
              ...fields,
              status: "awaiting_approval",
              runId: outcome.runId,
              waitingOn: outcome.waitingOn,
            });
            if (outcome.messages !== undefined) {
              yield* persist(turn, priorRecord, outcome.messages);
            }
            // The daemon's notifier announces every parked run, with how to answer it.
            break;
          }

          case "finished":
            yield* persist(
              turn,
              priorRecord,
              outcome.messages.length > 0 ? outcome.messages : (priorRecord?.messages ?? []),
            );
            break;
        }
        return outcome;
      }),
      { maxWaitMs: UNATTENDED_LEASE_MAX_WAIT_MS },
    ).pipe(
      Effect.catchIf(
        (error): error is ConversationBusyError => error instanceof ConversationBusyError,
        (error) => Effect.succeed({ kind: "busy", error: error.message } as const),
      ),
    );
    if (leased.kind === "behind-park" || leased.kind === "busy") {
      yield* logger.info("Unattended run deferred", {
        ...fields,
        reason: leased.kind === "busy" ? "conversation-busy" : "behind-parked-run",
        waitedMs: Date.now() - leaseRequestedAt,
      });
      const deferred: DeliveryOutcome = {
        delivered: false,
        error:
          leased.kind === "busy"
            ? leased.error
            : "A run in this conversation is waiting for an approval; this turn follows it once it is answered.",
        retryable: true,
      };
      return deferred;
    }
    const outcome = leased;
    const delivery = turnDeliveryOutcome(outcome);
    yield* logger.info("Unattended run finished", {
      ...fields,
      outcome: outcome.kind,
      delivered: delivery.delivered,
      ...(delivery.delivered ? {} : { retryable: delivery.retryable }),
      durationMs: Date.now() - startedAt,
    });
    if (!delivery.delivered && outcome.kind !== "failed") {
      yield* notifyTurnNotDelivered(turn, delivery.error);
    }
    return delivery;
  });
}
