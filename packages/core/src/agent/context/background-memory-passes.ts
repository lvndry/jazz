/**
 * Compaction's memory pass runs here, off the compaction path: the summary never reads what the
 * pass queues, so the conversation resumes as soon as the summary is back while the pass keeps
 * reading the compacted messages for facts and lessons.
 *
 * The registry is per process. Passes run one at a time, so two compactions in a row, or two
 * conversations in one daemon, never have two extractors reading and queuing over the same memory
 * topics at once. Every surface that shows background work reads {@link runningMemoryPasses}, and
 * the process waits on {@link drainBackgroundMemoryPasses} before it exits so a pass started near
 * the end of a run is not lost.
 */

import { Duration, Effect, Fiber, Option, Semaphore } from "effect";
import { LoggerServiceTag, type LoggerService } from "@/core/interfaces/logger";

export interface RunningMemoryPass {
  readonly id: number;
  readonly conversationId: string;
  /** Epoch ms the pass was started; it may still be waiting for the one-at-a-time permit. */
  readonly startedAt: number;
}

type MemoryPassListener = (passes: readonly RunningMemoryPass[]) => void;

interface RegisteredPass {
  readonly pass: RunningMemoryPass;
  fiber: Fiber.Fiber<void> | undefined;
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

/** What a finishing process says while it waits on {@link drainBackgroundMemoryPasses}. */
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
 * Start `pass` detached from the caller, so interrupting the turn that compacted does not cancel
 * it, and return at once. The pass keeps the caller's services.
 */
export function startBackgroundMemoryPass<R>(
  conversationId: string,
  pass: Effect.Effect<void, never, R>,
): Effect.Effect<void, never, R | LoggerService> {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    const id = nextPassId++;
    const registered: RegisteredPass = {
      pass: { id, conversationId, startedAt: Date.now() },
      fiber: undefined,
    };
    registeredPasses.set(id, registered);
    notifyListeners();
    const queuedBehind = registeredPasses.size - 1;
    yield* logger.debug("Memory pass started in the background", {
      passId: id,
      conversationId,
      queuedBehind,
    });

    const fiber = yield* Effect.forkDetach(
      Effect.gen(function* () {
        const permitWaitStartedAt = Date.now();
        yield* oneAtATime.withPermit(
          Effect.gen(function* () {
            const runStartedAt = Date.now();
            yield* pass;
            yield* logger.debug("Background memory pass finished", {
              passId: id,
              conversationId,
              waitedForPermitMs: runStartedAt - permitWaitStartedAt,
              durationMs: Date.now() - runStartedAt,
            });
          }),
        );
      }).pipe(
        Effect.onInterrupt(() =>
          logger.debug("Background memory pass stopped before it finished", {
            passId: id,
            conversationId,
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

export type DrainOutcome = "idle" | "finished" | "timed-out";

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
    if (Option.isSome(awaited)) {
      yield* logger.debug("Background memory passes finished before exit", {
        passes: fibers.length,
        waitedMs: Date.now() - waitStartedAt,
      });
      return "finished";
    }
    yield* Fiber.interruptAll(fibers);
    yield* logger.warn("Stopped background memory passes still running at exit", {
      passes: fibers.length,
      timeoutMs,
    });
    return "timed-out";
  });
}
