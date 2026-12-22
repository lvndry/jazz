import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystem } from "@effect/platform-node";
import { AgentRunner } from "@jazz/core/agent/agent-runner";
import { decidePause } from "@jazz/core/agent/goal/goal-controls";
import type { GoalRecord } from "@jazz/core/agent/goal/goal-record";
import { testGoal } from "@jazz/core/agent/goal/test-fixtures";
import { RunParkRequested } from "@jazz/core/agent/run/park-signal";
import { createRunRecord, type RunRecord } from "@jazz/core/agent/run/run-record";
import type { RunState } from "@jazz/core/agent/run/run-state";
import { silentLogger } from "@jazz/core/agent/test-logger";
import type { AgentResponse, AgentRunnerOptions } from "@jazz/core/agent/types";
import { AgentConfigServiceTag, type AgentConfigService } from "@jazz/core/interfaces/agent-config";
import { AgentServiceTag, type AgentService } from "@jazz/core/interfaces/agent-service";
import {
  FileSystemContextServiceTag,
  type FileSystemContextService,
} from "@jazz/core/interfaces/fs";
import { GoalStoreTag } from "@jazz/core/interfaces/goal-store";
import { LLMServiceTag, type LLMService } from "@jazz/core/interfaces/llm";
import { LoggerServiceTag, type LoggerService } from "@jazz/core/interfaces/logger";
import { RunStoreTag } from "@jazz/core/interfaces/run-store";
import { recordSpend } from "@jazz/core/spend/ledger";
import type { DaemonConfig } from "@jazz/core/types/config";
import type { ChatMessage } from "@jazz/core/types/message";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Effect, Fiber, Layer } from "effect";
import {
  chargeHeldGoalSpend,
  chargeLateGoalSpend,
  claimChatGoalTurn,
  resumeGoalRun,
  runDueGoals,
  settleChatGoalTurn,
} from "@/adapters/goals/goal-worker";
import {
  loadConversation,
  loadConversationOrNull,
} from "@jazz/adapters/history/conversation-history-service";
import { InMemoryGoalStore } from "@jazz/adapters/storage/goal-store";
import { InMemoryRunStore } from "@jazz/adapters/storage/run-store";
import { partialFake } from "../test-support/fakes";

const GOAL_ID = "goal-1";
const AGENT_ID = "agent-1";

interface Harness {
  goals: InMemoryGoalStore;
  runs: InMemoryRunStore;
  layer: Layer.Layer<never>;
  prompts: AgentRunnerOptions[];
}

/** A config service whose app config carries the given daemon spend caps and nothing else. */
function configWithCaps(daemon?: DaemonConfig): AgentConfigService {
  return partialFake<AgentConfigService>({
    appConfig: Effect.succeed({ ...(daemon !== undefined ? { daemon } : {}) }),
  });
}

interface LogEntry {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
  readonly meta: Record<string, unknown>;
}

/** A logger that keeps every entry, for asserting what a decision logged. */
function recordingLogger(entries: LogEntry[]): LoggerService {
  const keep = (level: LogEntry["level"]) => (message: string, meta?: Record<string, unknown>) =>
    Effect.sync(() => {
      entries.push({ level, message, meta: meta ?? {} });
    });
  return {
    ...silentLogger,
    debug: keep("debug"),
    info: keep("info"),
    warn: keep("warn"),
    error: keep("error"),
  };
}

function harness(
  repair?: string,
  caps?: DaemonConfig,
  logger: LoggerService = silentLogger,
): Harness {
  const goals = new InMemoryGoalStore();
  const runs = new InMemoryRunStore();
  const agents = partialFake<AgentService>({
    getAgent: () =>
      Effect.succeed({
        id: AGENT_ID,
        name: "agent",
        config: { llm: { provider: "ollama", model: "model" } },
      }),
  });
  const llm = partialFake<LLMService>({
    createChatCompletion: () =>
      repair === undefined
        ? Effect.fail(new Error("no repair in this test"))
        : Effect.succeed({ id: "r", model: "model", content: repair, usage: { totalTokens: 7 } }),
  });
  const layer = Layer.mergeAll(
    Layer.succeed(GoalStoreTag, goals),
    Layer.succeed(RunStoreTag, runs),
    Layer.succeed(AgentServiceTag, agents),
    Layer.succeed(LLMServiceTag, llm),
    Layer.succeed(LoggerServiceTag, logger),
    Layer.succeed(AgentConfigServiceTag, configWithCaps(caps)),
    Layer.succeed(
      FileSystemContextServiceTag,
      partialFake<FileSystemContextService>({
        setCwd: (key: { conversationId?: string }, directory: string) =>
          Effect.sync(() => {
            placedIn.push({ conversationId: key.conversationId ?? "", directory });
          }),
        getCwd: () => Effect.succeed("/work/importer"),
      }),
    ),
    NodeFileSystem.layer,
  ) as Layer.Layer<never>;
  return { goals, runs, layer, prompts: [] };
}

function run<A>(test: Harness, effect: Effect.Effect<A, unknown, unknown>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(test.layer)) as Effect.Effect<A, unknown>);
}

/** One daemon tick, waiting for any cycle it started to settle. */
async function tick(test: Harness): Promise<void> {
  const started = await run(test, runDueGoals());
  await Effect.runPromise(Fiber.joinAll(started));
}

function record(
  runId: string,
  state: RunState,
  spend = { totalTokens: 1_200, activeDurationMs: 3_000 },
): RunRecord {
  return {
    ...createRunRecord({
      runId,
      agentId: AGENT_ID,
      conversationId: "goal-chat",
      input: "cycle",
      now: new Date(),
    }),
    state,
    ...spend,
  };
}

const TOOL_OUTPUT = "tests/header.test.ts:\n 1 pass\n 0 fail";

function cycleTranscript(options: AgentRunnerOptions, finalAnswer: string): ChatMessage[] {
  return [
    ...(options.conversationHistory ?? []),
    { role: "user", content: options.userInput },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "call-1", type: "function", function: { name: "execute_command", arguments: "{}" } },
      ],
    },
    { role: "tool", name: "execute_command", content: TOOL_OUTPUT, tool_call_id: "call-1" },
    { role: "assistant", content: finalAnswer },
  ];
}

/** Stand in for AgentRunner.run: record the run the way the real recorder does, then answer. */
function scriptRunner(test: Harness, finalAnswer: string) {
  return spyOn(AgentRunner, "run").mockImplementation(
    partialFake<typeof AgentRunner.run>((options: AgentRunnerOptions) =>
      Effect.gen(function* () {
        test.prompts.push(options);
        const runId = options.runId ?? "unknown";
        yield* test.runs.save(record(runId, { kind: "completed", content: finalAnswer }));
        return partialFake<AgentResponse>({
          content: finalAnswer,
          conversationId: options.conversationId ?? "goal-chat",
          messages: cycleTranscript(options, finalAnswer),
        });
      }),
    ),
  );
}

const COMPLETE = JSON.stringify({
  status: "complete",
  summary: "Header test passes.",
  evidence: [{ criterion: 1, quote: "1 pass 0 fail" }],
});
const CONTINUE = JSON.stringify({
  status: "continue",
  summary: "Fixed the parser.",
  nextAction: "Run the full suite.",
  completedStepIds: ["fix"],
});

let jazzHome: string;
const previousHome = process.env["JAZZ_HOME"];

beforeEach(() => {
  jazzHome = mkdtempSync(join(tmpdir(), "goal-worker-home-"));
  process.env["JAZZ_HOME"] = jazzHome;
});

afterEach(() => {
  if (previousHome === undefined) {
    delete process.env["JAZZ_HOME"];
  } else {
    process.env["JAZZ_HOME"] = previousHome;
  }
  rmSync(jazzHome, { recursive: true, force: true });
});

async function current(test: Harness): Promise<GoalRecord> {
  const goal = await run(
    test,
    Effect.flatMap(GoalStoreTag, (store) => store.get(GOAL_ID)),
  );
  if (goal === undefined) {
    throw new Error("goal vanished");
  }
  return goal;
}

/** Where the worker put each conversation before running it. */
const placedIn: { conversationId: string; directory: string }[] = [];

describe("runDueGoals", () => {
  it("holds the next cycle back while a spend cap covering the goal is reached", async () => {
    const cappedAgent = "spend-capped-goal-agent";
    const test = harness(undefined, { agents: { [cappedAgent]: { dailyCostUSD: 0.5 } } });
    await Effect.runPromise(
      recordSpend({
        agentId: cappedAgent,
        source: "goal",
        costUSD: 0.5,
        costKnown: true,
        tokens: 1,
        unattended: true,
      }),
    );
    await run(test, test.goals.create(testGoal({ agentId: cappedAgent })));
    const runner = scriptRunner(test, COMPLETE);
    try {
      await tick(test);
    } finally {
      runner.mockRestore();
    }
    const goal = await run(test, test.goals.get(GOAL_ID));
    expect(test.prompts).toHaveLength(0);
    expect(goal?.state.kind).toBe("active");
    expect(goal?.usage.cycles).toBe(0);
  });

  /**
   * The regression: a cycle ran in whatever directory the daemon started from, so a goal
   * accepted in one project read and changed another.
   */
  it("starts no cycle while the daemon is paused, and claims none", async () => {
    const test = harness();
    await run(test, test.goals.create(testGoal()));
    const runner = scriptRunner(test, COMPLETE);
    try {
      const started = await run(test, runDueGoals({ startNew: false }));
      await Effect.runPromise(Fiber.joinAll(started));
    } finally {
      runner.mockRestore();
    }
    expect(test.prompts).toHaveLength(0);
    const goal = await current(test);
    expect(goal.cycle).toBeUndefined();
    expect(goal.usage.cycles).toBe(0);
  });

  it("runs every cycle in the directory the goal works in", async () => {
    placedIn.length = 0;
    const test = harness();
    await run(test, test.goals.create(testGoal({ workingDirectory: "/work/other-project" })));
    const runner = scriptRunner(test, COMPLETE);
    try {
      await tick(test);
    } finally {
      runner.mockRestore();
    }
    expect(placedIn).toContainEqual({
      conversationId: "goal-chat",
      directory: "/work/other-project",
    });
  });

  it("completes the goal from a report_goal_cycle call, leaving the answer as plain prose", async () => {
    const test = harness();
    await run(test, test.goals.create(testGoal()));
    const report = {
      status: "complete",
      summary: "Header test passes.",
      evidence: [{ criterion: 1, quote: "1 pass 0 fail" }],
    };
    const runner = spyOn(AgentRunner, "run").mockImplementation(
      partialFake<typeof AgentRunner.run>((options: AgentRunnerOptions) =>
        Effect.gen(function* () {
          test.prompts.push(options);
          const runId = options.runId ?? "unknown";
          yield* test.runs.save(record(runId, { kind: "completed", content: "All done." }));
          const transcript = cycleTranscript(options, "All done.");
          return partialFake<AgentResponse>({
            content: "All done.",
            conversationId: "goal-chat",
            messages: [
              ...transcript.slice(0, -1),
              {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "call-report",
                    type: "function",
                    function: { name: "report_goal_cycle", arguments: JSON.stringify(report) },
                  },
                ],
              },
              {
                role: "tool",
                name: "report_goal_cycle",
                content: JSON.stringify({ success: true, result: { recorded: true } }),
                tool_call_id: "call-report",
              },
              { role: "assistant", content: "All done." },
            ],
          });
        }),
      ),
    );
    try {
      await tick(test);
    } finally {
      runner.mockRestore();
    }
    expect(test.prompts[0]?.startedBy).toBe("goal");
    expect((await current(test)).state.kind).toBe("completed");
  });

  it("runs a due cycle, checks its evidence, and completes the goal with the run's spend", async () => {
    const test = harness();
    await run(test, test.goals.create(testGoal()));
    const runner = scriptRunner(test, COMPLETE);
    try {
      await tick(test);
    } finally {
      runner.mockRestore();
    }

    const goal = await current(test);
    expect(goal.state).toEqual({ kind: "completed", summary: "Header test passes." });
    expect(goal.cycle).toBeUndefined();
    expect(goal.usage).toMatchObject({ cycles: 1, totalTokens: 1_200, activeDurationMs: 3_000 });
    expect(goal.evidence?.items).toEqual([
      { criterion: "The header test passes", quote: "1 pass 0 fail" },
    ]);
    expect(test.prompts[0]?.userInput).toContain("1. The header test passes");
  });

  it("runs each cycle under the approval policy granted when the goal was accepted", async () => {
    const test = harness();
    await run(test, test.goals.create(testGoal({ approvalPolicy: "high-risk" })));
    const runner = scriptRunner(test, COMPLETE);
    try {
      await tick(test);
    } finally {
      runner.mockRestore();
    }
    expect(test.prompts[0]?.autoApprovePolicy).toBe("high-risk");
  });

  it("grants no extra authority when the goal was accepted without a policy", async () => {
    const test = harness();
    await run(test, test.goals.create(testGoal()));
    const runner = scriptRunner(test, COMPLETE);
    try {
      await tick(test);
    } finally {
      runner.mockRestore();
    }
    expect(test.prompts[0]?.autoApprovePolicy).toBeUndefined();
  });

  it("records step progress on continue and feeds it to the next cycle", async () => {
    const test = harness();
    await run(test, test.goals.create(testGoal()));
    const runner = scriptRunner(test, CONTINUE);
    try {
      await tick(test);
      expect((await current(test)).state).toEqual({ kind: "active" });
      await tick(test);
    } finally {
      runner.mockRestore();
    }

    const goal = await current(test);
    expect(goal.usage.cycles).toBe(2);
    expect(goal.plan.steps[0]?.state).toBe("completed");
    expect(test.prompts[1]?.userInput).toContain("Fixed the parser.");
    const transcript = await run(test, loadConversation(AGENT_ID, "goal-chat"));
    expect(transcript?.messages.length).toBeGreaterThan(4);
  });

  it("repairs an unstructured answer once, and never accepts evidence the tools did not show", async () => {
    const fabricated = JSON.stringify({
      status: "complete",
      summary: "Done.",
      evidence: [{ criterion: 1, quote: "all 12 tests passed" }],
    });
    const test = harness(fabricated);
    await run(test, test.goals.create(testGoal()));
    const runner = scriptRunner(test, "I fixed it and everything works now!");
    try {
      await tick(test);
    } finally {
      runner.mockRestore();
    }

    const goal = await current(test);
    expect(goal.state).toEqual({ kind: "active" });
    expect(goal.unverifiedClaims).toBe(1);
    expect(goal.lastProgress).toContain("not accepted");
    expect(goal.usage.totalTokens).toBe(1_207);
  });

  it("parks on an approval, then a failed resume settles the cycle with its spend", async () => {
    const test = harness();
    await run(test, test.goals.create(testGoal()));
    const pending = {
      kind: "tool-approval" as const,
      request: {
        toolCallId: "call-1",
        toolName: "execute_command",
        message: "rm -rf build",
        executeToolName: "execute_execute_command",
        executeArgs: {},
      },
    };
    const parkRunner = spyOn(AgentRunner, "run").mockImplementation(
      partialFake<typeof AgentRunner.run>((options: AgentRunnerOptions) =>
        Effect.gen(function* () {
          const runId = options.runId ?? "unknown";
          yield* test.runs.save(
            record(runId, {
              kind: "input-required",
              pending,
              snapshot: { messages: [], iteration: 1 } as never,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
          );
          return yield* Effect.fail(
            new RunParkRequested({ pending, runId, messages: [] } as never),
          );
        }),
      ),
    );
    try {
      await tick(test);
    } finally {
      parkRunner.mockRestore();
    }
    const parked = await current(test);
    expect(parked.state).toEqual({ kind: "awaiting-input", reason: "approval" });
    const runId = parked.cycle?.runId ?? "";

    await run(
      test,
      test.runs.save(
        record(runId, { kind: "failed", cause: "error", error: "Operation timed out" }),
      ),
    );
    await tick(test);

    const settled = await current(test);
    expect(settled.state.kind).toBe("review-required");
    expect(settled.cycle).toBeUndefined();
    expect(settled.usage.totalTokens).toBe(1_200);
  });

  it("pauses a cycle whose worker died mid-run until a person resumes the goal", async () => {
    const test = harness();
    await run(
      test,
      test.goals.create(
        testGoal({
          cycle: {
            runId: "run-dead",
            owner: { pid: 999_999_999, host: hostname() },
          },
          latestRunId: "run-dead",
          usage: { cycles: 1, totalTokens: 0, activeDurationMs: 0, costKnown: false },
        }),
      ),
    );
    await run(
      test,
      test.runs.save(
        record("run-dead", {
          kind: "working",
          iteration: 2,
          owner: { pid: 999_999_999, host: hostname() },
        }),
      ),
    );
    const runner = scriptRunner(test, COMPLETE);
    try {
      await tick(test);
      const settled = await current(test);
      expect(settled.state.kind).toBe("paused");
      expect(settled.cycle).toBeUndefined();
      expect(settled.lastProgress).toContain("jazz goal resume");
      expect(test.prompts).toHaveLength(0);
      expect((await run(test, test.runs.get("run-dead")))?.state).toMatchObject({
        kind: "failed",
        cause: "interrupted",
      });

      await tick(test);
    } finally {
      runner.mockRestore();
    }

    expect(test.prompts).toHaveLength(0);
    expect((await current(test)).state.kind).toBe("paused");
  });

  async function workingCycle(
    test: Harness,
    owner: { pid: number; host: string; startedAt?: number },
  ) {
    await run(
      test,
      test.goals.create(
        testGoal({
          cycle: { runId: "run-elsewhere", owner },
          latestRunId: "run-elsewhere",
          usage: { cycles: 1, totalTokens: 0, activeDurationMs: 0, costKnown: false },
        }),
      ),
    );
    await run(
      test,
      test.runs.save(record("run-elsewhere", { kind: "working", iteration: 2, owner })),
    );
  }

  /**
   * The regression: an owner whose host did not match was declared dead, so a hostname change
   * mid-cycle started a second cycle beside the one still running.
   */
  it("stops for review, never replays, when the cycle's process cannot be checked from here", async () => {
    const test = harness();
    await workingCycle(test, { pid: process.pid, host: `${hostname()}-renamed` });
    const runner = scriptRunner(test, COMPLETE);
    try {
      await tick(test);
      await tick(test);
    } finally {
      runner.mockRestore();
    }
    const goal = await current(test);
    expect(goal.state.kind).toBe("review-required");
    expect(goal.cycle).toBeUndefined();
    expect(test.prompts).toHaveLength(0);
  });

  /** The regression: a reused pid kept a crashed cycle looking alive, and cancel could not end it. */
  it("treats a live pid with another start time as a crashed cycle", async () => {
    const test = harness();
    await workingCycle(test, { pid: process.ppid, host: hostname(), startedAt: 1 });
    const runner = scriptRunner(test, COMPLETE);
    try {
      await tick(test);
    } finally {
      runner.mockRestore();
    }
    const goal = await current(test);
    expect(goal.state.kind).toBe("paused");
    expect((await run(test, test.runs.get("run-elsewhere")))?.state).toMatchObject({
      kind: "failed",
      cause: "interrupted",
    });
  });

  /** The regression: a run left `submitted` by a dead process kept its goal active forever. */
  it("settles a cycle whose run was submitted by a process that then died", async () => {
    const test = harness();
    const owner = { pid: 999_999_999, host: hostname() };
    await run(
      test,
      test.goals.create(
        testGoal({
          cycle: { runId: "run-submitted", owner },
          latestRunId: "run-submitted",
          usage: { cycles: 1, totalTokens: 0, activeDurationMs: 0, costKnown: false },
        }),
      ),
    );
    await run(test, test.runs.save(record("run-submitted", { kind: "submitted" })));

    await tick(test);

    expect((await current(test)).state.kind).toBe("review-required");
    expect((await run(test, test.runs.get("run-submitted")))?.state.kind).toBe("failed");
  });

  it("stops at the cycle cap without starting another run", async () => {
    const test = harness();
    await run(
      test,
      test.goals.create(
        testGoal({
          usage: { cycles: 5, totalTokens: 0, activeDurationMs: 0, costKnown: false },
        }),
      ),
    );
    const runner = scriptRunner(test, COMPLETE);
    try {
      await tick(test);
    } finally {
      runner.mockRestore();
    }

    expect((await current(test)).state).toEqual({ kind: "budget-limited", limit: "cycles" });
    expect(test.prompts).toHaveLength(0);
  });

  it("logs a refused claim by reason and error tag, never the store's message", async () => {
    const entries: LogEntry[] = [];
    const test = harness(undefined, undefined, recordingLogger(entries));
    const goal = testGoal();
    await run(test, test.goals.create(goal));
    const refuse = spyOn(test.goals, "compareAndSet").mockImplementation(() =>
      Effect.fail(new Error(`Goal "${goal.plan.objective}" cannot change.`)),
    );
    try {
      await tick(test);
    } finally {
      refuse.mockRestore();
    }

    expect(entries).toContainEqual({
      level: "warn",
      message: "Goal cycle claim refused",
      meta: { goalId: GOAL_ID, reason: "rejected", errorTag: "Error" },
    });
    expect(JSON.stringify(entries)).not.toContain(goal.plan.objective);
  });
});

const APPROVAL = {
  kind: "tool-approval" as const,
  request: {
    toolCallId: "call-edit",
    toolName: "edit_file",
    message: "edit src/slug.js",
    executeToolName: "execute_edit_file",
    executeArgs: {},
  },
};

/** A goal awaiting approval on a parked cycle run, the state a user answers from. */
async function parkedGoal(test: Harness): Promise<string> {
  const runId = "run-parked";
  const prompt = `[goal cycle ${runId}]\nContinue the goal.`;
  await run(
    test,
    test.goals.create(
      testGoal({
        state: { kind: "awaiting-input", reason: "approval" },
        cycle: { runId, owner: { pid: process.pid, host: hostname() } },
        latestRunId: runId,
        usage: { cycles: 1, totalTokens: 0, activeDurationMs: 0, costKnown: false },
      }),
    ),
  );
  await run(
    test,
    test.runs.save(
      record(runId, {
        kind: "input-required",
        pending: APPROVAL,
        snapshot: {
          iteration: 1,
          messages: [
            { role: "user", content: prompt },
            {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "call-edit",
                  type: "function",
                  function: { name: "edit_file", arguments: "{}" },
                },
              ],
            },
          ],
        },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ),
  );
  return runId;
}

/** Stand in for the resumed AgentRunner.run: optionally act mid-run, record completion, answer. */
function resumedRunner(test: Harness, finalAnswer: string, midRun?: () => Promise<void>) {
  return spyOn(AgentRunner, "run").mockImplementation(
    partialFake<typeof AgentRunner.run>((options: AgentRunnerOptions) =>
      Effect.gen(function* () {
        if (midRun !== undefined) {
          yield* Effect.promise(midRun);
        }
        const runId = options.runId ?? "unknown";
        yield* test.runs.save(record(runId, { kind: "completed", content: finalAnswer }));
        return partialFake<AgentResponse>({
          content: finalAnswer,
          conversationId: "goal-chat",
          messages: [
            ...(options.conversationHistory ?? []),
            {
              role: "tool",
              name: "execute_command",
              content: TOOL_OUTPUT,
              tool_call_id: "call-edit",
            },
            { role: "assistant", content: finalAnswer },
          ],
        });
      }),
    ),
  );
}

describe("a goal waiting on a parked run", () => {
  it("is left as it is by every later daemon tick", async () => {
    const test = harness();
    await parkedGoal(test);
    const before = await current(test);
    await tick(test);
    await tick(test);
    const after = await current(test);
    expect(after.version).toBe(before.version);
    expect(after.state).toEqual({ kind: "awaiting-input", reason: "approval" });
  });
});

describe("answering a goal's parked run", () => {
  /**
   * The regression: a resumed run finished with verified evidence while the goal was still
   * awaiting input, and the goal stayed stuck there because the transition was refused.
   */
  it("completes the goal when the answered run finishes with verified evidence", async () => {
    const test = harness();
    const runId = await parkedGoal(test);
    const runner = resumedRunner(test, COMPLETE);
    try {
      const result = await run(
        test,
        resumeGoalRun({ runId, outcome: { kind: "approval", value: { approved: true } } }),
      );
      expect(result?.kind).toBe("resumed");
    } finally {
      runner.mockRestore();
    }

    const goal = await current(test);
    expect(goal.state.kind).toBe("completed");
    expect(goal.usage.totalTokens).toBe(1_200);
  });

  /**
   * The regression: the resumed segment loaded the raw agent and no iteration cap, so it
   * could propose a new goal from inside a cycle and ran up to the global default.
   */
  it("keeps the cycle's restrictions for the rest of an answered run", async () => {
    const test = harness();
    const runId = await parkedGoal(test);
    const parked = await run(test, test.runs.get(runId));
    await run(test, test.runs.save({ ...parked!, maxIterations: 24 }));
    const seen: AgentRunnerOptions[] = [];
    const runner = resumedRunner(test, COMPLETE);
    const capture = runner.getMockImplementation()!;
    runner.mockImplementation(
      partialFake<typeof AgentRunner.run>((options: AgentRunnerOptions) => {
        seen.push(options);
        return capture(options);
      }),
    );
    try {
      await run(
        test,
        resumeGoalRun({ runId, outcome: { kind: "approval", value: { approved: true } } }),
      );
    } finally {
      runner.mockRestore();
    }

    expect(seen[0]?.offersGoalProposals).toBeUndefined();
    expect(seen[0]?.maxIterations).toBe(24);
  });

  /**
   * The regression: a daemon tick during a resume in another process saw the cycle still
   * owned by the daemon, found it not in flight there, and settled it before the resumed run's
   * spend was saved, recording zero tokens. The resuming process now owns the cycle while it
   * works, so a daemon checks that process instead. (Both sides share one process in a test,
   * so the handover itself is what is checked.)
   */
  it("hands the cycle to the process resuming it", async () => {
    const test = harness();
    const runId = await parkedGoal(test);
    let ownerWhileResuming: { pid: number; startedAt?: number } | undefined;
    const runner = resumedRunner(test, COMPLETE, async () => {
      ownerWhileResuming = (await current(test)).cycle?.owner;
    });
    try {
      await run(
        test,
        resumeGoalRun({ runId, outcome: { kind: "approval", value: { approved: true } } }),
      );
    } finally {
      runner.mockRestore();
    }

    expect(ownerWhileResuming).toMatchObject({ pid: process.pid });
    expect(ownerWhileResuming?.startedAt).toBeDefined();
    const goal = await current(test);
    expect(goal.state.kind).toBe("completed");
    expect(goal.usage.totalTokens).toBe(1_200);
  });

  /** The regression: a pause while the answered run worked was dropped and cycles went on. */
  it("keeps a pause requested while the answered run is working", async () => {
    const test = harness();
    const runId = await parkedGoal(test);
    const runner = resumedRunner(test, CONTINUE, async () => {
      const goal = await current(test);
      const decision = decidePause(goal);
      if (decision.kind !== "write") {
        throw new Error(decision.reason);
      }
      await run(test, test.goals.compareAndSet(goal.goalId, goal.version, decision.next));
    });
    try {
      await run(
        test,
        resumeGoalRun({ runId, outcome: { kind: "approval", value: { approved: true } } }),
      );
    } finally {
      runner.mockRestore();
    }

    const goal = await current(test);
    expect(goal.state).toEqual({ kind: "paused" });
    expect(goal.plan.steps[0]?.state).toBe("completed");
  });
});

describe("resumeGoalRun", () => {
  it("refuses to answer the run of a paused goal", async () => {
    const test = harness();
    await run(
      test,
      test.goals.create(
        testGoal({
          state: { kind: "paused" },
          cycle: {
            runId: "run-parked",
            owner: { pid: process.pid, host: hostname() },
          },
          latestRunId: "run-parked",
          usage: { cycles: 1, totalTokens: 0, activeDurationMs: 0, costKnown: false },
        }),
      ),
    );

    const result = await run(
      test,
      resumeGoalRun({
        runId: "run-parked",
        outcome: { kind: "approval", value: { approved: true } },
      }),
    );

    expect(result?.kind).toBe("blocked");
  });
});

const DEAD_CHAT = { pid: 999_999_999, host: hostname() };

describe("a goal worked on in chat", () => {
  it("claims a turn for the chat to run: counted, recorded as a goal run, told to ask inline", async () => {
    const test = harness();
    await run(test, test.goals.create(testGoal()));
    const turn = await run(test, claimChatGoalTurn(GOAL_ID));
    // No limits of its own: the turn is held to the agent loop's, like any chat turn.
    expect(Object.keys(turn?.runOptions ?? {}).sort()).toEqual(["runId", "startedBy"]);
    expect(turn?.runOptions.startedBy).toBe("goal");
    expect(turn?.prompt).toContain(`[goal cycle ${turn?.runId ?? ""}]`);
    expect(turn?.prompt).toContain("ask_user_question");
    const goal = await current(test);
    expect(goal.usage.cycles).toBe(1);
    expect(goal.cycle?.runId).toBe(turn?.runId);
  });

  it("adds what sub-agents spent after their turn, and stops reporting a cost once one is unpriced", async () => {
    const test = harness();
    const fresh = testGoal();
    await run(
      test,
      test.goals.create({ ...fresh, usage: { ...fresh.usage, costKnown: true, costUSD: 0.05 } }),
    );
    const before = await current(test);
    await run(test, chargeLateGoalSpend(GOAL_ID, { costUSD: 0.25, costIncomplete: false }));
    const priced = await current(test);
    expect(priced.usage).toEqual({
      ...before.usage,
      costUSD: (before.usage.costUSD ?? 0) + 0.25,
    });
    await run(test, chargeLateGoalSpend(GOAL_ID, { costUSD: 0.1, costIncomplete: true }));
    const unpriced = await current(test);
    expect(unpriced.usage.costKnown).toBe(false);
    expect(unpriced.usage.costUSD).toBeUndefined();
  });

  it("adds late spend on top of a change another writer made meanwhile", async () => {
    const test = harness();
    const fresh = testGoal();
    await run(
      test,
      test.goals.create({ ...fresh, usage: { ...fresh.usage, costKnown: true, costUSD: 0 } }),
    );
    const compareAndSet = test.goals.compareAndSet.bind(test.goals);
    let raced = false;
    test.goals.compareAndSet = (goalId, expectedVersion, next) => {
      if (raced) {
        return compareAndSet(goalId, expectedVersion, next);
      }
      raced = true;
      return Effect.flatMap(
        compareAndSet(goalId, expectedVersion, {
          ...next,
          usage: { ...fresh.usage, costKnown: true, costUSD: 0 },
          name: "renamed",
        }),
        () => compareAndSet(goalId, expectedVersion, next),
      );
    };
    await run(test, chargeLateGoalSpend(GOAL_ID, { costUSD: 0.25, costIncomplete: false }));
    const goal = await current(test);
    expect(goal.name).toBe("renamed");
    expect(goal.usage.costUSD).toBe(0.25);
  });

  it("keeps held spend while the store fails, and charges each entry once", async () => {
    const test = harness();
    const fresh = testGoal();
    await run(
      test,
      test.goals.create({ ...fresh, usage: { ...fresh.usage, costKnown: true, costUSD: 0 } }),
    );
    const held = [
      { goalId: GOAL_ID, spend: { costUSD: 0.25, costIncomplete: false } },
      { goalId: "goal-gone", spend: { costUSD: 9, costIncomplete: false } },
      { goalId: GOAL_ID, spend: { costUSD: 0.5, costIncomplete: false } },
    ];
    const kept = [held[0], held[2]];

    const get = test.goals.get.bind(test.goals);
    test.goals.get = (goalId) =>
      goalId === GOAL_ID ? Effect.die(new Error("goal file unreadable")) : get(goalId);
    await run(test, chargeHeldGoalSpend(held));
    expect(held).toEqual(kept as typeof held);
    test.goals.get = get;

    const compareAndSet = test.goals.compareAndSet.bind(test.goals);
    test.goals.compareAndSet = () => Effect.fail(new Error("disk full"));
    await run(test, chargeHeldGoalSpend(held));
    expect(held).toEqual(kept as typeof held);
    test.goals.compareAndSet = compareAndSet;

    await run(test, chargeHeldGoalSpend(held));
    await run(test, chargeHeldGoalSpend(held));
    expect(held).toEqual([]);
    expect((await current(test)).usage.costUSD).toBe(0.75);
  });

  it("charges a sub-agent that finished after its goal did", async () => {
    for (const costUSD of [1, undefined]) {
      const test = harness();
      const fresh = testGoal();
      const usage =
        costUSD === undefined ? fresh.usage : { ...fresh.usage, costKnown: true, costUSD };
      const goal = await run(test, test.goals.create({ ...fresh, usage }));
      const state = { kind: "completed" as const, summary: "Done" };
      await run(test, test.goals.compareAndSet(GOAL_ID, goal.version, { ...goal, state }));

      const held = [{ goalId: GOAL_ID, spend: { costUSD: 0.5, costIncomplete: false } }];
      await run(test, chargeHeldGoalSpend(held));
      expect(held).toEqual([]);
      const charged = await current(test);
      expect(charged.state).toEqual(state);
      expect(charged.usage.costUSD).toBe(costUSD === undefined ? undefined : 1.5);
    }
  });

  it("pauses where the user stopped a turn, keeping its spend", async () => {
    const test = harness();
    await run(test, test.goals.create(testGoal()));
    const turn = await run(test, claimChatGoalTurn(GOAL_ID));
    if (turn === undefined) {
      throw new Error("no turn claimed");
    }
    await run(test, test.runs.save(record(turn.runId, { kind: "completed", content: "" })));
    const goal = await run(
      test,
      settleChatGoalTurn(turn.goal, turn.runId, {
        kind: "finished",
        response: { content: "", conversationId: "chat", messages: [], interrupted: true } as never,
      }),
    );
    expect(goal?.state.kind).toBe("paused");
    expect(goal?.cycle).toBeUndefined();
    expect(goal?.usage.totalTokens).toBe(1_200);
  });

  it("pauses after a chat turn interrupted by something other than the user, and says how to resume", async () => {
    const test = harness();
    await run(test, test.goals.create(testGoal()));
    const turn = await run(test, claimChatGoalTurn(GOAL_ID));
    if (turn === undefined) {
      throw new Error("no turn claimed");
    }
    await run(test, test.runs.save(record(turn.runId, { kind: "completed", content: "" })));
    const goal = await run(
      test,
      settleChatGoalTurn(turn.goal, turn.runId, {
        kind: "finished",
        response: {
          content: "",
          conversationId: "chat",
          messages: [],
          interrupted: true,
          cancelCause: "shutdown",
        } as never,
      }),
    );
    expect(goal?.state.kind).toBe("paused");
    expect(goal?.lastProgress).toContain("jazz goal resume");
  });

  it("completes from the turn's report and leaves the chat's conversation to the chat", async () => {
    const test = harness();
    await run(test, test.goals.create(testGoal()));
    const turn = await run(test, claimChatGoalTurn(GOAL_ID));
    if (turn === undefined) {
      throw new Error("no turn claimed");
    }
    await run(test, test.runs.save(record(turn.runId, { kind: "completed", content: "Done." })));
    const report = JSON.stringify({
      status: "complete",
      summary: "Header test passes.",
      evidence: [{ criterion: 1, quote: "1 pass 0 fail" }],
    });
    const messages: ChatMessage[] = [
      { role: "user", content: turn.prompt },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "execute_command", arguments: "{}" },
          },
          {
            id: "call-2",
            type: "function",
            function: { name: "report_goal_cycle", arguments: report },
          },
        ],
      },
      { role: "tool", name: "execute_command", content: TOOL_OUTPUT, tool_call_id: "call-1" },
      {
        role: "tool",
        name: "report_goal_cycle",
        content: JSON.stringify({ success: true, result: { recorded: true } }),
        tool_call_id: "call-2",
      },
      { role: "assistant", content: "Done." },
    ];
    const goal = await run(
      test,
      settleChatGoalTurn(turn.goal, turn.runId, {
        kind: "finished",
        response: { content: "Done.", conversationId: "chat", messages } as never,
      }),
    );
    expect(goal?.state.kind).toBe("completed");
    expect(await run(test, loadConversationOrNull(AGENT_ID, turn.goal.conversationId))).toBeNull();
  });

  it("is left alone by the daemon while its chat lives", async () => {
    const test = harness();
    await run(
      test,
      test.goals.create(testGoal({ attendedBy: { pid: process.ppid, host: hostname() } })),
    );
    const runner = scriptRunner(test, COMPLETE);
    try {
      await tick(test);
    } finally {
      runner.mockRestore();
    }
    expect(test.prompts).toHaveLength(0);
    expect((await current(test)).state.kind).toBe("active");
  });

  /** A chat that died never granted authority for running unattended, so nothing runs. */
  it("is paused, not run, by the daemon once its chat died without handing it off", async () => {
    const test = harness();
    await run(test, test.goals.create(testGoal({ attendedBy: DEAD_CHAT })));
    const runner = scriptRunner(test, COMPLETE);
    try {
      await tick(test);
      await tick(test);
    } finally {
      runner.mockRestore();
    }
    const goal = await current(test);
    expect(test.prompts).toHaveLength(0);
    expect(goal.state.kind).toBe("paused");
    expect(goal.attendedBy).toBeUndefined();
  });
});
