import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Duration, Effect, Exit, Fiber, FileSystem, Layer } from "effect";
import { TestClock } from "effect/testing";
import { OneShotPresentationService } from "@/core/presentation/oneshot-presentation-service";
import { SkillServiceTag } from "@/core/skills/skill-service";
import { partialFake } from "@/core/test-support/fakes";
import {
  DEFAULT_MAX_ITERATIONS,
  LLM_TIMEOUT_SECONDS,
  MAX_LLM_TIMEOUT_RETRIES,
} from "../../constants/agent";
import { AgentConfigServiceTag } from "../../interfaces/agent-config";
import { FileSystemContextServiceTag } from "../../interfaces/fs";
import { GoalStoreTag } from "../../interfaces/goal-store";
import { JobQueueServiceTag } from "../../interfaces/job-queue-service";
import type { LLMService } from "../../interfaces/llm";
import { LLMServiceTag } from "../../interfaces/llm";
import { LoggerServiceTag } from "../../interfaces/logger";
import { MCPServerManagerTag } from "../../interfaces/mcp-server";
import { MemoryServiceTag } from "../../interfaces/memory-service";
import { OccupancyServiceTag } from "../../interfaces/occupancy";
import { PeerLedgerServiceTag, PeerTokenServiceTag } from "../../interfaces/peers";
import { PresentationServiceTag } from "../../interfaces/presentation";
import { ReminderServiceTag } from "../../interfaces/reminder-service";
import { TerminalServiceTag } from "../../interfaces/terminal";
import { ToolRegistryTag } from "../../interfaces/tool-registry";
import { WakeTriggerServiceTag } from "../../interfaces/wake-trigger-service";
import { WorkspaceServiceTag } from "../../interfaces/workspace-service";
import type { ChatCompletionResponse } from "../../types/chat";
import { TimeoutError } from "../../types/errors";
import type { StreamEvent } from "../../types/streaming";
import type { RecursiveRunner } from "../context/summarizer";
import { createAgentRunMetrics } from "../metrics/agent-run-metrics";
import { createSubagentSupervisor } from "../subagents/supervisor";
import { DEFAULT_DISPLAY_CONFIG } from "../types";
import type { AgentRunContext, AgentRunnerOptions, AgentResponse } from "../types";
import { executeWithoutStreaming } from "./batch-executor";

const mockLogger = {
  debug: () => Effect.void,
  info: () => Effect.void,
  warn: () => Effect.void,
  error: () => Effect.void,
  setLogGroup: () => Effect.void,
  clearLogGroup: () => Effect.void,
  pushLogGroup: () => Effect.void,
  popLogGroup: () => Effect.void,
  writeToFile: () => Effect.void,
  logToolCall: () => Effect.void,
} as any;

const mockToolRegistry = {
  getTool: () => Effect.succeed({ approvalExecuteToolName: undefined, timeoutMs: 1000 }),
  listTools: () => Effect.succeed([]),
  listAllTools: () => Effect.succeed(["ls"]),
  getToolDefinitions: () => Effect.succeed([]),
  getToolsInCategory: () => Effect.succeed([]),
  executeTool: () => Effect.succeed({ success: true, result: { entries: ["a", "b"] } }),
} as any;

const mockAgentConfigService = {
  appConfig: Effect.succeed({}),
} as any;

const mockSkillService = {
  listSkills: () => Effect.succeed([]),
} as any;

const toolCallCompletion: ChatCompletionResponse = {
  id: "c1",
  model: "qwen3-coder",
  content: "",
  toolCalls: [
    {
      id: "call_1",
      type: "function" as const,
      function: { name: "ls", arguments: JSON.stringify({ path: "/opt/ultron" }) },
    },
  ],
};

const finalCompletion: ChatCompletionResponse = {
  id: "c2",
  model: "qwen3-coder",
  content: "There are 2 entries.",
};

function makeLLMService(onRequest?: (options: { conversationId?: string }) => void): LLMService {
  let call = 0;
  return partialFake<LLMService>({
    createStreamingChatCompletion: () => Effect.fail(new Error("streaming must not be used")),
    createChatCompletion: (_provider: unknown, options: { conversationId?: string }) =>
      Effect.sync(() => {
        onRequest?.(options);
        call += 1;
        return call === 1 ? toolCallCompletion : finalCompletion;
      }),
    listProviders: () => Effect.succeed([]),
    getProvider: () => Effect.fail(new Error("not implemented")),
    supportsNativeWebSearch: () => Effect.succeed(false),
    resolveReasoningControl: () => Effect.succeed({ kind: "unknown" as const }),
  });
}

function makeOptions(): AgentRunnerOptions {
  return {
    conversationId: "test-session",
    agent: {
      id: "agent-1",
      name: "test-agent",
      config: {
        persona: "default",
        llm: { provider: "ollama", model: "qwen3-coder" },
        reasoningEffort: "disable",
      },
    } as any,
    userInput: "list /opt/ultron",
  };
}

function makeRunContext(): AgentRunContext {
  const agent = {
    id: "agent-1",
    name: "test-agent",
    config: {
      persona: "default",
      llm: { provider: "ollama", model: "qwen3-coder" },
      reasoningEffort: "disable",
    },
  } as any;

  return {
    actualConversationId: "conv-123",
    context: { agentId: "agent-1", conversationId: "conv-123" },
    tools: [],
    messages: [{ role: "user", content: "list /opt/ultron" }],
    runMetrics: createAgentRunMetrics({
      agent,
      conversationId: "conv-123",
      provider: "ollama",
      model: "qwen3-coder",
      reasoningEffort: "disable",
    }),
    provider: "ollama",
    model: "qwen3-coder",
    agent,
    expandedToolNames: ["ls"],
    connectedMCPServers: [],
    subagents: Effect.runSync(createSubagentSupervisor()),
    knownSkills: [],
    maxRetries: 0,
    maxIterations: DEFAULT_MAX_ITERATIONS,
    maxCostUSD: undefined,
    maxTokens: undefined,
    maxOutputTokens: undefined,
    maxDurationMs: undefined,
    deadline: undefined,
  };
}

const runRecursive: RecursiveRunner = () =>
  Effect.succeed({ content: "recursive", conversationId: "id" } as AgentResponse);

function buildLayer(
  presentationService: OneShotPresentationService,
  onRequest?: (options: { conversationId?: string }) => void,
  llmService: LLMService = makeLLMService(onRequest),
  logger: typeof mockLogger = mockLogger,
) {
  return Layer.mergeAll(
    Layer.succeed(LoggerServiceTag, logger),
    Layer.succeed(PresentationServiceTag, presentationService as any),
    Layer.succeed(LLMServiceTag, llmService),
    Layer.succeed(ToolRegistryTag, mockToolRegistry),
    Layer.succeed(MCPServerManagerTag, {} as any),
    Layer.succeed(AgentConfigServiceTag, mockAgentConfigService),
    Layer.succeed(FileSystem.FileSystem, {} as any),
    Layer.succeed(TerminalServiceTag, {} as any),
    Layer.succeed(FileSystemContextServiceTag, {} as any),
    Layer.succeed(SkillServiceTag, mockSkillService),
    Layer.succeed(MemoryServiceTag, {} as any),
    Layer.succeed(WorkspaceServiceTag, {} as any),
    Layer.succeed(WakeTriggerServiceTag, {} as any),
    Layer.succeed(JobQueueServiceTag, {} as any),
    Layer.succeed(ReminderServiceTag, {} as any),
    Layer.succeed(GoalStoreTag, {} as any),
    Layer.succeed(PeerLedgerServiceTag, {} as any),
    Layer.succeed(OccupancyServiceTag, {} as any),
    Layer.succeed(PeerTokenServiceTag, {} as any),
  );
}

describe("executeWithoutStreaming tool event emission", () => {
  const originalStderrWrite = process.stderr.write.bind(process.stderr);

  afterEach(() => {
    process.stderr.write = originalStderrWrite;
  });

  function captureStderr(): { lines: string[] } {
    const captured = { lines: [] as string[] };
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      captured.lines.push(typeof chunk === "string" ? chunk : chunk.toString());
      return true;
    }) as typeof process.stderr.write;
    return captured;
  }

  function parseEventLines(lines: string[]): StreamEvent[] {
    const events: StreamEvent[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      try {
        events.push(JSON.parse(trimmed) as StreamEvent);
      } catch {
        // Non-JSON stray writes are not part of the contract under test.
      }
    }
    return events;
  }

  it("emits tool lifecycle NDJSON on the non-streaming path when --events tools is active", async () => {
    const presentationService = new OneShotPresentationService(
      DEFAULT_DISPLAY_CONFIG,
      new Set<StreamEvent["type"]>([
        "error",
        "tools_detected",
        "tool_call",
        "tool_execution_start",
        "tool_execution_complete",
      ]),
    );

    const captured = captureStderr();

    await Effect.runPromise(
      executeWithoutStreaming(
        makeOptions(),
        makeRunContext(),
        DEFAULT_DISPLAY_CONFIG,
        false,
        runRecursive,
      ).pipe(Effect.provide(buildLayer(presentationService))),
    );

    const events = parseEventLines(captured.lines);
    const eventTypes = events.map((event) => event.type);

    expect(eventTypes).toContain("tools_detected");
    expect(eventTypes).toContain("tool_execution_start");
    expect(eventTypes).toContain("tool_execution_complete");

    const startEvent = events.find((event) => event.type === "tool_execution_start") as
      Extract<StreamEvent, { type: "tool_execution_start" }> | undefined;
    expect(startEvent?.toolName).toBe("ls");
  });

  it("passes the resolved conversation id to the provider request", async () => {
    const presentationService = new OneShotPresentationService(DEFAULT_DISPLAY_CONFIG, new Set());
    const conversationIds: Array<string | undefined> = [];

    await Effect.runPromise(
      executeWithoutStreaming(
        makeOptions(),
        makeRunContext(),
        DEFAULT_DISPLAY_CONFIG,
        false,
        runRecursive,
      ).pipe(
        Effect.provide(
          buildLayer(presentationService, (options) =>
            conversationIds.push(options.conversationId),
          ),
        ),
      ),
    );

    expect(conversationIds.length).toBeGreaterThan(0);
    expect(new Set(conversationIds)).toEqual(new Set(["conv-123"]));
  });

  it("does not emit tool NDJSON when no event categories are requested", async () => {
    const presentationService = new OneShotPresentationService(DEFAULT_DISPLAY_CONFIG, new Set());

    const captured = captureStderr();

    await Effect.runPromise(
      executeWithoutStreaming(
        makeOptions(),
        makeRunContext(),
        DEFAULT_DISPLAY_CONFIG,
        false,
        runRecursive,
      ).pipe(Effect.provide(buildLayer(presentationService))),
    );

    const events = parseEventLines(captured.lines);
    const toolEventTypes = events
      .map((event) => event.type)
      .filter((type) =>
        ["tools_detected", "tool_execution_start", "tool_execution_complete"].includes(type),
      );

    expect(toolEventTypes).toHaveLength(0);
  });

  it("records batch child tool calls and its answer in the delegated region", async () => {
    class InspectingPresentationService extends OneShotPresentationService {
      readonly events: StreamEvent[] = [];
      readonly answers: Array<{ content: string; regionId: string | undefined }> = [];
      targetRegionId: string | undefined;

      capturesEphemeralRunDetails(): boolean {
        return true;
      }

      override createStreamingRenderer(
        config: Parameters<OneShotPresentationService["createStreamingRenderer"]>[0],
      ) {
        this.targetRegionId =
          config.streamTarget?.kind === "ephemeral" ? config.streamTarget.regionId : undefined;
        return Effect.succeed({
          handleEvent: (event: StreamEvent) =>
            Effect.sync(() => {
              this.events.push(event);
            }),
          setInterruptHandler: () => Effect.void,
          reset: () => Effect.void,
          flush: () => Effect.void,
        });
      }

      override presentAgentResponse(
        _agentName: string,
        content: string,
        options?: { readonly ephemeralRegionId: string },
      ) {
        return Effect.sync(() => {
          this.answers.push({ content, regionId: options?.ephemeralRegionId });
        });
      }
    }

    const presentationService = new InspectingPresentationService(
      DEFAULT_DISPLAY_CONFIG,
      new Set(),
    );
    await Effect.runPromise(
      executeWithoutStreaming(
        { ...makeOptions(), internal: true, ephemeralRegionId: "child-region" },
        makeRunContext(),
        DEFAULT_DISPLAY_CONFIG,
        false,
        runRecursive,
      ).pipe(Effect.provide(buildLayer(presentationService))),
    );

    expect(presentationService.targetRegionId).toBe("child-region");
    expect(presentationService.events.map((event) => event.type)).toContain("tool_execution_start");
    expect(presentationService.events.map((event) => event.type)).toContain(
      "tool_execution_complete",
    );
    expect(presentationService.answers).toEqual([
      { content: "There are 2 entries.", regionId: "child-region" },
    ]);
  });
});

describe("executeWithoutStreaming background runs", () => {
  class RecordingPresentationService extends OneShotPresentationService {
    readonly written: string[] = [];

    override formatToolsDetected(
      agentName: string,
      toolNames: readonly string[],
    ): Effect.Effect<string, never> {
      return Effect.succeed(`${agentName} is using tools: ${toolNames.join(", ")}`);
    }

    override writeOutput(message: string): Effect.Effect<void, never> {
      return Effect.sync(() => {
        this.written.push(message);
      });
    }

    override presentThinking(agentName: string): Effect.Effect<void, never> {
      return Effect.sync(() => {
        this.written.push(`${agentName} thinking`);
      });
    }

    override presentCompletion(agentName: string): Effect.Effect<void, never> {
      return Effect.sync(() => {
        this.written.push(`${agentName} completed`);
      });
    }

    override presentWarning(agentName: string, message: string): Effect.Effect<void, never> {
      return Effect.sync(() => {
        this.written.push(`${agentName} warning: ${message}`);
      });
    }
  }

  const toolsShown = { ...DEFAULT_DISPLAY_CONFIG, showToolExecution: true };

  function runAndRecord(
    options: AgentRunnerOptions,
    llmService?: LLMService,
    logger?: typeof mockLogger,
  ): Promise<string[]> {
    const presentationService = new RecordingPresentationService(toolsShown, new Set());
    return Effect.runPromise(
      executeWithoutStreaming(options, makeRunContext(), toolsShown, false, runRecursive).pipe(
        Effect.provide(buildLayer(presentationService, undefined, llmService, logger)),
        Effect.map(() => presentationService.written),
      ),
    );
  }

  it("keeps a panel-less internal run's tool calls and loop notices out of the transcript", async () => {
    const written = await runAndRecord({ ...makeOptions(), internal: true });

    expect(written).toEqual([]);
  });

  it("still shows a top-level run's tool calls", async () => {
    const written = await runAndRecord(makeOptions());

    expect(written).toContain("test-agent is using tools: ls");
    expect(written).toContain("test-agent completed");
  });

  it("logs a panel-less internal run's loop warnings instead of showing them", async () => {
    const keepsCallingTools = partialFake<LLMService>({
      createChatCompletion: () => Effect.succeed(toolCallCompletion),
      resolveReasoningControl: () => Effect.succeed({ kind: "unknown" as const }),
      supportsNativeWebSearch: () => Effect.succeed(false),
    });
    const iterationLimitWarning = (written: readonly string[]) =>
      written.filter((line) => line.startsWith("test-agent warning:"));
    const debugRecords: { message: string; fields: unknown }[] = [];
    const recordingLogger = {
      ...mockLogger,
      debug: (message: string, fields: unknown) =>
        Effect.sync(() => {
          debugRecords.push({ message, fields });
        }),
    };

    const shown = await runAndRecord({ ...makeOptions(), maxIterations: 1 }, keepsCallingTools);
    const written = await runAndRecord(
      { ...makeOptions(), maxIterations: 1, internal: true },
      keepsCallingTools,
      recordingLogger,
    );

    const [shownWarning] = iterationLimitWarning(shown);
    expect(shownWarning).toBeDefined();
    expect(written).toEqual([]);
    const offScreen = debugRecords.filter(
      (record) => record.message === "Background run notice kept off screen",
    );
    expect(offScreen).toContainEqual({
      message: "Background run notice kept off screen",
      fields: expect.objectContaining({ agentName: "test-agent", kind: "warning" }),
    });
    const warningText = shownWarning!.slice("test-agent warning:".length).trim();
    expect(JSON.stringify(offScreen)).not.toContain(warningText);
  });
});

describe("executeWithoutStreaming attempt timeout", () => {
  /** How far the test clock moves per step; the real-time pause after each lets new timers register. */
  const CLOCK_STEP = Duration.seconds(60);

  it("retries an attempt that got no answer at most MAX_LLM_TIMEOUT_RETRIES times, then fails naming the agent and the limit", async () => {
    let calls = 0;
    const llmService = partialFake<LLMService>({
      ...makeLLMService(),
      createChatCompletion: () =>
        Effect.sync(() => {
          calls += 1;
        }).pipe(Effect.andThen(Effect.never)),
    });
    const runContext = { ...makeRunContext(), maxRetries: 10 };
    const presentationService = new OneShotPresentationService(DEFAULT_DISPLAY_CONFIG, new Set());
    const warnings: string[] = [];
    const statusSpy = spyOn(presentationService, "presentStatus").mockImplementation(
      (message, level) =>
        Effect.sync(() => {
          if (level === "warning") {
            warnings.push(message);
          }
        }),
    );

    const exit = await Effect.gen(function* () {
      const run = yield* executeWithoutStreaming(
        makeOptions(),
        runContext,
        DEFAULT_DISPLAY_CONFIG,
        false,
        runRecursive,
      ).pipe(
        Effect.provide(buildLayer(presentationService, undefined, llmService)),
        Effect.forkChild,
      );
      const stepsPastEveryTry = Math.ceil(
        ((MAX_LLM_TIMEOUT_RETRIES + 1) * (LLM_TIMEOUT_SECONDS + 60)) /
          Duration.toSeconds(CLOCK_STEP),
      );
      for (let step = 0; step < stepsPastEveryTry; step += 1) {
        yield* TestClock.adjust(CLOCK_STEP);
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
      }
      return yield* Fiber.await(run);
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
    statusSpy.mockRestore();

    const reason = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
    const failure = reason?._tag === "Fail" ? reason.error : undefined;
    if (!(failure instanceof TimeoutError)) {
      throw new Error(`expected the step to time out, got ${String(failure)}`);
    }
    expect(failure.operation).toBe("test-agent's non-streaming model request");
    expect(calls).toBe(MAX_LLM_TIMEOUT_RETRIES + 1);
    expect(runContext.runMetrics.retryWaste.unknownUsageAttempts).toBe(MAX_LLM_TIMEOUT_RETRIES + 1);
    expect(warnings).toEqual([
      "test-agent stopped trying: its last model request got no answer within 15 minutes. Check the model provider, or try again.",
    ]);
  });
});

describe("executeWithoutStreaming empty responses", () => {
  const emptyCompletion = (
    overrides: Partial<ChatCompletionResponse> = {},
  ): ChatCompletionResponse => ({
    id: "empty",
    model: "qwen3-coder",
    content: "",
    finishReason: "stop",
    usage: { promptTokens: 12, completionTokens: 0, totalTokens: 12 },
    ...overrides,
  });

  function runWith(
    completions: readonly ChatCompletionResponse[],
    maxRetries: number,
  ): { run: () => Promise<AgentResponse>; calls: () => number; runContext: AgentRunContext } {
    let calls = 0;
    const llmService = partialFake<LLMService>({
      ...makeLLMService(),
      createChatCompletion: () =>
        Effect.sync(() => {
          const completion = completions[Math.min(calls, completions.length - 1)]!;
          calls += 1;
          return completion;
        }),
    });
    const runContext = { ...makeRunContext(), maxRetries };
    const presentationService = new OneShotPresentationService(DEFAULT_DISPLAY_CONFIG, new Set());
    return {
      run: () =>
        Effect.runPromise(
          executeWithoutStreaming(
            makeOptions(),
            runContext,
            DEFAULT_DISPLAY_CONFIG,
            false,
            runRecursive,
          ).pipe(Effect.provide(buildLayer(presentationService, undefined, llmService))),
        ),
      calls: () => calls,
      runContext,
    };
  }

  it("repairs a malformed identity within the shared retry budget before any tool runs", async () => {
    const call = toolCallCompletion.toolCalls![0]!;
    const harness = runWith(
      [{ ...toolCallCompletion, toolCalls: [call, call] }, finalCompletion],
      1,
    );
    const result = await harness.run();
    expect(result.content).toBe("There are 2 entries.");
    expect(harness.calls()).toBe(2);
    expect(harness.runContext.runMetrics.llmRetryCount).toBe(1);
    expect(harness.runContext.runMetrics.totalRequests).toBe(1);
    expect(harness.runContext.runMetrics.retryWaste.records).toHaveLength(1);
  });

  it("refuses duplicate IDs before recording or executing the batch", async () => {
    const call = toolCallCompletion.toolCalls![0]!;
    const harness = runWith([{ ...toolCallCompletion, toolCalls: [call, call] }], 0);
    await expect(harness.run()).rejects.toThrow("duplicate tool call IDs");
    expect(harness.runContext.runMetrics.totalRequests).toBe(0);
  });

  it("asks again after an empty finish and answers from the retry", async () => {
    const harness = runWith([emptyCompletion(), { ...finalCompletion }], 2);

    const result = await harness.run();

    expect(result.content).toBe("There are 2 entries.");
    expect(harness.calls()).toBe(2);
    expect(harness.runContext.runMetrics.llmRetryCount).toBe(1);
    const { runMetrics } = harness.runContext;
    expect(runMetrics.retryWaste.records).toHaveLength(1);
    expect(runMetrics.retryWaste.records[0]).toMatchObject({
      reason: "empty_response",
      usage: { promptTokens: 12 },
    });
    expect(runMetrics.retryWaste.promptTokens).toBe(12);
    expect(runMetrics.totalPromptTokens).toBe(finalCompletion.usage?.promptTokens ?? 0);
    expect(runMetrics.totalRequests).toBe(1);
  });

  it("keeps failed usage when no retry is allowed, without counting a retry", async () => {
    const harness = runWith([emptyCompletion()], 0);
    await expect(harness.run()).rejects.toThrow("empty response");
    expect(harness.calls()).toBe(1);
    expect(harness.runContext.runMetrics.llmRetryCount).toBe(0);
    expect(harness.runContext.runMetrics.retryWaste.retryableFailures).toBe(0);
    expect(harness.runContext.runMetrics.retryWaste.promptTokens).toBe(12);
  });

  it("fails clearly once the retry budget is spent on empty finishes", async () => {
    const harness = runWith([emptyCompletion()], 1);

    await expect(harness.run()).rejects.toThrow("empty response");
    expect(harness.calls()).toBe(2);
  });

  it("does not retry reasoning-only output", async () => {
    const harness = runWith([emptyCompletion({ reasoning: "thinking it through" })], 2);

    await harness.run();

    expect(harness.calls()).toBe(1);
  });
});
