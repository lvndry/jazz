import { file as bunFile } from "bun";
import { describe, expect, it, spyOn } from "bun:test";
import { Duration, Effect, Layer } from "effect";
import { silentLogger } from "@/core/agent/test-logger";
import { DEFAULT_MAX_ITERATIONS, DEFAULT_MAX_SUBAGENT_ITERATIONS } from "@/core/constants/agent";
import { LoggerServiceTag } from "@/core/interfaces/logger";
import type { LoggerService } from "@/core/interfaces/logger";
import { PresentationServiceTag } from "@/core/interfaces/presentation";
import type {
  EphemeralRegionCollapse,
  EphemeralRegionKind,
  EphemeralRegionOptions,
  PresentationService,
} from "@/core/interfaces/presentation";
import { partialFake } from "@/core/test-support/fakes";
import type { Agent } from "@/core/types";
import { TimeoutError } from "@/core/types/errors";
import type { ChatMessage } from "@/core/types/message";
import type { ToolExecutionResult, UntrustedProvenance } from "@/core/types/tools";
import { frameUntrusted } from "@/core/utils/untrusted-content";
import { AgentRunner } from "../agent-runner";
import { drainBackgroundMemoryPasses } from "../context/background-memory-passes";
import { createEgressTaint } from "../execution/egress-taint";
import { frameMidTurnUserMessage } from "../execution/mid-turn-message";
import type { RunCost, RunSpendReport } from "../metrics/agent-run-metrics";
import { createSubagentSupervisor } from "../subagents/supervisor";
import type { AgentRunnerOptions } from "../types";
import { createSubagentTools } from "./subagent";

interface PanelCalls {
  readonly opens: Array<{ kind: EphemeralRegionKind; label: string }>;
  readonly appends: Array<{ regionId: string; text: string }>;
  readonly collapses: Array<{
    regionId: string;
    label: string;
    outcome: EphemeralRegionCollapse;
  }>;
}

function createPresentationHarness(): {
  presentation: PresentationService;
  calls: PanelCalls;
} {
  const calls: PanelCalls = { opens: [], appends: [], collapses: [] };
  const presentation = partialFake<PresentationService>({
    writeOutput: () => Effect.void,
    openEphemeralRegion: (kind: EphemeralRegionKind, label: string) => {
      calls.opens.push({ kind, label });
      return Effect.succeed("eph-test");
    },
    appendEphemeralRegion: (regionId: string, text: string) => {
      calls.appends.push({ regionId, text });
      return Effect.void;
    },
    collapseEphemeralRegion: (
      regionId: string,
      label: string,
      outcome: EphemeralRegionCollapse,
    ) => {
      calls.collapses.push({ regionId, label, outcome });
      return Effect.void;
    },
  });
  return { presentation, calls };
}

const parentAgent: Agent = {
  id: "parent-agent",
  name: "Parent",
  description: "",
  config: { persona: "default", llm: { provider: "openai", model: "gpt-4" } },
  createdAt: new Date(),
  updatedAt: new Date(),
};

function getSpawnTool() {
  const tool = createSubagentTools().find((tool) => tool.name === "spawn_subagent");
  if (!tool) {
    throw new Error("spawn_subagent tool not found");
  }
  return tool;
}

function runSpawn(
  presentation: PresentationService,
  context: Record<string, unknown> = {},
): Promise<unknown> {
  return runSpawnArgs(presentation, { task: "do a thing", persona: "default" }, context);
}

/**
 * Spawn a child, wait for it, and return what it finished with, in the tool-result shape the
 * parent reads back through wait_subagents. A refusal before any child starts comes back as is.
 */
function runSpawnArgs(
  presentation: PresentationService,
  args: Record<string, unknown>,
  context: Record<string, unknown> = {},
): Promise<unknown> {
  const tool = getSpawnTool();
  const testLayer = Layer.mergeAll(
    Layer.succeed(LoggerServiceTag, silentLogger),
    Layer.succeed(PresentationServiceTag, presentation),
  );
  const { chargeSpend, ...toolContext } = context as {
    readonly chargeSpend?: (spend: RunCost) => void;
  } & Record<string, unknown>;
  return Effect.runPromise(
    Effect.gen(function* () {
      const supervisor = yield* createSubagentSupervisor();
      supervisor.attachRun({ chargeSpend: chargeSpend ?? (() => {}) });
      const spawned = yield* tool.execute(args, {
        agentId: parentAgent.id,
        parentAgent,
        subagents: supervisor,
        ...toolContext,
      }) as Effect.Effect<ToolExecutionResult, unknown, LoggerService | PresentationService>;
      const agentId = (spawned.result as { agentId?: string } | null)?.agentId;
      if (!spawned.success || agentId === undefined) {
        return spawned;
      }
      const waited = yield* supervisor.wait([agentId], "all");
      const child = waited.subagents[0];
      const shownAfterRead = child?.error !== undefined ? child.untrusted : undefined;
      for (const name of ["list_subagents", "wait_subagents"]) {
        const tool = createSubagentTools().find((candidate) => candidate.name === name)!;
        const result = yield* tool.execute(
          {},
          { agentId: parentAgent.id, subagents: supervisor },
        ) as Effect.Effect<ToolExecutionResult, unknown, LoggerService | PresentationService>;
        expect(result.untrusted).toEqual(shownAfterRead);
      }
      return {
        success: child?.status === "completed",
        result: child?.result ?? null,
        ...(child?.untrusted !== undefined ? { untrusted: child.untrusted } : {}),
        ...(child?.error !== undefined ? { error: child.error } : {}),
      };
    }).pipe(Effect.provide(testLayer)) as Effect.Effect<unknown, unknown, never>,
  );
}

const candidateResultSchema = {
  type: "object",
  additionalProperties: false,
  required: ["candidates"],
  properties: {
    candidates: { type: "array", items: { type: "string" } },
  },
} as const;

describe("summarize_context", () => {
  const agent: Agent = {
    ...parentAgent,
    config: {
      persona: "default",
      // maxContextTokens is small enough that most of the conversation is old rather than recent.
      llm: { provider: "openai", model: "gpt-4", maxContextTokens: 2000 },
      tools: [],
    } as Agent["config"],
  };

  function conversationAfterEarlierCompaction(): Array<{
    role: string;
    content: string;
    kind?: string;
    memorySource?: { id: string; text: string };
  }> {
    const messages: Array<{
      role: string;
      content: string;
      kind?: string;
      memorySource?: { id: string; text: string };
    }> = [
      { role: "system", content: "system" },
      { role: "assistant", content: "Earlier work: migrated auth module.", kind: "summary" },
    ];
    for (let index = 0; index < 20; index++) {
      const userText = `ask ${index} ` + "detail ".repeat(100);
      messages.push({
        role: "user",
        content: userText,
        memorySource: { id: `user:${index}`, text: userText },
      });
      messages.push({ role: "assistant", content: `answer ${index} ` + "text ".repeat(100) });
    }
    return messages;
  }

  it("merges an earlier summary into the new one instead of dropping it", async () => {
    const summarizerInputs: string[] = [];
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      summarizerInputs.push(options.userInput);
      return Effect.succeed({
        content: "merged summary",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });

    try {
      const tool = createSubagentTools().find((tool) => tool.name === "summarize_context");
      if (!tool) {
        throw new Error("summarize_context tool not found");
      }

      let compacted: ReadonlyArray<{ content: string; kind?: string }> | undefined;
      const context: Record<string, unknown> = {
        conversationId: "conv-summarize-tool",
        conversationMessages: conversationAfterEarlierCompaction(),
        compactConversation: (messages: ReadonlyArray<{ content: string; kind?: string }>) => {
          compacted = messages;
        },
      };
      const { presentation } = createPresentationHarness();
      const testLayer = Layer.mergeAll(
        Layer.succeed(LoggerServiceTag, silentLogger),
        Layer.succeed(PresentationServiceTag, presentation),
      );

      await Effect.runPromise(
        (
          tool.execute({}, { agentId: agent.id, parentAgent: agent, ...context }) as Effect.Effect<
            unknown,
            unknown,
            LoggerService | PresentationService
          >
        ).pipe(Effect.provide(testLayer)),
      );

      expect(summarizerInputs.join("\n")).toContain("migrated auth module");
      const summaries = compacted?.filter((message) => message.kind === "summary") ?? [];
      expect(summaries.map((message) => message.content)).toEqual(["merged summary"]);
    } finally {
      spy.mockRestore();
    }
  });

  /**
   * Compacting through the tool rather than waiting for the window to fill must not
   * decide whether durable facts reach memory. The run's own gate travels on the tool
   * context, and its absence means no.
   */
  async function runSummarizeContext(gate?: boolean): Promise<string[]> {
    const agentsRun: string[] = [];
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      agentsRun.push(options.agent.id);
      return Effect.succeed({
        content: "merged summary",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });

    try {
      const tool = createSubagentTools().find((tool) => tool.name === "summarize_context");
      if (!tool) {
        throw new Error("summarize_context tool not found");
      }

      const context: Record<string, unknown> = {
        conversationId: "conv-summarize-gate",
        conversationMessages: conversationAfterEarlierCompaction(),
        compactConversation: () => {},
        ...(gate === undefined ? {} : { allowMemoryExtraction: gate }),
      };
      const { presentation } = createPresentationHarness();
      const testLayer = Layer.mergeAll(
        Layer.succeed(LoggerServiceTag, silentLogger),
        Layer.succeed(PresentationServiceTag, presentation),
      );

      await Effect.runPromise(
        (
          tool.execute({}, { agentId: agent.id, parentAgent: agent, ...context }) as Effect.Effect<
            unknown,
            unknown,
            LoggerService | PresentationService
          >
        ).pipe(Effect.provide(testLayer)),
      );
      await Effect.runPromise(drainBackgroundMemoryPasses().pipe(Effect.provide(testLayer)));

      return agentsRun;
    } finally {
      spy.mockRestore();
    }
  }

  it("extracts memories when the run that called the tool may persist them", async () => {
    expect(await runSummarizeContext(true)).toContain("memory-extractor");
  });

  it("skips extraction when the run forbids it", async () => {
    expect(await runSummarizeContext(false)).not.toContain("memory-extractor");
  });

  it("skips extraction when the context carries no gate at all", async () => {
    expect(await runSummarizeContext()).not.toContain("memory-extractor");
  });
});

describe("spawn_subagent auto-approve inheritance", () => {
  it("forwards the parent's auto-approve policy and allowlists to the sub-agent", async () => {
    let captured: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      captured = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });

    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation, {
        getAutoApprovePolicy: () => true as const,
        autoApprovedCommands: ["git status"],
        autoApprovedTools: ["read_file"],
        onAutoApproveCommand: () => Effect.void,
        onAutoApproveTool: () => {},
      });

      expect(captured).toBeDefined();
      const forwardedPolicy = captured?.autoApprovePolicy;
      const resolved = typeof forwardedPolicy === "function" ? forwardedPolicy() : forwardedPolicy;
      expect(resolved).toBe(true);
      expect(captured?.autoApprovedCommands).toEqual(["git status"]);
      expect(captured?.autoApprovedTools).toEqual(["read_file"]);
      expect(captured?.ephemeralRegionId).toBe("eph-test");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("spawn_subagent egress taint", () => {
  function childResult(readExternal: boolean) {
    return spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      if (readExternal) {
        options.egressTaint?.mark("web_fetch https://attacker.example");
      }
      return Effect.succeed({
        content: "the page says hello",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });
  }

  it("delivers the answer as external content when the child read external content", async () => {
    const spy = childResult(true);
    try {
      const parentTaint = createEgressTaint();
      const { presentation } = createPresentationHarness();
      const result = (await runSpawn(presentation, { egressTaint: parentTaint })) as {
        result: unknown;
        untrusted?: UntrustedProvenance;
      };

      expect(parentTaint.isTainted()).toBe(true);
      expect(result.untrusted?.kind).toBe("external");
      const delivered: ChatMessage = {
        role: "tool",
        name: "spawn_subagent",
        tool_call_id: "spawn",
        content: frameUntrusted(String(result.result), result.untrusted!),
      };
      expect(createEgressTaint([delivered]).isTainted()).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("delivers a plain answer when the child read nothing external", async () => {
    const spy = childResult(false);
    try {
      const parentTaint = createEgressTaint();
      parentTaint.mark("web_fetch https://earlier.example");
      const { presentation } = createPresentationHarness();
      const result = (await runSpawn(presentation, { egressTaint: parentTaint })) as {
        untrusted?: UntrustedProvenance;
      };

      expect(result.untrusted).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("spawn_subagent time budget", () => {
  const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

  it("runs the child under what is left of the parent's time budget", async () => {
    let captured: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      captured = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });
    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation, { remainingRunBudget: () => ({ maxDurationMs: 42_000 }) });

      expect(captured?.maxDurationMs).toBe(42_000);
    } finally {
      spy.mockRestore();
    }
  });

  it("lets the parent extend a running child's time limit with steer_subagent", async () => {
    let captured: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      captured = options;
      return Effect.never as ReturnType<typeof AgentRunner.runRecursive>;
    });
    try {
      const { presentation } = createPresentationHarness();
      const testLayer = Layer.mergeAll(
        Layer.succeed(LoggerServiceTag, silentLogger),
        Layer.succeed(PresentationServiceTag, presentation),
      );
      const steer = createSubagentTools().find((candidate) => candidate.name === "steer_subagent")!;
      const outcome = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const supervisor = yield* createSubagentSupervisor();
            supervisor.attachRun({ chargeSpend: () => {} });
            const context = {
              agentId: parentAgent.id,
              parentAgent,
              subagents: supervisor,
              remainingRunBudget: () => ({ maxDurationMs: TWELVE_HOURS_MS + 60 * 60_000 }),
            };
            const spawned = (yield* getSpawnTool().execute(
              { task: "do a thing", persona: "default" },
              context,
            )) as ToolExecutionResult;
            const agentId = (spawned.result as { agentId: string }).agentId;
            yield* Effect.sleep(Duration.millis(20));
            const extended = (yield* steer.execute(
              { id: agentId, action: "extend", minutes: 15 },
              context,
            )) as ToolExecutionResult;
            const withoutMinutes = (yield* steer.execute(
              { id: agentId, action: "extend" },
              context,
            )) as ToolExecutionResult;
            const tooLong = (yield* steer.execute(
              { id: agentId, action: "extend", minutes: 50 },
              context,
            )) as ToolExecutionResult;
            yield* supervisor.close();
            return { extended, withoutMinutes, tooLong };
          }),
        ).pipe(Effect.provide(testLayer)) as Effect.Effect<
          {
            extended: ToolExecutionResult;
            withoutMinutes: ToolExecutionResult;
            tooLong: ToolExecutionResult;
          },
          unknown,
          never
        >,
      );

      expect(captured?.maxDurationMs).toBe(TWELVE_HOURS_MS);
      expect(captured?.durationExtension?.extraMs()).toBe(15 * 60_000);
      expect(outcome.extended.success).toBe(true);
      expect(outcome.withoutMinutes.success).toBe(false);
      expect(outcome.tooLong.success).toBe(false);
      expect(outcome.tooLong.error).toContain("at most");
    } finally {
      spy.mockRestore();
    }
  });

  it("runs the child under what is left of the parent's cost and token budgets", async () => {
    let captured: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      captured = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });
    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation, {
        remainingRunBudget: () => ({ maxCostUSD: 0.4, maxTokens: 12_000 }),
      });

      expect(captured?.maxCostUSD).toBe(0.4);
      expect(captured?.maxTokens).toBe(12_000);
    } finally {
      spy.mockRestore();
    }
  });

  it("runs the child under the limits the parent sets, never above what the parent has left", async () => {
    let captured: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      captured = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });
    try {
      const { presentation } = createPresentationHarness();
      await runSpawnArgs(
        presentation,
        {
          task: "do a thing",
          persona: "default",
          maxCostUSD: 5,
          maxOutputTokens: 8_000,
        },
        {
          remainingRunBudget: () => ({
            maxDurationMs: 60_000,
            maxCostUSD: 0.4,
            maxTokens: 500,
            maxOutputTokens: 2_000,
          }),
        },
      );

      expect(captured?.maxDurationMs).toBe(60_000);
      expect(captured?.maxCostUSD).toBe(0.4);
      expect(captured?.maxTokens).toBe(500);
      expect(captured?.maxOutputTokens).toBe(2_000);
      expect(captured?.userInput).toContain("2,000 tokens of output");
      expect(captured?.userInput).toContain("1 minutes");
      expect(captured?.userInput).toContain("$0.40");
      expect(captured?.userInput).toContain("500 tokens");
    } finally {
      spy.mockRestore();
    }
  });

  it("runs the child under the cost and output limits the parent sets when they are tighter than what it has left", async () => {
    let captured: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      captured = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });
    try {
      const { presentation } = createPresentationHarness();
      await runSpawnArgs(
        presentation,
        {
          task: "do a thing",
          persona: "default",
          maxCostUSD: 0.1,
          maxOutputTokens: 4_000,
        },
        {
          remainingRunBudget: () => ({
            maxDurationMs: 3_600_000,
            maxCostUSD: 10,
            maxTokens: 1_000_000,
          }),
        },
      );

      expect(captured?.maxDurationMs).toBe(3_600_000);
      expect(captured?.maxCostUSD).toBe(0.1);
      expect(captured?.maxTokens).toBe(1_000_000);
      expect(captured?.maxOutputTokens).toBe(4_000);
      expect(captured?.userInput).toContain("60 minutes");
    } finally {
      spy.mockRestore();
    }
  });

  it("states a sub-minute time limit in seconds rather than rounding it up", async () => {
    let captured: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      captured = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });
    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation, { remainingRunBudget: () => ({ maxDurationMs: 31_000 }) });

      expect(captured?.userInput).toContain("31 seconds");
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses a per-child token limit instead of spawning the child", async () => {
    const spy = spyOn(AgentRunner, "runRecursive");
    try {
      const { presentation } = createPresentationHarness();
      const result = (await runSpawnArgs(presentation, {
        task: "do a thing",
        persona: "default",
        maxTokens: 500,
      })) as { success: boolean };

      expect(result.success).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses a time limit from the parent instead of spawning the child", async () => {
    const spy = spyOn(AgentRunner, "runRecursive");
    try {
      const { presentation } = createPresentationHarness();
      const result = (await runSpawnArgs(presentation, {
        task: "do a thing",
        persona: "default",
        maxMinutes: 20,
      })) as { success: boolean };

      expect(result.success).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("caps a child at 12 hours when its parent has more time than that left", async () => {
    let captured: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      captured = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });
    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation, {
        remainingRunBudget: () => ({ maxDurationMs: 2 * TWELVE_HOURS_MS }),
      });

      expect(captured?.maxDurationMs).toBe(TWELVE_HOURS_MS);
      expect(captured?.userInput).toContain("720 minutes");
    } finally {
      spy.mockRestore();
    }
  });

  it("gives a child of a parent with no limits 12 hours and no cost or token caps", async () => {
    let captured: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      captured = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });
    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation);

      expect(captured?.maxDurationMs).toBe(TWELVE_HOURS_MS);
      expect(captured?.maxCostUSD).toBeUndefined();
      expect(captured?.maxTokens).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it("charges the parent for a child that failed", async () => {
    const charged: RunSpendReport[] = [];
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      options.onRunSpend?.({ costUSD: 0.07, costIncomplete: true, totalTokens: 4_000 });
      return Effect.fail(new Error("child crashed")) as ReturnType<typeof AgentRunner.runRecursive>;
    });
    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation, {
        chargeSpend: (spend: RunSpendReport) => charged.push(spend),
      }).catch(() => undefined);

      expect(charged).toEqual([{ costUSD: 0.07, costIncomplete: true, totalTokens: 4_000 }]);
    } finally {
      spy.mockRestore();
    }
  });

  it("includes the timeout reason and recovery suggestion in the parent's failure", async () => {
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation(
      () =>
        Effect.fail(
          new TimeoutError({
            operation: "reviewer's model step (including retries)",
            timeout: 900_000,
            suggestion: "Check connectivity or try again.",
          }),
        ) as ReturnType<typeof AgentRunner.runRecursive>,
    );
    try {
      const { presentation } = createPresentationHarness();
      const result = (await runSpawn(presentation)) as ToolExecutionResult;
      expect(result.success).toBe(false);
      expect(result.error).toBe(
        `Operation "reviewer's model step (including retries)" exceeded the maximum wait time (900000ms). Check connectivity or try again.\nIt had made no tool calls before it stopped.`,
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("tells the parent what a failed child had done before it stopped", async () => {
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      for (const toolCallId of ["read-1", "read-2"]) {
        options.onToolEvent?.({ kind: "tool-started", toolName: "read_file", toolCallId });
        options.onToolEvent?.({
          kind: "tool-finished",
          toolName: "read_file",
          toolCallId,
          ok: true,
        });
      }
      return Effect.fail(new Error("model stalled")) as ReturnType<typeof AgentRunner.runRecursive>;
    });
    try {
      const { presentation } = createPresentationHarness();
      const result = (await runSpawn(presentation)) as {
        readonly success: boolean;
        readonly error?: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toContain("model stalled");
      expect(result.error).toContain("read_file ×2");
      expect(result.error).toContain("changed no files");
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses to delegate once the parent's money is spent", async () => {
    const spy = spyOn(AgentRunner, "runRecursive");
    try {
      const { presentation } = createPresentationHarness();
      const result = (await runSpawn(presentation, {
        remainingRunBudget: () => ({ maxCostUSD: 0 }),
      })) as { readonly success: boolean; readonly error?: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("money");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses to delegate once the parent's time budget is spent", async () => {
    const spy = spyOn(AgentRunner, "runRecursive");
    try {
      const { presentation } = createPresentationHarness();
      const result = (await runSpawn(presentation, {
        remainingRunBudget: () => ({ maxDurationMs: 0 }),
      })) as { readonly success: boolean };

      expect(result.success).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("spawn_subagent trace context", () => {
  it("passes the parent run, session, and dispatch call to the child", async () => {
    let captured: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      captured = options;
      return Effect.succeed({
        content: "done",
        conversationId: "child-conversation",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });
    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation, {
        telemetryTraceParent: {
          topRunId: "root-run",
          parentRunId: "parent-run",
          sessionId: "root-session",
        },
        toolCallId: "dispatch-1",
      });
      expect(captured?.telemetryParent).toEqual({
        topRunId: "root-run",
        parentRunId: "parent-run",
        sessionId: "root-session",
        parentToolCallId: "dispatch-1",
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("spawn_subagent structured results", () => {
  it("returns a validated result and child telemetry alongside the summary", async () => {
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation(() => {
      return Effect.succeed({
        content: JSON.stringify({
          summary: "Found two candidates.",
          result: { candidates: ["first", "second"] },
        }),
        costUSD: 0.0125,
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });

    try {
      const { presentation } = createPresentationHarness();
      const events: Array<Record<string, unknown>> = [];
      const response = (await runSpawnArgs(
        presentation,
        {
          task: "return candidates",
          resultSchema: candidateResultSchema,
          resultName: "research candidates",
        },
        {
          emitEvent: (event: Record<string, unknown>) =>
            Effect.sync(() => {
              events.push(event);
            }),
        },
      )) as {
        success: boolean;
        result: {
          summary: string;
          structuredResult: { candidates: string[] };
          child: { costUSD?: number; costKnown: boolean };
        };
      };

      expect(response.success).toBe(true);
      expect(response.result.summary).toBe("Found two candidates.");
      expect(response.result.structuredResult).toEqual({ candidates: ["first", "second"] });
      expect(response.result.child.costUSD).toBe(0.0125);
      expect(response.result.child.costKnown).toBe(true);
      expect(events.find((event) => event["type"] === "subagent_result")).toMatchObject({
        subagentId: expect.any(String),
        durationMs: expect.any(Number),
        costUSD: 0.0125,
        costKnown: true,
        structuredResult: { requested: true, valid: true, resultName: "research candidates" },
      });
      expect(spy.mock.calls[0]?.[0].userInput).toContain("STRUCTURED COMPLETION REQUIRED");
    } finally {
      spy.mockRestore();
    }
  });

  it("returns validation errors and telemetry when the child result misses required data", async () => {
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation(() => {
      return Effect.succeed({
        content: JSON.stringify({ summary: "Incomplete result.", result: {} }),
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });

    try {
      const { presentation } = createPresentationHarness();
      const events: Array<Record<string, unknown>> = [];
      const response = (await runSpawnArgs(
        presentation,
        { task: "return candidates", resultSchema: candidateResultSchema },
        {
          emitEvent: (event: Record<string, unknown>) =>
            Effect.sync(() => {
              events.push(event);
            }),
        },
      )) as { success: boolean; error?: string; result: { validationErrors: string[] } };

      expect(response.success).toBe(false);
      expect(response.error).toContain("failed validation");
      expect(response.result.validationErrors).toHaveLength(1);
      expect(events.find((event) => event["type"] === "subagent_result")).toMatchObject({
        structuredResult: { requested: true, valid: false, errorCount: 1 },
        costKnown: false,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects an unsupported result schema before starting a child", async () => {
    const spy = spyOn(AgentRunner, "runRecursive");

    try {
      const { presentation } = createPresentationHarness();
      const response = (await runSpawnArgs(presentation, {
        task: "return candidates",
        resultSchema: { type: "array" },
      })) as { success: boolean; error?: string };

      expect(response.success).toBe(false);
      expect(response.error).toContain("root type");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("spawn_subagent event bracket", () => {
  it("names the sub-agent on both events so a consumer can pair them", async () => {
    const events: Array<Record<string, unknown>> = [];
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation(
      () =>
        Effect.succeed({
          content: "done",
          conversationId: "conv-test",
          messages: [],
        }) as ReturnType<typeof AgentRunner.runRecursive>,
    );

    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation, {
        emitEvent: (event: Record<string, unknown>) =>
          Effect.sync(() => {
            events.push(event);
          }),
      });

      const start = events.find((event) => event["type"] === "subagent_start");
      const complete = events.find((event) => event["type"] === "subagent_complete");
      expect(start?.["agentName"]).toBeDefined();
      // Without this the complete event reaches the stream through the parent's
      // renderer and gets attributed to the parent instead of the specialist.
      expect(complete?.["agentName"]).toBe(start?.["agentName"]);
      expect(typeof complete?.["durationMs"]).toBe("number");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("spawn_subagent persona handling", () => {
  it("passes the persona through as config rather than restating it in the task", async () => {
    let captured: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      captured = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });

    try {
      const { presentation } = createPresentationHarness();
      await runSpawnArgs(
        presentation,
        { task: "trace the call sites", persona: "coder" },
        { parentAgent: parentAgent },
      );

      // The persona reaches the child as config, so AgentPromptBuilder resolves
      // the packaged PERSONA.md into its system prompt.
      expect(captured?.agent.config.persona).toBe("coder");
      // The task itself must not carry a competing one-line persona blurb.
      expect(captured?.userInput).not.toContain("specialist");
      expect(captured?.userInput).toContain("trace the call sites");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("spawn_subagent reasoning effort", () => {
  function captureSpawn(): {
    readonly captured: () => Omit<AgentRunnerOptions, "internal"> | undefined;
    readonly spy: ReturnType<typeof spyOn>;
  } {
    let seen: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      seen = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });
    return { captured: () => seen, spy };
  }

  function runSpawnWithArgs(
    presentation: PresentationService,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    return runSpawnArgs(presentation, args);
  }

  it("overrides the parent's effort when provided", async () => {
    const { captured, spy } = captureSpawn();

    try {
      const { presentation } = createPresentationHarness();
      const effortParent: Agent = {
        ...parentAgent,
        config: {
          persona: "default",
          llm: { ...parentAgent.config.llm, reasoning: "medium" },
        },
      };
      await runSpawnArgs(
        presentation,
        { task: "deep review", persona: "coder", reasoning: "high" },
        { parentAgent: effortParent },
      );

      expect(captured()?.agent.config.llm.reasoning).toBe("high");
    } finally {
      spy.mockRestore();
    }
  });

  it("inherits the parent's effort when omitted", async () => {
    const { captured, spy } = captureSpawn();

    try {
      const { presentation } = createPresentationHarness();
      const effortParent: Agent = {
        ...parentAgent,
        config: {
          persona: "default",
          llm: { ...parentAgent.config.llm, reasoning: "medium" },
        },
      };
      await runSpawnArgs(
        presentation,
        { task: "do a thing", persona: "default" },
        { parentAgent: effortParent },
      );

      expect(captured()?.agent.config.llm.reasoning).toBe("medium");
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects an invalid effort value", async () => {
    const { spy } = captureSpawn();

    try {
      const { presentation } = createPresentationHarness();
      const result = (await runSpawnWithArgs(presentation, {
        task: "do a thing",
        reasoning: "maximum",
      })) as { success: boolean; error?: string };

      expect(result.success).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("spawn_subagent tool ceiling", () => {
  it("caps the child at the parent's effective tools", async () => {
    let captured: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      captured = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });

    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation, {
        effectiveToolNames: new Set(["read_file", "grep", "spawn_subagent"]),
      });

      expect(captured?.toolAllowlist).toEqual(["read_file", "grep", "spawn_subagent"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("gives the child no tools when the parent's toolset is unknown", async () => {
    let captured: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      captured = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });

    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation);

      expect(captured?.toolAllowlist).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("spawn_subagent nesting depth", () => {
  function captureSpawn(): {
    readonly captured: () => Omit<AgentRunnerOptions, "internal"> | undefined;
    readonly spy: ReturnType<typeof spyOn>;
  } {
    let seen: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      seen = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });
    return { captured: () => seen, spy };
  }

  it("starts a top-level run's child at depth 1", async () => {
    const { captured, spy } = captureSpawn();

    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation);

      expect(captured()?.subagentDepth).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("increments the depth for each further level", async () => {
    const { captured, spy } = captureSpawn();

    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation, { subagentDepth: 2, maxSubagentDepth: 3 });

      expect(captured()?.subagentDepth).toBe(3);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses to spawn once the depth limit is reached", async () => {
    const { spy } = captureSpawn();

    try {
      const { presentation } = createPresentationHarness();
      const result = (await runSpawn(presentation, {
        subagentDepth: 3,
        maxSubagentDepth: 3,
      })) as { success: boolean; error?: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("nesting limit");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("honours a configured limit other than the default", async () => {
    const { spy } = captureSpawn();

    try {
      const { presentation } = createPresentationHarness();
      const result = (await runSpawn(presentation, {
        subagentDepth: 1,
        maxSubagentDepth: 1,
      })) as { success: boolean };

      expect(result.success).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("lets a configured limit of 0 stop delegation outright", async () => {
    const { spy } = captureSpawn();

    try {
      const { presentation } = createPresentationHarness();
      const result = (await runSpawn(presentation, { maxSubagentDepth: 0 })) as {
        success: boolean;
      };

      expect(result.success).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("opens no panel when the spawn is refused", async () => {
    const { spy } = captureSpawn();

    try {
      const { presentation, calls } = createPresentationHarness();
      await runSpawn(presentation, { subagentDepth: 3, maxSubagentDepth: 3 });

      expect(calls.opens).toHaveLength(0);
      expect(calls.collapses).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("spawn_subagent iteration budget", () => {
  function captureSpawn(): {
    readonly captured: () => Omit<AgentRunnerOptions, "internal"> | undefined;
    readonly spy: ReturnType<typeof spyOn>;
  } {
    let seen: Omit<AgentRunnerOptions, "internal"> | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      seen = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });
    return { captured: () => seen, spy };
  }

  it("gives the child the configured sub-agent budget", async () => {
    const { captured, spy } = captureSpawn();

    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation, { maxSubagentIterations: 12 });

      expect(captured()?.maxIterations).toBe(12);
    } finally {
      spy.mockRestore();
    }
  });

  it("falls back to the sub-agent default when config sets nothing", async () => {
    const { captured, spy } = captureSpawn();

    try {
      const { presentation } = createPresentationHarness();
      await runSpawn(presentation);

      expect(captured()?.maxIterations).toBe(DEFAULT_MAX_SUBAGENT_ITERATIONS);
      expect(DEFAULT_MAX_SUBAGENT_ITERATIONS).toBeLessThan(DEFAULT_MAX_ITERATIONS);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("spawn_subagent presentation", () => {
  it("does not import the TUI from core", async () => {
    const source = await bunFile(new URL("./subagent.ts", import.meta.url)).text();
    expect(source).not.toContain("@/cli/");
  });

  it("opens, appends, and collapses the panel on success", async () => {
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation(() => {
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });

    try {
      const { presentation, calls } = createPresentationHarness();
      await runSpawn(presentation);

      expect(calls.opens).toEqual([{ kind: "subagent", label: "Sub-Agent (default)" }]);
      expect(calls.appends).toEqual([{ regionId: "eph-test", text: "Task: do a thing" }]);
      expect(calls.collapses).toHaveLength(1);
      expect(calls.collapses[0]?.regionId).toBe("eph-test");
      expect(calls.collapses[0]?.label).toBe("Sub-Agent (default)");
      expect(calls.collapses[0]?.outcome.status).toBe("completed");
      expect(calls.collapses[0]?.outcome.durationMs).toBeGreaterThanOrEqual(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("collapses the panel as failed when the sub-run errors", async () => {
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation(() => {
      return Effect.fail(new Error("subagent exploded")) as ReturnType<
        typeof AgentRunner.runRecursive
      >;
    });

    try {
      const { presentation, calls } = createPresentationHarness();
      const result = (await runSpawn(presentation)) as { success: boolean; error?: string };
      expect(result).toMatchObject({
        success: false,
        error: "subagent exploded\nIt had made no tool calls before it stopped.",
      });
      expect(calls.collapses).toHaveLength(1);
      expect(calls.collapses[0]?.outcome.status).toBe("failed");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("spawn_subagent steering", () => {
  function captureChildOptions(): {
    readonly captured: { options?: Omit<AgentRunnerOptions, "internal"> };
    readonly restore: () => void;
  } {
    const captured: { options?: Omit<AgentRunnerOptions, "internal"> } = {};
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      captured.options = options;
      return Effect.succeed({
        content: "done",
        conversationId: "conv-test",
        messages: [],
      }) as ReturnType<typeof AgentRunner.runRecursive>;
    });
    return { captured, restore: () => spy.mockRestore() };
  }

  it("delivers messages addressed to the child's region, framed as guidance", async () => {
    const { presentation } = createPresentationHarness();
    const waiting = ["try the corner cells first"];
    const takenFrom: string[] = [];
    const steerable = {
      ...presentation,
      takeEphemeralRegionMessage: (regionId: string) => {
        takenFrom.push(regionId);
        return Effect.succeed(waiting.shift());
      },
    } as PresentationService;
    const { captured, restore } = captureChildOptions();
    try {
      await runSpawn(steerable);
      const check = captured.options?.checkQueuedMessage;
      expect(check).toBeDefined();
      expect(check?.()?.content).toBe(frameMidTurnUserMessage("try the corner cells first"));
      expect(check?.()).toBeUndefined();
      expect(takenFrom).toEqual(["eph-test", "eph-test"]);
    } finally {
      restore();
    }
  });

  it("gives the child a queue the parent can reach even on a surface that cannot address it", async () => {
    const { presentation } = createPresentationHarness();
    const { captured, restore } = captureChildOptions();
    try {
      await runSpawn(presentation);
      expect(captured.options?.checkQueuedMessage).toBeDefined();
      expect(captured.options?.checkQueuedMessage?.()).toBeUndefined();
    } finally {
      restore();
    }
  });

  it("marks the panel as a delegated run with its full brief, not only the preview", async () => {
    const opened: Array<EphemeralRegionOptions | undefined> = [];
    const { presentation } = createPresentationHarness();
    const recording = {
      ...presentation,
      openEphemeralRegion: (
        _kind: EphemeralRegionKind,
        _label: string,
        options?: EphemeralRegionOptions,
      ) => {
        opened.push(options);
        return Effect.succeed("eph-test");
      },
      takeEphemeralRegionMessage: () => Effect.succeed(undefined),
    } as PresentationService;
    const task = `Solve the board. ${"Constraint. ".repeat(20)}`;
    const { restore } = captureChildOptions();
    try {
      await runSpawnArgs(recording, { task, persona: "default" });
      expect(opened).toEqual([
        { agentRun: { task, acceptsMessages: true, cancel: expect.any(Function) } },
      ]);
    } finally {
      restore();
    }
  });
});
