import { afterEach, describe, expect, it } from "bun:test";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { silentLogger } from "@/core/agent/test-logger";
import { LoggerServiceTag } from "@/core/interfaces/logger";
import type { ChatMessage } from "@/core/types/message";
import {
  drainBackgroundMemoryPasses,
  finishMemoryPassesBeforeExit,
  MEMORY_PASS_EXIT_NOTICE,
  mergeMemoryPassSlices,
  onMemoryPassesChange,
  runningMemoryPasses,
  startBackgroundMemoryPass,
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

  it("keeps the waiting pass's earlier summary and takes the newest verbatim tail", () => {
    const merged = mergeMemoryPassSlices(
      { messages: [userMessage("a")], earlierSummary: "first", laterMessages: [userMessage("b")] },
      { messages: [userMessage("b")], earlierSummary: "second", laterMessages: [userMessage("c")] },
    );

    expect(merged).toEqual({
      messages: [userMessage("a"), userMessage("b")],
      earlierSummary: "first",
      laterMessages: [userMessage("c")],
    });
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
