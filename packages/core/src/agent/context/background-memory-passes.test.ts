import { afterEach, describe, expect, it } from "bun:test";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { silentLogger } from "@/core/agent/test-logger";
import { LoggerServiceTag } from "@/core/interfaces/logger";
import {
  drainBackgroundMemoryPasses,
  onMemoryPassesChange,
  runningMemoryPasses,
  startBackgroundMemoryPass,
} from "./background-memory-passes";

const loggerLayer = Layer.succeed(LoggerServiceTag, silentLogger);

function run<A>(effect: Effect.Effect<A, never, typeof LoggerServiceTag.Service>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(loggerLayer)));
}

afterEach(async () => {
  await run(drainBackgroundMemoryPasses(0));
});

describe("background memory passes", () => {
  it("returns before the pass finishes and lists it as running until it does", async () => {
    const release = Effect.runSync(Deferred.make<void>());
    await run(startBackgroundMemoryPass("conversation-a", Deferred.await(release)));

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
      startBackgroundMemoryPass(
        "conversation-a",
        Effect.gen(function* () {
          order.push("first started");
          yield* Deferred.await(releaseFirst);
          order.push("first finished");
        }),
      ),
    );
    await run(
      startBackgroundMemoryPass(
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

  it("keeps running when the fiber that started it is interrupted", async () => {
    const release = Effect.runSync(Deferred.make<void>());
    let finished = false;
    const caller = Effect.runFork(
      startBackgroundMemoryPass(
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
    await run(startBackgroundMemoryPass("conversation-a", Effect.never));

    expect(await run(drainBackgroundMemoryPasses(10))).toBe("timed-out");
    expect(runningMemoryPasses()).toEqual([]);
  });

  it("reports idle when nothing is running", async () => {
    expect(await run(drainBackgroundMemoryPasses())).toBe("idle");
  });

  it("tells listeners when a pass starts and ends", async () => {
    const counts: number[] = [];
    const unsubscribe = onMemoryPassesChange((passes) => counts.push(passes.length));
    try {
      await run(startBackgroundMemoryPass("conversation-a", Effect.void));
      await run(drainBackgroundMemoryPasses());
    } finally {
      unsubscribe();
    }
    expect(counts).toEqual([1, 0]);
  });
});
