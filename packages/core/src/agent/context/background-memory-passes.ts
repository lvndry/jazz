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
 * copy per compaction. Across conversations at most {@link MAX_MEMORY_PASSES_IN_FLIGHT} passes are
 * held at once; past that, a compaction skips its pass and logs it, so compaction never blocks on
 * learning and held transcripts stay bounded. Every
 * surface that shows background work reads {@link runningMemoryPasses}, and the process waits on
 * {@link finishMemoryPassesBeforeExit} so a pass started near the end of a run is not lost.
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

/**
 * What a waiting pass will read, kept as one chunk per compaction and flattened once when the pass
 * gets its permit, so each later compaction adds its messages without copying the earlier ones.
 */
interface PendingSlice {
  readonly messageChunks: (readonly ChatMessage[])[];
  messageCount: number;
  /** What the chunks, summary and tail keep alive, by {@link retainedCharactersOf}. */
  chunkCharacters: number;
  laterCharacters: number;
  summaryCharacters: number;
  /** The first compaction's: the summary of what came before every chunk. */
  readonly earlierSummary?: string;
  /** The newest compaction's verbatim tail: the conversation as it now stands. */
  laterMessages: readonly ChatMessage[];
}

interface RegisteredPass {
  readonly pass: RunningMemoryPass;
  fiber: Fiber.Fiber<void> | undefined;
  readonly pending: PendingSlice;
  started: boolean;
}

const registeredPasses = new Map<number, RegisteredPass>();
const listeners = new Set<MemoryPassListener>();
/**
 * Passes held at once, running or waiting, across every conversation in the process. Each holds
 * the messages one compaction condensed, at most the middle of a model window, so this caps that
 * memory at a few windows' worth while still letting a daemon or bot bridge compact a handful of
 * conversations back to back without stalling any of them. Past it, a compaction skips its pass.
 */
export const MAX_MEMORY_PASSES_IN_FLIGHT = 4;

/**
 * Compactions one waiting pass absorbs before it stops taking more. Each adds at most the middle of
 * a model window, so with {@link MAX_MEMORY_PASSES_IN_FLIGHT} this bounds every transcript the
 * process holds for learning. A conversation that compacts again past it opens another pass when
 * the process has room, and skips that compaction's pass when it does not.
 */
export const MAX_COMPACTIONS_PER_PASS = 4;

/**
 * Characters every held pass may keep alive together: messages to scan, the earlier summary and the
 * verbatim tail, each message whole (tool calls, reasoning, attachments). The pass and compaction
 * counts bound how many slices are held, not how large one is: a single pasted file or tool result
 * can outweigh a whole conversation. About four 1M-token windows of text at ~4 characters per
 * token; a compaction whose slice would go past it skips its pass.
 */
export const MAX_HELD_MESSAGE_CHARACTERS = 16 * 1024 * 1024;

/**
 * How long the exit wait gives stopped passes to run their finalizers (closing a plugin session)
 * before it gives up on them, so a stuck finalizer cannot hold the exit past its stated wait.
 */
export const MEMORY_PASS_STOP_GRACE_MS = 5 * 1000;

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

/** Said after the wait when a pass was still running at its end and was stopped. */
export const MEMORY_PASS_TIMED_OUT_NOTICE =
  "Stopped learning from earlier messages: it took too long.";

/** Said after the wait when a pass died or was stopped instead of finishing. */
export const MEMORY_PASS_FAILED_NOTICE = "Could not finish learning from earlier messages.";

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

/** A message's whole serialized size, so fields outside `content` count too. */
function retainedCharactersOf(messages: readonly ChatMessage[]): number {
  return messages.reduce((total, message) => total + JSON.stringify(message).length, 0);
}

function pendingCharacters(pending: PendingSlice): number {
  return pending.chunkCharacters + pending.laterCharacters + pending.summaryCharacters;
}

function heldCharacters(): number {
  let total = 0;
  for (const registered of registeredPasses.values()) {
    total += pendingCharacters(registered.pending);
  }
  return total;
}

interface SliceCharacters {
  readonly messages: number;
  readonly later: number;
  readonly summary: number;
}

function sliceCharactersOf(slice: MemoryPassSlice): SliceCharacters {
  return {
    messages: retainedCharactersOf(slice.messages),
    later: retainedCharactersOf(slice.laterMessages),
    summary: slice.earlierSummary?.length ?? 0,
  };
}

function pendingSliceOf(slice: MemoryPassSlice, characters: SliceCharacters): PendingSlice {
  return {
    messageChunks: [slice.messages],
    messageCount: slice.messages.length,
    chunkCharacters: characters.messages,
    laterCharacters: characters.later,
    summaryCharacters: characters.summary,
    ...(slice.earlierSummary === undefined ? {} : { earlierSummary: slice.earlierSummary }),
    laterMessages: slice.laterMessages,
  };
}

/**
 * A waiting pass absorbing a newer compaction's slice. The newer messages come after the waiting
 * ones (each compaction summarizes only what the previous one kept), and the newer verbatim tail is
 * the conversation as it now stands.
 */
function addToPendingSlice(
  pending: PendingSlice,
  slice: MemoryPassSlice,
  characters: SliceCharacters,
): void {
  pending.messageChunks.push(slice.messages);
  pending.messageCount += slice.messages.length;
  pending.chunkCharacters += characters.messages;
  pending.laterMessages = slice.laterMessages;
  pending.laterCharacters = characters.later;
}

function flattenPendingSlice(pending: PendingSlice): MemoryPassSlice {
  return {
    messages: pending.messageChunks.flat(),
    ...(pending.earlierSummary === undefined ? {} : { earlierSummary: pending.earlierSummary }),
    laterMessages: pending.laterMessages,
  };
}

function waitingPassFor(conversationId: string): RegisteredPass | undefined {
  for (const registered of registeredPasses.values()) {
    if (
      registered.pass.conversationId === conversationId &&
      !registered.started &&
      registered.pending.messageChunks.length < MAX_COMPACTIONS_PER_PASS
    ) {
      return registered;
    }
  }
  return undefined;
}

/**
 * Run `run` on `slice` detached from the caller, so interrupting the turn that compacted does not
 * cancel it, and return at once without waiting on anything. The pass keeps the caller's services.
 * When this conversation already has a pass waiting for its turn with room for another compaction
 * ({@link MAX_COMPACTIONS_PER_PASS}), the slice joins that pass; otherwise it opens a pass, or is
 * skipped when the process already holds {@link MAX_MEMORY_PASSES_IN_FLIGHT}.
 *
 * Registering and forking happen in one uninterruptible step, so an interrupted turn leaves either
 * no pass or a registered one. The pass leaves the registry from an exit observer, not `ensuring`:
 * a fiber interrupted before its first step never installs the finalizers inside it.
 */
export function startBackgroundMemoryPass<R>(
  conversationId: string,
  slice: MemoryPassSlice,
  run: (slice: MemoryPassSlice) => Effect.Effect<void, never, R>,
): Effect.Effect<void, never, R | LoggerService> {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    const characters = sliceCharactersOf(slice);
    const alreadyHeld = heldCharacters();
    const waiting = waitingPassFor(conversationId);
    // Joining replaces the waiting pass's tail and keeps its summary, so only the new chunk and
    // the change in tail size add to what is held.
    const added =
      waiting === undefined
        ? characters.messages + characters.later + characters.summary
        : characters.messages + characters.later - waiting.pending.laterCharacters;
    if (alreadyHeld + added > MAX_HELD_MESSAGE_CHARACTERS) {
      yield* logger.warn("Skipped a memory pass: its messages would go past the held budget", {
        conversationId,
        skippedMessages: slice.messages.length,
        addedCharacters: added,
        alreadyHeld,
        maxHeldCharacters: MAX_HELD_MESSAGE_CHARACTERS,
      });
      return;
    }
    if (waiting !== undefined) {
      addToPendingSlice(waiting.pending, slice, characters);
      yield* logger.debug("Memory pass joined the one waiting for this conversation", {
        passId: waiting.pass.id,
        conversationId,
        addedMessages: slice.messages.length,
        waitingMessages: waiting.pending.messageCount,
        compactions: waiting.pending.messageChunks.length,
      });
      return;
    }
    if (registeredPasses.size >= MAX_MEMORY_PASSES_IN_FLIGHT) {
      yield* logger.warn("Skipped a memory pass: the process already holds its limit", {
        conversationId,
        skippedMessages: slice.messages.length,
        maxInFlight: MAX_MEMORY_PASSES_IN_FLIGHT,
      });
      return;
    }

    const id = nextPassId++;
    const registered: RegisteredPass = {
      pass: { id, conversationId, startedAt: Date.now() },
      fiber: undefined,
      pending: pendingSliceOf(slice, characters),
      started: false,
    };
    const permitWaitStartedAt = Date.now();
    const pass = oneAtATime
      .withPermit(
        Effect.suspend(() => {
          registered.started = true;
          const runStartedAt = Date.now();
          const taken = flattenPendingSlice(registered.pending);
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
      );

    yield* Effect.uninterruptible(
      Effect.forkDetach(Effect.interruptible(pass)).pipe(
        Effect.map((fiber) => {
          registered.fiber = fiber;
          registeredPasses.set(id, registered);
          fiber.addObserver(() => {
            registeredPasses.delete(id);
            notifyListeners();
          });
          notifyListeners();
        }),
      ),
    );
    yield* logger.debug("Memory pass started in the background", {
      passId: id,
      conversationId,
      queuedBehind: registeredPasses.size - 1,
    });
  });
}

/** `failed`: every pass ended, but at least one died or was stopped instead of finishing. */
export type DrainOutcome = "idle" | "finished" | "failed" | "timed-out";

function liveFibers(): Fiber.Fiber<void>[] {
  return [...registeredPasses.values()].flatMap((registered) =>
    registered.fiber === undefined ? [] : [registered.fiber],
  );
}

/**
 * Wait until no pass is left, up to `timeoutMs`; passes still running then are stopped, and given
 * at most {@link MEMORY_PASS_STOP_GRACE_MS} more to finish stopping. A pass started during the wait (another conversation compacting) is waited for too. The wait itself is
 * interruptible, so a shutdown signal ends it at once.
 */
export function drainBackgroundMemoryPasses(
  timeoutMs: number = MEMORY_PASS_EXIT_WAIT_MS,
  stopGraceMs: number = MEMORY_PASS_STOP_GRACE_MS,
): Effect.Effect<DrainOutcome, never, LoggerService> {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    if (liveFibers().length === 0) {
      return "idle";
    }
    const waitStartedAt = Date.now();
    const deadline = waitStartedAt + timeoutMs;
    let awaitedPasses = 0;
    let failed = 0;
    yield* logger.debug("Waiting for background memory passes before exiting", {
      passes: liveFibers().length,
      timeoutMs,
    });
    for (let fibers = liveFibers(); fibers.length > 0; fibers = liveFibers()) {
      const remainingMs = deadline - Date.now();
      const awaited =
        remainingMs <= 0
          ? Option.none()
          : yield* Fiber.awaitAll(fibers).pipe(Effect.timeoutOption(Duration.millis(remainingMs)));
      if (Option.isNone(awaited)) {
        const stopped = liveFibers();
        const stoppedInTime = yield* Fiber.interruptAll(stopped).pipe(
          Effect.timeoutOption(Duration.millis(stopGraceMs)),
        );
        yield* logger.warn("Stopped background memory passes still running at exit", {
          passes: stopped.length,
          timeoutMs,
          stillStopping: Option.isNone(stoppedInTime) ? liveFibers().length : 0,
        });
        return "timed-out";
      }
      awaitedPasses += fibers.length;
      failed += awaited.value.filter(Exit.isFailure).length;
    }
    yield* logger.debug("Background memory passes ended before exit", {
      passes: awaitedPasses,
      failed,
      waitedMs: Date.now() - waitStartedAt,
    });
    return failed > 0 ? "failed" : "finished";
  });
}

export type ExitNoticeLevel = "info" | "warning";

/**
 * The exit sequence every surface runs: when a pass is still running, say so through `announce`,
 * wait for it, and say so again if it was stopped or failed. Optional learning never fails the
 * caller. Returns at once, without announcing, when nothing runs.
 */
export function finishMemoryPassesBeforeExit(
  announce: (notice: string, level: ExitNoticeLevel) => Effect.Effect<void>,
  timeoutMs: number = MEMORY_PASS_EXIT_WAIT_MS,
): Effect.Effect<DrainOutcome, never, LoggerService> {
  return Effect.gen(function* () {
    if (registeredPasses.size === 0) {
      return "idle";
    }
    yield* announce(MEMORY_PASS_EXIT_NOTICE, "info");
    const outcome = yield* drainBackgroundMemoryPasses(timeoutMs);
    if (outcome === "timed-out") {
      yield* announce(MEMORY_PASS_TIMED_OUT_NOTICE, "warning");
    } else if (outcome === "failed") {
      yield* announce(MEMORY_PASS_FAILED_NOTICE, "warning");
    }
    return outcome;
  });
}

/**
 * Run `command`, then finish unfinished passes before handing back the command's own result,
 * success or failure. A command that ended by interruption (Ctrl+C, a signal) skips the wait.
 */
export function runThenFinishMemoryPasses<A, E, R>(
  command: Effect.Effect<A, E, R>,
  announce: (notice: string, level: ExitNoticeLevel) => Effect.Effect<void>,
  timeoutMs: number = MEMORY_PASS_EXIT_WAIT_MS,
): Effect.Effect<A, E, R | LoggerService> {
  const replay = (commandExit: Exit.Exit<A, E>): Effect.Effect<A, E> =>
    Exit.match(commandExit, {
      onSuccess: (value) => Effect.succeed(value),
      onFailure: (cause) => Effect.failCause(cause),
    });
  return Effect.exit(command).pipe(
    Effect.flatMap((commandExit) =>
      Exit.hasInterrupts(commandExit)
        ? replay(commandExit)
        : finishMemoryPassesBeforeExit(announce, timeoutMs).pipe(
            Effect.andThen(replay(commandExit)),
          ),
    ),
  );
}
