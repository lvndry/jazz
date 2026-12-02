import { afterEach, describe, expect, it } from "bun:test";
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { silentLogger } from "@/core/agent/test-logger";
import { LoggerServiceTag } from "@/core/interfaces/logger";
import type { ChatMessage } from "@/core/types/message";
import {
  drainBackgroundMemoryPasses,
  finishMemoryPassesBeforeExit,
  MAX_COMPACTIONS_PER_PASS,
  MAX_HELD_MESSAGE_CHARACTERS,
  MAX_MEMORY_PASSES_IN_FLIGHT,
  MEMORY_PASS_EXIT_NOTICE,
  MEMORY_PASS_FAILED_NOTICE,
  MEMORY_PASS_TIMED_OUT_NOTICE,
  onMemoryPassesChange,
  runningMemoryPasses,
  runThenFinishMemoryPasses,
  startBackgroundMemoryPass,
  type ExitNoticeLevel,
  type MemoryPassSlice,
} from "./background-memory-passes";

const loggerLayer = Layer.succeed(LoggerServiceTag, silentLogger);

function run<A>(effect: Effect.Effect<A, never, typeof LoggerServiceTag.Service>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(loggerLayer)));
}

function userMessage(content: string): ChatMessage {
  return { role: "user", content };
}

function sliceOf(...contents: string[]): MemoryPassSlice {
  return { messages: contents.map(userMessage), laterMessages: [] };
}

function startPass(conversationId: string, pass: Effect.Effect<void>) {
  return startBackgroundMemoryPass(conversationId, sliceOf("message"), () => pass);
}

afterEach(async () => {
  await run(drainBackgroundMemoryPasses(0));
});

describe("background memory passes", () => {
  it("returns before the pass finishes and lists it as running until it does", async () => {
    const release = Effect.runSync(Deferred.make<void>());
    await run(startPass("conversation-a", Deferred.await(release)));

    expect(runningMemoryPasses().map((pass) => pass.conversationId)).toEqual(["conversation-a"]);

    const drained = run(drainBackgroundMemoryPasses());
    Effect.runSync(Deferred.succeed(release, undefined));
    expect(await drained).toBe("finished");
    expect(runningMemoryPasses()).toEqual([]);
  });

  it("runs passes one at a time", async () => {
    const order: string[] = [];
    const releaseFirst = Effect.runSync(Deferred.make<void>());
    await run(
      startPass(
        "conversation-a",
        Effect.gen(function* () {
          order.push("first started");
          yield* Deferred.await(releaseFirst);
          order.push("first finished");
        }),
      ),
    );
    await run(
      startPass(
        "conversation-b",
        Effect.sync(() => {
          order.push("second started");
        }),
      ),
    );
    await run(Effect.yieldNow);

    expect(order).toEqual(["first started"]);

    Effect.runSync(Deferred.succeed(releaseFirst, undefined));
    await run(drainBackgroundMemoryPasses());
    expect(order).toEqual(["first started", "first finished", "second started"]);
  });

  it("adds a compaction to the conversation's waiting pass instead of queuing another", async () => {
    const releaseFirst = Effect.runSync(Deferred.make<void>());
    const scanned: string[][] = [];
    const recordScan = (slice: MemoryPassSlice) =>
      Effect.sync(() => {
        scanned.push(slice.messages.map((message) => String(message.content)));
      });
    const firstStarted = Effect.runSync(Deferred.make<void>());
    await run(
      startPass(
        "conversation-a",
        Deferred.succeed(firstStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseFirst)),
        ),
      ),
    );
    await Effect.runPromise(Deferred.await(firstStarted));
    await run(startBackgroundMemoryPass("conversation-a", sliceOf("second"), recordScan));
    await run(startBackgroundMemoryPass("conversation-a", sliceOf("third"), recordScan));

    expect(runningMemoryPasses()).toHaveLength(2);

    const drained = run(drainBackgroundMemoryPasses());
    Effect.runSync(Deferred.succeed(releaseFirst, undefined));
    expect(await drained).toBe("finished");
    expect(scanned).toEqual([["second", "third"]]);
  });

  it("keeps the waiting pass's earlier summary and takes the newest verbatim tail", async () => {
    const releaseFirst = Effect.runSync(Deferred.make<void>());
    const firstStarted = Effect.runSync(Deferred.make<void>());
    const read: MemoryPassSlice[] = [];
    const recordSlice = (slice: MemoryPassSlice) =>
      Effect.sync(() => {
        read.push(slice);
      });
    await run(
      startPass(
        "conversation-a",
        Deferred.succeed(firstStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseFirst)),
        ),
      ),
    );
    await Effect.runPromise(Deferred.await(firstStarted));
    await run(
      startBackgroundMemoryPass(
        "conversation-a",
        {
          messages: [userMessage("a")],
          earlierSummary: "first",
          laterMessages: [userMessage("b")],
        },
        recordSlice,
      ),
    );
    await run(
      startBackgroundMemoryPass(
        "conversation-a",
        {
          messages: [userMessage("b")],
          earlierSummary: "second",
          laterMessages: [userMessage("c")],
        },
        recordSlice,
      ),
    );

    Effect.runSync(Deferred.succeed(releaseFirst, undefined));
    await run(drainBackgroundMemoryPasses());
    expect(read).toEqual([
      {
        messages: [userMessage("a"), userMessage("b")],
        earlierSummary: "first",
        laterMessages: [userMessage("c")],
      },
    ]);
  });

  it("opens another pass once the waiting one holds its limit of compactions", async () => {
    const releaseFirst = Effect.runSync(Deferred.make<void>());
    const firstStarted = Effect.runSync(Deferred.make<void>());
    const scanned: string[][] = [];
    const recordScan = (slice: MemoryPassSlice) =>
      Effect.sync(() => {
        scanned.push(slice.messages.map((message) => String(message.content)));
      });
    await run(
      startPass(
        "conversation-a",
        Deferred.succeed(firstStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseFirst)),
        ),
      ),
    );
    await Effect.runPromise(Deferred.await(firstStarted));
    const compactions = Array.from(
      { length: MAX_COMPACTIONS_PER_PASS + 1 },
      (_, index) => `compaction-${String(index)}`,
    );
    for (const compaction of compactions) {
      await run(startBackgroundMemoryPass("conversation-a", sliceOf(compaction), recordScan));
    }

    expect(runningMemoryPasses()).toHaveLength(3);
    Effect.runSync(Deferred.succeed(releaseFirst, undefined));
    await run(drainBackgroundMemoryPasses());
    expect(scanned).toEqual([
      compactions.slice(0, MAX_COMPACTIONS_PER_PASS),
      compactions.slice(MAX_COMPACTIONS_PER_PASS),
    ]);
  });

  it("skips a pass whose messages or tail would go past the held character budget", async () => {
    const release = Effect.runSync(Deferred.make<void>());
    const serializedSize = (message: ChatMessage) => JSON.stringify(message).length;
    const fitsExactly = serializedSize(userMessage("message"));
    const envelope = serializedSize(userMessage(""));
    await run(
      startBackgroundMemoryPass(
        "conversation-a",
        {
          messages: [userMessage("x".repeat(MAX_HELD_MESSAGE_CHARACTERS - fitsExactly - envelope))],
          laterMessages: [],
        },
        () => Deferred.await(release),
      ),
    );

    await run(startPass("conversation-b", Effect.void));
    await run(
      startBackgroundMemoryPass(
        "conversation-c",
        { messages: [], laterMessages: [userMessage("tail")] },
        () => Effect.void,
      ),
    );

    expect(runningMemoryPasses().map((pass) => pass.conversationId)).toEqual([
      "conversation-a",
      "conversation-b",
    ]);
    Effect.runSync(Deferred.succeed(release, undefined));
    await run(drainBackgroundMemoryPasses());
  });

  it("keeps running when the fiber that started it is interrupted", async () => {
    const release = Effect.runSync(Deferred.make<void>());
    let finished = false;
    const caller = Effect.runFork(
      startPass(
        "conversation-a",
        Deferred.await(release).pipe(
          Effect.andThen(
            Effect.sync(() => {
              finished = true;
            }),
          ),
        ),
      ).pipe(Effect.andThen(Effect.never), Effect.provide(loggerLayer)),
    );
    while (runningMemoryPasses().length === 0) {
      await run(Effect.yieldNow);
    }
    await Effect.runPromise(Fiber.interrupt(caller));
    expect(runningMemoryPasses()).toHaveLength(1);

    const drained = run(drainBackgroundMemoryPasses());
    Effect.runSync(Deferred.succeed(release, undefined));
    expect(await drained).toBe("finished");
    expect(finished).toBe(true);
  });

  it("stops passes still running when the wait runs out", async () => {
    await run(startPass("conversation-a", Effect.never));

    expect(await run(drainBackgroundMemoryPasses(10))).toBe("timed-out");
    expect(runningMemoryPasses()).toEqual([]);
  });

  it("leaves the registry when stopped before it ever ran", async () => {
    for (let round = 0; round <= MAX_MEMORY_PASSES_IN_FLIGHT; round++) {
      await run(startPass(`conversation-${String(round)}`, Effect.never));
      expect(await run(drainBackgroundMemoryPasses(0))).toBe("timed-out");
      expect(runningMemoryPasses()).toEqual([]);
    }
  });

  it("stops waiting on a pass whose stop is stuck once the grace period runs out", async () => {
    const releaseFinalizer = Effect.runSync(Deferred.make<void>());
    await run(
      startPass(
        "conversation-a",
        Effect.never.pipe(Effect.onInterrupt(() => Deferred.await(releaseFinalizer))),
      ),
    );
    await run(Effect.yieldNow);

    expect(await run(drainBackgroundMemoryPasses(10, 10))).toBe("timed-out");
    expect(runningMemoryPasses()).toHaveLength(1);

    Effect.runSync(Deferred.succeed(releaseFinalizer, undefined));
    await run(drainBackgroundMemoryPasses());
    expect(runningMemoryPasses()).toEqual([]);
  });

  it("reports a pass that died instead of calling it finished", async () => {
    const release = Effect.runSync(Deferred.make<void>());
    await run(
      startPass(
        "conversation-a",
        Deferred.await(release).pipe(Effect.andThen(Effect.die(new Error("boom")))),
      ),
    );

    const drained = run(drainBackgroundMemoryPasses());
    Effect.runSync(Deferred.succeed(release, undefined));
    expect(await drained).toBe("failed");
  });

  it("reports idle when nothing is running", async () => {
    expect(await run(drainBackgroundMemoryPasses())).toBe("idle");
  });

  it("skips a new conversation's pass once the process holds its limit, still joining waiting ones", async () => {
    const release = Effect.runSync(Deferred.make<void>());
    const scanned: string[][] = [];
    const recordScan = (slice: MemoryPassSlice) =>
      Effect.sync(() => {
        scanned.push(slice.messages.map((message) => String(message.content)));
      });
    await run(startPass("conversation-0", Deferred.await(release)));
    for (let index = 1; index < MAX_MEMORY_PASSES_IN_FLIGHT; index++) {
      await run(
        startBackgroundMemoryPass(`conversation-${String(index)}`, sliceOf("held"), recordScan),
      );
    }

    await run(startBackgroundMemoryPass("conversation-over-limit", sliceOf("skipped"), recordScan));
    await run(startBackgroundMemoryPass("conversation-1", sliceOf("joined"), recordScan));

    expect(runningMemoryPasses()).toHaveLength(MAX_MEMORY_PASSES_IN_FLIGHT);
    expect(runningMemoryPasses().map((pass) => pass.conversationId)).not.toContain(
      "conversation-over-limit",
    );
    Effect.runSync(Deferred.succeed(release, undefined));
    expect(await run(drainBackgroundMemoryPasses())).toBe("finished");
    expect(scanned).toEqual([["held", "joined"], ["held"], ["held"]]);
  });

  it("never leaves a pass running unregistered when the caller is interrupted", async () => {
    const release = Effect.runSync(Deferred.make<void>());
    let ran = false;
    const caller = Effect.runFork(
      startPass(
        "conversation-a",
        Deferred.await(release).pipe(
          Effect.andThen(
            Effect.sync(() => {
              ran = true;
            }),
          ),
        ),
      ).pipe(Effect.provide(loggerLayer)),
    );
    await Effect.runPromise(Fiber.interrupt(caller));
    const registered = runningMemoryPasses().length === 1;

    Effect.runSync(Deferred.succeed(release, undefined));
    await run(drainBackgroundMemoryPasses());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ran).toBe(registered);
    expect(runningMemoryPasses()).toEqual([]);
  });

  it("also waits for a pass that starts while the exit wait is under way", async () => {
    const releaseFirst = Effect.runSync(Deferred.make<void>());
    let laterFinished = false;
    await run(startPass("conversation-a", Deferred.await(releaseFirst)));

    const drained = run(drainBackgroundMemoryPasses());
    await run(
      startPass(
        "conversation-b",
        Effect.sync(() => {
          laterFinished = true;
        }),
      ),
    );
    Effect.runSync(Deferred.succeed(releaseFirst, undefined));

    expect(await drained).toBe("finished");
    expect(laterFinished).toBe(true);
  });

  it("says when the exit wait stopped a pass or a pass failed", async () => {
    const announced: string[] = [];
    const announce = (notice: string, level: ExitNoticeLevel) =>
      Effect.sync(() => {
        announced.push(`${level}: ${notice}`);
      });

    await run(startPass("conversation-a", Effect.never));
    expect(await run(finishMemoryPassesBeforeExit(announce, 10))).toBe("timed-out");
    await run(startPass("conversation-b", Effect.die(new Error("boom"))));
    expect(await run(finishMemoryPassesBeforeExit(announce))).toBe("failed");

    expect(announced).toEqual([
      `info: ${MEMORY_PASS_EXIT_NOTICE}`,
      `warning: ${MEMORY_PASS_TIMED_OUT_NOTICE}`,
      `info: ${MEMORY_PASS_EXIT_NOTICE}`,
      `warning: ${MEMORY_PASS_FAILED_NOTICE}`,
    ]);
  });

  it("hands back the command's own success or failure after the wait", async () => {
    const quiet = () => Effect.void;

    await run(startPass("conversation-a", Effect.void));
    const succeeded = await run(Effect.exit(runThenFinishMemoryPasses(Effect.succeed(7), quiet)));
    await run(startPass("conversation-b", Effect.void));
    const failed = await run(
      Effect.exit(runThenFinishMemoryPasses(Effect.fail("command failed"), quiet)),
    );

    expect(Exit.isSuccess(succeeded) && succeeded.value).toBe(7);
    expect(Exit.isFailure(failed) && Cause.squash(failed.cause)).toBe("command failed");
    expect(runningMemoryPasses()).toEqual([]);
  });

  it("skips the wait when the command ended by interruption", async () => {
    const announced: string[] = [];
    await run(startPass("conversation-a", Effect.never));

    const interrupted = await run(
      Effect.exit(
        runThenFinishMemoryPasses(Effect.interrupt, (notice) =>
          Effect.sync(() => {
            announced.push(notice);
          }),
        ),
      ),
    );

    expect(Exit.hasInterrupts(interrupted)).toBe(true);
    expect(announced).toEqual([]);
    expect(runningMemoryPasses()).toHaveLength(1);
  });

  it("announces the wait at exit only when a pass is running", async () => {
    const announced: string[] = [];
    const announce = (notice: string) =>
      Effect.sync(() => {
        announced.push(notice);
      });

    expect(await run(finishMemoryPassesBeforeExit(announce))).toBe("idle");
    expect(announced).toEqual([]);

    await run(startPass("conversation-a", Effect.void));
    expect(await run(finishMemoryPassesBeforeExit(announce))).toBe("finished");
    expect(announced).toEqual([MEMORY_PASS_EXIT_NOTICE]);
  });

  it("tells listeners when a pass starts and ends", async () => {
    const counts: number[] = [];
    const unsubscribe = onMemoryPassesChange((passes) => counts.push(passes.length));
    try {
      await run(startPass("conversation-a", Effect.void));
      await run(drainBackgroundMemoryPasses());
    } finally {
      unsubscribe();
    }
    expect(counts).toEqual([1, 0]);
  });
});
