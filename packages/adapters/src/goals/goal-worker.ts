/**
 * @fileoverview Runs goal cycles from the Jazz daemon and settles them.
 *
 * The decisions live in core (`goal-controls`, `goal-reconcile`, `goal-usage`); this module
 * does the I/O around them. A cycle is claimed durably before its run starts, runs as an
 * ordinary agent run in the goal's private conversation, and is settled through
 * `settleCycle` however it ends: finished here, resumed after an approval elsewhere, or
 * found dead by a later tick. Nothing is replayed after a crash; an unverifiable cycle is
 * left for the user to review.
 */

import { randomUUID } from "node:crypto";
import { AgentRunner } from "@jazz/core/agent/agent-runner";
import {
  goalEvaluationRepairMessages,
  goalEvaluationSchemaForPlan,
  validateGoalEvaluation,
  type GoalEvaluationResult,
} from "@jazz/core/agent/goal/goal-evaluation";
import { cycleMessages, goalCyclePrompt } from "@jazz/core/agent/goal/goal-prompt";
import { settleCycle, type EndedRun } from "@jazz/core/agent/goal/goal-reconcile";
import {
  asInput,
  type GoalLimit,
  type GoalRecord,
  type GoalRecordInput,
} from "@jazz/core/agent/goal/goal-record";
import { CLAIMED_GOAL_STATES } from "@jazz/core/agent/goal/goal-state";
import { addSpend, reachedLimit } from "@jazz/core/agent/goal/goal-usage";
import type { RunCost } from "@jazz/core/agent/metrics/agent-run-metrics";
import type { CancelCause } from "@jazz/core/agent/run/cancel-cause";
import { runToOutcome, type RunOutcome } from "@jazz/core/agent/run/park-signal";
import { resumeRun, type ResumeRunOptions } from "@jazz/core/agent/run/resume";
import type { RunRecord } from "@jazz/core/agent/run/run-record";
import { priceOneOffCall, runSpend, type RunSpend } from "@jazz/core/agent/run/run-spend";
import { reparkedState } from "@jazz/core/agent/run/run-state";
import { goalCycleReport } from "@jazz/core/agent/tools/goal-report";
import type { AgentResponse, AgentRunnerOptions } from "@jazz/core/agent/types";
import { AgentConfigServiceTag } from "@jazz/core/interfaces/agent-config";
import { AgentServiceTag } from "@jazz/core/interfaces/agent-service";
import { FileSystemContextServiceTag } from "@jazz/core/interfaces/fs";
import { GoalStoreTag } from "@jazz/core/interfaces/goal-store";
import { LLMServiceTag } from "@jazz/core/interfaces/llm";
import { LoggerServiceTag } from "@jazz/core/interfaces/logger";
import { RunStoreTag } from "@jazz/core/interfaces/run-store";
import { nextCycleBlockedBySpend } from "@jazz/core/spend/run-accounting";
import type { Agent } from "@jazz/core/types";
import type { ChatMessage } from "@jazz/core/types/message";
import { currentProcessOwner, localOwnerStatus } from "@jazz/core/utils/process";
import { Effect, Fiber } from "effect";
import { withConversationTurn } from "@/adapters/history/conversation-lease";
import { claimOwnerStatus, inFlight } from "@/adapters/runs/runs-in-flight";
import {
  causeLogFields,
  errorLogFields,
  refusedWriteReason,
} from "@/adapters/runs/worker-log-fields";
import {
  loadConversationOrNull,
  saveRunTranscript,
  type Conversation,
} from "@jazz/adapters/history/conversation-history-service";

/** A goal without a name is shown by the start of its id, as `jazz goal` commands accept it. */
const GOAL_ID_PREFIX_CHARS = 8;

/** How the ledger and notifications name a goal: the same label `jazz daemon status` shows. */
function goalName(goal: GoalRecord): string {
  return goal.name ?? goal.goalId.slice(0, GOAL_ID_PREFIX_CHARS);
}

/** A disposition is a small JSON object; this bounds a repair call that would ramble. */
const REPAIR_MAX_OUTPUT_TOKENS = 1_600;

function endedRun(run: RunRecord | undefined): EndedRun | undefined {
  if (run === undefined) {
    return { kind: "missing" };
  }
  const spend = runSpend(run);
  switch (run.state.kind) {
    case "completed":
      return { kind: "completed", spend };
    case "failed":
      return run.state.cause === "interrupted"
        ? { kind: "interrupted", cause: "shutdown", spend }
        : { kind: "failed", error: run.state.error, spend };
    case "canceled":
      return { kind: "canceled", spend };
    default:
      return undefined;
  }
}

/**
 * Compare-and-set a goal, logging a refused write instead of failing the caller. A version
 * conflict means another writer moved the goal first and the next tick sees its state; a
 * rejection at the expected version is an invariant violation or an I/O failure, and the log
 * names it rather than leaving the goal silently where it was.
 */
function writeGoal(goal: GoalRecord, next: GoalRecordInput, purpose: string) {
  return Effect.gen(function* () {
    const goals = yield* GoalStoreTag;
    const logger = yield* LoggerServiceTag;
    const written = yield* goals.compareAndSet(goal.goalId, goal.version, next).pipe(Effect.result);
    if (written._tag === "Success") {
      yield* logger.debug("Goal updated", {
        goalId: goal.goalId,
        purpose,
        from: goal.state.kind,
        to: next.state.kind,
        version: written.success.version,
      });
      return;
    }
    const stored = yield* goals.get(goal.goalId);
    yield* logger.warn("Goal update refused", {
      goalId: goal.goalId,
      purpose,
      from: goal.state.kind,
      to: next.state.kind,
      reason: refusedWriteReason(stored, goal.version),
      ...errorLogFields(written.failure),
    });
  });
}

/** `prior` is the conversation as the cycle loaded it before running, which the save builds on. */
function saveGoalTranscript(
  goal: GoalRecord,
  prior: Conversation | null,
  messages: readonly ChatMessage[],
) {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    yield* saveRunTranscript({
      agentId: goal.agentId,
      conversationId: goal.conversationId,
      prior,
      fallbackTitle: goal.plan.objective,
      messages,
    }).pipe(
      Effect.catch((error) =>
        logger.warn("Goal transcript not saved", {
          goalId: goal.goalId,
          conversationId: goal.conversationId,
          messageCount: messages.length,
          ...errorLogFields(error),
        }),
      ),
    );
  });
}

const NO_REPAIR: RunSpend = { totalTokens: 0, costUSD: 0, activeDurationMs: 0 };

/** What the repair call spent, so the goal is charged for it. */
function repairSpend(
  agent: Agent,
  usage: Parameters<typeof priceOneOffCall>[1],
  durationMs: number,
) {
  return priceOneOffCall(agent, usage).pipe(
    Effect.map((price): RunSpend => ({
      totalTokens: price.totalTokens,
      ...(price.costUSD !== undefined ? { costUSD: price.costUSD } : {}),
      activeDurationMs: durationMs,
    })),
  );
}

/**
 * Check a completed cycle's disposition, with one schema-constrained repair pass when the
 * cycle's own answer does not validate. The repaired answer passes the same evidence check,
 * so repair can recover a misformatted disposition but never invent a completion. Returns
 * the repair's spend so the goal is charged for it.
 */
function evaluateCycle(goal: GoalRecord, cycleMessages: readonly ChatMessage[]) {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    const assistantOutput = [...cycleMessages]
      .reverse()
      .find((message) => message.role === "assistant")?.content;
    const reported = goalCycleReport(cycleMessages);
    if (reported === undefined && assistantOutput === undefined) {
      const evaluation: GoalEvaluationResult = {
        kind: "invalid",
        reason: "The cycle ended without an answer.",
      };
      return { evaluation, repair: NO_REPAIR };
    }
    const first = validateGoalEvaluation(
      reported ?? assistantOutput ?? "",
      goal.plan,
      cycleMessages,
    );
    if (first.kind === "valid") {
      return { evaluation: first, repair: NO_REPAIR };
    }
    const agents = yield* AgentServiceTag;
    const llm = yield* LLMServiceTag;
    const agent = yield* agents.getAgent(goal.agentId);
    const startedAt = Date.now();
    const repaired = yield* llm
      .createChatCompletion(agent.config.llm.provider, {
        model: agent.config.llm.model,
        messages: goalEvaluationRepairMessages(
          goal.plan,
          goal.lastProgress,
          assistantOutput ?? reported ?? "",
          cycleMessages,
        ),
        temperature: 0,
        maxTokens: REPAIR_MAX_OUTPUT_TOKENS,
        reasoning: "disable",
        outputSchema: goalEvaluationSchemaForPlan(goal.plan),
        ...(agent.config.llm.apiKeys !== undefined
          ? { providerApiKeys: agent.config.llm.apiKeys }
          : {}),
        ...(agent.config.llm.baseUrls !== undefined
          ? { providerBaseUrls: agent.config.llm.baseUrls }
          : {}),
      })
      .pipe(Effect.result);
    const repairMs = Date.now() - startedAt;
    if (repaired._tag === "Failure") {
      yield* logger.warn("Goal disposition repair failed", {
        goalId: goal.goalId,
        durationMs: repairMs,
        ...errorLogFields(repaired.failure),
      });
      return { evaluation: first, repair: yield* repairSpend(agent, undefined, repairMs) };
    }
    const second = validateGoalEvaluation(repaired.success.content, goal.plan, cycleMessages);
    yield* logger.info("Goal disposition repaired", {
      goalId: goal.goalId,
      valid: second.kind === "valid",
      reportedByTool: reported !== undefined,
      durationMs: repairMs,
    });
    return {
      evaluation: second.kind === "valid" ? withRejection(second, first, reported) : first,
      repair: yield* repairSpend(agent, repaired.success.usage, repairMs),
    };
  });
}

/**
 * A repaired disposition that carries on the goal, told why the cycle's own report was not
 * accepted, so the next cycle fixes the report instead of redoing work that is already done.
 */
function withRejection(
  repaired: Extract<GoalEvaluationResult, { kind: "valid" }>,
  rejected: GoalEvaluationResult,
  reported: string | undefined,
): GoalEvaluationResult {
  const { evaluation } = repaired;
  if (rejected.kind !== "invalid" || reported === undefined || evaluation.status !== "continue") {
    return repaired;
  }
  return {
    kind: "valid",
    evaluation: {
      ...evaluation,
      nextAction: `${evaluation.nextAction} The last report_goal_cycle was not accepted: ${rejected.reason} If the work is done, report again with quotes copied word for word from tool output.`,
    },
  };
}

/**
 * Settle the goal's open cycle for `runId` once its run has ended. `cycleMessages` are the
 * messages the cycle added; without them a completed run cannot be checked and goes to review.
 */
export function finishCycle(
  goalId: string,
  runId: string,
  cycleMessages: readonly ChatMessage[],
  runCap?: Exclude<GoalLimit, "cycles">,
) {
  return Effect.gen(function* () {
    const goals = yield* GoalStoreTag;
    const runs = yield* RunStoreTag;
    const logger = yield* LoggerServiceTag;
    const goal = yield* goals.get(goalId);
    if (goal?.cycle?.runId !== runId) {
      yield* logger.debug("Goal cycle settle skipped", {
        goalId,
        runId,
        reason: goal === undefined ? "goal-missing" : "cycle-moved-on",
      });
      return;
    }
    const run = yield* runs.get(runId);
    const ended = endedRun(run);
    if (ended === undefined) {
      yield* logger.debug("Goal cycle settle skipped", {
        goalId,
        runId,
        reason: "run-not-ended",
        runState: run?.state.kind ?? null,
      });
      return;
    }
    let settleGoal = goal;
    let evaluation: GoalEvaluationResult | undefined;
    if (ended.kind === "completed" && cycleMessages.length > 0) {
      const checked = yield* evaluateCycle(goal, cycleMessages);
      evaluation = checked.evaluation;
      settleGoal = { ...goal, usage: addSpend(goal.usage, checked.repair) };
    }
    const next = settleCycle(settleGoal, {
      run: ended,
      ...(evaluation !== undefined ? { evaluation } : {}),
      ...(runCap !== undefined ? { cappedBy: runCap } : {}),
    });
    yield* logger.info("Goal cycle settled", {
      goalId,
      runId,
      run: ended.kind,
      evaluation: evaluation?.kind ?? null,
      disposition: evaluation?.kind === "valid" ? evaluation.evaluation.status : null,
      cappedBy: runCap ?? null,
      from: goal.state.kind,
      to: next.state.kind,
      cycles: next.usage.cycles,
    });
    if (evaluation?.kind === "valid" && evaluation.evaluation.status === "blocked") {
      yield* logger.debug("Goal cycle reported blocked", {
        goalId: goal.goalId,
        blockerRounds: next.blockerStreak?.rounds,
        blockedReports: next.blockerStreak?.reports,
        outcome: next.state.kind,
      });
    }
    yield* writeGoal(goal, next, "settle its cycle");
  });
}

/**
 * Record that the goal's cycle run is parked on user input. A pause requested while it was
 * running takes effect now; a cancel cancels the parked run and settles the cycle.
 */
export function settleParkedCycle(goalId: string, runId: string) {
  return Effect.gen(function* () {
    const goals = yield* GoalStoreTag;
    const runs = yield* RunStoreTag;
    const logger = yield* LoggerServiceTag;
    const goal = yield* goals.get(goalId);
    const cycle = goal?.cycle;
    if (goal === undefined || cycle?.runId !== runId) {
      yield* logger.debug("Goal parked cycle skipped", {
        goalId,
        runId,
        reason: goal === undefined ? "goal-missing" : "cycle-moved-on",
      });
      return;
    }
    const run = yield* runs.get(runId);
    if (run?.state.kind !== "input-required") {
      yield* logger.debug("Goal parked cycle skipped", {
        goalId,
        runId,
        reason: "run-not-parked",
        runState: run?.state.kind ?? null,
      });
      return;
    }
    const reason = run.state.pending.kind === "tool-approval" ? "approval" : "question";
    if (cycle.stopAfter === "cancel") {
      yield* logger.info("Goal parked cycle canceled", { goalId, runId, pending: reason });
      yield* runs.transition(runId, { kind: "canceled", at: "parked" }).pipe(
        Effect.catch((error) =>
          logger.warn("Goal parked run not canceled", {
            goalId,
            runId,
            ...errorLogFields(error),
          }),
        ),
      );
      yield* finishCycle(goalId, runId, []);
      return;
    }
    if (cycle.stopAfter === "pause") {
      yield* logger.info("Goal paused at its parked cycle", { goalId, runId, pending: reason });
      const { stopAfter: _stopAfter, ...openCycle } = cycle;
      yield* writeGoal(
        goal,
        { ...asInput(goal), state: { kind: "paused" }, cycle: openCycle },
        "pause at its parked run",
      );
      return;
    }
    const alreadyWaiting = goal.state.kind === "awaiting-input" && goal.state.reason === reason;
    if (goal.state.kind === "active" || (goal.state.kind === "awaiting-input" && !alreadyWaiting)) {
      yield* logger.info("Goal cycle awaiting input", { goalId, runId, pending: reason });
      yield* writeGoal(
        goal,
        { ...asInput(goal), state: { kind: "awaiting-input", reason } },
        "wait for input",
      );
      return;
    }
    yield* logger.debug("Goal parked cycle skipped", {
      goalId,
      runId,
      reason: alreadyWaiting ? "already-awaiting-input" : "goal-not-active",
      state: goal.state.kind,
    });
  });
}

/**
 * Claim a cycle for a due goal. Returns the run to start, or nothing when the goal hit a
 * limit or another writer claimed it first. The claim is durable before any work begins.
 */
function claimCycle(goal: GoalRecord) {
  return Effect.gen(function* () {
    const agents = yield* AgentServiceTag;
    const logger = yield* LoggerServiceTag;
    const limit = reachedLimit(goal);
    if (limit !== undefined) {
      yield* logger.info("Goal stopped at its cycle cap", { goalId: goal.goalId, limit });
      yield* writeGoal(
        goal,
        { ...asInput(goal), state: { kind: "budget-limited", limit } },
        "stop at its cycle cap",
      );
      return undefined;
    }
    const agent = yield* agents.getAgent(goal.agentId).pipe(Effect.result);
    if (agent._tag === "Failure") {
      yield* logger.warn("Goal agent unavailable", {
        goalId: goal.goalId,
        agentId: goal.agentId,
        ...errorLogFields(agent.failure),
      });
      yield* writeGoal(
        goal,
        {
          ...asInput(goal),
          state: { kind: "review-required", reason: "The goal's agent is no longer available." },
        },
        "report its missing agent",
      );
      return undefined;
    }
    const goals = yield* GoalStoreTag;
    const runId = randomUUID();
    const claimed = yield* goals
      .compareAndSet(goal.goalId, goal.version, {
        ...asInput(goal),
        state: { kind: "active" },
        cycle: { runId, owner: currentProcessOwner() },
        latestRunId: runId,
        usage: { ...goal.usage, cycles: goal.usage.cycles + 1 },
      })
      .pipe(Effect.result);
    if (claimed._tag === "Failure") {
      const stored = yield* goals.get(goal.goalId);
      yield* logger.warn("Goal cycle claim refused", {
        goalId: goal.goalId,
        reason: refusedWriteReason(stored, goal.version),
        ...errorLogFields(claimed.failure),
      });
      return undefined;
    }
    yield* logger.info("Goal cycle claimed", {
      goalId: goal.goalId,
      runId,
      agentId: goal.agentId,
      conversationId: goal.conversationId,
      cycle: claimed.success.usage.cycles,
      attended: goal.attendedBy !== undefined,
    });
    return { goal: claimed.success, agent: agent.success, runId };
  });
}

function runCycle(goal: GoalRecord, agent: Agent, runId: string) {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    const fileSystemContext = yield* FileSystemContextServiceTag;
    const placed = yield* fileSystemContext
      .setCwd({ agentId: goal.agentId, conversationId: goal.conversationId }, goal.workingDirectory)
      .pipe(Effect.result);
    if (placed._tag === "Failure") {
      yield* logger.warn("Goal working directory unavailable", {
        goalId: goal.goalId,
        runId,
        ...errorLogFields(placed.failure),
      });
      yield* writeGoal(
        goal,
        settleCycle(goal, {
          run: { kind: "missing" },
          unchecked: `The goal's directory, ${goal.workingDirectory}, is gone or unreadable, so no cycle ran there.`,
        }),
        "stop a cycle whose working directory is gone",
      );
      return "settled";
    }
    // Held from the load to the save, so the cycle builds on the chat's last turn instead of
    // forking beside it.
    return yield* withConversationTurn(
      goal.agentId,
      goal.conversationId,
      Effect.gen(function* () {
        const prior = yield* loadConversationOrNull(goal.agentId, goal.conversationId);
        yield* logger.info("Goal cycle run started", {
          goalId: goal.goalId,
          runId,
          agentId: goal.agentId,
          conversationId: goal.conversationId,
          priorMessages: prior?.messages.length ?? 0,
        });
        const runStartedAt = Date.now();
        const outcome = yield* runToOutcome(
          AgentRunner.run({
            agent,
            runId,
            userInput: goalCyclePrompt(goal, runId),
            conversationId: goal.conversationId,
            ...(goal.approvalPolicy !== undefined
              ? { autoApprovePolicy: goal.approvalPolicy }
              : {}),
            parkWhenUnattended: true,
            startedBy: "goal",
            origin: { source: "goal", name: goalName(goal) },
            conversationHistory: [...(prior?.messages ?? [])],
          }),
        );
        const interrupted = outcome.kind === "finished" && outcome.response.interrupted === true;
        yield* logger.info("Goal cycle run ended", {
          goalId: goal.goalId,
          runId,
          outcome: outcome.kind,
          interrupted,
          durationMs: Date.now() - runStartedAt,
        });
        if (interrupted) {
          yield* settleInterruptedCycle(
            goal,
            runId,
            outcome.response.cancelCause ?? "user",
            outcome.response.messages ?? [],
            { saveOnto: prior },
          );
          return "interrupted" as const;
        }
        yield* settleRunOutcome(goal, runId, outcome, { saveOnto: prior });
        return "settled" as const;
      }),
      {
        onBusy: logger.info("Goal cycle waiting for its conversation", {
          goalId: goal.goalId,
          runId,
          conversationId: goal.conversationId,
        }),
      },
    );
  });
}

/**
 * The user stopped a cycle running in front of them. Its work so far is kept and the goal is
 * paused, so nothing carries on that they did not ask for; resuming continues from the
 * transcript. A cancel already recorded on the cycle still wins.
 */
/**
 * Where a settled cycle's transcript goes: the worker saves it to the goal's conversation,
 * building on the conversation as the cycle loaded it, but a turn the chat ran is already in
 * the chat's conversation, which the chat saves itself.
 */
type CycleTranscript = { readonly saveOnto: Conversation | null } | "chat-owned";

function settleInterruptedCycle(
  goal: GoalRecord,
  runId: string,
  cause: CancelCause,
  messages: readonly ChatMessage[],
  transcript: CycleTranscript,
) {
  return Effect.gen(function* () {
    const goals = yield* GoalStoreTag;
    const runs = yield* RunStoreTag;
    if (transcript !== "chat-owned" && messages.length > 0) {
      yield* saveGoalTranscript(goal, transcript.saveOnto, messages);
    }
    const logger = yield* LoggerServiceTag;
    const current = yield* goals.get(goal.goalId);
    const cycle = current?.cycle;
    if (current === undefined || cycle?.runId !== runId) {
      yield* logger.debug("Goal interrupted cycle skipped", {
        goalId: goal.goalId,
        runId,
        reason: current === undefined ? "goal-missing" : "cycle-moved-on",
      });
      return;
    }
    const run = yield* runs.get(runId);
    yield* logger.info("Goal cycle interrupted", {
      goalId: goal.goalId,
      runId,
      cancelCause: cause,
      stopAfter: cycle.stopAfter ?? null,
    });
    yield* writeGoal(
      current,
      settleCycle(current, {
        run: {
          kind: "interrupted",
          cause,
          spend: run === undefined ? NO_REPAIR : runSpend(run),
        },
      }),
      "settle the interrupted cycle",
    );
  });
}

function withoutAttendance(goal: GoalRecord): GoalRecordInput {
  const { attendedBy: _attendedBy, ...rest } = asInput(goal);
  return rest;
}

/**
 * Claim the next turn of a goal the chat runs itself, as a cycle: budget-checked, counted, and
 * marked in flight. Returns the prompt and run options for an ordinary chat turn, so the turn
 * renders like any other; undefined when the goal is no longer active here.
 */
export function claimChatGoalTurn(goalId: string) {
  return Effect.gen(function* () {
    const goals = yield* GoalStoreTag;
    const goal = yield* goals.get(goalId);
    if (goal === undefined || goal.state.kind !== "active" || goal.cycle !== undefined) {
      const logger = yield* LoggerServiceTag;
      yield* logger.debug("Goal chat turn not claimed", {
        goalId,
        reason:
          goal === undefined
            ? "goal-missing"
            : goal.state.kind !== "active"
              ? "not-active"
              : "cycle-in-flight",
        state: goal?.state.kind ?? null,
      });
      return undefined;
    }
    const claim = yield* claimCycle(goal);
    if (claim === undefined) {
      return undefined;
    }
    return {
      goal: claim.goal,
      runId: claim.runId,
      prompt: goalCyclePrompt(claim.goal, claim.runId, { attended: true }),
      runOptions: { runId: claim.runId, startedBy: "goal" } satisfies Partial<AgentRunnerOptions>,
    };
  });
}

/**
 * Settle a goal turn the chat ran, from how it ended, and return the goal as it now stands. An
 * interrupted turn pauses the goal. The chat keeps its own conversation, so nothing is saved here.
 */
export function settleChatGoalTurn(
  goal: GoalRecord,
  runId: string,
  outcome: RunOutcome<AgentResponse>,
) {
  return Effect.gen(function* () {
    const goals = yield* GoalStoreTag;
    if (outcome.kind === "finished" && outcome.response.interrupted === true) {
      yield* settleInterruptedCycle(
        goal,
        runId,
        outcome.response.cancelCause ?? "user",
        [],
        "chat-owned",
      );
    } else {
      yield* settleRunOutcome(goal, runId, outcome, "chat-owned");
    }
    return yield* goals.get(goal.goalId);
  });
}

/** Writers racing one goal are a chat, a daemon and a person; losing this often means a fault. */
const MAX_LATE_SPEND_ATTEMPTS = 5;

/**
 * Add what a goal's sub-agents spent after the turn that started them was settled. Adding is
 * independent of what another writer changed, so a version conflict is retried on the fresh
 * record. Call it between turns: a write while a cycle settles would make that settle conflict.
 *
 * Succeeds with whether the spend is accounted for: written, or its goal no longer exists.
 */
export function chargeLateGoalSpend(goalId: string, spend: RunCost) {
  return Effect.gen(function* () {
    const goals = yield* GoalStoreTag;
    const logger = yield* LoggerServiceTag;
    for (let attempt = 1; ; attempt++) {
      const goal = yield* goals.get(goalId);
      if (goal === undefined) {
        yield* logger.debug("Late goal spend skipped", { goalId, reason: "goal-missing" });
        return true;
      }
      const usage = addSpend(goal.usage, {
        totalTokens: 0,
        activeDurationMs: 0,
        ...(spend.costIncomplete ? {} : { costUSD: spend.costUSD ?? 0 }),
      });
      const written = yield* goals
        .compareAndSet(goalId, goal.version, { ...asInput(goal), usage })
        .pipe(Effect.result);
      if (written._tag === "Success") {
        yield* logger.debug("Late goal spend added", { goalId, attempt });
        return true;
      }
      const reason = refusedWriteReason(yield* goals.get(goalId), goal.version);
      if (reason !== "version-conflict" || attempt === MAX_LATE_SPEND_ATTEMPTS) {
        yield* logger.warn("Late goal spend not added", {
          goalId,
          reason,
          attempts: attempt,
          ...errorLogFields(written.failure),
        });
        return false;
      }
    }
  });
}

export interface LateGoalSpend {
  readonly goalId: string;
  readonly spend: RunCost;
}

/**
 * Charge every held spend to its goal, removing from `held` only what is accounted for, so a
 * later call retries the rest. A goal store that cannot be read dies rather than fails, so
 * defects are caught too: accounting never ends the chat that calls this.
 */
export function chargeHeldGoalSpend(held: LateGoalSpend[]) {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    for (const entry of [...held]) {
      yield* chargeLateGoalSpend(entry.goalId, entry.spend).pipe(
        Effect.catchCause((cause) =>
          Effect.as(
            logger.warn("Late goal spend not added", {
              goalId: entry.goalId,
              reason: "store-failed",
              ...causeLogFields(cause),
            }),
            false,
          ),
        ),
        Effect.tap((accountedFor) =>
          Effect.sync(() => {
            if (accountedFor) {
              held.splice(held.indexOf(entry), 1);
            }
          }),
        ),
        // Stopping between the write and the removal would charge the goal twice.
        Effect.uninterruptible,
      );
    }
    if (held.length > 0) {
      yield* logger.warn("Late goal spend kept for the next attempt", { held: held.length });
    }
  });
}

/**
 * A goal whose attending chat died without handing it off. An active goal is paused, so the
 * daemon never runs it with authority the user did not grant for running unattended; a goal
 * in any other state only loses the stale mark.
 */
function releaseAbandonedAttendance(goal: GoalRecord) {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    const released = withoutAttendance(goal);
    yield* logger.info("Goal released by its stopped chat", {
      goalId: goal.goalId,
      state: goal.state.kind,
      pausing: goal.state.kind === "active",
      cycleOpen: goal.cycle !== undefined,
    });
    if (goal.state.kind !== "active") {
      yield* writeGoal(goal, released, "forget a chat that stopped attending it");
      return;
    }
    yield* writeGoal(
      goal,
      goal.cycle === undefined
        ? { ...released, state: { kind: "paused" } }
        : {
            ...released,
            state: { kind: "stopping" },
            cycle: { ...goal.cycle, stopAfter: "pause" },
          },
      "pause a goal whose chat stopped",
    );
  });
}

function settleRunOutcome(
  goal: GoalRecord,
  runId: string,
  outcome: RunOutcome<AgentResponse>,
  transcript: CycleTranscript,
) {
  return Effect.gen(function* () {
    if (outcome.kind === "parked") {
      if (transcript !== "chat-owned" && outcome.park.messages !== undefined) {
        yield* saveGoalTranscript(goal, transcript.saveOnto, outcome.park.messages);
      }
      yield* settleParkedCycle(goal.goalId, runId);
      return;
    }
    if (outcome.kind === "failed") {
      yield* finishCycle(goal.goalId, runId, []);
      return;
    }
    const messages = outcome.response.messages ?? [];
    if (transcript !== "chat-owned") {
      yield* saveGoalTranscript(goal, transcript.saveOnto, messages);
    }
    yield* finishCycle(goal.goalId, runId, cycleMessages(messages, runId));
  });
}

/**
 * Settle a cycle whose run is `working` but whose process is gone. A resumed run carries its
 * parked snapshot, so it goes back to waiting for its answer; anything else failed, and the
 * run is closed too so nothing can re-park and run it outside the goal later.
 */
/**
 * A cycle whose process cannot be checked from here (another host, or a start time `ps`
 * cannot read) is neither trusted as running nor replayed: the goal stops for review, and a
 * cancel already requested on it is applied.
 */
function settleUnverifiableCycle(goal: GoalRecord) {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    yield* logger.warn("Goal cycle owner unverifiable", {
      goalId: goal.goalId,
      runId: goal.cycle?.runId ?? null,
    });
    yield* writeGoal(
      goal,
      settleCycle(goal, {
        run: { kind: "missing" },
        unchecked:
          "Jazz cannot tell whether the process running this cycle is still working (it ran on another host, or its process cannot be inspected); check for side effects before continuing.",
      }),
      "stop a cycle whose owner cannot be verified",
    );
  });
}

function settleDeadWorkingRun(goal: GoalRecord, run: RunRecord) {
  return Effect.gen(function* () {
    const runs = yield* RunStoreTag;
    const logger = yield* LoggerServiceTag;
    if (run.state.kind !== "working") {
      return;
    }
    const recovery = run.state.recovery;
    if (recovery !== undefined) {
      yield* logger.info("Goal resumed run reparked after its process stopped", {
        goalId: goal.goalId,
        runId: run.runId,
      });
      yield* runs.transition(run.runId, reparkedState(recovery));
      yield* settleParkedCycle(goal.goalId, run.runId);
      return;
    }
    const error = "the process running it stopped";
    yield* logger.info("Goal cycle process stopped", {
      goalId: goal.goalId,
      runId: run.runId,
      cancelCause: "shutdown",
    });
    yield* runs.transition(run.runId, { kind: "failed", cause: "interrupted", error }).pipe(
      Effect.catch((transitionError) =>
        logger.warn("Goal run not marked interrupted", {
          goalId: goal.goalId,
          runId: run.runId,
          ...errorLogFields(transitionError),
        }),
      ),
    );
    yield* finishCycle(goal.goalId, run.runId, []);
  });
}

/**
 * The spend cap that holds the goal's next cycle back, if any. The goal stays active and its
 * next cycle starts on the first tick after the cap clears (a new day or month, or a raised
 * cap); the notify targets hear about it once per cap and window.
 */
function spendBlocksNextCycle(goal: GoalRecord) {
  return Effect.gen(function* () {
    const appConfig = yield* (yield* AgentConfigServiceTag).appConfig;
    return yield* nextCycleBlockedBySpend({
      agentId: goal.agentId,
      origin: { source: "goal", name: goalName(goal) },
      appConfig,
    });
  });
}

/**
 * One daemon tick: settle cycles whose runs have moved on and start due cycles. A started
 * cycle runs on its own fiber so one long cycle does not hold up triggers, workflows, or
 * other goals; the fibers are returned for callers that want to wait on them. With `startNew`
 * false (the daemon is paused) cycles already running are still settled, but none starts.
 */
export function runDueGoals(options: { readonly startNew?: boolean } = {}) {
  return Effect.gen(function* () {
    const goals = yield* GoalStoreTag;
    const runs = yield* RunStoreTag;
    const logger = yield* LoggerServiceTag;
    const started: Fiber.Fiber<void, never>[] = [];
    const candidates = yield* goals.list({ states: CLAIMED_GOAL_STATES });
    for (const goal of candidates) {
      yield* Effect.gen(function* () {
        if (goal.attendedBy !== undefined) {
          if (localOwnerStatus(goal.attendedBy) === "gone") {
            yield* releaseAbandonedAttendance(goal);
            return;
          }
          yield* logger.debug("Goal skipped", { goalId: goal.goalId, reason: "attended" });
          return;
        }
        const cycle = goal.cycle;
        if (cycle === undefined) {
          if (goal.state.kind !== "active") {
            yield* logger.debug("Goal skipped", {
              goalId: goal.goalId,
              reason: "not-active",
              state: goal.state.kind,
            });
            return;
          }
          if (options.startNew === false) {
            yield* logger.debug("Goal skipped", { goalId: goal.goalId, reason: "daemon-paused" });
            return;
          }
          const spendBlock = yield* spendBlocksNextCycle(goal);
          if (spendBlock !== undefined) {
            yield* logger.debug("Goal skipped", {
              goalId: goal.goalId,
              reason: "spend-cap",
              capState: spendBlock.check.kind,
              capScope: spendBlock.check.scope.kind,
              capPeriod: spendBlock.check.period,
              capMeasure: spendBlock.check.measure,
            });
            return;
          }
          const claim = yield* claimCycle(goal);
          if (claim !== undefined) {
            const claimedAt = Date.now();
            started.push(
              yield* inFlight(claim.runId, runCycle(claim.goal, claim.agent, claim.runId)).pipe(
                Effect.tap((result) =>
                  logger.info("Goal cycle finished", {
                    goalId: goal.goalId,
                    runId: claim.runId,
                    result,
                    durationMs: Date.now() - claimedAt,
                  }),
                ),
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  logger.error("Goal cycle failed to settle", {
                    goalId: goal.goalId,
                    runId: claim.runId,
                    durationMs: Date.now() - claimedAt,
                    ...causeLogFields(cause),
                  }),
                ),
                Effect.forkDetach,
              ),
            );
          }
          return;
        }
        const cycleOwner = claimOwnerStatus(cycle.owner, cycle.runId);
        if (cycleOwner === "alive") {
          yield* logger.debug("Goal skipped", {
            goalId: goal.goalId,
            runId: cycle.runId,
            reason: "cycle-in-flight",
          });
          return;
        }
        if (cycleOwner === "unverifiable") {
          yield* settleUnverifiableCycle(goal);
          return;
        }
        const run = yield* runs.get(cycle.runId);
        if (run?.state.kind === "submitted") {
          yield* runs
            .transition(run.runId, {
              kind: "failed",
              cause: "error",
              error: "the process that submitted it stopped before it started",
            })
            .pipe(
              Effect.catch((error) =>
                logger.warn("Goal run not marked failed", {
                  goalId: goal.goalId,
                  runId: run.runId,
                  ...errorLogFields(error),
                }),
              ),
            );
        }
        if (run === undefined || run.state.kind === "submitted") {
          yield* logger.info("Goal cycle never started", {
            goalId: goal.goalId,
            runId: cycle.runId,
            runState: run?.state.kind ?? "missing",
          });
          yield* finishCycle(goal.goalId, cycle.runId, []);
          return;
        }
        if (run.state.kind === "working") {
          const runOwner = claimOwnerStatus(run.state.owner ?? cycle.owner, cycle.runId);
          if (runOwner === "gone") {
            yield* settleDeadWorkingRun(goal, run);
          } else if (runOwner === "unverifiable") {
            yield* settleUnverifiableCycle(goal);
          } else {
            yield* logger.debug("Goal skipped", {
              goalId: goal.goalId,
              runId: cycle.runId,
              reason: "run-in-flight",
            });
          }
          return;
        }
        if (run.state.kind === "input-required") {
          yield* settleParkedCycle(goal.goalId, cycle.runId);
          return;
        }
        yield* logger.debug("Goal cycle settling from its run record", {
          goalId: goal.goalId,
          runId: cycle.runId,
          runState: run.state.kind,
        });
        const prior = yield* loadConversationOrNull(goal.agentId, goal.conversationId);
        yield* finishCycle(
          goal.goalId,
          cycle.runId,
          cycleMessages(prior?.messages ?? [], cycle.runId),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          logger.error("Goal tick failed", { goalId: goal.goalId, ...causeLogFields(cause) }),
        ),
      );
    }
    yield* logger.debug("Goal tick", {
      candidates: candidates.length,
      started: started.length,
      startNew: options.startNew !== false,
    });
    return started;
  });
}

/**
 * Answer a parked run that is a goal's cycle, and settle the cycle with the result: finished,
 * parked again on another approval, or failed. The goal is active again while the answered run
 * works, so a pause or cancel in that window is recorded on the cycle instead of being lost.
 * Undefined when no goal owns the run; `resumeOwnedRun` is what answer surfaces call.
 */
export function resumeGoalRun(options: ResumeRunOptions) {
  return Effect.gen(function* () {
    const goals = yield* GoalStoreTag;
    const candidates = yield* goals.list({
      states: ["active", "awaiting-input", "paused", "stopping"],
    });
    const goal = candidates.find((candidate) => candidate.cycle?.runId === options.runId);
    if (goal === undefined) {
      return undefined;
    }
    const logger = yield* LoggerServiceTag;
    if (goal.state.kind === "paused" || goal.state.kind === "stopping") {
      yield* logger.info("Goal run answer refused", {
        goalId: goal.goalId,
        runId: options.runId,
        reason: goal.state.kind,
      });
    }
    if (goal.state.kind === "paused") {
      return {
        kind: "blocked",
        reason: `Goal ${goal.goalId} is paused; resume the goal before answering its run.`,
      } as const;
    }
    if (goal.state.kind === "stopping") {
      return {
        kind: "blocked",
        reason: `Goal ${goal.goalId} is stopping; wait for it to settle.`,
      } as const;
    }
    // The resuming process takes the cycle over, so a daemon tick while it works sees a live
    // owner instead of an abandoned cycle and leaves its settlement to this process.
    const working = yield* goals
      .compareAndSet(goal.goalId, goal.version, {
        ...asInput(goal),
        state: { kind: "active" },
        ...(goal.cycle !== undefined
          ? { cycle: { ...goal.cycle, owner: currentProcessOwner() } }
          : {}),
      })
      .pipe(Effect.result);
    if (working._tag === "Failure") {
      const stored = yield* goals.get(goal.goalId);
      yield* logger.warn("Goal run answer refused", {
        goalId: goal.goalId,
        runId: options.runId,
        reason: refusedWriteReason(stored, goal.version),
        ...errorLogFields(working.failure),
      });
      return {
        kind: "blocked",
        reason: `Goal ${goal.goalId} changed while answering; check /goal list and retry.`,
      } as const;
    }
    yield* logger.info("Goal parked run resumed", {
      goalId: goal.goalId,
      runId: options.runId,
      from: goal.state.kind,
    });
    const resumedAt = Date.now();
    const outcome = yield* withConversationTurn(
      goal.agentId,
      goal.conversationId,
      Effect.gen(function* () {
        const prior = yield* loadConversationOrNull(goal.agentId, goal.conversationId);
        return yield* inFlight(
          options.runId,
          Effect.gen(function* () {
            const settled = yield* runToOutcome(resumeRun({ ...options, startedBy: "goal" }));
            yield* logger.info("Goal resumed run ended", {
              goalId: goal.goalId,
              runId: options.runId,
              outcome: settled.kind,
              durationMs: Date.now() - resumedAt,
            });
            yield* settleRunOutcome(working.success, options.runId, settled, { saveOnto: prior });
            return settled;
          }),
        );
      }),
      {
        onBusy: logger.info("Goal resumed run waiting for its conversation", {
          goalId: goal.goalId,
          runId: options.runId,
          conversationId: goal.conversationId,
        }),
      },
    );
    return { kind: "resumed", owner: { goalId: goal.goalId }, outcome } as const;
  });
}

/** Apply a stop recorded on a goal whose cycle run is already parked. */
export function settleStoppingGoal(goalId: string) {
  return Effect.gen(function* () {
    const goals = yield* GoalStoreTag;
    const goal = yield* goals.get(goalId);
    if (goal?.state.kind === "stopping" && goal.cycle !== undefined) {
      yield* settleParkedCycle(goalId, goal.cycle.runId);
    }
  });
}
