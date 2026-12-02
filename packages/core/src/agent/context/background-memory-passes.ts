/**
 * Compaction's memory pass runs here, off the compaction path: the summary never reads what the
 * pass queues, so the conversation resumes as soon as the summary is back while the pass keeps
 * reading the compacted messages for facts and lessons.
 *
 * The registry is per process. Passes run one at a time, so two compactions in a row, or two
 * conversations in one daemon, never have two extractors reading and queuing over the same memory
 * topics at once. A conversation has at most one pass waiting for its turn: a compaction that
 * lands while one waits adds its messages to that pass instead of queuing another, so a fast turn
 * that compacts repeatedly behind a slow extractor queues one growing slice, not one transcript
 * copy per compaction. Every surface that shows background work reads {@link runningMemoryPasses},
 * and the process waits on {@link finishMemoryPassesBeforeExit} so a pass started near the end of
 * a run is not lost.
 */

import { Cause, Duration, Effect, Exit, Fiber, Option, Semaphore } from "effect";
import { LoggerServiceTag, type LoggerService } from "@/core/interfaces/logger";
import type { ChatMessage } from "@/core/types/message";

export interface RunningMemoryPass {
  readonly id: number;
  readonly conversationId: string;
  /** Epoch ms the pass was started; it may still be waiting for the one-at-a-time permit. */
  readonly startedAt: number;
}

/** What one pass reads: the messages it may quote, and the conversation around them as context. */
export interface MemoryPassSlice {
  readonly messages: readonly ChatMessage[];
  readonly earlierSummary?: string;
  readonly laterMessages: readonly ChatMessage[];
}

type MemoryPassListener = (passes: readonly RunningMemoryPass[]) => void;

interface RegisteredPass {
  readonly pass: RunningMemoryPass;
  fiber: Fiber.Fiber<void> | undefined;
  /** Read when the pass gets its permit, so a later compaction can still add to it until then. */
  slice: MemoryPassSlice;
  started: boolean;
}

const registeredPasses = new Map<number, RegisteredPass>();
const listeners = new Set<MemoryPassListener>();
const oneAtATime = Semaphore.makeUnsafe(1);
let nextPassId = 1;

/**
 * How long a finishing process waits for unfinished passes. Long enough for a pass of a few model
 * calls on a responsive provider; a stalled provider is cut off here instead of holding the exit
 * for every call's idle timeout. Ctrl+C skips the wait.
 */
export const MEMORY_PASS_EXIT_WAIT_MS = 2 * 60 * 1000;

/** What a finishing process says while it waits for unfinished passes. */
export const MEMORY_PASS_EXIT_NOTICE =
  "Still learning from earlier messages… press Ctrl+C to skip.";

export function runningMemoryPasses(): readonly RunningMemoryPass[] {
  return [...registeredPasses.values()].map((registered) => registered.pass);
}

/** Calls `listener` each time a pass starts or ends; returns the unsubscribe function. */
export function onMemoryPassesChange(listener: MemoryPassListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notifyListeners(): void {
  const passes = runningMemoryPasses();
  for (const listener of listeners) {
    listener(passes);
  }
}

/**
 * A waiting pass absorbing a newer compaction's slice. The newer messages come after the waiting
 * ones (each compaction summarizes only what the previous one kept), and the newer verbatim tail is
 * the conversation as it now stands; the earlier summary is the one the waiting pass already had.
 */
export function mergeMemoryPassSlices(
  waiting: MemoryPassSlice,
  next: MemoryPassSlice,
): MemoryPassSlice {
  return {
    messages: [...waiting.messages, ...next.messages],
    ...(waiting.earlierSummary === undefined ? {} : { earlierSummary: waiting.earlierSummary }),
    laterMessages: next.laterMessages,
  };
}

function waitingPassFor(conversationId: string): RegisteredPass | undefined {
  for (const registered of registeredPasses.values()) {
    if (registered.pass.conversationId === conversationId && !registered.started) {
      return registered;
    }
  }
  return undefined;
}

/**
 * Run `run` on `slice` detached from the caller, so interrupting the turn that compacted does not
 * cancel it, and return at once. The pass keeps the caller's services. When this conversation
 * already has a pass waiting for its turn, the slice joins that pass instead.
 */
export function startBackgroundMemoryPass<R>(
  conversationId: string,
  slice: MemoryPassSlice,
  run: (slice: MemoryPassSlice) => Effect.Effect<void, never, R>,
): Effect.Effect<void, never, R | LoggerService> {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    const waiting = waitingPassFor(conversationId);
    if (waiting !== undefined) {
      waiting.slice = mergeMemoryPassSlices(waiting.slice, slice);
      yield* logger.debug("Memory pass joined the one waiting for this conversation", {
        passId: waiting.pass.id,
        conversationId,
        addedMessages: slice.messages.length,
        waitingMessages: waiting.slice.messages.length,
      });
      return;
    }

    const id = nextPassId++;
    const registered: RegisteredPass = {
      pass: { id, conversationId, startedAt: Date.now() },
      fiber: undefined,
      slice,
      started: false,
    };
    registeredPasses.set(id, registered);
    notifyListeners();
    yield* logger.debug("Memory pass started in the background", {
      passId: id,
      conversationId,
      queuedBehind: registeredPasses.size - 1,
    });

    const permitWaitStartedAt = Date.now();
    const fiber = yield* Effect.forkDetach(
      oneAtATime
        .withPermit(
          Effect.suspend(() => {
            registered.started = true;
            const runStartedAt = Date.now();
            const taken = registered.slice;
            return run(taken).pipe(
              Effect.andThen(
                logger.debug("Background memory pass finished", {
                  passId: id,
                  conversationId,
                  messages: taken.messages.length,
                  waitedForPermitMs: runStartedAt - permitWaitStartedAt,
                  durationMs: Date.now() - runStartedAt,
                }),
              ),
            );
          }),
        )
        .pipe(
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? logger.debug("Background memory pass stopped before it finished", {
                  passId: id,
                  conversationId,
                })
              : logger.warn("Background memory pass failed", {
                  passId: id,
                  conversationId,
                  died: Cause.hasDies(cause),
                }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              registeredPasses.delete(id);
              notifyListeners();
            }),
          ),
        ),
    );
    if (registeredPasses.get(id) === registered) {
      registered.fiber = fiber;
    }
  });
}

/** `failed`: every pass ended, but at least one died or was stopped instead of finishing. */
export type DrainOutcome = "idle" | "finished" | "failed" | "timed-out";

/**
 * Wait for every pass still running, up to `timeoutMs`; passes left after that are stopped. The
 * wait itself is interruptible, so a shutdown signal ends it at once.
 */
export function drainBackgroundMemoryPasses(
  timeoutMs: number = MEMORY_PASS_EXIT_WAIT_MS,
): Effect.Effect<DrainOutcome, never, LoggerService> {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    const fibers = [...registeredPasses.values()].flatMap((registered) =>
      registered.fiber === undefined ? [] : [registered.fiber],
    );
    if (fibers.length === 0) {
      return "idle";
    }
    const waitStartedAt = Date.now();
    yield* logger.debug("Waiting for background memory passes before exiting", {
      passes: fibers.length,
      timeoutMs,
    });
    const awaited = yield* Fiber.awaitAll(fibers).pipe(
      Effect.timeoutOption(Duration.millis(timeoutMs)),
    );
    if (Option.isNone(awaited)) {
      yield* Fiber.interruptAll(fibers);
      yield* logger.warn("Stopped background memory passes still running at exit", {
        passes: fibers.length,
        timeoutMs,
      });
      return "timed-out";
    }
    const failed = awaited.value.filter(Exit.isFailure).length;
    yield* logger.debug("Background memory passes ended before exit", {
      passes: fibers.length,
      failed,
      waitedMs: Date.now() - waitStartedAt,
    });
    return failed > 0 ? "failed" : "finished";
  });
}

/**
 * The exit sequence every surface runs: when a pass is still running, say so through `announce`,
 * then wait for it. Returns at once, without announcing, when nothing runs.
 */
export function finishMemoryPassesBeforeExit(
  announce: (notice: string) => Effect.Effect<void>,
  timeoutMs: number = MEMORY_PASS_EXIT_WAIT_MS,
): Effect.Effect<DrainOutcome, never, LoggerService> {
  return Effect.gen(function* () {
    if (registeredPasses.size === 0) {
      return "idle";
    }
    yield* announce(MEMORY_PASS_EXIT_NOTICE);
    return yield* drainBackgroundMemoryPasses(timeoutMs);
  });
}
