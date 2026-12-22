/** Supervisor behavior checks; the GC retention assertion runs in a fresh process to isolate VM roots. */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "bun:test";
import { Deferred, Duration, Effect, Fiber, Option } from "effect";
import { silentLogger } from "@/core/agent/test-logger";
import { LoggerServiceTag, type LoggerService } from "@/core/interfaces/logger";
import type { ToolExecutionResult } from "@/core/types/tools";
import { createSubagentSupervisor, type SubagentSupervisor } from "./supervisor";

const done = (text: string): ToolExecutionResult => ({ success: true, result: text });

/** Register a child and let it finish at once with `result`. */
function finishedChild(supervisor: SubagentSupervisor, name: string, result: ToolExecutionResult) {
  return Effect.gen(function* () {
    const hooks = supervisor.register({ name });
    yield* supervisor.start(hooks.id, Effect.succeed(result));
    yield* Effect.yieldNow;
    return hooks;
  });
}

/** A child that finishes when `release` is completed, reporting through its hooks as it goes. */
function startChild(
  supervisor: SubagentSupervisor,
  name: string,
  release: Deferred.Deferred<string>,
) {
  return Effect.gen(function* () {
    const hooks = supervisor.register({ name });
    yield* supervisor.start(
      hooks.id,
      Effect.gen(function* () {
        yield* hooks.beforeStep();
        const text = yield* Deferred.await(release);
        return done(text);
      }),
    );
    return hooks;
  });
}

/** Like `startChild`, but queued behind `maxRunning` running children. */
function queueChild(
  supervisor: SubagentSupervisor,
  name: string,
  release: Deferred.Deferred<string>,
  maxRunning: number,
) {
  return Effect.gen(function* () {
    const hooks = supervisor.register({ name });
    yield* supervisor.startOrQueue(
      hooks.id,
      Effect.gen(function* () {
        yield* hooks.beforeStep();
        const text = yield* Deferred.await(release);
        return done(text);
      }),
      maxRunning,
    );
    return hooks;
  });
}

const statusOf = (supervisor: SubagentSupervisor) =>
  supervisor.list().map((child) => [child.name, child.status]);

describe("SubagentSupervisor", () => {
  it("returns every child's result once none is running, and marks them read", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const first = yield* Deferred.make<string>();
        const second = yield* Deferred.make<string>();
        yield* startChild(supervisor, "one", first);
        yield* startChild(supervisor, "two", second);
        expect(supervisor.liveCount()).toBe(2);
        const waiting = yield* Effect.forkChild(supervisor.wait([], "all"));
        yield* Deferred.succeed(first, "first done");
        yield* Deferred.succeed(second, "second done");
        const result = yield* Fiber.join(waiting);
        return { result, notices: supervisor.takeNotices(), live: supervisor.liveCount() };
      }),
    );
    expect(outcome.result.outcome).toBe("settled");
    expect(
      outcome.result.subagents.map((child) => [child.name, child.status, child.result]),
    ).toEqual([
      ["one", "completed", "first done"],
      ["two", "completed", "second done"],
    ]);
    expect(outcome.notices).toEqual([]);
    expect(outcome.live).toBe(0);
  });

  it("keeps each answer, lists status only, and returns an answer once", async () => {
    const saved: string[] = [];
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        supervisor.attachRun({
          chargeSpend: () => {},
          saveResult: (child) => {
            saved.push(String(child.result));
            return `subagent-${child.id}`;
          },
        });
        const hooks = yield* finishedChild(supervisor, "digest", done("the whole report"));
        const listed = supervisor.list()[0];
        const first = (yield* supervisor.wait([], "all")).subagents[0];
        const second = (yield* supervisor.wait([], "all")).subagents[0];
        const steered = yield* supervisor.steer(hooks.id, "message", "write it to a file");
        return { id: hooks.id, listed, first, second, steered };
      }),
    );
    const retrieveId = `subagent-${outcome.id}`;
    expect(saved).toEqual(["the whole report"]);
    expect(outcome.listed).toMatchObject({ status: "completed", retrieveId });
    expect(outcome.listed).not.toHaveProperty("result");
    expect(outcome.first).toMatchObject({ result: "the whole report", retrieveId });
    expect(outcome.first).not.toHaveProperty("alreadyRead");
    expect(outcome.second).toMatchObject({ alreadyRead: true, retrieveId });
    expect(outcome.second).not.toHaveProperty("result");
    expect(outcome.steered).toMatchObject({ ok: false });
    expect(outcome.steered.ok ? "" : outcome.steered.error).toContain(
      `retrieve_tool_result with tool_call_id "${retrieveId}"`,
    );
  });

  it("returns on the first child to finish with until any", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const first = yield* Deferred.make<string>();
        const second = yield* Deferred.make<string>();
        yield* startChild(supervisor, "one", first);
        yield* startChild(supervisor, "two", second);
        const waiting = yield* Effect.forkChild(supervisor.wait([], "any"));
        yield* Deferred.succeed(first, "first done");
        return yield* Fiber.join(waiting);
      }),
    );
    expect(outcome.outcome).toBe("settled");
    expect(outcome.subagents.map((child) => child.status)).toEqual(["completed", "running"]);
  });

  it("announces a finished child the parent has not read, once", async () => {
    const notices = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        yield* finishedChild(supervisor, "digest", done("ok"));
        return [supervisor.takeNotices(), supervisor.takeNotices()];
      }),
    );
    expect(notices[0]).toHaveLength(1);
    expect(notices[0]?.[0]).toMatch(
      /^Sub-agent digest \(sa-\d+\) completed; call wait_subagents to read its result\.$/,
    );
    expect(notices[1]).toEqual([]);
  });

  it("queues a parent message for the child's next step", async () => {
    const taken = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const hooks = yield* startChild(supervisor, "worker", yield* Deferred.make<string>());
        const steered = yield* supervisor.steer(hooks.id, "message", "focus on the EU prices");
        return { steered, first: hooks.takeParentMessage(), second: hooks.takeParentMessage() };
      }),
    );
    expect(taken.steered.ok).toBe(true);
    expect(taken.first).toBe("focus on the EU prices");
    expect(taken.second).toBeUndefined();
  });

  it("reports parent messages a child finished before reading", async () => {
    const child = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const hooks = supervisor.register({ name: "worker" });
        yield* supervisor.steer(hooks.id, "message", "also add Portugal");
        yield* supervisor.start(hooks.id, Effect.succeed(done("Paris, Madrid, Rome")));
        yield* supervisor.wait([hooks.id], "all");
        return supervisor.list()[0];
      }),
    );
    expect(child).toMatchObject({
      status: "completed",
      undeliveredMessages: ["also add Portugal"],
    });
  });

  it("holds a paused child at its step boundary until it is resumed", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const hooks = supervisor.register({ name: "worker" });
        const steps: string[] = [];
        yield* supervisor.steer(hooks.id, "pause");
        const child = yield* Effect.forkChild(
          Effect.gen(function* () {
            yield* hooks.beforeStep();
            steps.push("step");
          }),
        );
        yield* Effect.yieldNow;
        const whilePaused = { steps: [...steps], status: supervisor.list()[0]?.status };
        yield* supervisor.steer(hooks.id, "resume");
        yield* Fiber.join(child);
        return { whilePaused, after: steps, status: supervisor.list()[0]?.status };
      }),
    );
    expect(outcome.whilePaused).toEqual({ steps: [], status: "paused" });
    expect(outcome.after).toEqual(["step"]);
    expect(outcome.status).toBe("running");
  });

  it("cancels a child at once and says the parent cancelled it", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const hooks = yield* startChild(supervisor, "worker", yield* Deferred.make<string>());
        const steered = yield* supervisor.steer(hooks.id, "cancel");
        const again = yield* supervisor.steer(hooks.id, "message", "too late");
        return { steered, again, child: supervisor.list()[0] };
      }),
    );
    expect(outcome.steered).toMatchObject({ ok: true, status: "cancelled" });
    expect(outcome.child).toMatchObject({
      status: "cancelled",
      error: "Cancelled by the parent agent.",
    });
    expect(outcome.again.ok).toBe(false);
  });

  it("names an agentId that does not exist in this run", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        return yield* supervisor.steer("sa-nope", "pause");
      }),
    );
    expect(outcome).toMatchObject({ ok: false });
    expect(outcome.ok ? "" : outcome.error).toContain("sa-nope");
  });

  it("before an answer, cancels paused children, waits for running ones and asks for their results once", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const release = yield* Deferred.make<string>();
        yield* startChild(supervisor, "running", release);
        const paused = supervisor.register({ name: "paused" });
        yield* supervisor.steer(paused.id, "pause");
        yield* supervisor.start(
          paused.id,
          Effect.gen(function* () {
            yield* paused.beforeStep();
            return done("never");
          }),
        );
        yield* Effect.yieldNow;
        const settling = yield* Effect.forkChild(supervisor.settleBeforeAnswer());
        yield* Deferred.succeed(release, "found it");
        const notice = yield* Fiber.join(settling);
        const second = yield* supervisor.settleBeforeAnswer();
        return { notice, second, children: supervisor.list() };
      }),
    );
    expect(outcome.notice).toContain("running (sa-");
    expect(outcome.notice).toContain("1 paused sub-agent was cancelled");
    expect(outcome.notice).toContain("wait_subagents");
    expect(outcome.second).toBeUndefined();
    expect(outcome.children.map((child) => child.status)).toEqual(["completed", "cancelled"]);
  });

  it("lets the answer stand once every result was read", async () => {
    const notice = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        yield* finishedChild(supervisor, "read", done("x"));
        yield* supervisor.wait([], "all");
        return yield* supervisor.settleBeforeAnswer();
      }),
    );
    expect(notice).toBeUndefined();
  });

  it("counts children's live spend against the run's cost cap", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        supervisor.bindCostCap(1, () => 0.4);
        const first = supervisor.register({ name: "one" });
        const second = supervisor.register({ name: "two" });
        first.reportSpend(0.3);
        const underCap = supervisor.costExhausted();
        second.reportSpend(0.35);
        return { underCap, overCap: supervisor.costExhausted(), live: supervisor.liveCostUSD() };
      }),
    );
    expect(outcome.underCap).toBe(false);
    expect(outcome.overCap).toBe(true);
    expect(outcome.live).toBeCloseTo(0.65);
  });

  it("stops every child still going when the run closes it", async () => {
    const children = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        yield* startChild(supervisor, "worker", yield* Deferred.make<string>());
        yield* supervisor.close();
        return supervisor.list();
      }),
    );
    expect(children[0]).toMatchObject({
      status: "cancelled",
      error: "Stopped when the parent run ended.",
    });
  });

  it("marks a child running again once it reports progress past a declined approval", async () => {
    const status = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const hooks = supervisor.register({ name: "worker" });
        hooks.onToolEvent({ kind: "approval-required", toolName: "web_fetch" });
        hooks.reportSpend(0.01);
        return supervisor.list()[0]?.status;
      }),
    );
    expect(status).toBe("running");
  });

  it("keeps waiting while a child waits on a person's approval", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const hooks = supervisor.register({ name: "worker" });
        hooks.onToolEvent({ kind: "approval-required", toolName: "execute_command" });
        const stillWaiting = yield* supervisor
          .wait([], "any")
          .pipe(Effect.timeoutOption(Duration.millis(30)));
        yield* supervisor.steer(hooks.id, "cancel");
        const settled = yield* supervisor.wait([], "any");
        return { stillWaiting, settled };
      }),
    );
    expect(Option.isNone(outcome.stillWaiting)).toBe(true);
    expect(outcome.settled.outcome).toBe("settled");
    expect(outcome.settled.subagents[0]?.status).toBe("cancelled");
  });

  it("says so when asked to resume a child that is not paused", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const hooks = supervisor.register({ name: "worker" });
        return yield* supervisor.steer(hooks.id, "resume");
      }),
    );
    expect(outcome).toMatchObject({ ok: true, note: "It was not paused; nothing changed." });
  });

  it("marks a child waiting on approval, and running again once it moves on", async () => {
    const statuses = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const hooks = supervisor.register({ name: "worker" });
        hooks.onToolEvent({ kind: "approval-required", toolName: "execute_command" });
        const waiting = supervisor.list()[0];
        hooks.onToolEvent({ kind: "tool-started", toolName: "execute_command" });
        return [waiting, supervisor.list()[0]];
      }),
    );
    expect(statuses[0]).toMatchObject({
      status: "waiting-approval",
      lastActivity: "waiting on approval for execute_command",
    });
    expect(statuses[1]).toMatchObject({ status: "running", lastActivity: "execute_command" });
  });
});

describe("SubagentSupervisor that outlives runs", () => {
  const noCharge = () => {};

  it("lets the parent answer while a child still works, and leaves a paused one paused", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor({ outlivesRuns: true });
        supervisor.attachRun({ chargeSpend: noCharge });
        const release = yield* Deferred.make<string>();
        yield* startChild(supervisor, "worker", release);
        const paused = yield* startChild(supervisor, "held", yield* Deferred.make<string>());
        yield* supervisor.steer(paused.id, "pause");
        yield* Effect.yieldNow;
        const notice = yield* supervisor.settleBeforeAnswer();
        return { notice, statuses: supervisor.list().map((child) => child.status) };
      }),
    );
    expect(outcome.notice).toBeUndefined();
    expect(outcome.statuses).toEqual(["running", "paused"]);
  });

  it("charges the run while it is attached and the late charge once it has ended", async () => {
    const charged: number[] = [];
    const late: number[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor({ outlivesRuns: true });
        const attachment = supervisor.attachRun({
          chargeSpend: (spend) => charged.push(spend.costUSD ?? 0),
          chargeLateSpend: (spend) => Effect.sync(() => late.push(spend.costUSD ?? 0)),
        });
        const early = supervisor.register({ name: "early" });
        const later = supervisor.register({ name: "later" });
        early.chargeSpend({ costUSD: 0.01, costIncomplete: false });
        attachment.detach();
        later.chargeSpend({ costUSD: 0.02, costIncomplete: false });
        yield* Effect.yieldNow;
      }),
    );
    expect(charged).toEqual([0.01]);
    expect(late).toEqual([0.02]);
  });

  it("releases what a run held only once the children it started have finished", async () => {
    const released: string[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor({ outlivesRuns: true });
        const attachment = supervisor.attachRun({ chargeSpend: noCharge });
        const release = yield* Deferred.make<string>();
        yield* startChild(supervisor, "worker", release);
        attachment.detach();
        yield* attachment.releaseAfterChildren(Effect.sync(() => released.push("browser")));
        expect(released).toEqual([]);
        yield* Deferred.succeed(release, "done");
        yield* supervisor.awaitFinished();
        yield* Effect.yieldNow;
        expect(released).toEqual(["browser"]);

        const idle = supervisor.attachRun({ chargeSpend: noCharge });
        yield* idle.releaseAfterChildren(Effect.sync(() => released.push("secrets")));
        expect(released).toEqual(["browser", "secrets"]);
      }),
    );
  });

  it("releases what is still held when it closes", async () => {
    const released: string[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor({ outlivesRuns: true });
        const attachment = supervisor.attachRun({ chargeSpend: noCharge });
        yield* startChild(supervisor, "worker", yield* Deferred.make<string>());
        attachment.detach();
        yield* attachment.releaseAfterChildren(Effect.sync(() => released.push("browser")));
        yield* supervisor.close();
        expect(supervisor.list()[0]?.status).toBe("cancelled");
        expect(supervisor.list()[0]?.error).toBe("Stopped when the conversation ended.");
      }),
    );
    expect(released).toEqual(["browser"]);
  });

  it("wakes the host once a child finishes and hands it over once", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor({ outlivesRuns: true });
        supervisor.attachRun({ chargeSpend: noCharge }).detach();
        const release = yield* Deferred.make<string>();
        yield* startChild(supervisor, "worker", release);
        const woken = yield* Effect.forkChild(supervisor.awaitFinished());
        yield* Effect.yieldNow;
        const beforeFinish = woken.pollUnsafe();
        yield* Deferred.succeed(release, "done");
        yield* Fiber.join(woken);
        const finished = supervisor.takeFinished();
        return { beforeFinish, finished, again: supervisor.takeNotices() };
      }),
    );
    expect(outcome.beforeFinish).toBeUndefined();
    expect(outcome.finished.map((child) => [child.name, child.status])).toEqual([
      ["worker", "completed"],
    ]);
    expect(outcome.finished[0]?.result).toBeUndefined();
    expect(outcome.again).toEqual([]);
  });

  it("lets a later run read and steer children an earlier run started", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor({ outlivesRuns: true });
        const chatTurn = supervisor.attachRun({ chargeSpend: noCharge });
        const release = yield* Deferred.make<string>();
        const child = yield* startChild(supervisor, "sweep", release);
        chatTurn.detach();
        supervisor.attachRun({ chargeSpend: noCharge });
        const steered = yield* supervisor.steer(child.id, "message", "go deeper");
        yield* Deferred.succeed(release, "found 150");
        const waited = yield* supervisor.wait([child.id], "all");
        return { steered: steered.ok, results: waited.subagents.map((entry) => entry.result) };
      }),
    );
    expect(outcome).toEqual({ steered: true, results: ["found 150"] });
  });

  it("holds the parent back until a child finishes, and not again for one it was told about", async () => {
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor({ outlivesRuns: true });
        supervisor.attachRun({ chargeSpend: noCharge });
        const states = [supervisor.workContinues()];
        const release = yield* Deferred.make<string>();
        yield* startChild(supervisor, "first", release);
        yield* startChild(supervisor, "second", yield* Deferred.make<string>());
        states.push(supervisor.workContinues());
        const needed = yield* Effect.forkChild(supervisor.awaitParentNeeded());
        yield* Effect.yieldNow;
        yield* Deferred.succeed(release, "done");
        yield* Fiber.join(needed).pipe(Effect.timeout(Duration.seconds(1)));
        states.push(supervisor.workContinues());
        supervisor.takeNotices();
        states.push(supervisor.workContinues());
        return states;
      }),
    );
    expect(seen).toEqual([false, true, false, true]);
  });

  it("needs the parent once the only children left pause", async () => {
    const held = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor({ outlivesRuns: true });
        supervisor.attachRun({ chargeSpend: noCharge });
        const step = yield* Deferred.make<void>();
        const hooks = supervisor.register({ name: "pausing" });
        yield* supervisor.start(
          hooks.id,
          Deferred.await(step).pipe(Effect.andThen(hooks.beforeStep()), Effect.as(done("resumed"))),
        );
        yield* supervisor.steer(hooks.id, "pause");
        const needed = yield* Effect.forkChild(supervisor.awaitParentNeeded());
        yield* Effect.yieldNow;
        yield* Deferred.succeed(step, undefined);
        yield* Fiber.join(needed).pipe(Effect.timeout(Duration.seconds(1)));
        return supervisor.workContinues();
      }),
    );
    expect(held).toBe(false);
  });

  it("ends a wait early when it is interrupted, leaving the children working", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor({ outlivesRuns: true });
        supervisor.attachRun({ chargeSpend: noCharge });
        yield* startChild(supervisor, "worker", yield* Deferred.make<string>());
        const message = yield* Deferred.make<void>();
        const waiting = yield* Effect.forkChild(
          supervisor.wait([], "all", Deferred.await(message)),
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(message, undefined);
        return yield* Fiber.join(waiting);
      }),
    );
    expect(outcome.outcome).toBe("interrupted");
    expect(outcome.subagents[0]?.status).toBe("running");
  });

  it("lets go of an answer once the parent has read it", () => {
    const child = spawnSync(process.execPath, [`${import.meta.dir}/supervisor-gc.fixture.ts`], {
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
  });

  it("stops a child the user cancels", async () => {
    const status = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor({ outlivesRuns: true });
        supervisor.attachRun({ chargeSpend: noCharge });
        const hooks = yield* startChild(supervisor, "worker", yield* Deferred.make<string>());
        yield* hooks.cancel();
        return supervisor.list()[0];
      }),
    );
    expect(status).toMatchObject({ status: "cancelled", error: "Cancelled by the user." });
  });
});

describe("SubagentSupervisor attachments", () => {
  it("keeps charging an earlier run until it detaches, though a later run attached", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor({ outlivesRuns: true });
        const firstLive: number[] = [];
        const firstLate: number[] = [];
        const secondLive: number[] = [];
        const released: string[] = [];
        const first = supervisor.attachRun({
          chargeSpend: (spend) => firstLive.push(spend.costUSD ?? 0),
          chargeLateSpend: (spend) => Effect.sync(() => firstLate.push(spend.costUSD ?? 0)),
        });
        const child = supervisor.register({ name: "first's child" });
        const release = yield* Deferred.make<void>();
        yield* supervisor.start(
          child.id,
          Effect.gen(function* () {
            yield* Deferred.await(release);
            child.chargeSpend({ costUSD: 0.02, costIncomplete: false });
            return done("done");
          }),
        );
        supervisor.attachRun({ chargeSpend: (spend) => secondLive.push(spend.costUSD ?? 0) });
        child.chargeSpend({ costUSD: 0.01, costIncomplete: false });
        yield* first.releaseAfterChildren(Effect.sync(() => released.push("first")));
        first.detach();
        const releasedBeforeChildEnds = [...released];
        yield* Deferred.succeed(release, undefined);
        yield* supervisor.wait([], "all");
        yield* Effect.yieldNow;
        return { firstLive, firstLate, secondLive, releasedBeforeChildEnds, released };
      }),
    );
    expect(outcome.firstLive).toEqual([0.01]);
    expect(outcome.firstLate).toEqual([0.02]);
    expect(outcome.secondLive).toEqual([]);
    expect(outcome.releasedBeforeChildEnds).toEqual([]);
    expect(outcome.released).toEqual(["first"]);
  });
});

describe("SubagentSupervisor queue", () => {
  it("queues children past the running limit and starts them in order as others finish", async () => {
    const states = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const releases = [
          yield* Deferred.make<string>(),
          yield* Deferred.make<string>(),
          yield* Deferred.make<string>(),
        ];
        yield* queueChild(supervisor, "one", releases[0]!, 1);
        yield* queueChild(supervisor, "two", releases[1]!, 1);
        yield* queueChild(supervisor, "three", releases[2]!, 1);
        const queued = statusOf(supervisor);
        yield* Deferred.succeed(releases[0]!, "one done");
        yield* Effect.yieldNow;
        const afterFirst = statusOf(supervisor);
        yield* Deferred.succeed(releases[1]!, "two done");
        yield* Effect.yieldNow;
        const afterSecond = statusOf(supervisor);
        yield* Deferred.succeed(releases[2]!, "three done");
        const waited = yield* supervisor.wait([], "all");
        return {
          queued,
          afterFirst,
          afterSecond,
          results: waited.subagents.map((subagent) => subagent.result),
        };
      }),
    );
    expect(states.queued).toEqual([
      ["one", "running"],
      ["two", "queued"],
      ["three", "queued"],
    ]);
    expect(states.afterFirst).toEqual([
      ["one", "completed"],
      ["two", "running"],
      ["three", "queued"],
    ]);
    expect(states.afterSecond).toEqual([
      ["one", "completed"],
      ["two", "completed"],
      ["three", "running"],
    ]);
    expect(states.results).toEqual(["one done", "two done", "three done"]);
  });

  it("drops a cancelled child from the queue without starting it", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const first = yield* Deferred.make<string>();
        const second = yield* Deferred.make<string>();
        let secondStarted = false;
        yield* queueChild(supervisor, "one", first, 1);
        const hooks = supervisor.register({ name: "two" });
        yield* supervisor.startOrQueue(
          hooks.id,
          Effect.gen(function* () {
            secondStarted = true;
            return done(yield* Deferred.await(second));
          }),
          1,
        );
        const steered = yield* supervisor.steer(hooks.id, "cancel");
        yield* Deferred.succeed(first, "one done");
        yield* Effect.yieldNow;
        return { steered, secondStarted, statuses: statusOf(supervisor) };
      }),
    );
    expect(outcome.steered).toMatchObject({ ok: true, status: "cancelled" });
    expect(outcome.secondStarted).toBe(false);
    expect(outcome.statuses).toEqual([
      ["one", "completed"],
      ["two", "cancelled"],
    ]);
  });

  it("waits through the queue before the parent answers", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const first = yield* Deferred.make<string>();
        const second = yield* Deferred.make<string>();
        yield* queueChild(supervisor, "one", first, 1);
        yield* queueChild(supervisor, "two", second, 1);
        const settling = yield* Effect.forkChild(supervisor.settleBeforeAnswer());
        yield* Deferred.succeed(first, "one done");
        yield* Effect.yieldNow;
        yield* Deferred.succeed(second, "two done");
        const notice = yield* Fiber.join(settling);
        return { notice, statuses: statusOf(supervisor) };
      }),
    );
    expect(outcome.statuses).toEqual([
      ["one", "completed"],
      ["two", "completed"],
    ]);
    expect(outcome.notice).toContain("one (");
    expect(outcome.notice).toContain("two (");
  });

  it("never runs more children than the limit when several slots free at once", async () => {
    const peak = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const releases: Deferred.Deferred<string>[] = [];
        let active = 0;
        let highest = 0;
        for (let index = 0; index < 6; index++) {
          const release = yield* Deferred.make<string>();
          releases.push(release);
          const hooks = supervisor.register({ name: `child ${String(index)}` });
          yield* supervisor.startOrQueue(
            hooks.id,
            Effect.gen(function* () {
              active++;
              highest = Math.max(highest, active);
              const text = yield* Deferred.await(release);
              active--;
              return done(text);
            }),
            2,
          );
        }
        yield* Effect.yieldNow;
        for (let batch = 0; batch < releases.length; batch += 2) {
          yield* Deferred.succeed(releases[batch]!, "done");
          yield* Deferred.succeed(releases[batch + 1]!, "done");
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
        }
        yield* supervisor.wait([], "all");
        return highest;
      }),
    );
    expect(peak).toBe(2);
  });

  it("pauses a child paused while queued once it starts, and resumes it", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const first = yield* Deferred.make<string>();
        const second = yield* Deferred.make<string>();
        yield* queueChild(supervisor, "one", first, 1);
        const queued = yield* queueChild(supervisor, "two", second, 1);
        yield* supervisor.steer(queued.id, "pause");
        yield* Deferred.succeed(first, "one done");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const whilePaused = statusOf(supervisor);
        yield* supervisor.steer(queued.id, "resume");
        yield* Deferred.succeed(second, "two done");
        const waited = yield* supervisor.wait([queued.id], "all");
        return { whilePaused, finished: waited.subagents[0]?.status };
      }),
    );
    expect(outcome.whilePaused).toEqual([
      ["one", "completed"],
      ["two", "paused"],
    ]);
    expect(outcome.finished).toBe("completed");
  });

  it("charges a queued child's spend to its ended run, and releases the run after it", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor({ outlivesRuns: true });
        const late: number[] = [];
        const released: string[] = [];
        const attachment = supervisor.attachRun({
          chargeSpend: () => {},
          chargeLateSpend: (spend) => Effect.sync(() => late.push(spend.costUSD ?? 0)),
        });
        const first = yield* Deferred.make<string>();
        const second = yield* Deferred.make<string>();
        yield* queueChild(supervisor, "one", first, 1);
        const queuedHooks = supervisor.register({ name: "two" });
        yield* supervisor.startOrQueue(
          queuedHooks.id,
          Effect.gen(function* () {
            const text = yield* Deferred.await(second);
            queuedHooks.chargeSpend({ costUSD: 0.03, costIncomplete: false });
            return done(text);
          }),
          1,
        );
        yield* attachment.releaseAfterChildren(Effect.sync(() => released.push("run")));
        attachment.detach();
        yield* Deferred.succeed(first, "one done");
        yield* Effect.yieldNow;
        const afterFirst = [...released];
        yield* Deferred.succeed(second, "two done");
        yield* supervisor.wait([], "all");
        yield* Effect.yieldNow;
        return { afterFirst, released, late };
      }),
    );
    expect(outcome.afterFirst).toEqual([]);
    expect(outcome.released).toEqual(["run"]);
    expect(outcome.late).toEqual([0.03]);
  });

  it("stops queued children on close without starting them", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const first = yield* Deferred.make<string>();
        let queuedStarted = false;
        yield* queueChild(supervisor, "one", first, 1);
        const hooks = supervisor.register({ name: "two" });
        yield* supervisor.startOrQueue(
          hooks.id,
          Effect.sync(() => {
            queuedStarted = true;
            return done("two done");
          }),
          1,
        );
        yield* supervisor.close();
        return { queuedStarted, statuses: statusOf(supervisor) };
      }),
    );
    expect(outcome.queuedStarted).toBe(false);
    expect(outcome.statuses).toEqual([
      ["one", "cancelled"],
      ["two", "cancelled"],
    ]);
  });
  it("drains nested fan-out at the concurrency limit while each parent holds its slot", async () => {
    const CHILDREN = 3;
    const GRANDCHILDREN = 3;
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const top = yield* createSubagentSupervisor();
        const childWork = Effect.gen(function* () {
          const own = yield* createSubagentSupervisor();
          for (let index = 0; index < GRANDCHILDREN; index++) {
            const hooks = own.register({ name: `grandchild-${String(index)}` });
            yield* own.startOrQueue(
              hooks.id,
              Effect.sleep("5 millis").pipe(Effect.as(done("leaf"))),
              1,
            );
          }
          const waited = yield* own.wait([], "all");
          return done(waited.outcome);
        });
        for (let index = 0; index < CHILDREN; index++) {
          const hooks = top.register({ name: `child-${String(index)}` });
          yield* top.startOrQueue(hooks.id, childWork, 1);
        }
        const waited = yield* top.wait([], "all");
        return { outcome: waited.outcome, statuses: waited.subagents.map((child) => child.status) };
      }),
    );
    expect(outcome.outcome).toBe("settled");
    expect(outcome.statuses).toEqual(Array(CHILDREN).fill("completed"));
  });
});

describe("SubagentSupervisor.extendTime", () => {
  const MINUTE = 60_000;

  /** A running child bound to `limitMs`, and the supervisor that holds it. */
  function runningChild(limitMs: number | undefined) {
    return Effect.gen(function* () {
      const supervisor = yield* createSubagentSupervisor();
      const release = yield* Deferred.make<string>();
      const hooks = yield* startChild(supervisor, "worker", release);
      hooks.bindTimeLimit(limitMs);
      return { supervisor, hooks, release };
    });
  }

  it("grants the time and tells the child its new limit", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const { supervisor, hooks } = yield* runningChild(10 * MINUTE);
        const extended = yield* supervisor.extendTime(hooks.id, 15 * MINUTE, undefined);
        return {
          extended,
          granted: hooks.durationExtension.extraMs(),
          told: hooks.takeParentMessage(),
        };
      }),
    );
    expect(outcome.extended).toMatchObject({ ok: true });
    expect(outcome.granted).toBe(15 * MINUTE);
    expect(outcome.told).toContain("extended by 15 minutes");
    expect(outcome.told).toMatch(/you now have (24|25) minutes left/);
  });

  it("stacks successive extensions", async () => {
    const granted = await Effect.runPromise(
      Effect.gen(function* () {
        const { supervisor, hooks } = yield* runningChild(10 * MINUTE);
        yield* supervisor.extendTime(hooks.id, 15 * MINUTE, undefined);
        yield* supervisor.extendTime(hooks.id, 30 * MINUTE, undefined);
        return hooks.durationExtension.extraMs();
      }),
    );
    expect(granted).toBe(45 * MINUTE);
  });

  it("refuses a grant that outlasts the parent's own time, naming what fits", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const { supervisor, hooks } = yield* runningChild(10 * MINUTE);
        const extended = yield* supervisor.extendTime(hooks.id, 15 * MINUTE, 20 * MINUTE);
        return {
          extended,
          granted: hooks.durationExtension.extraMs(),
          told: hooks.takeParentMessage(),
        };
      }),
    );
    expect(outcome.extended.ok).toBe(false);
    expect(outcome.extended.ok ? "" : outcome.extended.error).toContain("at most 10 minutes more");
    expect(outcome.granted).toBe(0);
    expect(outcome.told).toBeUndefined();
  });

  it("says there is no time to add when the child already has all the parent has left", async () => {
    const extended = await Effect.runPromise(
      Effect.gen(function* () {
        const { supervisor, hooks } = yield* runningChild(10 * MINUTE);
        return yield* supervisor.extendTime(hooks.id, MINUTE, 5 * MINUTE);
      }),
    );
    expect(extended.ok ? "" : extended.error).toContain("no time to add");
  });

  it("refuses a child that has no time limit", async () => {
    const extended = await Effect.runPromise(
      Effect.gen(function* () {
        const { supervisor, hooks } = yield* runningChild(undefined);
        return yield* supervisor.extendTime(hooks.id, MINUTE, undefined);
      }),
    );
    expect(extended.ok ? "" : extended.error).toContain("no time limit");
  });

  it("refuses a child whose time has already run out", async () => {
    const extended = await Effect.runPromise(
      Effect.gen(function* () {
        const { supervisor, hooks } = yield* runningChild(1);
        yield* Effect.sleep(Duration.millis(10));
        return yield* supervisor.extendTime(hooks.id, MINUTE, undefined);
      }),
    );
    expect(extended.ok ? "" : extended.error).toContain("reached its time limit");
  });

  it("refuses a child that has stopped working for time, even with time left on the clock", async () => {
    const extended = await Effect.runPromise(
      Effect.gen(function* () {
        const { supervisor, hooks } = yield* runningChild(10 * MINUTE);
        hooks.durationExtension.close();
        return yield* supervisor.extendTime(hooks.id, MINUTE, undefined);
      }),
    );
    expect(extended.ok ? "" : extended.error).toContain("writing its answer");
  });

  it("logs every refusal with its reason", async () => {
    const logged: string[] = [];
    const recordingLogger: LoggerService = {
      ...silentLogger,
      info: (message, metadata) =>
        Effect.sync(() => void logged.push(`${message}:${String(metadata?.["reason"])}`)),
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const { supervisor, hooks } = yield* runningChild(10 * MINUTE);
        const noLimit = yield* runningChild(undefined);
        const expired = yield* runningChild(10 * MINUTE);
        expired.hooks.durationExtension.close();
        yield* supervisor.extendTime(hooks.id, 15 * MINUTE, 11 * MINUTE);
        yield* supervisor.extendTime("sa-missing", MINUTE, undefined);
        yield* noLimit.supervisor.extendTime(noLimit.hooks.id, MINUTE, undefined);
        yield* expired.supervisor.extendTime(expired.hooks.id, MINUTE, undefined);
      }).pipe(Effect.provideService(LoggerServiceTag, recordingLogger)),
    );
    expect(logged).toEqual([
      "Sub-agent time extension refused:parent time",
      "Sub-agent time extension refused:not steerable",
      "Sub-agent time extension refused:no time limit",
      "Sub-agent time extension refused:out of time",
    ]);
  });

  it("refuses a child that has finished and an id it does not know", async () => {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const supervisor = yield* createSubagentSupervisor();
        const hooks = yield* finishedChild(supervisor, "worker", done("ok"));
        return {
          finished: yield* supervisor.extendTime(hooks.id, MINUTE, undefined),
          unknown: yield* supervisor.extendTime("sa-missing", MINUTE, undefined),
        };
      }),
    );
    expect(outcome.finished.ok ? "" : outcome.finished.error).toContain("already completed");
    expect(outcome.unknown.ok).toBe(false);
  });
});
