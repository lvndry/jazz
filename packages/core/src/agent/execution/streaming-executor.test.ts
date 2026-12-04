import { afterEach, describe, expect, it, mock, setSystemTime } from "bun:test";
import { Clock, Effect, Fiber, FileSystem, Layer, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { partialFake } from "@/core/test-support/fakes";
import { DEFAULT_MAX_ITERATIONS, LLM_TIMEOUT_SECONDS } from "../../constants/agent";
import { AgentConfigServiceTag } from "../../interfaces/agent-config";
import { FileSystemContextServiceTag } from "../../interfaces/fs";
import { GoalStoreTag } from "../../interfaces/goal-store";
import { JobQueueServiceTag } from "../../interfaces/job-queue-service";
import type { LLMService } from "../../interfaces/llm";
import { LLMServiceTag } from "../../interfaces/llm";
import { LoggerServiceTag, type LoggerService } from "../../interfaces/logger";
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
import { SkillServiceTag } from "../../skills/skill-service";
import { LLMRateLimitError, LLMRequestError, TimeoutError } from "../../types/errors";
import type { StreamEvent } from "../../types/streaming";
import type { RecursiveRunner } from "../context/summarizer";
import { createAgentRunMetrics } from "../metrics/agent-run-metrics";
import { createRetryWasteTally, SUBSTANTIAL_STREAMED_CHARS } from "../metrics/failed-attempts";
import { createSubagentSupervisor } from "../subagents/supervisor";
import { recordingLogger } from "../test-logger";
import type { AgentRunContext, AgentRunnerOptions, AgentResponse } from "../types";
import { executeWithStreaming } from "./streaming-executor";
import { ToolExecutor } from "./tool-executor";

// Mocks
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

const mockPresentationService = {
  createStreamingRenderer: () =>
    Effect.succeed({
      renderEvent: () => Effect.void,
      stop: () => Effect.void,
      handleEvent: () => Effect.void,
      setInterruptHandler: () => Effect.void,
      reset: () => Effect.void,
      flush: () => Effect.void,
    }),
  presentThinking: () => Effect.void,
  presentThinkingEnd: () => Effect.void,
  formatToolsDetected: () => Effect.succeed("Tools detected"),
  writeOutput: () => Effect.void,
  presentCompletion: () => Effect.void,
  writeBlankLine: () => Effect.void,
  writeError: () => Effect.void,
  formatToolExecutionStart: () => Effect.succeed("Starting tool"),
  formatToolExecutionComplete: () => Effect.succeed("Tool completed"),
  formatToolResult: () => "Tool result",
  formatToolExecutionError: () => Effect.succeed("Tool failed"),
  presentAgentResponse: () => Effect.void,
  presentWarning: () => Effect.void,
  renderMarkdown: (content: string) => Effect.succeed(content),
  formatThinking: () => Effect.succeed(""),
  formatCompletion: () => Effect.succeed(""),
  formatWarning: () => Effect.succeed(""),
  formatAgentResponse: () => Effect.succeed(""),
  presentStatus: () => Effect.void,
} as any;

const mockToolRegistry = {
  getTool: () => Effect.succeed({ approvalExecuteToolName: undefined }),
  listTools: () => Effect.succeed([]),
  getToolDefinitions: () => Effect.succeed([]),
} as any;

const mockMCPServerManager = {
  listServers: () => Effect.succeed([]),
  disconnectAllServers: () => Effect.void,
} as any;

const mockAgentConfigService = {
  appConfig: Effect.succeed({}),
} as any;

const mockFileSystem = {} as any;
const mockTerminalService = {
  ask: () => Effect.succeed(""),
  confirm: () => Effect.succeed(true),
  log: () => Effect.void,
} as any;
const mockFileSystemContext = {} as any;
const mockSkillService = {
  listSkills: () => Effect.succeed([]),
  loadSkill: () => Effect.fail(new Error("not implemented")),
  loadSkillSection: () => Effect.fail(new Error("not implemented")),
} as any;

describe("executeWithStreaming", () => {
  it("retries a retryable stream failure and completes", async () => {
    // Setup Context
    const options: AgentRunnerOptions = {
      conversationId: "test-session",
      agent: {
        id: "agent-1",
        name: "test-agent",
        config: {
          persona: "default",
          llm: { provider: "openai", model: "gpt-4" },
          reasoningEffort: "medium",
        },
        prompts: { system: "system prompt" },
      } as any,
      userInput: "hello",
    };

    const runContext: AgentRunContext = {
      actualConversationId: "conv-123",
      context: {
        agentId: "agent-1",
        conversationId: "conv-123",
        unrestrictedTools: true,
      },
      tools: [],
      messages: [{ role: "user", content: "hello" }],
      runMetrics: {
        startedAt: new Date(),
        toolCalls: 0,
        toolCallCounts: {},
        toolsUsed: new Set(),
        totalRequests: 0,
        totalPromptTokens: 0,
        totalCompletionTokens: 0,
        retryWaste: createRetryWasteTally(),
        iterationSummaries: [],
        errors: [],
        metrics: {
          totalDuration: 0,
          totalLLMDuration: 0,
          totalToolDuration: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalCost: 0,
        },
      } as any,
      provider: "openai",
      model: "gpt-4",
      agent: options.agent,
      expandedToolNames: [],
      connectedMCPServers: [],
      subagents: Effect.runSync(createSubagentSupervisor()),
      knownSkills: [],
      maxIterations: DEFAULT_MAX_ITERATIONS,
      maxCostUSD: undefined,
      maxTokens: undefined,
      maxOutputTokens: undefined,
      maxDurationMs: undefined,
      deadline: undefined,
      maxRetries: 1,
    };

    const displayConfig = {
      showReasoning: false,
      showToolExecution: false,
      mode: "hybrid" as const,
    };
    const streamingConfig = { enabled: true };
    const showMetrics = false;
    const runRecursive: RecursiveRunner = () =>
      Effect.succeed({ content: "recursive", conversationId: "id" } as AgentResponse);

    let attempts = 0;
    const artifact = {
      kind: "image" as const,
      path: "/tmp/generated.png",
      mediaType: "image/png",
      tool: "image-model",
      source: "model" as const,
    };
    const requestedConversationIds: Array<string | undefined> = [];
    const mockLLMService: LLMService = partialFake<LLMService>({
      createStreamingChatCompletion: (
        _provider: unknown,
        llmOptions: { conversationId?: string },
      ) => {
        attempts += 1;
        requestedConversationIds.push(llmOptions.conversationId);
        return Effect.succeed({
          stream:
            attempts === 1
              ? Stream.fail(new LLMRequestError({ provider: "openai", message: "stream stalled" }))
              : Stream.fromIterable([
                  {
                    type: "text_chunk",
                    delta: "Hello world",
                    accumulated: "Hello world",
                    sequence: 0,
                  },
                  {
                    type: "complete",
                    response: {
                      id: "test",
                      model: "gpt-4",
                      content: "Hello world",
                      toolCalls: [],
                      raw: {},
                    },
                    metrics: { firstTokenLatencyMs: 10 },
                  },
                ]),
          response:
            attempts === 1
              ? Effect.fail(new LLMRequestError({ provider: "openai", message: "stream stalled" }))
              : Effect.succeed({
                  id: "test",
                  model: "gpt-4",
                  content: "Hello world",
                  toolCalls: [],
                  artifacts: [artifact],
                }),
          cancel: Effect.void,
        });
      },
      createChatCompletion: () => Effect.fail(new Error("")),
      listProviders: () => Effect.succeed([]),
      getProvider: () => Effect.fail(new Error("")),
      supportsNativeWebSearch: () => Effect.succeed(false),
      resolveReasoningControl: () => Effect.succeed({ kind: "unknown" as const }),
    });

    // Create Layers
    const TestLayer = Layer.mergeAll(
      Layer.succeed(LoggerServiceTag, mockLogger),
      Layer.succeed(PresentationServiceTag, mockPresentationService),
      Layer.succeed(LLMServiceTag, mockLLMService),
      Layer.succeed(ToolRegistryTag, mockToolRegistry),
      Layer.succeed(MCPServerManagerTag, mockMCPServerManager),
      Layer.succeed(AgentConfigServiceTag, mockAgentConfigService),
      Layer.succeed(FileSystem.FileSystem, mockFileSystem),
      Layer.succeed(TerminalServiceTag, mockTerminalService),
      Layer.succeed(FileSystemContextServiceTag, mockFileSystemContext),
      Layer.succeed(SkillServiceTag, mockSkillService),
      Layer.succeed(MemoryServiceTag, {} as any),
      Layer.succeed(WorkspaceServiceTag, {} as any),
      Layer.succeed(WakeTriggerServiceTag, {} as any),
      Layer.succeed(JobQueueServiceTag, {} as any),
      Layer.succeed(ReminderServiceTag, {} as any),
      Layer.succeed(GoalStoreTag, {} as any),
      Layer.succeed(OccupancyServiceTag, {} as any),
      Layer.succeed(PeerLedgerServiceTag, {} as any),
      Layer.succeed(PeerTokenServiceTag, {} as any),
    );

    // Run Effect
    const program = executeWithStreaming(
      options,
      runContext,
      displayConfig,
      streamingConfig,
      showMetrics,
      runRecursive,
    );

    const result = await Effect.runPromise(program.pipe(Effect.provide(TestLayer)));

    expect(result.content).toBe("Hello world");
    expect(result.conversationId).toBe("conv-123");
    expect(result.artifacts).toEqual([artifact]);
    expect(attempts).toBe(2);
    expect(requestedConversationIds).toEqual(["conv-123", "conv-123"]);
  });

  it("should execute with tool calls", async () => {
    // Mock LLM returning a tool call first, then content
    let iteration = 0;
    const mockLLMServiceWithTools: LLMService = partialFake<LLMService>({
      createStreamingChatCompletion: (_1: any, _2: any) => {
        iteration++;
        if (iteration === 1) {
          // First call: return tool call
          return Effect.succeed({
            stream: Stream.fromIterable([
              {
                type: "tool_call",
                toolCall: {
                  id: "call_1",
                  type: "function",
                  function: { name: "test_tool", arguments: "{}" },
                },
                sequence: 0,
              },
              {
                type: "complete",
                response: {
                  id: "test",
                  model: "gpt-4",
                  content: "",
                  toolCalls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: "test_tool", arguments: "{}" },
                    },
                  ],
                },
              },
            ]),
            response: Effect.succeed({
              id: "test",
              model: "gpt-4",
              content: "",
              toolCalls: [
                {
                  id: "call_1",
                  type: "function" as const,
                  function: { name: "test_tool", arguments: "{}" },
                },
              ],
            }),
            cancel: Effect.void,
          });
        } else {
          // Second call: return result
          return Effect.succeed({
            stream: Stream.fromIterable([
              {
                type: "text_chunk",
                delta: "Tool executed",
                accumulated: "Tool executed",
                sequence: 0,
              },
              {
                type: "complete",
                response: {
                  id: "test",
                  model: "gpt-4",
                  content: "Tool executed",
                  toolCalls: [],
                },
              },
            ]),
            response: Effect.succeed({
              id: "test",
              model: "gpt-4",
              content: "Tool executed",
              toolCalls: [],
            }),
            cancel: Effect.void,
          });
        }
      },
    });

    // Mock ToolExecutor to return result
    const originalExecute = ToolExecutor.executeToolCalls;
    // Do not use async here, and return Effect directly
    ToolExecutor.executeToolCalls = mock(() =>
      Effect.succeed([
        {
          toolCallId: "call_1",
          name: "test_tool",
          result: "tool output",
          success: true,
        },
      ]),
    );

    // Setup Context (same as above)
    const options: AgentRunnerOptions = {
      conversationId: "test-session",
      agent: {
        id: "agent-1",
        name: "test-agent",
        config: {
          persona: "default",
          llm: { provider: "openai", model: "gpt-4" },
          reasoningEffort: "medium",
        },
        prompts: { system: "system prompt" },
      } as any,
      maxIterations: 5,
      userInput: "run tool",
    };

    const runContext: AgentRunContext = {
      actualConversationId: "conv-123",
      context: {
        agentId: "agent-1",
        conversationId: "conv-123",
        unrestrictedTools: true,
      },
      tools: [],
      messages: [{ role: "user", content: "run tool" }],
      runMetrics: {
        startedAt: new Date(),
        toolCalls: 0,
        toolCallCounts: {},
        toolsUsed: new Set(),
        totalRequests: 0,
        totalPromptTokens: 0,
        totalCompletionTokens: 0,
        retryWaste: createRetryWasteTally(),
        iterationSummaries: [],
        errors: [],
        metrics: {
          totalDuration: 0,
          totalLLMDuration: 0,
          totalToolDuration: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalCost: 0,
        },
      } as any,
      provider: "openai",
      model: "gpt-4",
      agent: options.agent,
      expandedToolNames: [],
      connectedMCPServers: [],
      subagents: Effect.runSync(createSubagentSupervisor()),
      knownSkills: [],
      maxIterations: DEFAULT_MAX_ITERATIONS,
      maxCostUSD: undefined,
      maxTokens: undefined,
      maxOutputTokens: undefined,
      maxDurationMs: undefined,
      deadline: undefined,
    };

    const displayConfig = {
      showReasoning: false,
      showToolExecution: false,
      mode: "hybrid" as const,
    };
    const streamingConfig = { enabled: true };
    const runRecursive: RecursiveRunner = () =>
      Effect.succeed({ content: "recursive", conversationId: "id" } as AgentResponse);

    const TestLayer = Layer.mergeAll(
      Layer.succeed(LoggerServiceTag, mockLogger),
      Layer.succeed(PresentationServiceTag, mockPresentationService),
      Layer.succeed(LLMServiceTag, mockLLMServiceWithTools),
      Layer.succeed(ToolRegistryTag, mockToolRegistry),
      Layer.succeed(MCPServerManagerTag, mockMCPServerManager),
      Layer.succeed(AgentConfigServiceTag, mockAgentConfigService),
      Layer.succeed(FileSystem.FileSystem, mockFileSystem),
      Layer.succeed(TerminalServiceTag, mockTerminalService),
      Layer.succeed(FileSystemContextServiceTag, mockFileSystemContext),
      Layer.succeed(SkillServiceTag, mockSkillService),
      Layer.succeed(MemoryServiceTag, {} as any),
      Layer.succeed(WorkspaceServiceTag, {} as any),
      Layer.succeed(WakeTriggerServiceTag, {} as any),
      Layer.succeed(JobQueueServiceTag, {} as any),
      Layer.succeed(ReminderServiceTag, {} as any),
      Layer.succeed(GoalStoreTag, {} as any),
      Layer.succeed(OccupancyServiceTag, {} as any),
      Layer.succeed(PeerLedgerServiceTag, {} as any),
      Layer.succeed(PeerTokenServiceTag, {} as any),
    );

    const program = executeWithStreaming(
      options,
      runContext,
      displayConfig,
      streamingConfig,
      false,
      runRecursive,
    );

    const result = await Effect.runPromise(program.pipe(Effect.provide(TestLayer)));

    expect(result.content).toBe("Tool executed");
    // Verify tool executor was called
    expect(ToolExecutor.executeToolCalls).toHaveBeenCalled();

    // Restore original
    ToolExecutor.executeToolCalls = originalExecute;
  });

  it("clears interrupt handler only after run completion", async () => {
    const interruptCalls: Array<(() => void) | null> = [];
    const renderer = {
      handleEvent: () => Effect.void,
      setInterruptHandler: (handler: (() => void) | null) =>
        Effect.sync(() => {
          interruptCalls.push(handler);
        }),
      reset: () => Effect.void,
      flush: () => Effect.void,
    };

    const presentationService = {
      ...mockPresentationService,
      createStreamingRenderer: () => Effect.succeed(renderer),
    } as any;

    const options: AgentRunnerOptions = {
      conversationId: "test-session",
      agent: {
        id: "agent-1",
        name: "test-agent",
        config: {
          persona: "default",
          llm: { provider: "openai", model: "gpt-4" },
          reasoningEffort: "medium",
        },
        prompts: { system: "system prompt" },
      } as any,
      userInput: "hello",
    };

    const runContext: AgentRunContext = {
      actualConversationId: "conv-123",
      context: {
        agentId: "agent-1",
        conversationId: "conv-123",
        unrestrictedTools: true,
      },
      tools: [],
      messages: [{ role: "user", content: "hello" }],
      runMetrics: {
        startedAt: new Date(),
        toolCalls: 0,
        toolCallCounts: {},
        toolsUsed: new Set(),
        totalRequests: 0,
        totalPromptTokens: 0,
        totalCompletionTokens: 0,
        retryWaste: createRetryWasteTally(),
        iterationSummaries: [],
        errors: [],
        metrics: {
          totalDuration: 0,
          totalLLMDuration: 0,
          totalToolDuration: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalCost: 0,
        },
      } as any,
      provider: "openai",
      model: "gpt-4",
      agent: options.agent,
      expandedToolNames: [],
      connectedMCPServers: [],
      subagents: Effect.runSync(createSubagentSupervisor()),
      knownSkills: [],
      maxIterations: DEFAULT_MAX_ITERATIONS,
      maxCostUSD: undefined,
      maxTokens: undefined,
      maxOutputTokens: undefined,
      maxDurationMs: undefined,
      deadline: undefined,
    };

    const mockLLMService: LLMService = partialFake<LLMService>({
      createStreamingChatCompletion: () =>
        Effect.succeed({
          stream: Stream.fromIterable([
            {
              type: "text_chunk",
              delta: "Hello world",
              accumulated: "Hello world",
              sequence: 0,
            },
            {
              type: "complete",
              response: {
                id: "test",
                model: "gpt-4",
                content: "Hello world",
                toolCalls: [],
              },
            },
          ]),
          response: Effect.succeed({
            id: "test",
            model: "gpt-4",
            content: "Hello world",
            toolCalls: [],
          }),
          cancel: Effect.void,
        }),
      createChatCompletion: () => Effect.fail(new Error("")),
      listProviders: () => Effect.succeed([]),
      getProvider: () => Effect.fail(new Error("")),
      supportsNativeWebSearch: () => Effect.succeed(false),
      resolveReasoningControl: () => Effect.succeed({ kind: "unknown" as const }),
    });

    const TestLayer = Layer.mergeAll(
      Layer.succeed(LoggerServiceTag, mockLogger),
      Layer.succeed(PresentationServiceTag, presentationService),
      Layer.succeed(LLMServiceTag, mockLLMService),
      Layer.succeed(ToolRegistryTag, mockToolRegistry),
      Layer.succeed(MCPServerManagerTag, mockMCPServerManager),
      Layer.succeed(AgentConfigServiceTag, mockAgentConfigService),
      Layer.succeed(FileSystem.FileSystem, mockFileSystem),
      Layer.succeed(TerminalServiceTag, mockTerminalService),
      Layer.succeed(FileSystemContextServiceTag, mockFileSystemContext),
      Layer.succeed(SkillServiceTag, mockSkillService),
      Layer.succeed(MemoryServiceTag, {} as any),
      Layer.succeed(WorkspaceServiceTag, {} as any),
      Layer.succeed(WakeTriggerServiceTag, {} as any),
      Layer.succeed(JobQueueServiceTag, {} as any),
      Layer.succeed(ReminderServiceTag, {} as any),
      Layer.succeed(GoalStoreTag, {} as any),
      Layer.succeed(OccupancyServiceTag, {} as any),
      Layer.succeed(PeerLedgerServiceTag, {} as any),
      Layer.succeed(PeerTokenServiceTag, {} as any),
    );

    const program = executeWithStreaming(
      options,
      runContext,
      { showReasoning: false, showToolExecution: false, mode: "hybrid" },
      { enabled: true },
      false,
      () => Effect.succeed({ content: "recursive", conversationId: "id" } as AgentResponse),
    );

    await Effect.runPromise(program.pipe(Effect.provide(TestLayer)));

    expect(interruptCalls.length).toBeGreaterThanOrEqual(2);
    expect(typeof interruptCalls[0]).toBe("function");
    expect(interruptCalls[interruptCalls.length - 1]).toBeNull();
  });
});

/**
 * A streaming run against a scripted LLM service, with the renderer's interrupt handler exposed
 * so a test can press Esc at a chosen moment.
 */
function makeStreamingHarness(input: {
  readonly llmService: LLMService;
  readonly maxRetries?: number;
  readonly maxDurationMs?: number;
  readonly onRetryAnnounced?: () => void;
  readonly logger?: LoggerService;
  readonly userText?: string;
}) {
  const interrupt: { current: (() => void) | null } = { current: null };
  const userText = input.userText ?? "hello";
  const events: StreamEvent[] = [];
  const renderer = {
    handleEvent: (event: StreamEvent) => Effect.sync(() => void events.push(event)),
    setInterruptHandler: (handler: (() => void) | null) =>
      Effect.sync(() => {
        if (handler !== null) {
          interrupt.current = handler;
        }
      }),
    reset: () => Effect.void,
    flush: () => Effect.void,
  };
  const presentationService = {
    ...mockPresentationService,
    createStreamingRenderer: () => Effect.succeed(renderer),
    presentRetry: () => Effect.sync(() => input.onRetryAnnounced?.()),
  } as any;
  const agent = {
    id: "agent-1",
    name: "test-agent",
    config: { persona: "default", llm: { provider: "openai", model: "gpt-4" } },
    createdAt: new Date(),
    updatedAt: new Date(),
  } as any;
  const options: AgentRunnerOptions = { conversationId: "conv-1", agent, userInput: userText };
  const runContext: AgentRunContext = {
    actualConversationId: "conv-1",
    context: { agentId: "agent-1", conversationId: "conv-1", unrestrictedTools: true },
    tools: [],
    messages: [{ role: "user", content: userText }],
    runMetrics: createAgentRunMetrics({
      agent,
      conversationId: "conv-1",
      provider: "openai",
      model: "gpt-4",
      maxIterations: DEFAULT_MAX_ITERATIONS,
      maxCostUSD: undefined,
    }),
    provider: "openai",
    model: "gpt-4",
    agent,
    expandedToolNames: [],
    connectedMCPServers: [],
    subagents: Effect.runSync(createSubagentSupervisor()),
    knownSkills: [],
    maxIterations: DEFAULT_MAX_ITERATIONS,
    maxCostUSD: undefined,
    maxTokens: undefined,
    maxOutputTokens: undefined,
    maxDurationMs: input.maxDurationMs,
    deadline: undefined,
    maxRetries: input.maxRetries ?? 1,
  };
  const layer = Layer.mergeAll(
    Layer.succeed(LoggerServiceTag, input.logger ?? mockLogger),
    Layer.succeed(PresentationServiceTag, presentationService),
    Layer.succeed(LLMServiceTag, input.llmService),
    Layer.succeed(ToolRegistryTag, mockToolRegistry),
    Layer.succeed(MCPServerManagerTag, mockMCPServerManager),
    Layer.succeed(AgentConfigServiceTag, mockAgentConfigService),
    Layer.succeed(FileSystem.FileSystem, mockFileSystem),
    Layer.succeed(TerminalServiceTag, mockTerminalService),
    Layer.succeed(FileSystemContextServiceTag, mockFileSystemContext),
    Layer.succeed(SkillServiceTag, mockSkillService),
    Layer.succeed(MemoryServiceTag, {} as any),
    Layer.succeed(WorkspaceServiceTag, {} as any),
    Layer.succeed(WakeTriggerServiceTag, {} as any),
    Layer.succeed(JobQueueServiceTag, {} as any),
    Layer.succeed(ReminderServiceTag, {} as any),
    Layer.succeed(GoalStoreTag, {} as any),
    Layer.succeed(OccupancyServiceTag, {} as any),
    Layer.succeed(PeerLedgerServiceTag, {} as any),
    Layer.succeed(PeerTokenServiceTag, {} as any),
  );
  const program = executeWithStreaming(
    options,
    runContext,
    { showReasoning: false, showToolExecution: false, mode: "hybrid" },
    { enabled: true },
    false,
    () => Effect.succeed({ content: "recursive", conversationId: "id" } as AgentResponse),
  ).pipe(Effect.provide(layer));
  const run = () => Effect.runPromise(program);
  return {
    run,
    program,
    interrupt,
    events,
    runMetrics: runContext.runMetrics,
    startedAtMs: runContext.runMetrics.startedAt.getTime(),
  };
}

/** A stream that never emits, recording when its consumer starts reading it and abandons it. */
function hangingStream(
  onAbandoned: () => void,
  onStarted: () => void = () => {},
): Stream.Stream<never, never> {
  return Stream.callback<never, never>(() =>
    Effect.sync(onStarted).pipe(
      Effect.andThen(Effect.addFinalizer(() => Effect.sync(onAbandoned))),
    ),
  );
}

/**
 * Moves `Date.now()`, which the run measures its time budget with, and then Effect's test clock,
 * which wakes the run's sleeps, to the same instant. In that order, so a woken timer already
 * reads the new time.
 */
function moveClocksTo(timestampMs: number): Effect.Effect<void> {
  return Effect.sync(() => setSystemTime(new Date(timestampMs))).pipe(
    Effect.andThen(TestClock.setTime(timestampMs)),
  );
}

/**
 * Runs the harness on a test clock that moves only when `drive` moves it, so the run's time
 * budget and retry backoff never depend on how fast the machine reaches each step.
 */
function runOnTestClock(
  harness: ReturnType<typeof makeStreamingHarness>,
  drive: Effect.Effect<void>,
): Promise<{ result: AgentResponse; elapsedMs: number }> {
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* moveClocksTo(harness.startedAtMs);
      const run = yield* Effect.forkChild(harness.program);
      yield* drive;
      const result = yield* Fiber.join(run);
      const elapsedMs = (yield* Clock.currentTimeMillis) - harness.startedAtMs;
      return { result, elapsedMs };
    }).pipe(Effect.provide(TestClock.layer()), Effect.ensuring(Effect.sync(() => setSystemTime()))),
  );
}

/** Real time the test waits after each clock step, so timers started by that step can register. */
const SLEEP_REGISTRATION_POLL_MS = 1;

/** How far the test clock moves per step: one millisecond, so every timer fires at its exact due time. */
const CLOCK_STEP_MS = 1;

/**
 * Moves the test clock forward one millisecond at a time until `reached` holds. The clock never
 * passes `latestWakeMs`, so sleeps due later (the slow-model notice, the step timeout) stay
 * pending, and a timer that registers between steps is never skipped.
 */
function advanceClockUntil(reached: () => boolean, latestWakeMs: number): Effect.Effect<void> {
  return Effect.gen(function* () {
    while (!reached()) {
      const nowMs = yield* Clock.currentTimeMillis;
      if (nowMs < latestWakeMs) {
        yield* moveClocksTo(Math.min(nowMs + CLOCK_STEP_MS, latestWakeMs));
      }
      yield* Effect.promise(() => Bun.sleep(SLEEP_REGISTRATION_POLL_MS));
    }
  });
}

function scriptedLLMService(
  createStreamingChatCompletion: LLMService["createStreamingChatCompletion"],
  createChatCompletion: LLMService["createChatCompletion"] = () =>
    Effect.fail(new LLMRequestError({ provider: "openai", message: "unused" })),
): LLMService {
  return partialFake<LLMService>({
    createStreamingChatCompletion,
    createChatCompletion,
    listProviders: () => Effect.succeed([]),
    getProvider: () => Effect.fail(new Error("")),
    supportsNativeWebSearch: () => Effect.succeed(false),
    resolveReasoningControl: () => Effect.succeed({ kind: "unknown" as const }),
  });
}

describe("executeWithStreaming cancellation", () => {
  afterEach(() => {
    setSystemTime();
  });

  it("Esc during retry backoff stops the run without waiting out the backoff", async () => {
    let attempts = 0;
    const retryAnnounced = Effect.runSync(Queue.unbounded<void>());
    const harness = makeStreamingHarness({
      maxRetries: 5,
      onRetryAnnounced: () => Queue.offerUnsafe(retryAnnounced, undefined),
      llmService: scriptedLLMService(() => {
        attempts += 1;
        return Effect.succeed({
          stream: Stream.fail(new LLMRequestError({ provider: "openai", message: "overloaded" })),
          response: Effect.fail(new LLMRequestError({ provider: "openai", message: "overloaded" })),
          cancel: Effect.void,
        });
      }),
    });

    const { result, elapsedMs } = await runOnTestClock(
      harness,
      Queue.take(retryAnnounced).pipe(
        Effect.andThen(Effect.sync(() => harness.interrupt.current?.())),
      ),
    );

    expect(result.interrupted).toBe(true);
    expect(attempts).toBe(1);
    expect(harness.runMetrics.llmRetryCount).toBe(0);
    expect(harness.runMetrics.retryWaste.retryableFailures).toBe(0);
    expect(elapsedMs).toBe(0);
  });

  it("Esc during a stalled stream abandons the stream so its provider request is aborted", async () => {
    let abandoned = 0;
    const streamStarted = Effect.runSync(Queue.unbounded<void>());
    const harness = makeStreamingHarness({
      llmService: scriptedLLMService(() =>
        Effect.succeed({
          stream: hangingStream(
            () => {
              abandoned += 1;
            },
            () => Queue.offerUnsafe(streamStarted, undefined),
          ),
          response: Effect.never,
          cancel: Effect.void,
        }),
      ),
    });

    const pending = harness.run();
    await Effect.runPromise(Queue.take(streamStarted));
    harness.interrupt.current?.();
    const result = await pending;

    expect(result.interrupted).toBe(true);
    expect(abandoned).toBe(1);
  });

  it("Esc during the non-streaming fallback stops the run", async () => {
    let fallbackAbandoned = 0;
    const fallbackStarted = Effect.runSync(Queue.unbounded<void>());
    const stalled = new LLMRequestError({
      provider: "openai",
      message: "stalled",
      retryAfterMs: 0,
    });
    const harness = makeStreamingHarness({
      maxRetries: 5,
      llmService: scriptedLLMService(
        () =>
          Effect.succeed({
            stream: Stream.fail(stalled),
            response: Effect.fail(stalled),
            cancel: Effect.void,
          }),
        () => {
          Queue.offerUnsafe(fallbackStarted, undefined);
          return Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                fallbackAbandoned += 1;
              }),
            ),
          );
        },
      ),
    });

    const pending = harness.run();
    await Effect.runPromise(Queue.take(fallbackStarted));
    harness.interrupt.current?.();
    const result = await pending;

    expect(result.interrupted).toBe(true);
    expect(fallbackAbandoned).toBe(1);
  });

  it("the run's time budget stops a model call that never finishes", async () => {
    const maxDurationMs = 300;
    let abandoned = 0;
    const callStarted = Effect.runSync(Queue.unbounded<void>());
    const harness = makeStreamingHarness({
      maxDurationMs,
      llmService: scriptedLLMService(() =>
        Effect.succeed({
          stream: hangingStream(
            () => {
              abandoned += 1;
            },
            () => Queue.offerUnsafe(callStarted, undefined),
          ),
          response: Effect.never,
          cancel: Effect.void,
        }),
      ),
    });

    // The clock moves only while a call is waiting on the model: first until the work time
    // stops the working call, then until the final-answer reserve stops the answer call.
    const { result, elapsedMs } = await runOnTestClock(
      harness,
      Effect.gen(function* () {
        const budgetEndsAtMs = harness.startedAtMs + maxDurationMs;
        yield* Queue.take(callStarted);
        yield* advanceClockUntil(() => abandoned === 1, budgetEndsAtMs);
        yield* Queue.take(callStarted);
        yield* advanceClockUntil(() => abandoned === 2, budgetEndsAtMs);
      }),
    );

    expect(result.durationCapped).toBe(true);
    // The working call, then the final-answer call cut off by the same budget.
    expect(abandoned).toBe(2);
    expect(elapsedMs).toBe(maxDurationMs);
  });
});

describe("executeWithStreaming retries", () => {
  const completeResponse = (content: string) => ({
    id: "fallback",
    model: "gpt-4",
    content,
    toolCalls: [],
  });

  function failingStream(error: unknown) {
    return Effect.succeed({
      stream: Stream.fail(error as LLMRequestError),
      response: Effect.fail(error as LLMRequestError),
      cancel: Effect.void,
    });
  }

  it("shares one retry budget between streaming and the non-streaming fallback", async () => {
    let streamingAttempts = 0;
    let fallbackAttempts = 0;
    const transient = new LLMRequestError({
      provider: "openai",
      message: "overloaded",
      statusCode: 503,
      retryAfterMs: 0,
    });
    const harness = makeStreamingHarness({
      maxRetries: 5,
      llmService: scriptedLLMService(
        () => {
          streamingAttempts += 1;
          return failingStream(transient);
        },
        () => {
          fallbackAttempts += 1;
          return Effect.fail(transient);
        },
      ),
    });

    await expect(harness.run()).rejects.toThrow("overloaded");
    expect(streamingAttempts + fallbackAttempts).toBe(6);
    expect(fallbackAttempts).toBeGreaterThan(0);
  });

  it("answers from the fallback once streaming keeps failing", async () => {
    let fallbackAttempts = 0;
    const stalled = new LLMRequestError({
      provider: "openai",
      message: "stalled",
      retryAfterMs: 0,
    });
    const harness = makeStreamingHarness({
      maxRetries: 5,
      llmService: scriptedLLMService(
        () => failingStream(stalled),
        () => {
          fallbackAttempts += 1;
          return Effect.succeed(completeResponse("from the fallback"));
        },
      ),
    });

    const result = await harness.run();

    expect(result.content).toBe("from the fallback");
    expect(fallbackAttempts).toBe(1);
  });

  it("logs failed attempts by number and category, never the provider's text or the user's", async () => {
    const providerText = new LLMRequestError({
      provider: "openai",
      message: "Invalid value in messages[0]: PRIVATE-PROVIDER-ECHO",
      statusCode: 503,
      retryAfterMs: 0,
    });
    const { logger, entries } = recordingLogger();
    const harness = makeStreamingHarness({
      maxRetries: 5,
      logger,
      userText: "PRIVATE-USER-TEXT",
      llmService: scriptedLLMService(
        () => failingStream(providerText),
        () => Effect.succeed(completeResponse("from the fallback")),
      ),
    });

    await harness.run();

    const attempts = entries.filter((entry) => entry.message === "Model attempt failed");
    expect(attempts.length).toBeGreaterThan(0);
    expect(attempts.every((entry) => entry.level === "warn")).toBe(true);
    expect(attempts.map((entry) => entry.meta?.["attempt"])).toEqual(
      attempts.map((_, index) => index + 1),
    );
    const requestError = entries.find((entry) => entry.message === "LLM request error");
    expect(requestError?.meta?.["statusCode"]).toBe(503);
    const logged = JSON.stringify(entries);
    expect(logged).not.toContain("PRIVATE-PROVIDER-ECHO");
    expect(logged).not.toContain("PRIVATE-USER-TEXT");
  });

  it("falls back after a single idle stall instead of streaming the same request again", async () => {
    let streamingAttempts = 0;
    let fallbackAttempts = 0;
    const idleStall = new LLMRequestError({
      provider: "ollama",
      message: "Provider stream produced no additional part for 120s and was abandoned.",
      streamStalled: true,
    });
    const harness = makeStreamingHarness({
      maxRetries: 5,
      llmService: scriptedLLMService(
        () => {
          streamingAttempts += 1;
          return failingStream(idleStall);
        },
        () => {
          fallbackAttempts += 1;
          return Effect.succeed(completeResponse("from the fallback"));
        },
      ),
    });

    const result = await harness.run();

    expect(result.content).toBe("from the fallback");
    expect(streamingAttempts).toBe(1);
    expect(fallbackAttempts).toBe(1);
  });

  it("falls back after a single unreadable stream instead of streaming the same request again", async () => {
    let streamingAttempts = 0;
    let fallbackAttempts = 0;
    const unreadable = new LLMRequestError({
      provider: "vllm",
      message: "Failed to process successful response (AI_TypeValidationError)",
      unreadableResponse: true,
    });
    const harness = makeStreamingHarness({
      maxRetries: 5,
      llmService: scriptedLLMService(
        () => {
          streamingAttempts += 1;
          return failingStream(unreadable);
        },
        () => {
          fallbackAttempts += 1;
          return Effect.succeed(completeResponse("from the fallback"));
        },
      ),
    });

    const result = await harness.run();

    expect(result.content).toBe("from the fallback");
    expect(streamingAttempts).toBe(1);
    expect(fallbackAttempts).toBe(1);
  });

  it("never falls back to non-streaming for a rate limit", async () => {
    let streamingAttempts = 0;
    let fallbackAttempts = 0;
    const throttled = new LLMRateLimitError({
      provider: "openai",
      message: "rate limited",
      retryAfterMs: 0,
    });
    const harness = makeStreamingHarness({
      maxRetries: 4,
      llmService: scriptedLLMService(
        () => {
          streamingAttempts += 1;
          return failingStream(throttled);
        },
        () => {
          fallbackAttempts += 1;
          return Effect.succeed(completeResponse("unused"));
        },
      ),
    });

    await expect(harness.run()).rejects.toThrow("rate limited");
    expect(streamingAttempts).toBe(5);
    expect(fallbackAttempts).toBe(0);
  });

  it("waits as long as the provider's Retry-After asks", async () => {
    let attempts = 0;
    const harness = makeStreamingHarness({
      maxRetries: 2,
      llmService: scriptedLLMService(() => {
        attempts += 1;
        if (attempts === 1) {
          return failingStream(
            new LLMRateLimitError({ provider: "openai", message: "slow down", retryAfterMs: 400 }),
          );
        }
        return Effect.succeed({
          stream: Stream.fromIterable([
            {
              type: "complete" as const,
              response: completeResponse("after waiting"),
              totalDurationMs: 1,
            },
          ]),
          response: Effect.succeed(completeResponse("after waiting")),
          cancel: Effect.void,
        });
      }),
    });

    const startedAt = Date.now();
    const result = await harness.run();

    expect(result.content).toBe("after waiting");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(390);
  });

  it("gives up at once when the provider asks for a longer wait than Jazz will sleep", async () => {
    let attempts = 0;
    const harness = makeStreamingHarness({
      maxRetries: 3,
      llmService: scriptedLLMService(() => {
        attempts += 1;
        return failingStream(
          new LLMRateLimitError({
            provider: "openai",
            message: "come back in an hour",
            retryAfterMs: 3_600_000,
          }),
        );
      }),
    });

    await expect(harness.run()).rejects.toThrow("come back in an hour");
    expect(attempts).toBe(1);
    expect(harness.runMetrics.llmRetryCount).toBe(0);
    expect(harness.runMetrics.retryWaste.retryableFailures).toBe(0);
  });

  it("does not retry a request the provider rejected", async () => {
    let attempts = 0;
    const harness = makeStreamingHarness({
      maxRetries: 3,
      llmService: scriptedLLMService(() => {
        attempts += 1;
        return failingStream(
          new LLMRequestError({ provider: "openai", message: "bad request", statusCode: 400 }),
        );
      }),
    });

    await expect(harness.run()).rejects.toThrow("bad request");
    expect(attempts).toBe(1);
  });
  describe("empty responses", () => {
    const emptyCompletion = (overrides: Record<string, unknown> = {}) => ({
      id: "empty",
      model: "gpt-4",
      content: "",
      finishReason: "stop" as const,
      usage: { promptTokens: 10, completionTokens: 0, totalTokens: 10 },
      ...overrides,
    });
    const completedStream = (completion: ReturnType<typeof emptyCompletion>) =>
      Effect.succeed({
        stream: Stream.empty,
        response: Effect.succeed(completion),
        cancel: Effect.void,
      });

    it("asks again after an empty finish and answers from the retry", async () => {
      let attempts = 0;
      const harness = makeStreamingHarness({
        maxRetries: 3,
        llmService: scriptedLLMService(() => {
          attempts += 1;
          return completedStream(
            attempts === 1
              ? emptyCompletion({
                  usage: { promptTokens: 700, completionTokens: 0, totalTokens: 700 },
                })
              : emptyCompletion({ content: "answer" }),
          );
        }),
      });

      const result = await harness.run();

      expect(result.content).toBe("answer");
      expect(attempts).toBe(2);
      expect(harness.runMetrics.llmRetryCount).toBe(1);
      expect(harness.runMetrics.retryWaste.records).toHaveLength(1);
      expect(harness.runMetrics.retryWaste.promptTokens).toBe(700);
      expect(harness.runMetrics.totalPromptTokens).toBe(10);
      expect(harness.runMetrics.totalRequests).toBe(1);
    });

    it("fails clearly once the retry budget is spent on empty finishes", async () => {
      let attempts = 0;
      const harness = makeStreamingHarness({
        maxRetries: 2,
        llmService: scriptedLLMService(
          () => {
            attempts += 1;
            return completedStream(emptyCompletion());
          },
          () => {
            attempts += 1;
            return Effect.succeed(emptyCompletion());
          },
        ),
      });

      await expect(harness.run()).rejects.toThrow("empty response");
      expect(attempts).toBe(3);
    });

    it("does not retry reasoning-only output", async () => {
      let attempts = 0;
      const harness = makeStreamingHarness({
        maxRetries: 3,
        llmService: scriptedLLMService(() => {
          attempts += 1;
          return completedStream(emptyCompletion({ reasoning: "thinking it through" }));
        }),
      });

      await harness.run();

      expect(attempts).toBe(1);
    });

    it("does not retry when output tokens were billed", async () => {
      let attempts = 0;
      const harness = makeStreamingHarness({
        maxRetries: 3,
        llmService: scriptedLLMService(() => {
          attempts += 1;
          return completedStream(
            emptyCompletion({
              usage: { promptTokens: 10, completionTokens: 400, totalTokens: 410 },
            }),
          );
        }),
      });

      await harness.run();

      expect(attempts).toBe(1);
    });
  });
});

describe("executeWithStreaming step time limit", () => {
  /** How far both clocks move per step; the real-time pause after each lets new timers register. */
  const CLOCK_STEP_MS = 10_000;
  const PAST_THE_LIMIT_MS = LLM_TIMEOUT_SECONDS * 1000 + 300_000;
  const stalledStream = new LLMRequestError({
    provider: "vllm",
    message: "Provider stream produced no additional part for 120s and was abandoned.",
    streamStalled: true,
  });

  const driveClocksFor = (durationMs: number) =>
    Effect.gen(function* () {
      const steps = Math.ceil(durationMs / CLOCK_STEP_MS);
      for (let step = 0; step < steps; step += 1) {
        yield* moveClocksTo((yield* Clock.currentTimeMillis) + CLOCK_STEP_MS);
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
      }
    });

  it("lets a streaming step run past LLM_TIMEOUT_SECONDS", async () => {
    const harness = makeStreamingHarness({
      maxRetries: 0,
      llmService: scriptedLLMService(() =>
        Effect.succeed({
          stream: Stream.fromEffect(Effect.sleep(PAST_THE_LIMIT_MS)).pipe(Stream.drain),
          response: Effect.succeed({
            id: "long",
            model: "gpt-4",
            content: "long reasoning, then an answer",
            finishReason: "stop" as const,
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          }),
          cancel: Effect.void,
        }),
      ),
    });

    const { result } = await runOnTestClock(harness, driveClocksFor(PAST_THE_LIMIT_MS + 60_000));

    expect(result.content).toBe("long reasoning, then an answer");
  });

  it("bounds a non-streaming fallback attempt that never answers, naming the agent and the limit", async () => {
    let fallbackAttempts = 0;
    const harness = makeStreamingHarness({
      maxRetries: 1,
      llmService: scriptedLLMService(
        () =>
          Effect.succeed({
            stream: Stream.fail(stalledStream),
            response: Effect.fail(stalledStream),
            cancel: Effect.void,
          }),
        () => {
          fallbackAttempts += 1;
          return Effect.never;
        },
      ),
    });

    const failure = await runOnTestClock(harness, driveClocksFor(PAST_THE_LIMIT_MS)).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (!(failure instanceof TimeoutError)) {
      throw new Error(`expected the fallback attempt to time out, got ${String(failure)}`);
    }
    expect(failure.operation).toBe("test-agent's non-streaming model request");
    expect(fallbackAttempts).toBe(1);
  });
});

describe("executeWithStreaming failed attempt records", () => {
  const SECRET_TEXT = "the answer begins with a sentence that must never be logged";

  const streamThenFail = (error: LLMRequestError) =>
    Effect.succeed({
      stream: Stream.concat(
        Stream.fromIterable<StreamEvent>([
          { type: "text_start" },
          { type: "text_chunk", delta: SECRET_TEXT, accumulated: SECRET_TEXT, sequence: 1 },
        ]),
        Stream.fail(error),
      ),
      response: Effect.never,
      cancel: Effect.void,
    });

  const successfulStream = Effect.succeed({
    stream: Stream.empty,
    response: Effect.succeed({
      id: "ok",
      model: "gpt-4",
      content: "answer",
      finishReason: "stop" as const,
      usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
    }),
    cancel: Effect.void,
  });

  it("records the exhausted attempt without inventing a retry", async () => {
    let attempts = 0;
    const harness = makeStreamingHarness({
      maxRetries: 0,
      llmService: scriptedLLMService(() => {
        attempts += 1;
        return streamThenFail(
          new LLMRequestError({ provider: "openai", message: "reset", statusCode: 502 }),
        );
      }),
    });
    await expect(harness.run()).rejects.toThrow();
    expect(attempts).toBe(1);
    expect(harness.runMetrics.retryWaste.failedAttempts).toBe(1);
    expect(harness.runMetrics.retryWaste.retryableFailures).toBe(0);
    expect(harness.runMetrics.llmRetryCount).toBe(0);
    expect(harness.events.filter((event) => event.type === "llm_attempt_failed")).toMatchObject([
      { retried: false },
    ]);
  });

  it("charges an empty streamed completion as failed usage, never as a completed step", async () => {
    let attempts = 0;
    const empty = {
      id: "empty",
      model: "gpt-4",
      content: "",
      usage: { promptTokens: 900, completionTokens: 0, totalTokens: 900 },
    };
    const harness = makeStreamingHarness({
      maxRetries: 1,
      llmService: scriptedLLMService(() => {
        attempts += 1;
        return attempts === 1
          ? Effect.succeed({
              stream: Stream.succeed<StreamEvent>({
                type: "complete",
                response: empty,
                totalDurationMs: 10,
              }),
              response: Effect.succeed(empty),
              cancel: Effect.void,
            })
          : successfulStream;
      }),
    });
    await harness.run();
    expect(
      harness.events.filter((event) => event.type === "complete" && event.response.id === "empty"),
    ).toEqual([]);
    expect(harness.events.filter((event) => event.type === "llm_attempt_failed")).toEqual([
      { type: "llm_attempt_failed", retried: true, usage: empty.usage, usageUnknown: false },
    ]);
    expect(harness.runMetrics.retryWaste.promptTokens).toBe(900);
  });

  it("records a stream that failed after output as an unknown-usage attempt, without its content", async () => {
    let attempts = 0;
    const harness = makeStreamingHarness({
      maxRetries: 3,
      llmService: scriptedLLMService(() => {
        attempts += 1;
        return attempts === 1
          ? streamThenFail(
              new LLMRequestError({ provider: "openai", message: "reset", statusCode: 502 }),
            )
          : successfulStream;
      }),
    });

    await harness.run();

    const tally = harness.runMetrics.retryWaste;
    expect(tally.records).toHaveLength(1);
    expect(tally.records[0]).toMatchObject({
      index: 1,
      reason: "provider",
      statusCode: 502,
      mode: "streaming",
      model: "gpt-4",
      streamedChars: SECRET_TEXT.length,
      toolCallStarted: false,
    });
    expect(tally.records[0]?.usage).toBeUndefined();
    expect(tally.unknownUsageAttempts).toBe(1);
    expect(tally.retryableFailures).toBe(1);
    expect(harness.runMetrics.llmRetryCount).toBe(1);
    expect(JSON.stringify(tally)).not.toContain(SECRET_TEXT);
    expect(harness.events).toContainEqual({
      type: "llm_attempt_failed",
      retried: true,
      usageUnknown: true,
    });
  });

  it("keeps the usage of an empty finish and hands it to the renderer exactly once", async () => {
    let attempts = 0;
    const harness = makeStreamingHarness({
      maxRetries: 3,
      llmService: scriptedLLMService(() => {
        attempts += 1;
        return attempts === 1
          ? Effect.succeed({
              stream: Stream.empty,
              response: Effect.succeed({
                id: "empty",
                model: "gpt-4",
                content: "",
                finishReason: "stop" as const,
                usage: { promptTokens: 900, completionTokens: 0, totalTokens: 900 },
              }),
              cancel: Effect.void,
            })
          : successfulStream;
      }),
    });

    await harness.run();

    const tally = harness.runMetrics.retryWaste;
    expect(tally.records[0]).toMatchObject({
      reason: "empty_response",
      usage: { promptTokens: 900, completionTokens: 0 },
    });
    expect(tally.promptTokens).toBe(900);
    expect(harness.runMetrics.totalPromptTokens).toBe(5);
    const failedEvents = harness.events.filter((event) => event.type === "llm_attempt_failed");
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]).toMatchObject({ usage: { promptTokens: 900 }, usageUnknown: false });
  });

  it("treats a failure before any output as billing nothing, and still counts it", async () => {
    let attempts = 0;
    const harness = makeStreamingHarness({
      maxRetries: 3,
      llmService: scriptedLLMService(() => {
        attempts += 1;
        return attempts === 1
          ? Effect.succeed({
              stream: Stream.fail(
                new LLMRequestError({ provider: "openai", message: "busy", statusCode: 503 }),
              ),
              response: Effect.never,
              cancel: Effect.void,
            })
          : successfulStream;
      }),
    });

    await harness.run();

    const tally = harness.runMetrics.retryWaste;
    expect(tally.retryableFailures).toBe(1);
    expect(tally.unknownUsageAttempts).toBe(0);
    expect(tally.records[0]).toMatchObject({ streamedChars: 0, toolCallStarted: false });
  });

  it("counts a retry after substantial streamed output", async () => {
    const longText = "x".repeat(SUBSTANTIAL_STREAMED_CHARS);
    let attempts = 0;
    const harness = makeStreamingHarness({
      maxRetries: 3,
      llmService: scriptedLLMService(() => {
        attempts += 1;
        return attempts === 1
          ? Effect.succeed({
              stream: Stream.concat(
                Stream.fromIterable<StreamEvent>([
                  {
                    type: "text_chunk",
                    delta: longText,
                    accumulated: longText,
                    sequence: 1,
                  },
                ]),
                Stream.fail(
                  new LLMRequestError({ provider: "openai", message: "reset", statusCode: 502 }),
                ),
              ),
              response: Effect.never,
              cancel: Effect.void,
            })
          : successfulStream;
      }),
    });

    await harness.run();

    expect(harness.runMetrics.retryWaste.retriesAfterSubstantialOutput).toBe(1);
  });
  it("records an empty finish after the fall back to a plain request exactly once", async () => {
    let plainCalls = 0;
    const harness = makeStreamingHarness({
      maxRetries: 6,
      llmService: scriptedLLMService(
        () =>
          Effect.succeed({
            stream: Stream.fail(
              new LLMRequestError({ provider: "openai", message: "reset", statusCode: 502 }),
            ),
            response: Effect.never,
            cancel: Effect.void,
          }),
        () => {
          plainCalls += 1;
          return Effect.succeed({
            id: "plain",
            model: "gpt-4",
            content: plainCalls === 1 ? "" : "answer",
            finishReason: "stop" as const,
            usage: {
              promptTokens: plainCalls === 1 ? 300 : 5,
              completionTokens: 0,
              totalTokens: 305,
            },
          });
        },
      ),
    });

    const result = await harness.run();

    const tally = harness.runMetrics.retryWaste;
    expect(result.content).toBe("answer");
    expect(tally.records.map((record) => record.mode)).toEqual([
      "streaming",
      "streaming",
      "streaming",
      "non_streaming",
    ]);
    expect(tally.records[3]).toMatchObject({
      reason: "empty_response",
      usage: { promptTokens: 300 },
    });
    expect(tally.promptTokens).toBe(300);
    expect(harness.runMetrics.totalPromptTokens).toBe(5);
    expect(harness.runMetrics.totalRequests).toBe(1);
  }, 30_000);
});
