/**
 * The sub-agents of a run or of a whole chat: what `spawn_subagent`, `list_subagents`,
 * `wait_subagents` and `steer_subagent` act on.
 *
 * Every child runs as a fiber in the supervisor's own scope while the parent keeps working. A
 * supervisor has one of two lifetimes:
 *
 * - **One run** (`outlivesRuns: false`, what every run gets by default). Closing it when the run
 *   ends, however it ends, cancels whatever is still going, along with the tools and processes
 *   those children started. Before the parent answers it waits for its running children.
 * - **A whole chat** (`outlivesRuns: true`, made by a host that can give the parent another turn).
 *   Each of the host's runs attaches to it; the parent answers without waiting, its children keep
 *   working after the turn ends, and the host starts a turn when one finishes
 *   ({@link SubagentSupervisor.awaitFinished}). The turns of a goal the chat works on attach to
 *   it too, and the next one waits while children work
 *   ({@link SubagentSupervisor.workContinues}). What a child holds of its run (the browser, typed
 *   secrets) is released only once every child of that run has finished
 *   ({@link RunAttachment.releaseAfterChildren}), and what it spends after its run ended is charged
 *   through {@link RunAttachmentInput.chargeLateSpend}. The host closes it when the chat ends.
 *
 * Steering takes effect at a child's step boundary, before its next model call: a message is
 * delivered there, and a pause holds the child there without any model call until it is resumed.
 * Cancelling interrupts the child at once.
 *
 * The parent reads answers through `wait_subagents` only, once each: `list` reports status, and
 * an answer already read comes back as its `retrieveId` rather than again in full.
 *
 * Money is one pool. Each child reports what it has spent after every step, and the parent's cost
 * cap counts that live spend, so parallel children cannot each spend the whole remainder.
 */

import { Deferred, Effect, Exit, Fiber, Option, Scope } from "effect";
import type { RunCost } from "@/core/agent/metrics/agent-run-metrics";
import type { CancelCause } from "@/core/agent/run/cancel-cause";
import {
  createDurationExtension,
  type DurationExtension,
} from "@/core/agent/run/duration-extension";
import { LoggerServiceTag } from "@/core/interfaces/logger";
import type {
  ToolExecutionResult,
  ToolProgressEvent,
  UntrustedProvenance,
} from "@/core/types/tools";
import { retrieveInstruction, type FinishedSubagent } from "./results";

export type SubagentStatus =
  "queued" | "running" | "paused" | "waiting-approval" | "completed" | "failed" | "cancelled";

/** What the parent sees of one child. */
export interface SubagentSnapshot {
  readonly id: string;
  readonly name: string;
  readonly status: SubagentStatus;
  readonly elapsedMs: number;
  /** The tool the child last started, while it is still working. */
  readonly lastActivity?: string;
  /** What it has spent so far, while it runs. Its final cost is charged to the parent on exit. */
  readonly liveCostUSD?: number;
  /** Its answer once it finished, or what a failed one returned alongside its error. */
  readonly result?: unknown;
  /** The `retrieve_tool_result` id its whole answer is kept under. */
  readonly retrieveId?: string;
  /** Set when `result` is a preview: how much is shown and how to read the rest. */
  readonly resultNote?: string;
  /** The parent read this answer in an earlier `wait_subagents`; it is kept under `retrieveId`. */
  readonly alreadyRead?: true;
  /** Provenance retained when a child read external content. */
  readonly untrusted?: UntrustedProvenance;
  readonly error?: string;
  /** Messages from the parent it finished before reading: that guidance never reached it. */
  readonly undeliveredMessages?: readonly string[];
}

export type SteerAction = "message" | "pause" | "resume" | "cancel";

export type SteerOutcome =
  | { readonly ok: true; readonly status: SubagentStatus; readonly note: string }
  | { readonly ok: false; readonly error: string };

export type WaitUntil = "any" | "all";

/** Why a wait returned before its children did. */
export type WaitOutcome = "settled" | "interrupted";

/** The hooks a child's run uses to take steering and report on itself. */
export interface SubagentHooks {
  readonly id: string;
  /** Time the parent has granted the child beyond its limit; the child's run adds it to the limit. */
  readonly durationExtension: DurationExtension;
  /** Records the time limit the child runs under, so the parent can be told what extending it means. */
  readonly bindTimeLimit: (maxDurationMs: number | undefined) => void;
  /** A message from the parent waiting for the child's next step. */
  readonly takeParentMessage: () => string | undefined;
  /** Holds the child at its step boundary while it is paused. */
  readonly beforeStep: () => Effect.Effect<void>;
  /** Whether the parent asked the child to pause at its next step. */
  readonly pauseRequested: () => boolean;
  /** The child's spend so far, reported after each of its steps. */
  readonly reportSpend: (costUSD: number | undefined) => void;
  /** The child's whole spend once it ends, charged to the run that started it. */
  readonly chargeSpend: (spend: RunCost) => void;
  readonly onToolEvent: (event: ToolProgressEvent) => void;
  /** Stop the child now, for a person cancelling it from the UI. */
  readonly cancel: () => Effect.Effect<void>;
}

/** What a run brings when it attaches to a supervisor: where its children's answers and spend go. */
export interface RunAttachmentInput {
  /** Keeps a finished child's whole answer; returns its retrieve id, or undefined when not kept. */
  readonly saveResult?: (child: FinishedSubagent) => string | undefined;
  /** Folds a child's spend into the run while it is still going. */
  readonly chargeSpend: (spend: RunCost) => void;
  /** Records a child's spend after the run that started it ended. */
  readonly chargeLateSpend?: (spend: RunCost) => Effect.Effect<void>;
}

/** A run's hold on the supervisor its children are registered with. */
export interface RunAttachment {
  /** The run ended: the children it started keep going and charge `chargeLateSpend` from now on. */
  readonly detach: () => void;
  /** Runs `finalizer` once every child this run started has finished; at once when none is live. */
  readonly releaseAfterChildren: (finalizer: Effect.Effect<void>) => Effect.Effect<void>;
}

interface RunLink {
  readonly input: RunAttachmentInput;
  attached: boolean;
  readonly pendingFinalizers: Effect.Effect<void>[];
}

interface Entry {
  readonly id: string;
  readonly name: string;
  /**
   * The run that started it, when one was attached. Dropped once the child finishes: its spend
   * is charged before then, and the link holds the whole run's context alive.
   */
  run: RunLink | undefined;
  /** When it registered, then when it left the queue and began. */
  startedAt: number;
  status: SubagentStatus;
  lastActivity: string | undefined;
  liveCostUSD: number;
  readonly mailbox: string[];
  /** The limit it runs under, before any extension; undefined until bound or when it has none. */
  timeLimitMs: number | undefined;
  readonly durationExtension: DurationExtension;
  pauseRequested: boolean;
  resumeGate: Deferred.Deferred<void> | undefined;
  fiber: Fiber.Fiber<void> | undefined;
  /** How it ended; the answer itself is dropped once the parent has read it. */
  result: ToolExecutionResult | undefined;
  retrieveId: string | undefined;
  finishedAt: number | undefined;
  /** The parent has read this child's result through `wait_subagents`. */
  collected: boolean;
  /** The parent was told it finished. */
  announced: boolean;
  /** The parent was asked to read its result before answering. */
  offeredAtAnswer: boolean;
  /** Why it is being cancelled, for the result the parent reads. */
  cancelReason: string | undefined;
}

const FINISHED: ReadonlySet<SubagentStatus> = new Set(["completed", "failed", "cancelled"]);

export interface SubagentSupervisor {
  /** Whether children keep working after the run that started them ends. */
  readonly outlivesRuns: boolean;
  /**
   * Attach a run: the children it registers from now on save their answers and charge their
   * spend through it. A later attach replaces it only as the run new children belong to. The
   * earlier run stays attached, and its children keep charging it, until it detaches itself:
   * it may still be running, with its own cost cap counting their spend.
   */
  readonly attachRun: (input: RunAttachmentInput) => RunAttachment;
  /** Children still running, paused or waiting on approval. */
  readonly liveCount: () => number;
  /** Register a child about to start; its hooks go into the child's run. */
  readonly register: (input: { readonly name: string }) => SubagentHooks;
  /** Run a registered child in the supervisor's scope while the parent keeps working. */
  readonly start: <R>(
    id: string,
    work: Effect.Effect<ToolExecutionResult, never, R>,
  ) => Effect.Effect<void, never, R>;
  /**
   * Start a registered child now when fewer than `maxRunning` are running, or queue it to start
   * when one finishes. Queued children start in the order they were queued.
   */
  readonly startOrQueue: <R>(
    id: string,
    work: Effect.Effect<ToolExecutionResult, never, R>,
    maxRunning: number,
  ) => Effect.Effect<void, never, R>;
  /** Every child's status, without answers. */
  readonly list: () => readonly SubagentSnapshot[];
  /**
   * Wait until the children named (every child when `ids` is empty) have finished or were
   * paused: `any` returns once one of them has, `all` once all have. There is no time limit of
   * its own: the wait ends when the children settle, when `interrupt` completes, or when the
   * run's own time budget interrupts the calling fiber. Answers not read before are returned and
   * marked read; one read before is marked `alreadyRead` and left out.
   */
  readonly wait: (
    ids: readonly string[],
    until: WaitUntil,
    interrupt?: Effect.Effect<void>,
  ) => Effect.Effect<{
    readonly subagents: readonly SubagentSnapshot[];
    readonly outcome: WaitOutcome;
  }>;
  readonly steer: (
    id: string,
    action: SteerAction,
    message?: string,
  ) => Effect.Effect<SteerOutcome>;
  /**
   * Gives a running child `extraMs` more time and tells it so. The child keeps at most what the
   * parent has left: when `parentWorkTimeLeftMs` is set, the child's own time left after the
   * grant may not exceed it, and a grant that would is refused with what fits.
   */
  readonly extendTime: (
    id: string,
    extraMs: number,
    parentWorkTimeLeftMs: number | undefined,
  ) => Effect.Effect<SteerOutcome>;
  /** One-line notices for the parent's next step: children that finished since it last looked. */
  readonly takeNotices: () => readonly string[];
  /** The children `takeNotices` would announce, without their answers; marks them announced. */
  readonly takeFinished: () => readonly SubagentSnapshot[];
  /** Completes once a child has finished that the parent was not told about yet. */
  readonly awaitFinished: () => Effect.Effect<void>;
  /**
   * Whether the parent has nothing to act on yet: a child is queued, working or waiting on a
   * person's approval, and none has finished unannounced. Paused children do not count, as only
   * the parent can resume them.
   */
  readonly workContinues: () => boolean;
  /** Completes once `workContinues` is false. */
  readonly awaitParentNeeded: () => Effect.Effect<void>;
  /**
   * Called when the parent answers. Returns the notice to give the parent when some finished work
   * was never read; undefined when there is nothing to read, so the answer can stand. A
   * supervisor of one run first cancels paused children and waits for running ones; one that
   * outlives runs leaves them working.
   */
  readonly settleBeforeAnswer: () => Effect.Effect<string | undefined>;
  /** What children still running have spent, not yet charged to the parent. */
  readonly liveCostUSD: () => number;
  /** Whether the run's cost cap is used up, counting live child spend. */
  readonly costExhausted: () => boolean;
  /** Tell the supervisor the run's cost cap and its own spend so far. */
  readonly bindCostCap: (
    maxCostUSD: number | undefined,
    spentUSD: () => number | undefined,
  ) => void;
  /** Cancel every child still going. */
  readonly close: () => Effect.Effect<void>;
}

let subagentSequence = 0;

const MS_PER_MINUTE = 60_000;

/** Whole minutes rounded down, or whole seconds under a minute: never more time than there is. */
function formatMinutes(durationMs: number): string {
  const minutes = Math.floor(durationMs / MS_PER_MINUTE);
  return minutes >= 1
    ? `${String(minutes)} minute${minutes === 1 ? "" : "s"}`
    : `${String(Math.max(0, Math.floor(durationMs / 1000)))} seconds`;
}

export interface SubagentSupervisorOptions {
  /** Children keep working after the run that started them ends; see the module comment. */
  readonly outlivesRuns?: boolean;
}

/** Where a sub-agent id that is not known may have gone, for the error the parent reads. */
export function unknownSubagentNote(outlivesRuns: boolean): string {
  return outlivesRuns
    ? "Sub-agents are kept until this conversation ends."
    : "Sub-agents stop when the run that started them ends.";
}

function finishedNotice(child: SubagentSnapshot): string {
  return `Sub-agent ${child.name} (${child.id}) ${child.status}; call wait_subagents to read its result.`;
}

/**
 * The message that opens a turn a host starts because sub-agents finished while the agent was
 * idle, from the children {@link SubagentSupervisor.takeFinished} returned.
 */
export function subagentWakeMessage(finished: readonly SubagentSnapshot[]): string {
  return [
    "[Sub-agent update: this turn was started because sub-agents you started finished. It is not a message from the user.]",
    ...finished.map(finishedNotice),
    "Read their results and carry on with what they were for; tell the user what came of it.",
  ].join("\n");
}

export function createSubagentSupervisor(
  options: SubagentSupervisorOptions = {},
): Effect.Effect<SubagentSupervisor> {
  return Effect.gen(function* () {
    const outlivesRuns = options.outlivesRuns === true;
    const scope = yield* Scope.make();
    const entries = new Map<string, Entry>();
    let currentRun: RunLink | undefined;
    let changed = yield* Deferred.make<void>();
    let maxCostUSD: number | undefined;
    const stoppedReason = outlivesRuns
      ? "Stopped when the conversation ended."
      : "Stopped when the parent run ended.";
    let spentUSD: () => number | undefined = () => undefined;
    const queue: {
      readonly id: string;
      readonly begin: Effect.Effect<void>;
      readonly maxRunning: number;
    }[] = [];
    let closing = false;

    const signalChange = Effect.gen(function* () {
      const previous = changed;
      changed = yield* Deferred.make<void>();
      yield* Deferred.succeed(previous, undefined);
    });
    const signalChangeSync = () => Effect.runSync(signalChange);
    /**
     * The logger present when the supervisor was made, for `finish`: it runs synchronously, from an
     * interrupt handler or `close`, with no effect context to read a logger from.
     */
    const creationLogger = yield* Effect.serviceOption(LoggerServiceTag);
    const logInfoSync = (message: string, metadata: Record<string, unknown>) => {
      if (Option.isSome(creationLogger)) {
        Effect.runFork(creationLogger.value.info(message, metadata));
      }
    };

    const snapshot = (entry: Entry, withResult: boolean): SubagentSnapshot => ({
      id: entry.id,
      name: entry.name,
      status: entry.status,
      elapsedMs: (entry.finishedAt ?? Date.now()) - entry.startedAt,
      ...(entry.lastActivity !== undefined && !FINISHED.has(entry.status)
        ? { lastActivity: entry.lastActivity }
        : {}),
      ...(!FINISHED.has(entry.status) && entry.liveCostUSD > 0
        ? { liveCostUSD: entry.liveCostUSD }
        : {}),
      ...(withResult && entry.result?.result !== undefined && entry.result.result !== null
        ? { result: entry.result.result }
        : {}),
      ...(entry.retrieveId !== undefined ? { retrieveId: entry.retrieveId } : {}),
      ...(entry.result?.untrusted !== undefined ? { untrusted: entry.result.untrusted } : {}),
      ...(entry.result !== undefined && !entry.result.success
        ? { error: entry.result.error ?? "The sub-agent failed." }
        : {}),
      ...(FINISHED.has(entry.status) && entry.mailbox.length > 0
        ? { undeliveredMessages: [...entry.mailbox] }
        : {}),
    });

    const isLive = (entry: Entry) => !FINISHED.has(entry.status);
    const hasUnannounced = () => {
      for (const entry of entries.values()) {
        if (!isLive(entry) && !entry.announced) {
          return true;
        }
      }
      return false;
    };
    const workContinues = () => {
      let working = false;
      for (const entry of entries.values()) {
        if (!isLive(entry) && !entry.announced) {
          return false;
        }
        working ||= isLive(entry) && entry.status !== "paused";
      }
      return working;
    };
    const runningCount = () =>
      [...entries.values()].filter((entry) => isLive(entry) && entry.status !== "queued").length;

    const forkChild = <R>(id: string, work: Effect.Effect<ToolExecutionResult, never, R>) =>
      Effect.gen(function* () {
        const entry = entries.get(id);
        if (entry === undefined || FINISHED.has(entry.status)) {
          return;
        }
        const fiber = yield* work.pipe(
          Effect.map((result) => finish(id, result)),
          Effect.onInterrupt(() =>
            Effect.sync(() =>
              finish(
                id,
                {
                  success: false,
                  result: null,
                  error: entry.cancelReason ?? stoppedReason,
                },
                true,
              ),
            ),
          ),
          Effect.forkIn(scope),
        );
        if (!FINISHED.has(entry.status)) {
          entry.fiber = fiber;
        }
      });

    /**
     * Start queued children while slots are free; a cancelled one is dropped from the queue. Each
     * child's slot is taken here, before its fiber is forked, so the next pass counts it.
     */
    const drainQueue = () => {
      while (!closing && queue.length > 0) {
        const next = queue[0]!;
        const entry = entries.get(next.id);
        if (entry === undefined || entry.status !== "queued") {
          queue.shift();
          continue;
        }
        if (runningCount() >= next.maxRunning) {
          return;
        }
        queue.shift();
        entry.status = "running";
        entry.startedAt = Date.now();
        signalChangeSync();
        Effect.runFork(next.begin);
      }
    };

    const finish = (id: string, result: ToolExecutionResult, cancelled = false) => {
      const entry = entries.get(id);
      if (entry === undefined || FINISHED.has(entry.status)) {
        return;
      }
      if (cancelled && entry.cancelReason === undefined) {
        logInfoSync("Sub-agent stopped with its run", {
          subagentId: entry.id,
          status: entry.status,
          reason: outlivesRuns ? "conversation ended" : "parent run ended",
          durationMs: Date.now() - entry.startedAt,
        });
      }
      entry.result = result;
      entry.retrieveId =
        result.result === undefined || result.result === null
          ? undefined
          : entry.run?.input.saveResult?.({
              id,
              startedAt: entry.startedAt,
              result: result.result,
              ...(result.untrusted !== undefined ? { untrusted: result.untrusted } : {}),
            });
      entry.status = cancelled ? "cancelled" : result.success ? "completed" : "failed";
      entry.finishedAt = Date.now();
      entry.liveCostUSD = 0;
      entry.fiber = undefined;
      if (entry.resumeGate !== undefined) {
        Effect.runSync(Deferred.succeed(entry.resumeGate, undefined));
        entry.resumeGate = undefined;
      }
      const run = entry.run;
      entry.run = undefined;
      if (run !== undefined && !run.attached) {
        Effect.runFork(releaseFinishedRun(run));
      }
      signalChangeSync();
      drainQueue();
    };

    /**
     * The parent read the answer, and later reads report it as `alreadyRead` under its retrieve
     * id, so only how the child ended is kept.
     */
    const markCollected = (entry: Entry) => {
      entry.collected = true;
      entry.announced = true;
      const result = entry.result;
      if (result === undefined) {
        return;
      }
      entry.result = {
        success: result.success,
        result: null,
        ...(result.error !== undefined ? { error: result.error } : {}),
        ...(result.untrusted !== undefined ? { untrusted: result.untrusted } : {}),
      };
    };

    const hasLiveChildren = (run: RunLink) =>
      [...entries.values()].some((entry) => entry.run === run && !FINISHED.has(entry.status));

    /** Run what a detached run left to release, once its last child has finished. */
    const releaseFinishedRun = (run: RunLink) =>
      Effect.suspend(() => {
        if (run.attached || hasLiveChildren(run)) {
          return Effect.void;
        }
        const finalizers = run.pendingFinalizers.splice(0);
        return Effect.forEach(finalizers, (finalizer) => Effect.ignore(finalizer), {
          discard: true,
        });
      });

    /**
     * A child that reports progress is past any approval it was waiting on: the prompt was
     * answered, or declined because nobody could answer it.
     */
    const markMovedOn = (entry: Entry) => {
      if (entry.status === "waiting-approval") {
        entry.status = "running";
        entry.lastActivity = undefined;
        signalChangeSync();
      }
    };

    const liveCostUSD = () => {
      let total = 0;
      for (const entry of entries.values()) {
        if (!FINISHED.has(entry.status)) {
          total += entry.liveCostUSD;
        }
      }
      return total;
    };

    const resolveTargets = (ids: readonly string[]) =>
      ids.length === 0
        ? [...entries.values()]
        : ids.flatMap((id) => {
            const entry = entries.get(id);
            return entry === undefined ? [] : [entry];
          });

    const logInfo = (message: string, metadata: Record<string, unknown>): Effect.Effect<void> =>
      Effect.gen(function* () {
        const logger = yield* Effect.serviceOption(LoggerServiceTag);
        if (Option.isSome(logger)) {
          yield* logger.value.info(message, metadata);
        }
      });

    const cancelEntry = (entry: Entry, reason: string, cancelCause: CancelCause) =>
      Effect.gen(function* () {
        entry.cancelReason = reason;
        yield* logInfo("Cancelling a sub-agent", {
          subagentId: entry.id,
          cancelCause,
          status: entry.status,
          durationMs: Date.now() - entry.startedAt,
        });
        const fiber = entry.fiber;
        if (fiber !== undefined) {
          yield* Fiber.interrupt(fiber);
        }
        finish(entry.id, { success: false, result: null, error: reason }, true);
      });

    /** The child a steering action addresses, or why none can be steered. */
    const findSteerable = (id: string): { entry: Entry } | { error: string } => {
      const entry = entries.get(id);
      if (entry === undefined) {
        return { error: `No sub-agent ${id} here. ${unknownSubagentNote(outlivesRuns)}` };
      }
      if (FINISHED.has(entry.status)) {
        return {
          error:
            entry.retrieveId !== undefined
              ? `${entry.name} (${id}) already ${entry.status}. ${retrieveInstruction(entry.retrieveId)}`
              : `${entry.name} (${id}) already ${entry.status}. Read its answer with wait_subagents.`,
        };
      }
      return { entry };
    };

    const supervisor: SubagentSupervisor = {
      outlivesRuns,

      attachRun: (input) => {
        const run: RunLink = { input, attached: true, pendingFinalizers: [] };
        currentRun = run;
        return {
          detach: () => {
            if (!run.attached) {
              return;
            }
            run.attached = false;
            if (currentRun === run) {
              currentRun = undefined;
              maxCostUSD = undefined;
              spentUSD = () => undefined;
            }
            Effect.runFork(releaseFinishedRun(run));
          },
          releaseAfterChildren: (finalizer) =>
            Effect.suspend(() => {
              if (!hasLiveChildren(run)) {
                return finalizer;
              }
              run.pendingFinalizers.push(finalizer);
              return Effect.void;
            }),
        };
      },

      liveCount: () => [...entries.values()].filter(isLive).length,

      register: ({ name }) => {
        const id = `sa-${String(++subagentSequence)}`;
        const entry: Entry = {
          id,
          name,
          run: currentRun,
          startedAt: Date.now(),
          status: "running",
          lastActivity: undefined,
          liveCostUSD: 0,
          mailbox: [],
          timeLimitMs: undefined,
          durationExtension: createDurationExtension(),
          pauseRequested: false,
          resumeGate: undefined,
          fiber: undefined,
          result: undefined,
          retrieveId: undefined,
          finishedAt: undefined,
          collected: false,
          announced: false,
          offeredAtAnswer: false,
          cancelReason: undefined,
        };
        entries.set(id, entry);
        return {
          id,
          durationExtension: entry.durationExtension,
          bindTimeLimit: (maxDurationMs) => {
            entry.timeLimitMs = maxDurationMs;
          },
          takeParentMessage: () => entry.mailbox.shift(),
          pauseRequested: () => entry.pauseRequested,
          beforeStep: () =>
            Effect.gen(function* () {
              markMovedOn(entry);
              if (!entry.pauseRequested) {
                return;
              }
              const gate = yield* Deferred.make<void>();
              entry.resumeGate = gate;
              entry.status = "paused";
              yield* signalChange;
              yield* Deferred.await(gate);
            }),
          reportSpend: (costUSD) => {
            if (costUSD !== undefined) {
              entry.liveCostUSD = costUSD;
            }
            markMovedOn(entry);
          },
          chargeSpend: (spend) => {
            const run = entry.run;
            if (run === undefined) {
              return;
            }
            if (run.attached) {
              run.input.chargeSpend(spend);
              return;
            }
            const late = run.input.chargeLateSpend;
            if (late !== undefined) {
              Effect.runFork(late(spend));
            }
          },
          cancel: () =>
            FINISHED.has(entry.status)
              ? Effect.void
              : cancelEntry(entry, "Cancelled by the user.", "user"),
          onToolEvent: (event) => {
            if (FINISHED.has(entry.status)) {
              return;
            }
            if (event.kind === "approval-required") {
              entry.status = "waiting-approval";
              entry.lastActivity = `waiting on approval for ${event.toolName}`;
              signalChangeSync();
              return;
            }
            if (entry.status === "waiting-approval") {
              entry.status = "running";
              signalChangeSync();
            }
            entry.lastActivity = event.toolName;
          },
        };
      },

      start: (id, work) => forkChild(id, work),

      startOrQueue: <R>(
        id: string,
        work: Effect.Effect<ToolExecutionResult, never, R>,
        maxRunning: number,
      ) =>
        Effect.gen(function* () {
          const entry = entries.get(id);
          if (entry === undefined || FINISHED.has(entry.status)) {
            return;
          }
          const othersRunning = runningCount() - 1;
          if (queue.length === 0 && othersRunning < maxRunning) {
            yield* forkChild(id, work);
            return;
          }
          entry.status = "queued";
          const queuedAt = Date.now();
          const context = yield* Effect.context<R>();
          queue.push({
            id,
            begin: forkChild(id, work).pipe(
              Effect.andThen(
                Effect.suspend(() =>
                  logInfo("Queued sub-agent started", {
                    subagentId: id,
                    waitedMs: Date.now() - queuedAt,
                    stillQueued: queue.length,
                  }),
                ),
              ),
              Effect.provideContext(context),
            ),
            maxRunning,
          });
          yield* logInfo("Sub-agent queued", {
            subagentId: id,
            queueLength: queue.length,
            running: othersRunning,
            maxRunning,
          });
          yield* signalChange;
        }),

      list: () => [...entries.values()].map((entry) => snapshot(entry, false)),

      wait: (ids, until, interrupt) =>
        Effect.gen(function* () {
          const targets = resolveTargets(ids);
          // A child waiting on an approval is waiting on a person, not on the parent, so the
          // wait goes on until the person answers; a paused one only the parent can release.
          const needsParent = (entry: Entry) =>
            FINISHED.has(entry.status) || entry.status === "paused";
          const satisfied = () =>
            targets.length === 0 ||
            (until === "any" ? targets.some(needsParent) : targets.every(needsParent));
          let outcome: WaitOutcome = "settled";
          let interrupted = false;
          const interruption =
            interrupt === undefined
              ? undefined
              : yield* interrupt.pipe(
                  Effect.tap(() =>
                    Effect.gen(function* () {
                      interrupted = true;
                      yield* signalChange;
                    }),
                  ),
                  Effect.forkScoped,
                );
          while (!satisfied()) {
            if (interrupted) {
              outcome = "interrupted";
              break;
            }
            yield* Deferred.await(changed);
          }
          if (interruption !== undefined) {
            yield* Fiber.interrupt(interruption);
          }
          const subagents = targets.map((entry): SubagentSnapshot => {
            if (!FINISHED.has(entry.status)) {
              return snapshot(entry, false);
            }
            if (entry.collected) {
              return { ...snapshot(entry, false), alreadyRead: true };
            }
            const firstRead = snapshot(entry, true);
            markCollected(entry);
            return firstRead;
          });
          return { subagents, outcome };
        }).pipe(Effect.scoped),

      steer: (id, action, message) =>
        Effect.gen(function* () {
          const found = findSteerable(id);
          if ("error" in found) {
            return { ok: false, error: found.error } as const;
          }
          const { entry } = found;
          switch (action) {
            case "message": {
              const text = message?.trim() ?? "";
              if (text === "") {
                return { ok: false, error: "A message action needs a message." } as const;
              }
              entry.mailbox.push(text);
              return {
                ok: true,
                status: entry.status,
                note:
                  entry.status === "paused"
                    ? "Queued; it is delivered when you resume the sub-agent."
                    : "Queued; it is delivered before the sub-agent's next model call.",
              } as const;
            }
            case "pause": {
              entry.pauseRequested = true;
              return {
                ok: true,
                status: entry.status,
                note: "It pauses before its next model call and spends nothing while paused.",
              } as const;
            }
            case "resume": {
              const wasPaused = entry.pauseRequested || entry.resumeGate !== undefined;
              entry.pauseRequested = false;
              const gate = entry.resumeGate;
              entry.resumeGate = undefined;
              if (gate !== undefined) {
                entry.status = "running";
                yield* Deferred.succeed(gate, undefined);
                yield* signalChange;
              }
              return {
                ok: true,
                status: entry.status,
                note: wasPaused ? "Resumed." : "It was not paused; nothing changed.",
              } as const;
            }
            case "cancel": {
              yield* cancelEntry(entry, "Cancelled by the parent agent.", "parent");
              return { ok: true, status: "cancelled", note: "Cancelled." } as const;
            }
          }
        }),

      extendTime: (id, extraMs, parentWorkTimeLeftMs) =>
        Effect.gen(function* () {
          const refuse = (reason: string, error: string) =>
            logInfo("Sub-agent time extension refused", { id, reason, extraMs }).pipe(
              Effect.as({ ok: false, error } as const),
            );
          const found = findSteerable(id);
          if ("error" in found) {
            return yield* refuse("not steerable", found.error);
          }
          const { entry } = found;
          if (entry.timeLimitMs === undefined) {
            return yield* refuse(
              "no time limit",
              `${entry.name} (${id}) has no time limit, so there is nothing to extend.`,
            );
          }
          const limitMs = entry.timeLimitMs + entry.durationExtension.extraMs();
          const leftMs = limitMs - (Date.now() - entry.startedAt);
          if (leftMs <= 0 || entry.durationExtension.closed()) {
            return yield* refuse(
              "out of time",
              `${entry.name} (${id}) has reached its time limit and is writing its answer; extend a sub-agent before its time runs out.`,
            );
          }
          if (parentWorkTimeLeftMs !== undefined && leftMs + extraMs > parentWorkTimeLeftMs) {
            const fitsMs = Math.max(0, parentWorkTimeLeftMs - leftMs);
            return yield* refuse(
              "parent time",
              fitsMs < MS_PER_MINUTE
                ? `This run has ${formatMinutes(parentWorkTimeLeftMs)} left and ${entry.name} (${id}) already has ${formatMinutes(leftMs)}, so there is no time to add.`
                : `This run has ${formatMinutes(parentWorkTimeLeftMs)} left and ${entry.name} (${id}) already has ${formatMinutes(leftMs)}, so it can take at most ${formatMinutes(fitsMs)} more.`,
            );
          }
          entry.durationExtension.add(extraMs);
          const newLeftMs = leftMs + extraMs;
          entry.mailbox.push(
            `Your time limit was extended by ${formatMinutes(extraMs)}; you now have ${formatMinutes(newLeftMs)} left.`,
          );
          yield* logInfo("Sub-agent time extended", {
            id,
            extraMs,
            leftMs: newLeftMs,
            parentWorkTimeLeftMs,
          });
          return {
            ok: true,
            status: entry.status,
            note: `Extended by ${formatMinutes(extraMs)}; it has ${formatMinutes(newLeftMs)} left and is told so before its next model call.`,
          } as const;
        }),

      takeNotices: () => supervisor.takeFinished().map(finishedNotice),

      takeFinished: () => {
        const finished: SubagentSnapshot[] = [];
        for (const entry of entries.values()) {
          if (FINISHED.has(entry.status) && !entry.announced) {
            entry.announced = true;
            finished.push(snapshot(entry, false));
          }
        }
        return finished;
      },

      awaitFinished: () =>
        Effect.gen(function* () {
          while (!hasUnannounced()) {
            yield* Deferred.await(changed);
          }
        }),

      workContinues,

      awaitParentNeeded: () =>
        Effect.gen(function* () {
          while (workContinues()) {
            yield* Deferred.await(changed);
          }
        }),

      settleBeforeAnswer: () =>
        Effect.gen(function* () {
          const children = [...entries.values()];
          // Outliving the turn, a paused child can still be resumed and a running one still
          // reports back, so the answer leaves both as they are.
          const paused: Entry[] = [];
          // Queued children start as running ones finish, so this waits on the queue too; one
          // paused before it left the queue pauses once it starts, and is cancelled then.
          while (!outlivesRuns) {
            for (const entry of children.filter((child) => child.status === "paused")) {
              paused.push(entry);
              yield* cancelEntry(
                entry,
                "Cancelled because the parent answered while this sub-agent was paused.",
                "parent",
              );
            }
            if (!children.some(isLive)) {
              break;
            }
            yield* Deferred.await(changed);
          }
          const unread = children.filter(
            (entry) => FINISHED.has(entry.status) && !entry.collected && !entry.offeredAtAnswer,
          );
          if (unread.length === 0) {
            return undefined;
          }
          for (const entry of unread) {
            entry.offeredAtAnswer = true;
            entry.announced = true;
          }
          const names = unread.map((entry) => `${entry.name} (${entry.id})`).join(", ");
          const cancelledNote =
            paused.length > 0
              ? ` ${String(paused.length)} paused sub-agent${paused.length === 1 ? " was" : "s were"} cancelled.`
              : "";
          return `You answered before reading your sub-agents' results: ${names}.${cancelledNote} Call wait_subagents to read them, then give your final answer.`;
        }),

      liveCostUSD,

      costExhausted: () => {
        if (maxCostUSD === undefined) {
          return false;
        }
        return (spentUSD() ?? 0) + liveCostUSD() >= maxCostUSD;
      },

      bindCostCap: (cap, spent) => {
        maxCostUSD = cap;
        spentUSD = spent;
      },

      close: () =>
        Effect.gen(function* () {
          closing = true;
          // Gathered first: a child finishing below lets go of its run.
          const runs = new Set<RunLink>(currentRun === undefined ? [] : [currentRun]);
          for (const entry of entries.values()) {
            if (entry.run !== undefined) {
              runs.add(entry.run);
            }
          }
          yield* Scope.close(scope, Exit.void);
          // A child whose fiber was interrupted before it started never ran its own handler.
          for (const entry of entries.values()) {
            if (!FINISHED.has(entry.status)) {
              finish(
                entry.id,
                {
                  success: false,
                  result: null,
                  error: entry.cancelReason ?? stoppedReason,
                },
                true,
              );
            }
          }
          for (const run of runs) {
            const finalizers = run.pendingFinalizers.splice(0);
            yield* Effect.forEach(finalizers, (finalizer) => Effect.ignore(finalizer), {
              discard: true,
            });
          }
        }),
    };
    return supervisor;
  });
}
