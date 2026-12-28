/**
 * Exercises agent-loop budgets, compaction, presentation, and tool execution with injected services.
 * Tokenizer-dependent cases explicitly load encoders; temporary tool mocks are restored after use.
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { Duration, Effect, Fiber, FileSystem, Layer } from "effect";
import { createDurationExtension } from "@/core/agent/run/duration-extension";
import { RunParkRequested } from "@/core/agent/run/park-signal";
import { DEFAULT_MAX_ITERATIONS } from "@/core/constants/agent";
import { partialFake, standIn } from "@/core/test-support/fakes";
import { GenerationInterruptedError, LLMRequestError } from "@/core/types/errors";
import type { ChatMessage, ConversationMessages, MemorySource } from "@/core/types/message";
import type { DisplayConfig } from "@/core/types/output";
import { clearModelsDevCache } from "@/core/utils/models-dev";
import { frameUntrusted } from "@/core/utils/untrusted-content";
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
import { SkillServiceTag } from "../../skills/skill-service";
import { describeContextUsage, formatContextUsageReport } from "../context/context-usage";
import type { RecursiveRunner } from "../context/summarizer";
import { DEFAULT_TOKEN_COUNTER, ensureGptEncoders } from "../context/token-counter";
import { PROTECTED_TOOL_CYCLES } from "../context/tool-result-clearing";
import { readOffloadedToolResult } from "../context/tool-result-offload";
import { createAgentRunMetrics } from "../metrics/agent-run-metrics";
import { createRetryWasteTally } from "../metrics/failed-attempts";
import { createSubagentSupervisor } from "../subagents/supervisor";
import type { AgentRunContext, AgentRunnerOptions, AgentResponse } from "../types";
import { buildContextPressureMessage } from "./agent-loop";
import {
  buildBudgetPressureMessage,
  buildCostBudgetPressureMessage,
  buildPostClearMessage,
  buildPostCompactionMessage,
  buildTimeBudgetPressureMessage,
  buildTokenBudgetPressureMessage,
  dedupeToolCalls,
  detectMeltdown,
  executeAgentLoop,
  MELTDOWN_WINDOW_SIZE,
  type CompletionStrategy,
  type TrackedToolCall,
} from "./agent-loop";
import { makeDefaultObserver } from "./agent-loop-observer";
import { createEgressTaint, detachedResultMessage } from "./egress-taint";
import { ToolExecutor } from "./tool-executor";

// Shared mocks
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
  presentStatus: () => Effect.void,
  renderMarkdown: (content: string) => Effect.succeed(content),
  signalToolExecutionStarted: () => Effect.void,
  requestApproval: () => Effect.succeed({ approved: true }),
} as any;

const mockToolRegistry = {
  getTool: () => Effect.succeed({ approvalExecuteToolName: undefined }),
  listTools: () => Effect.succeed([]),
  getToolDefinitions: () => Effect.succeed([]),
  executeTool: () => Effect.succeed({ success: true, result: "ok" }),
} as any;

const mockAgentConfigService = {
  appConfig: Effect.succeed({}),
} as any;

const mockLLMService: LLMService = partialFake<LLMService>({
  createStreamingChatCompletion: () => Effect.fail(new Error("not implemented")),
  createChatCompletion: () => Effect.fail(new Error("not implemented")),
  listProviders: () => Effect.succeed([]),
  getProvider: () => Effect.fail(new Error("not implemented")),
  supportsNativeWebSearch: () => Effect.succeed(false),
  resolveReasoningControl: () => Effect.succeed({ kind: "unknown" as const }),
});

const mockSkillService = {
  listSkills: () => Effect.succeed([]),
  loadSkill: () => Effect.fail(new Error("not implemented")),
  loadSkillSection: () => Effect.fail(new Error("not implemented")),
} as any;

const TestLayer = Layer.mergeAll(
  Layer.succeed(LoggerServiceTag, mockLogger),
  Layer.succeed(PresentationServiceTag, mockPresentationService),
  Layer.succeed(LLMServiceTag, mockLLMService),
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

const defaultObserver = makeDefaultObserver(mockPresentationService);

// Fake observer that records lifecycle calls.
function recordingObserver() {
  const calls: string[] = [];
  const observer = {
    onThinking: (name: string, first: boolean) =>
      Effect.sync(() => void calls.push(`thinking:${name}:${first}`)),
    onInterrupted: (name: string) => Effect.sync(() => void calls.push(`interrupted:${name}`)),
    onIterationLimit: (name: string, max: number) =>
      Effect.sync(() => void calls.push(`limit:${name}:${max}`)),
    onIterationPressure: (name: string, iteration: number, max: number) =>
      Effect.sync(() => void calls.push(`pressure:${name}:${iteration}:${max}`)),
    onCostCapReached: (name: string, maxCostUSD: number, costUSD: number) =>
      Effect.sync(() => void calls.push(`cost-cap:${name}:${maxCostUSD}:${costUSD}`)),
    onTokenCapReached: (name: string, maxTokens: number, totalTokens: number) =>
      Effect.sync(() => void calls.push(`token-cap:${name}:${maxTokens}:${totalTokens}`)),
    onOutputTokenCapReached: (name: string, maxOutputTokens: number, completionTokens: number) =>
      Effect.sync(
        () => void calls.push(`output-token-cap:${name}:${maxOutputTokens}:${completionTokens}`),
      ),
    onDurationCapReached: (name: string, maxDurationMs: number, elapsedMs: number) =>
      Effect.sync(() => void calls.push(`duration-cap:${name}:${maxDurationMs}:${elapsedMs}`)),
    onEmptyResponse: (name: string) => Effect.sync(() => void calls.push(`empty:${name}`)),
    onToolsDisabled: (name: string, provider: string, model: string) =>
      Effect.sync(() => void calls.push(`tools-disabled:${name}:${provider}/${model}`)),
    onAnswerIncomplete: (name: string, finishReason: "length" | "content-filter") =>
      Effect.sync(() => void calls.push(`incomplete:${name}:${finishReason}`)),
    onStalled: (name: string) => Effect.sync(() => void calls.push(`stalled:${name}`)),
    onCompactionUnavailable: (name: string, reason: string) =>
      Effect.sync(() => void calls.push(`compaction-unavailable:${name}:${reason}`)),
    onContextOverflow: (name: string) =>
      Effect.sync(() => void calls.push(`context-overflow:${name}`)),
    onContextWindowUnknown: (name: string) =>
      Effect.sync(() => void calls.push(`context-window-unknown:${name}`)),
    onHistoryTrimmed: (name: string, messagesRemoved: number) =>
      Effect.sync(() => void calls.push(`history-trimmed:${name}:${messagesRemoved}`)),
    onContextPressure: (name: string, percentUsed: number) =>
      Effect.sync(() => void calls.push(`context-pressure:${name}:${percentUsed}`)),
    onToolResultsCompacted: (
      name: string,
      pluginName: string | undefined,
      tokensReclaimed: number,
    ) =>
      Effect.sync(
        () =>
          void calls.push(`tool-compacted:${name}:${pluginName ?? "builtin"}:${tokensReclaimed}`),
      ),
    onCompletion: (name: string) => Effect.sync(() => void calls.push(`completion:${name}`)),
  };
  return { observer, calls };
}

function makeOptions(overrides?: Partial<AgentRunnerOptions>): AgentRunnerOptions {
  return {
    conversationId: "test-session",
    agent: {
      id: "agent-1",
      name: "test-agent",
      config: {
        persona: "default",
        llm: { provider: "openai", model: "gpt-4" },
        reasoningEffort: "medium",
      },
    } as any,
    userInput: "hello",
    ...overrides,
  };
}

function makeRunContext(overrides?: Partial<AgentRunContext>): AgentRunContext {
  return {
    actualConversationId: "conv-123",
    context: { agentId: "agent-1", conversationId: "conv-123", unrestrictedTools: true },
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
      totalCacheReadTokens: 0,
      childCostUSD: 0,
      childCostUnknown: false,
      sideCostUSD: 0,
      sideCostUnknown: false,
      usageMissing: false,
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
    agent: {
      id: "agent-1",
      name: "test-agent",
      config: {
        persona: "default",
        llm: { provider: "openai", model: "gpt-4" },
        reasoningEffort: "medium",
      },
    } as any,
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
    ...overrides,
  };
}

/**
 * A model no catalog lists, so a run accounts against the fallback window wherever the test
 * runs, instead of whatever models.dev or the local catalog mirror says the model holds.
 */
const UNCATALOGUED_MODEL = "jazz-test-uncatalogued-model";

const displayConfig: DisplayConfig = {
  showReasoning: false,
  showToolExecution: false,
  mode: "hybrid",
};
const runRecursive: RecursiveRunner = () =>
  Effect.succeed({ content: "recursive", conversationId: "id" } as AgentResponse);

describe("executeAgentLoop", () => {
  it("should return content from a simple completion", async () => {
    const requests: ChatMessage[][] = [];
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages) => {
        requests.push([...messages]);
        return Effect.succeed({
          completion: { id: "c1", model: "gpt-4", content: "Hello world" },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext(),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(result.content).toBe("Hello world");
    expect(result.conversationId).toBe("conv-123");
    expect(requests).toEqual([[{ role: "user", content: "hello" }]]);
  });

  /**
   * The regression: the text-only fence went up after the whole batch ran, so a write asked
   * for alongside the proposal executed before the user accepted anything.
   */
  it("runs nothing proposed in the same batch as a goal proposal", async () => {
    let calls = 0;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () => {
        calls += 1;
        return Effect.succeed({
          completion:
            calls === 1
              ? {
                  id: "c1",
                  model: "gpt-4",
                  content: "",
                  toolCalls: [
                    {
                      id: "call_1",
                      type: "function" as const,
                      function: { name: "propose_goal", arguments: "{}" },
                    },
                    {
                      id: "call_2",
                      type: "function" as const,
                      function: { name: "write_file", arguments: "{}" },
                    },
                  ],
                }
              : { id: "c2", model: "gpt-4", content: "Proposed; accept it to start." },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    const executed: string[] = [];
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mock(
      (toolCalls: readonly { id: string; function: { name: string } }[]) => {
        executed.push(...toolCalls.map((toolCall) => toolCall.function.name));
        return Effect.succeed(
          toolCalls.map((toolCall) => ({
            toolCallId: toolCall.id,
            name: toolCall.function.name,
            result: { state: "proposed" },
            success: true,
          })),
        );
      },
    );
    try {
      await Effect.runPromise(
        executeAgentLoop(
          makeOptions({ maxIterations: 5 }),
          makeRunContext(),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );
      expect(executed).toEqual(["propose_goal"]);
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }
  });

  it("after a goal proposal is saved, asks for text only and drops tool calls returned anyway", async () => {
    const toolsAllowedPerCall: boolean[] = [];
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (_messages, _iteration, toolsAllowed) => {
        toolsAllowedPerCall.push(toolsAllowed);
        const toolCall = (id: string, name: string) => ({
          id,
          type: "function" as const,
          function: { name, arguments: "{}" },
        });
        return Effect.succeed({
          completion:
            toolsAllowedPerCall.length === 1
              ? {
                  id: "c1",
                  model: "gpt-4",
                  content: "",
                  toolCalls: [toolCall("call_1", "propose_goal")],
                }
              : {
                  id: "c2",
                  model: "gpt-4",
                  content: "I proposed a plan; accept it to start.",
                  toolCalls: [toolCall("call_2", "write_file")],
                },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    const executed: string[] = [];
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mock(
      (toolCalls: readonly { id: string; function: { name: string } }[]) => {
        executed.push(...toolCalls.map((toolCall) => toolCall.function.name));
        return Effect.succeed(
          toolCalls.map((toolCall) => ({
            toolCallId: toolCall.id,
            name: toolCall.function.name,
            result: { state: "proposed" },
            success: true,
            concludesTurn: true,
          })),
        );
      },
    );
    try {
      const result = await Effect.runPromise(
        executeAgentLoop(
          makeOptions({ maxIterations: 5 }),
          makeRunContext(),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );
      expect(toolsAllowedPerCall).toEqual([true, false]);
      expect(executed).toEqual(["propose_goal"]);
      expect(result.content).toBe("I proposed a plan; accept it to start.");
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }
  });

  it("after a tool result concludes the turn, asks for text only whatever the tool is", async () => {
    const toolsAllowedPerCall: boolean[] = [];
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (_messages, _iteration, toolsAllowed) => {
        toolsAllowedPerCall.push(toolsAllowed);
        const toolCall = (id: string, name: string) => ({
          id,
          type: "function" as const,
          function: { name, arguments: "{}" },
        });
        return Effect.succeed({
          completion:
            toolsAllowedPerCall.length === 1
              ? {
                  id: "c1",
                  model: "gpt-4",
                  content: "",
                  toolCalls: [toolCall("call_1", "archive_notes")],
                }
              : {
                  id: "c2",
                  model: "gpt-4",
                  content: "Archived.",
                  toolCalls: [toolCall("call_2", "write_file")],
                },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    const executed: string[] = [];
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = standIn<typeof ToolExecutor.executeToolCalls>(
      mock((toolCalls: readonly { id: string; function: { name: string } }[]) => {
        executed.push(...toolCalls.map((toolCall) => toolCall.function.name));
        return Effect.succeed(
          toolCalls.map((toolCall) => ({
            toolCallId: toolCall.id,
            name: toolCall.function.name,
            result: { state: "proposed" },
            success: true,
            concludesTurn: true,
          })),
        );
      }),
    );
    try {
      const result = await Effect.runPromise(
        executeAgentLoop(
          makeOptions({ maxIterations: 5 }),
          makeRunContext(),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );
      expect(toolsAllowedPerCall).toEqual([true, false]);
      expect(executed).toEqual(["archive_notes"]);
      expect(result.content).toBe("Archived.");
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }
  });

  it("requests ephemeral workspace context before the first model call and after a file read", async () => {
    const directory = mkdtempSync(join(tmpdir(), "jazz-workspace-context-"));
    const source = join(directory, "main.ts");
    writeFileSync(source, "const value = 1;\n");
    const workspaceInputs: unknown[] = [];
    const requests: ChatMessage[][] = [];
    let iteration = 0;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages) => {
        requests.push([...messages]);
        iteration++;
        return Effect.succeed({
          completion:
            iteration === 1
              ? {
                  id: "c1",
                  model: "gpt-4",
                  content: "",
                  toolCalls: [
                    {
                      id: "call_1",
                      type: "function" as const,
                      function: { name: "read_file", arguments: JSON.stringify({ path: source }) },
                    },
                  ],
                }
              : { id: "c2", model: "gpt-4", content: "done" },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mock(() =>
      Effect.succeed([
        { toolCallId: "call_1", name: "read_file", result: { path: source }, success: true },
      ]),
    );
    try {
      const result = await Effect.runPromise(
        executeAgentLoop(
          makeOptions({ maxIterations: 3 }),
          makeRunContext({
            workspaceContext: (input) => {
              workspaceInputs.push(input);
              return Effect.succeed({ content: "diagnostic" }.content);
            },
          }),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );
      expect(workspaceInputs).toEqual([
        { cwd: process.cwd(), files: [] },
        { cwd: process.cwd(), files: [{ path: realpathSync(source), kind: "read" }] },
      ]);
      expect(requests).toHaveLength(2);
      expect(requests[0]?.at(-1)?.content).toContain("diagnostic");
      expect(requests[1]?.at(-1)?.content).toContain("diagnostic");
      expect(result.messages?.some((message) => message.content.includes("diagnostic"))).toBe(
        false,
      );
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }
  });

  it.each(["external", "local-file"] as const)(
    "records %s tool provenance in history and continues",
    async (kind) => {
      let iteration = 0;
      const strategy: CompletionStrategy = {
        shouldShowReasoning: false,
        getCompletion: () => {
          iteration++;
          if (iteration === 1) {
            return Effect.succeed({
              completion: {
                id: "c1",
                model: "gpt-4",
                content: "",
                toolCalls: [
                  {
                    id: "call_1",
                    type: "function" as const,
                    function: { name: "test_tool", arguments: "{}" },
                  },
                ],
              },
              interrupted: false,
            });
          }
          return Effect.succeed({
            completion: { id: "c2", model: "gpt-4", content: "Done with tools" },
            interrupted: false,
          });
        },
        presentResponse: () => Effect.void,
        onComplete: () => Effect.void,
        getRenderer: () => null,
      };

      // Mock ToolExecutor
      const originalExecute = ToolExecutor.executeToolCalls;
      ToolExecutor.executeToolCalls = mock(() =>
        Effect.succeed([
          {
            toolCallId: "call_1",
            name: "test_tool",
            result: "output",
            success: true,
            untrusted: { kind, source: "test_tool" },
          },
        ]),
      );

      const result = await Effect.runPromise(
        executeAgentLoop(
          makeOptions({ maxIterations: 5 }),
          makeRunContext(),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );

      expect(result.content).toBe("Done with tools");
      expect(ToolExecutor.executeToolCalls).toHaveBeenCalled();

      // Confirms the tool-branch ("continue") appended a tool-result message
      // to the conversation before the loop moved on to the final ("final") response.
      const toolMessage = result.messages?.find(
        (message) => message.role === "tool" && message.tool_call_id === "call_1",
      );
      expect(toolMessage).toBeDefined();
      expect(toolMessage?.name).toBe("test_tool");
      expect(toolMessage?.egressTainted).toBe(kind === "external" ? true : undefined);

      ToolExecutor.executeToolCalls = originalExecute;
    },
  );

  it("makes a queued message the person typed quotable as a memory source", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    let queued: { content: string; typed: string } | undefined;
    const seenByModel: ChatMessage[] = [];
    const admitted: MemorySource[] = [];
    const recalledDiet = {
      scope: "personal",
      topic: "food",
      summary: "Avoids gluten.",
      path: "personal/when/food/gluten.md",
    };
    ToolExecutor.executeToolCalls = mock(() => {
      queued = { content: "I'm vegetarian", typed: "I'm vegetarian" };
      return Effect.succeed([
        { toolCallId: "call_1", name: "test_tool", result: "output", success: true },
      ]);
    });
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages, iteration) => {
        if (iteration === 0) {
          return Effect.succeed({
            completion: {
              id: "c1",
              model: "gpt-4",
              content: "",
              toolCalls: [
                {
                  id: "call_1",
                  type: "function" as const,
                  function: { name: "test_tool", arguments: "{}" },
                },
              ],
            },
            interrupted: false,
          });
        }
        seenByModel.push(...messages.filter((message) => message.role === "user"));
        return Effect.succeed({
          completion: { id: "c2", model: "gpt-4", content: "Done" },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    try {
      const result = await Effect.runPromise(
        executeAgentLoop(
          makeOptions({
            checkQueuedMessage: () => {
              const message = queued;
              queued = undefined;
              return message;
            },
          }),
          makeRunContext({
            maxIterations: 2,
            admitMemorySource: (source) => {
              admitted.push(source);
            },
            recallMemories: (text) =>
              Effect.succeed(text === "I'm vegetarian" ? [recalledDiet] : []),
          }),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );

      const delivered = result.messages?.find((message) => message.memorySource !== undefined);
      expect(admitted).toHaveLength(1);
      expect(admitted[0]?.text).toBe("I'm vegetarian");
      expect(delivered?.memorySource).toEqual(admitted[0]);
      expect(String(delivered?.content)).toBe("I'm vegetarian");
      expect(delivered?.recalledMemories).toEqual([recalledDiet]);
      expect(
        seenByModel.find((message) => message.content === "I'm vegetarian")?.recalledMemories,
      ).toEqual([recalledDiet]);
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }
  });

  it("only takes queued guidance when another model iteration will run", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    let queued: string | undefined;
    const seenByModel: string[] = [];
    ToolExecutor.executeToolCalls = mock(() => {
      queued = "Change the search scope";
      return Effect.succeed([
        { toolCallId: "call_1", name: "test_tool", result: "output", success: true },
      ]);
    });

    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages, iteration) => {
        if (iteration === 0) {
          return Effect.succeed({
            completion: {
              id: "c1",
              model: "gpt-4",
              content: "",
              toolCalls: [
                {
                  id: "call_1",
                  type: "function" as const,
                  function: { name: "test_tool", arguments: "{}" },
                },
              ],
            },
            interrupted: false,
          });
        }
        seenByModel.push(
          ...messages
            .filter((message) => message.role === "user")
            .map((message) => String(message.content)),
        );
        return Effect.succeed({
          completion: { id: "c2", model: "gpt-4", content: "Done" },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    try {
      const checkQueuedMessage = () => {
        const message = queued;
        queued = undefined;
        return message === undefined ? undefined : { content: message };
      };
      await Effect.runPromise(
        executeAgentLoop(
          makeOptions({ checkQueuedMessage }),
          makeRunContext({ maxIterations: 1 }),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );
      expect(queued).toBe("Change the search scope");

      queued = undefined;
      await Effect.runPromise(
        executeAgentLoop(
          makeOptions({ checkQueuedMessage }),
          makeRunContext({ maxIterations: 2 }),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );
      expect(queued).toBeUndefined();
      expect(seenByModel).toContain("Change the search scope");
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }
  });

  it("marks the live run when a queued background result holds external output", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    let queued: string | undefined;
    ToolExecutor.executeToolCalls = mock(() => {
      queued = detachedResultMessage(
        frameUntrusted("curl output", { kind: "external", source: "execute_command curl" }),
      );
      return Effect.succeed([
        { toolCallId: "call_1", name: "test_tool", result: "output", success: true },
      ]);
    });
    let calls = 0;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () => {
        calls += 1;
        return Effect.succeed(
          calls === 1
            ? {
                completion: {
                  id: "c1",
                  model: "gpt-4",
                  content: "",
                  toolCalls: [
                    {
                      id: "call_1",
                      type: "function" as const,
                      function: { name: "test_tool", arguments: "{}" },
                    },
                  ],
                },
                interrupted: false,
              }
            : { completion: { id: "c2", model: "gpt-4", content: "Done" }, interrupted: false },
        );
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    const liveTaint = createEgressTaint();

    try {
      await Effect.runPromise(
        executeAgentLoop(
          makeOptions({
            checkQueuedMessage: () => {
              const message = queued;
              queued = undefined;
              return message === undefined ? undefined : { content: message };
            },
          }),
          makeRunContext({
            maxIterations: 2,
            context: {
              agentId: "agent-1",
              conversationId: "conv-123",
              unrestrictedTools: true,
              egressTaint: liveTaint,
            },
          }),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );

      expect(liveTaint.isTainted()).toBe(true);
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }
  });

  describe("a tool result cut to fit the context", () => {
    const longOutput = Array.from({ length: 4_000 }, (_, index) => `row ${String(index)}`).join(
      "\n",
    );
    const retrieveTool = {
      type: "function" as const,
      function: { name: "retrieve_tool_result", description: "", parameters: {} },
    };
    let previousHome: string | undefined;
    let jazzHome: string;

    beforeEach(() => {
      jazzHome = mkdtempSync(join(tmpdir(), "jazz-cut-result-"));
      previousHome = process.env["JAZZ_HOME"];
      process.env["JAZZ_HOME"] = jazzHome;
    });

    afterEach(() => {
      if (previousHome === undefined) {
        delete process.env["JAZZ_HOME"];
      } else {
        process.env["JAZZ_HOME"] = previousHome;
      }
    });

    async function toolMessageAfterRun(tools: readonly unknown[]): Promise<ChatMessage> {
      const originalExecute = ToolExecutor.executeToolCalls;
      ToolExecutor.executeToolCalls = mock(() =>
        Effect.succeed([
          { toolCallId: "call_1", name: "test_tool", result: longOutput, success: true },
        ]),
      );
      const requests: ChatMessage[][] = [];
      const strategy: CompletionStrategy = {
        shouldShowReasoning: false,
        getCompletion: (messages) => {
          requests.push([...messages]);
          return Effect.succeed(
            requests.length === 1
              ? {
                  completion: {
                    id: "c1",
                    model: "gpt-4",
                    content: "",
                    toolCalls: [
                      {
                        id: "call_1",
                        type: "function" as const,
                        function: { name: "test_tool", arguments: "{}" },
                      },
                    ],
                  },
                  interrupted: false,
                }
              : { completion: { id: "c2", model: "gpt-4", content: "Done" }, interrupted: false },
          );
        },
        presentResponse: () => Effect.void,
        onComplete: () => Effect.void,
        getRenderer: () => null,
      };
      try {
        await Effect.runPromise(
          executeAgentLoop(
            makeOptions(),
            makeRunContext({ model: UNCATALOGUED_MODEL, maxIterations: 2, tools: tools as any }),
            displayConfig,
            strategy,
            defaultObserver,
            runRecursive,
          ).pipe(Effect.provide(TestLayer)),
        );
      } finally {
        ToolExecutor.executeToolCalls = originalExecute;
      }
      const toolMessage = requests[1]?.find((message) => message.role === "tool");
      if (toolMessage === undefined) {
        throw new Error("no tool message reached the second request");
      }
      return toolMessage;
    }

    it("keeps the whole result and tells the model how to page through it", async () => {
      const message = await toolMessageAfterRun([retrieveTool]);
      expect(message.content.length).toBeLessThan(longOutput.length);
      expect(message.content).toContain(
        `Call retrieve_tool_result with tool_call_id "call_1" to read it a page at a time.`,
      );
      const kept = await Effect.runPromise(
        readOffloadedToolResult("agent-1", "conv-123", "call_1"),
      );
      expect(kept).toBe(longOutput);
    });

    it("leaves the cut result alone when the run cannot read one back", async () => {
      const message = await toolMessageAfterRun([]);
      expect(message.content).not.toContain("retrieve_tool_result");
      expect(
        await Effect.runPromise(readOffloadedToolResult("agent-1", "conv-123", "call_1")),
      ).toBeUndefined();
    });
  });

  it("warns against the agent's max context tokens before compacting", async () => {
    const warningCalls: string[] = [];
    const trackingPresentationService = {
      ...mockPresentationService,
      presentWarning: (_name: string, msg: string) => {
        warningCalls.push(msg);
        return Effect.void;
      },
    };
    const trackingObserver = makeDefaultObserver(trackingPresentationService as any);

    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: { id: "c1", model: "gpt-4", content: "Hello world" },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const messages = [
      { role: "system" as const, content: "system prompt" },
      {
        role: "user" as const,
        content: "the quick brown fox jumps over the lazy dog. ".repeat(200),
      },
    ];
    const usedTokens = DEFAULT_TOKEN_COUNTER.countMessages(messages, {
      provider: "openai",
      modelId: "gpt-4",
    });
    // Sit at 75% of the ceiling: past the warn threshold, short of compaction.
    const maxContextTokens = Math.ceil(usedTokens / 0.75);

    const options = makeOptions();
    const agentWithCeiling = {
      ...options.agent,
      config: { ...options.agent.config, llm: { ...options.agent.config.llm, maxContextTokens } },
    } as any;

    await Effect.runPromise(
      executeAgentLoop(
        { ...options, agent: agentWithCeiling },
        makeRunContext({ messages: messages as any, agent: agentWithCeiling }),
        displayConfig,
        strategy,
        trackingObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    const pressureWarning = warningCalls.find((msg) => msg.includes("context "));
    expect(pressureWarning).toBeDefined();
    expect(pressureWarning).toContain(`${maxContextTokens.toLocaleString()} tokens`);
    expect(warningCalls.some((msg) => msg.includes("auto-compacting"))).toBe(false);
  });

  function longHistory(): ChatMessage[] {
    const filler = "the quick brown fox jumps over the lazy dog. ".repeat(40);
    return [
      { role: "system", content: "system prompt" },
      ...Array.from({ length: 24 }, (_, index) => ({
        role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `turn ${index}: ${filler}`,
      })),
    ];
  }

  it("shrinks the history and retries once when the provider says the prompt is too long", async () => {
    const seenLengths: number[] = [];
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages) => {
        seenLengths.push(messages.length);
        return seenLengths.length === 1
          ? Effect.fail(
              new LLMRequestError({
                provider: "openai",
                message: "prompt is too long",
                statusCode: 400,
                contextOverflow: true,
              }),
            )
          : Effect.succeed({
              completion: { id: "c2", model: "gpt-4", content: "fits now" },
              interrupted: false,
            });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    const summarizing: RecursiveRunner = () =>
      Effect.succeed({ content: "## Goal\nkeep going", conversationId: "s" } as AgentResponse);
    const { observer, calls } = recordingObserver();

    const response = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext({ model: UNCATALOGUED_MODEL, messages: longHistory() as any }),
        displayConfig,
        strategy,
        observer,
        summarizing,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(response.content).toBe("fits now");
    expect(calls).toContain("context-overflow:test-agent");
    expect(seenLengths[1]).toBeLessThan(seenLengths[0] ?? 0);
  });

  it("fails the run when the retry after an overflow is rejected too", async () => {
    let calls = 0;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () => {
        calls += 1;
        return Effect.fail(
          new LLMRequestError({
            provider: "openai",
            message: "prompt is too long",
            statusCode: 400,
            contextOverflow: true,
          }),
        );
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    const summarizing: RecursiveRunner = () =>
      Effect.succeed({ content: "## Goal\nkeep going", conversationId: "s" } as AgentResponse);

    await expect(
      Effect.runPromise(
        executeAgentLoop(
          makeOptions(),
          makeRunContext({ model: UNCATALOGUED_MODEL, messages: longHistory() as any }),
          displayConfig,
          strategy,
          defaultObserver,
          summarizing,
        ).pipe(Effect.provide(TestLayer)),
      ),
    ).rejects.toThrow("prompt is too long");
    expect(calls).toBe(2);
  });

  it("keeps the context warning for later when the request carrying it is rejected", async () => {
    const carriesWarning = (messages: readonly ChatMessage[]) =>
      messages.some((message) => /\d+% of the [\d,]+-token/.test(message.content ?? ""));
    const messages = longHistory();
    const usedTokens = DEFAULT_TOKEN_COUNTER.countMessages(messages, {
      provider: "openai",
      modelId: "gpt-4",
    });
    const maxContextTokens = Math.ceil(usedTokens / 0.75);
    const seenRequests: ConversationMessages[] = [];
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (requestMessages) => {
        seenRequests.push(requestMessages);
        if (seenRequests.length === 1) {
          return Effect.fail(
            new LLMRequestError({
              provider: "openai",
              message: "prompt is too long",
              statusCode: 400,
              contextOverflow: true,
            }),
          );
        }
        if (seenRequests.length === 2) {
          return Effect.succeed({
            completion: {
              id: "c2",
              model: "gpt-4",
              content: "",
              toolCalls: [
                {
                  id: "call_1",
                  type: "function" as const,
                  function: { name: "test_tool", arguments: "{}" },
                },
              ],
            },
            interrupted: false,
          });
        }
        return Effect.succeed({
          completion: { id: "c3", model: "gpt-4", content: "done" },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    const failingSummarizer: RecursiveRunner = () => Effect.fail(new Error("summarizer offline"));
    const options = makeOptions();
    const agentWithCeiling = {
      ...options.agent,
      config: { ...options.agent.config, llm: { ...options.agent.config.llm, maxContextTokens } },
    } as any;

    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mock(() =>
      Effect.succeed([
        {
          toolCallId: "call_1",
          name: "test_tool",
          result: "the quick brown fox jumps over the lazy dog. ".repeat(300),
          success: true,
        },
      ]),
    );
    try {
      await Effect.runPromise(
        executeAgentLoop(
          { ...options, agent: agentWithCeiling },
          makeRunContext({ messages: messages as any, agent: agentWithCeiling }),
          displayConfig,
          strategy,
          defaultObserver,
          failingSummarizer,
        ).pipe(Effect.provide(TestLayer)),
      );
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }

    expect(seenRequests).toHaveLength(3);
    expect(carriesWarning(seenRequests[0] ?? [])).toBe(true);
    expect(carriesWarning(seenRequests[1] ?? [])).toBe(false);
    expect(carriesWarning(seenRequests[2] ?? [])).toBe(true);
  });

  it("trims instead of failing the run when the summarizer fails", async () => {
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: { id: "c1", model: "gpt-4", content: "answered" },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    const failingSummarizer: RecursiveRunner = () => Effect.fail(new Error("summarizer offline"));
    const messages = longHistory();
    const usedTokens = DEFAULT_TOKEN_COUNTER.countMessages(messages, {
      provider: "openai",
      modelId: "gpt-4",
    });
    const options = makeOptions();
    const agentWithCeiling = {
      ...options.agent,
      config: {
        ...options.agent.config,
        llm: { ...options.agent.config.llm, maxContextTokens: Math.ceil(usedTokens / 0.9) },
      },
    } as any;
    const { observer, calls } = recordingObserver();

    const response = await Effect.runPromise(
      executeAgentLoop(
        { ...options, agent: agentWithCeiling },
        makeRunContext({ messages: messages as any, agent: agentWithCeiling }),
        displayConfig,
        strategy,
        observer,
        failingSummarizer,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(response.content).toBe("answered");
    expect(calls).toContain("compaction-unavailable:test-agent:summarizer offline");
    expect(calls.some((entry) => entry.startsWith("history-trimmed:"))).toBe(true);
  });

  it("warns the model once context passes the warn threshold", () => {
    expect(buildContextPressureMessage(6_000, 10_000)).toBeNull();
    const warning = buildContextPressureMessage(7_500, 10_000);
    expect(warning?.level).toBe("warning");
    expect(warning?.content).toContain("75%");
    expect(warning?.content).toContain("10,000");
  });

  it("escalates to critical once context passes 90%", () => {
    const message = buildContextPressureMessage(9_500, 10_000);
    expect(message?.level).toBe("critical");
    expect(message?.content).toContain("95%");
    expect(message?.role).toBe("user");
  });

  const postCompactionUsage = (currentTokens: number, maxTokens: number) => ({
    currentTokens,
    maxTokens,
    warnThresholdRatio: 0.7,
    compactThresholdRatio: 0.8,
  });

  it("tells the model to resume the original task after compaction", () => {
    const message = buildPostCompactionMessage(postCompactionUsage(4_000, 10_000));
    expect(message.content).toContain("CONTEXT COMPACTED");
    expect(message.role).toBe("user");
  });

  it("carries the context_info report for the post-compaction history", () => {
    const usage = postCompactionUsage(2_600, 10_000);
    const message = buildPostCompactionMessage(usage);
    expect(message.content).toContain(formatContextUsageReport(describeContextUsage(usage)));
  });

  it("omits the report when there is no budget to measure against", () => {
    const message = buildPostCompactionMessage(postCompactionUsage(2_600, 0));
    expect(message.content).toContain("CONTEXT COMPACTED");
    expect(message.content).not.toContain("%");
  });

  it("appends the run progress so the model does not re-cover already-read files", () => {
    const progress =
      "Work already done since the last compaction — do not redo it:\n- Files read/inspected: /ksyl/patches/cli__airgap.sh.patch";
    const message = buildPostCompactionMessage(postCompactionUsage(4_000, 10_000), progress);
    expect(message.content).toContain(progress);
    expect(buildPostCompactionMessage(postCompactionUsage(4_000, 10_000)).content).not.toContain(
      "do not redo it",
    );
  });

  it("appends the run progress even when there is no budget to measure against", () => {
    const message = buildPostCompactionMessage(postCompactionUsage(9_500, 0), "do not redo it");
    expect(message.content).toContain("do not redo it");
  });

  it("carries the context_info report for the history after tool results are cleared", () => {
    const usage = postCompactionUsage(5_200, 10_000);
    const message = buildPostClearMessage(usage, 3);
    expect(message?.role).toBe("user");
    expect(message?.content).toContain(formatContextUsageReport(describeContextUsage(usage)));
  });

  it("names how many outputs were replaced and the tool that reads one back", () => {
    const content = buildPostClearMessage(postCompactionUsage(5_200, 10_000), 3)?.content ?? "";
    expect(content).toContain("3 older tool outputs");
    expect(content).toContain("retrieve_tool_result");
    expect(content).not.toContain("CLEARED");
  });

  it("sends no post-clear report when there is no budget to measure against", () => {
    expect(buildPostClearMessage(postCompactionUsage(5_200, 0), 3)).toBeNull();
  });

  it("sends no post-clear report when no output was replaced", () => {
    expect(buildPostClearMessage(postCompactionUsage(5_200, 10_000), 0)).toBeNull();
  });

  it("returns no context nudge when there is no budget to measure against", () => {
    expect(buildContextPressureMessage(500, 0)).toBeNull();
  });

  it("holds the critical level until the configured compaction threshold", () => {
    const thresholds = { warnThresholdRatio: 0.8, compactThresholdRatio: 0.92 };
    expect(buildContextPressureMessage(9_100, 10_000, thresholds)?.level).toBe("warning");
    expect(buildContextPressureMessage(9_300, 10_000, thresholds)?.level).toBe("critical");
  });

  it("honors configured warn and compaction ratios", () => {
    const thresholds = { warnThresholdRatio: 0.5, compactThresholdRatio: 0.6 };

    expect(buildContextPressureMessage(4_500, 10_000, thresholds)).toBeNull();

    const warning = buildContextPressureMessage(5_500, 10_000, thresholds);
    expect(warning?.level).toBe("warning");
    expect(warning?.content).toContain("60%");
  });

  it("sends the context nudge to the model without persisting it in history", async () => {
    const seenMessages: ConversationMessages[] = [];
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages) => {
        seenMessages.push(messages);
        return Effect.succeed({
          completion: { id: "c1", model: "gpt-4", content: "Hello world" },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const messages = [
      { role: "system" as const, content: "system prompt" },
      {
        role: "user" as const,
        content: "the quick brown fox jumps over the lazy dog. ".repeat(200),
      },
    ];
    const usedTokens = DEFAULT_TOKEN_COUNTER.countMessages(messages, {
      provider: "openai",
      modelId: "gpt-4",
    });
    const maxContextTokens = Math.ceil(usedTokens / 0.75);

    const options = makeOptions();
    const agentWithCeiling = {
      ...options.agent,
      config: { ...options.agent.config, llm: { ...options.agent.config.llm, maxContextTokens } },
    } as any;

    const result = await Effect.runPromise(
      executeAgentLoop(
        { ...options, agent: agentWithCeiling },
        makeRunContext({ messages: messages as any, agent: agentWithCeiling }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    const sent = seenMessages[0] ?? [];
    const nudge = sent.find((message) => message.content?.includes("75%"));
    expect(nudge).toBeDefined();
    expect(nudge?.role).toBe("user");
    expect(result.content).toBe("Hello world");
  });

  it("sends the context warning on the first request past the threshold only", async () => {
    const seenMessages: ConversationMessages[] = [];
    let iteration = 0;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages) => {
        seenMessages.push(messages);
        iteration++;
        if (iteration === 1) {
          return Effect.succeed({
            completion: {
              id: "c1",
              model: "gpt-4",
              content: "",
              toolCalls: [
                {
                  id: "call_1",
                  type: "function" as const,
                  function: { name: "test_tool", arguments: "{}" },
                },
              ],
            },
            interrupted: false,
          });
        }
        return Effect.succeed({
          completion: { id: "c2", model: "gpt-4", content: "Hello world" },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const messages = [
      { role: "system" as const, content: "system prompt" },
      {
        role: "user" as const,
        content: "the quick brown fox jumps over the lazy dog. ".repeat(200),
      },
    ];
    const usedTokens = DEFAULT_TOKEN_COUNTER.countMessages(messages, {
      provider: "openai",
      modelId: "gpt-4",
    });
    const maxContextTokens = Math.ceil(usedTokens / 0.72);
    const warning = buildContextPressureMessage(usedTokens, maxContextTokens);
    expect(warning?.level).toBe("warning");

    const options = makeOptions();
    const agentWithCeiling = {
      ...options.agent,
      config: { ...options.agent.config, llm: { ...options.agent.config.llm, maxContextTokens } },
    } as any;

    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mock(() =>
      Effect.succeed([{ toolCallId: "call_1", name: "test_tool", result: "ok", success: true }]),
    );
    try {
      await Effect.runPromise(
        executeAgentLoop(
          { ...options, agent: agentWithCeiling },
          makeRunContext({ messages: messages as any, agent: agentWithCeiling }),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }

    const carriesWarning = (request: ConversationMessages | undefined) =>
      (request ?? []).some((message) =>
        message.content?.includes(`of the ${maxContextTokens.toLocaleString()}-token`),
      );
    expect(seenMessages).toHaveLength(2);
    expect(carriesWarning(seenMessages[0])).toBe(true);
    expect(carriesWarning(seenMessages[1])).toBe(false);
  });

  it("does not present a final response for an internal compaction run", async () => {
    const { observer, calls } = recordingObserver();
    let presented = 0;
    let completed = 0;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: true,
      getCompletion: () =>
        Effect.succeed({
          completion: { id: "c1", model: "gpt-4", content: "summary" },
          interrupted: false,
        }),
      presentResponse: () =>
        Effect.sync(() => {
          presented++;
        }),
      onComplete: () =>
        Effect.sync(() => {
          completed++;
        }),
      getRenderer: () => null,
    };

    await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ internal: true }),
        makeRunContext(),
        { ...displayConfig, showReasoning: true },
        strategy,
        observer,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(presented).toBe(0);
    expect(completed).toBe(0);
    expect(calls.filter((call) => call.startsWith("completion:"))).toEqual([]);
    expect(calls.filter((call) => call.startsWith("thinking:"))).toEqual([]);
  });

  it("does not trim a history that fits the model window", async () => {
    // Regression: the trim budget was a flat 50k while compaction fired at 80% of the
    // window, so on any model above ~62k trimming silently pre-empted compaction and
    // the run degraded to a sliding window that dropped the earliest turns.
    // Two iterations: trimming happens after the first LLM call, so only the second
    // call can observe whether history survived.
    await ensureGptEncoders();
    const seenMessages: ConversationMessages[] = [];
    let iteration = 0;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages) => {
        seenMessages.push(messages);
        iteration++;
        if (iteration === 1) {
          return Effect.succeed({
            completion: {
              id: "c1",
              model: "gpt-4o",
              content: "",
              toolCalls: [
                {
                  id: "call_1",
                  type: "function" as const,
                  function: { name: "test_tool", arguments: "{}" },
                },
              ],
            },
            interrupted: false,
          });
        }
        return Effect.succeed({
          completion: { id: "c2", model: "gpt-4o", content: "Hello world" },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const messages: any[] = [{ role: "system", content: "system prompt" }];
    for (let turn = 0; turn < 90; turn++) {
      messages.push({ role: "user", content: `question ${turn} ` + "detail ".repeat(400) });
      messages.push({ role: "assistant", content: `answer ${turn} ` + "finding ".repeat(400) });
    }
    // gpt-4o: a real 128k window, so the history below fits with room to spare.
    const model = "gpt-4o";
    const totalTokens = DEFAULT_TOKEN_COUNTER.countMessages(messages, {
      provider: "openai",
      modelId: model,
    });
    // Comfortably past the old 50k trim budget, well under 80% of the 128k window.
    expect(totalTokens).toBeGreaterThan(50_000);
    expect(totalTokens).toBeLessThan(128_000 * 0.8);

    const options = makeOptions();
    const agent = {
      ...options.agent,
      config: { ...options.agent.config, llm: { ...options.agent.config.llm, model } },
    } as any;

    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mock(() =>
      Effect.succeed([
        { toolCallId: "call_1", name: "test_tool", result: "output", success: true },
      ]),
    );

    try {
      await Effect.runPromise(
        executeAgentLoop(
          { ...options, agent },
          makeRunContext({ messages: messages as any, agent, model }),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }

    // The second call is the one that sees post-trim history.
    const sent = seenMessages[1] ?? [];
    expect(sent.length).toBeGreaterThan(0);
    // The earliest turn — the one carrying the task definition — must survive.
    expect(sent.some((message) => message.content?.includes("question 0"))).toBe(true);
  });

  it("should warn when iteration limit is reached", async () => {
    const warningCalls: string[] = [];
    const trackingPresentationService = {
      ...mockPresentationService,
      presentWarning: (_name: string, msg: string) => {
        warningCalls.push(msg);
        return Effect.void;
      },
    };
    const trackingObserver = makeDefaultObserver(trackingPresentationService as any);

    // Strategy that always returns tool calls (never finishes), each with fresh arguments so
    // the run is busy rather than looping.
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (_messages, iteration) =>
        Effect.succeed({
          completion: {
            id: "c1",
            model: "gpt-4",
            content: "",
            toolCalls: [
              {
                id: "call_1",
                type: "function" as const,
                function: { name: "test_tool", arguments: JSON.stringify({ page: iteration }) },
              },
            ],
          },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mock(() =>
      Effect.succeed([
        { toolCallId: "call_1", name: "test_tool", result: "output", success: true },
      ]),
    );

    const testLayer = Layer.mergeAll(
      Layer.succeed(LoggerServiceTag, mockLogger),
      Layer.succeed(PresentationServiceTag, trackingPresentationService as any),
      Layer.succeed(LLMServiceTag, mockLLMService),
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

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ maxIterations: 2 }),
        makeRunContext(),
        displayConfig,
        strategy,
        trackingObserver,
        runRecursive,
      ).pipe(Effect.provide(testLayer)),
    );

    expect(warningCalls.some((msg) => msg.includes("iteration limit reached"))).toBe(true);
    expect(result.iterationLimited).toBe(true);

    ToolExecutor.executeToolCalls = originalExecute;
  });

  it("warns at 50/70/90% of the iteration budget, once each, before the limit", async () => {
    const { observer, calls } = recordingObserver();

    // Never finishes, so the run runs out the full budget.
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (_messages, iteration) =>
        Effect.succeed({
          completion: {
            id: "c1",
            model: "gpt-4",
            content: "",
            toolCalls: [
              {
                id: "call_1",
                type: "function" as const,
                function: { name: "test_tool", arguments: JSON.stringify({ page: iteration }) },
              },
            ],
          },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mock(() =>
      Effect.succeed([
        { toolCallId: "call_1", name: "test_tool", result: "output", success: true },
      ]),
    );

    await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ maxIterations: 10 }),
        makeRunContext({ maxIterations: 10 }),
        displayConfig,
        strategy,
        observer,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    const pressure = calls.filter((call) => call.startsWith("pressure:"));
    expect(pressure).toEqual([
      "pressure:test-agent:5:10",
      "pressure:test-agent:7:10",
      "pressure:test-agent:9:10",
    ]);
    expect(calls).toContain("limit:test-agent:10");

    ToolExecutor.executeToolCalls = originalExecute;
  });

  it("skips iteration-pressure warnings on an unbounded run", async () => {
    const { observer, calls } = recordingObserver();
    // Finishes on the first answer: with an unlimited budget there is no pressure to report.
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: { id: "c1", model: "gpt-4", content: "done" },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ maxIterations: Infinity }),
        makeRunContext({ maxIterations: Infinity }),
        displayConfig,
        strategy,
        observer,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(calls.filter((call) => call.startsWith("pressure:"))).toEqual([]);
    expect(calls.filter((call) => call.startsWith("limit:"))).toEqual([]);
  });

  it("sends the initial plugin advisory only in the provider copy", async () => {
    let providerMessages: ConversationMessages | undefined;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages) => {
        providerMessages = messages;
        return Effect.succeed({
          completion: { id: "plugin-advisory", model: "gpt-4", content: "done" },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    const advisory = '[Skill routing advisory: consider loading "pdf".]';
    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext({ initialProviderAdvisory: advisory, maxIterations: 1 }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(providerMessages?.some((message) => message.content.includes(advisory))).toBe(true);
    expect(result.messages?.some((message) => message.content.includes(advisory))).toBe(false);
  });

  it("counts an interrupted request's cache usage with its reason", async () => {
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: {
            id: "c1",
            model: "gpt-4",
            content: "partial",
            usage: {
              promptTokens: 1000,
              completionTokens: 5,
              totalTokens: 1005,
              cacheReadTokens: 500,
            },
          },
          interrupted: true,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ maxIterations: 5 }),
        makeRunContext(),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(result.usage?.cacheHitRate).toBeCloseTo(0.5);
    expect(result.usage?.cacheMissReason).toBeDefined();
  });

  it("should handle interruption from strategy", async () => {
    let getCompletionCalls = 0;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () => {
        getCompletionCalls++;
        return Effect.succeed({
          completion: { id: "c1", model: "gpt-4", content: "partial" },
          interrupted: true,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const { observer, calls } = recordingObserver();

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ maxIterations: 5 }),
        makeRunContext(),
        displayConfig,
        strategy,
        observer,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(result.content).toBe("partial");
    // Interruption must fire the observer callback and stop the loop immediately
    // rather than continuing on to further iterations.
    expect(calls).toContain("interrupted:test-agent");
    expect(getCompletionCalls).toBe(1);
  });

  it("treats a tool-phase GenerationInterruptedError as a clean interrupt", async () => {
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: {
            id: "c1",
            model: "gpt-4",
            content: "",
            toolCalls: [
              {
                id: "call_1",
                type: "function" as const,
                function: { name: "test_tool", arguments: "{}" },
              },
            ],
          },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mock(() =>
      Effect.fail(new GenerationInterruptedError({ reason: "Tool execution interrupted by user" })),
    );

    const { observer, calls } = recordingObserver();

    try {
      const result = await Effect.runPromise(
        executeAgentLoop(
          makeOptions({ maxIterations: 5 }),
          makeRunContext(),
          displayConfig,
          strategy,
          observer,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );

      expect(calls).toContain("interrupted:test-agent");
      const toolMessage = result.messages?.find(
        (message) => message.role === "tool" && message.tool_call_id === "call_1",
      );
      expect(toolMessage).toBeDefined();
      expect(toolMessage?.content).toContain("stopped by the user");
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }
  });

  describe("a turn that fails", () => {
    const toolCallCompletion = {
      completion: {
        id: "c1",
        model: "gpt-4",
        content: "",
        toolCalls: [
          {
            id: "call_1",
            type: "function" as const,
            function: { name: "test_tool", arguments: "{}" },
          },
        ],
      },
      interrupted: false,
    };
    const timedOut = () =>
      new LLMRequestError({ provider: "ollama", message: "The operation timed out." });

    function strategyFailingAfter(successfulCompletions: number): CompletionStrategy {
      let calls = 0;
      return {
        shouldShowReasoning: false,
        getCompletion: () => {
          calls++;
          return calls <= successfulCompletions
            ? Effect.succeed(toolCallCompletion)
            : Effect.fail(timedOut());
        },
        presentResponse: () => Effect.void,
        onComplete: () => Effect.void,
        getRenderer: () => null,
      };
    }

    function runToFailure(
      strategy: CompletionStrategy,
      overrides: Partial<AgentRunnerOptions>,
    ): Promise<unknown> {
      return Effect.runPromise(
        executeAgentLoop(
          makeOptions({ maxIterations: 5, ...overrides }),
          makeRunContext(),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.flip, Effect.provide(TestLayer)) as Effect.Effect<unknown, never, never>,
      );
    }

    it("hands its transcript to onFailedTurn, tool calls and results included", async () => {
      const originalExecute = ToolExecutor.executeToolCalls;
      ToolExecutor.executeToolCalls = mock(() =>
        Effect.succeed([
          { toolCallId: "call_1", name: "test_tool", result: "output", success: true },
        ]),
      );
      let kept: readonly ChatMessage[] | undefined;

      try {
        const error = await runToFailure(strategyFailingAfter(1), {
          onFailedTurn: (messages) => {
            kept = messages;
          },
        });

        expect(error).toBeInstanceOf(LLMRequestError);
        expect(kept?.[0]).toEqual({ role: "user", content: "hello" });
        expect(
          kept?.some(
            (message) => message.role === "assistant" && message.tool_calls?.[0]?.id === "call_1",
          ),
        ).toBe(true);
        expect(
          kept?.some((message) => message.role === "tool" && message.tool_call_id === "call_1"),
        ).toBe(true);
      } finally {
        ToolExecutor.executeToolCalls = originalExecute;
      }
    });

    it("records the run's live taint on the failed transcript", async () => {
      const originalExecute = ToolExecutor.executeToolCalls;
      ToolExecutor.executeToolCalls = mock(() =>
        Effect.succeed([
          { toolCallId: "call_1", name: "test_tool", result: "output", success: true },
        ]),
      );
      const liveTaint = createEgressTaint();
      liveTaint.mark("a sub-agent's web_fetch");
      let kept: readonly ChatMessage[] | undefined;

      try {
        await Effect.runPromise(
          executeAgentLoop(
            makeOptions({
              maxIterations: 5,
              onFailedTurn: (messages) => {
                kept = messages;
              },
            }),
            makeRunContext({
              context: {
                agentId: "agent-1",
                conversationId: "conv-123",
                unrestrictedTools: true,
                egressTaint: liveTaint,
              },
            }),
            displayConfig,
            strategyFailingAfter(1),
            defaultObserver,
            runRecursive,
          ).pipe(Effect.flip, Effect.provide(TestLayer)) as Effect.Effect<unknown, never, never>,
        );

        expect(kept).toBeDefined();
        expect(createEgressTaint(kept).isTainted()).toBe(true);
      } finally {
        ToolExecutor.executeToolCalls = originalExecute;
      }
    });

    it("closes a tool call the failure left without a result", async () => {
      const originalExecute = ToolExecutor.executeToolCalls;
      ToolExecutor.executeToolCalls = mock(() => Effect.fail(timedOut()));
      let kept: readonly ChatMessage[] | undefined;

      try {
        await runToFailure(strategyFailingAfter(1), {
          onFailedTurn: (messages) => {
            kept = messages;
          },
        });

        const last = kept?.at(-1);
        expect(last?.role).toBe("tool");
        expect(last?.tool_call_id).toBe("call_1");
        expect(last?.content).toContain("the run failed");
      } finally {
        ToolExecutor.executeToolCalls = originalExecute;
      }
    });

    it("is not reported for an internal run", async () => {
      let reported = false;
      await runToFailure(strategyFailingAfter(0), {
        internal: true,
        onFailedTurn: () => {
          reported = true;
        },
      });

      expect(reported).toBe(false);
    });

    it("leaves a parked run's unanswered tool call unanswered", async () => {
      const originalExecute = ToolExecutor.executeToolCalls;
      ToolExecutor.executeToolCalls = mock(() =>
        Effect.fail(new RunParkRequested({ pending: {} as never })),
      );
      let reported = false;

      try {
        const error = await runToFailure(strategyFailingAfter(1), {
          onFailedTurn: () => {
            reported = true;
          },
        });

        expect(reported).toBe(false);
        expect(error).toBeInstanceOf(RunParkRequested);
        expect(
          (error as RunParkRequested).messages?.some((message) => message.role === "tool"),
        ).toBe(false);
      } finally {
        ToolExecutor.executeToolCalls = originalExecute;
      }
    });

    it("checkpoints the user's message before the first model call, before a batch that may change state, then each finished iteration", async () => {
      const originalExecute = ToolExecutor.executeToolCalls;
      ToolExecutor.executeToolCalls = mock(() =>
        Effect.succeed([
          { toolCallId: "call_1", name: "test_tool", result: "output", success: true },
        ]),
      );
      const checkpoints: (readonly ChatMessage[])[] = [];

      try {
        await runToFailure(strategyFailingAfter(1), {
          onCheckpoint: (messages) =>
            Effect.sync(() => {
              checkpoints.push(messages);
            }),
        });

        expect(checkpoints).toHaveLength(3);
        expect(checkpoints[0]).toEqual([{ role: "user", content: "hello" }]);
        expect(
          checkpoints[2]?.some(
            (message) => message.role === "tool" && message.tool_call_id === "call_1",
          ),
        ).toBe(true);
      } finally {
        ToolExecutor.executeToolCalls = originalExecute;
      }
    });

    it("leaves an interrupted-while-running answer for a mutating call when the process dies mid-batch", async () => {
      const originalExecute = ToolExecutor.executeToolCalls;
      ToolExecutor.executeToolCalls = mock(() => Effect.fail(new Error("process killed")));
      const checkpoints: (readonly ChatMessage[])[] = [];

      try {
        await runToFailure(strategyFailingAfter(1), {
          onCheckpoint: (messages) =>
            Effect.sync(() => {
              checkpoints.push(messages);
            }),
        });

        const beforeBatch = checkpoints.find((messages) =>
          messages.some((message) => message.role === "assistant" && message.tool_calls),
        );
        const answer = beforeBatch?.find(
          (message) => message.role === "tool" && message.tool_call_id === "call_1",
        );
        expect(answer?.content).toContain("Interrupted while running");
        expect(answer?.content).toContain("check the current state");
      } finally {
        ToolExecutor.executeToolCalls = originalExecute;
      }
    });

    it("keeps a withheld sibling's real answer in the pre-execution checkpoint, marking only the dispatched call interrupted", async () => {
      const proposalAndWrite = {
        completion: {
          id: "c1",
          model: "gpt-4",
          content: "",
          toolCalls: [
            {
              id: "call_1",
              type: "function" as const,
              function: { name: "propose_goal", arguments: "{}" },
            },
            {
              id: "call_2",
              type: "function" as const,
              function: { name: "write_file", arguments: "{}" },
            },
          ],
        },
        interrupted: false,
      };
      let calls = 0;
      const strategy: CompletionStrategy = {
        shouldShowReasoning: false,
        getCompletion: () => {
          calls++;
          return calls === 1 ? Effect.succeed(proposalAndWrite) : Effect.fail(timedOut());
        },
        presentResponse: () => Effect.void,
        onComplete: () => Effect.void,
        getRenderer: () => null,
      };
      const originalExecute = ToolExecutor.executeToolCalls;
      ToolExecutor.executeToolCalls = mock(() => Effect.fail(new Error("process killed")));
      const checkpoints: (readonly ChatMessage[])[] = [];

      try {
        await runToFailure(strategy, {
          onCheckpoint: (messages) =>
            Effect.sync(() => {
              checkpoints.push(messages);
            }),
        });

        const beforeBatch = checkpoints.find((messages) =>
          messages.some((message) => message.role === "assistant" && message.tool_calls),
        );
        const answerFor = (id: string) =>
          beforeBatch?.find((message) => message.role === "tool" && message.tool_call_id === id)
            ?.content;
        expect(answerFor("call_1")).toContain("Interrupted while running");
        expect(answerFor("call_2")).toContain("a goal was proposed in the same turn");
        expect(answerFor("call_2")).not.toContain("Interrupted while running");
      } finally {
        ToolExecutor.executeToolCalls = originalExecute;
      }
    });

    it("does not start a state-changing batch when its pre-execution checkpoint fails", async () => {
      const originalExecute = ToolExecutor.executeToolCalls;
      const execute = mock(() =>
        Effect.succeed([
          { toolCallId: "call_1", name: "test_tool", result: "output", success: true },
        ]),
      );
      ToolExecutor.executeToolCalls = execute;

      try {
        const error = await runToFailure(strategyFailingAfter(1), {
          onCheckpoint: (_messages, phase) =>
            phase === "pre-execution" ? Effect.fail(new Error("disk full")) : Effect.void,
        });

        expect(execute).not.toHaveBeenCalled();
        expect((error as Error).message).toContain("they were not run");
        expect((error as Error).message).toContain("disk full");
      } finally {
        ToolExecutor.executeToolCalls = originalExecute;
      }
    });

    it("keeps going when an iteration checkpoint fails", async () => {
      const originalExecute = ToolExecutor.executeToolCalls;
      const execute = mock(() =>
        Effect.succeed([
          { toolCallId: "call_1", name: "test_tool", result: "output", success: true },
        ]),
      );
      ToolExecutor.executeToolCalls = execute;

      try {
        const error = await runToFailure(strategyFailingAfter(1), {
          onCheckpoint: (_messages, phase) =>
            phase === "iteration" ? Effect.fail(new Error("disk full")) : Effect.void,
        });

        expect(execute).toHaveBeenCalledTimes(1);
        expect((error as Error).message).not.toContain("disk full");
      } finally {
        ToolExecutor.executeToolCalls = originalExecute;
      }
    });

    it("does not checkpoint an internal run", async () => {
      let checkpointed = false;
      await runToFailure(strategyFailingAfter(0), {
        internal: true,
        onCheckpoint: () =>
          Effect.sync(() => {
            checkpointed = true;
          }),
      });

      expect(checkpointed).toBe(false);
    });
  });

  it("should warn on empty response", async () => {
    const warningCalls: string[] = [];
    const trackingPresentationService = {
      ...mockPresentationService,
      presentWarning: (_name: string, msg: string) => {
        warningCalls.push(msg);
        return Effect.void;
      },
    };
    const trackingObserver = makeDefaultObserver(trackingPresentationService as any);

    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: { id: "c1", model: "gpt-4", content: "" },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const testLayer = Layer.mergeAll(
      Layer.succeed(LoggerServiceTag, mockLogger),
      Layer.succeed(PresentationServiceTag, trackingPresentationService as any),
      Layer.succeed(LLMServiceTag, mockLLMService),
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

    await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext(),
        displayConfig,
        strategy,
        trackingObserver,
        runRecursive,
      ).pipe(Effect.provide(testLayer)),
    );

    expect(warningCalls.some((msg) => msg.includes("empty response"))).toBe(true);
  });

  it("does not warn empty when the model produced reasoning but no content", async () => {
    const warningCalls: string[] = [];
    let presentedResponseContent = "";
    const trackingPresentationService = {
      ...mockPresentationService,
      presentWarning: (_name: string, msg: string) => {
        warningCalls.push(msg);
        return Effect.void;
      },
    };
    const trackingObserver = makeDefaultObserver(trackingPresentationService as any);

    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: {
            id: "c1",
            model: "llamacpp/qwen",
            content: "",
            reasoning: "the answer is 42",
          },
          interrupted: false,
        }),
      presentResponse: (_agentName, content) => {
        presentedResponseContent = content;
        return Effect.void;
      },
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const testLayer = Layer.mergeAll(
      Layer.succeed(LoggerServiceTag, mockLogger),
      Layer.succeed(PresentationServiceTag, trackingPresentationService as any),
      Layer.succeed(LLMServiceTag, mockLLMService),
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

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext(),
        displayConfig,
        strategy,
        trackingObserver,
        runRecursive,
      ).pipe(Effect.provide(testLayer)),
    );

    expect(warningCalls.some((msg) => msg.includes("empty response"))).toBe(false);
    // Reasoning text becomes the visible content for downstream consumers.
    expect(result.content).toBe("the answer is 42");
    expect(result.reasoning).toBe("the answer is 42");
    expect(presentedResponseContent).toBe("the answer is 42");
  });

  it("should record token usage from completions", async () => {
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: {
            id: "c1",
            model: "gpt-4",
            content: "Hello",
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext(),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(result.usage?.promptTokens).toBe(10);
    expect(result.usage?.completionTokens).toBe(5);
  });

  it("should set toolsDisabled when completion indicates it", async () => {
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: {
            id: "c1",
            model: "gpt-4",
            content: "No tools",
            toolsDisabled: true,
          },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext(),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(result.toolsDisabled).toBe(true);
    expect(result.iterationLimited).toBeUndefined();
  });

  it("warns once per run when tools are dropped, however many requests drop them", async () => {
    let call = 0;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.sync(() => {
          call += 1;
          return {
            completion:
              call === 1
                ? {
                    id: "c1",
                    model: "gpt-4",
                    content: "",
                    toolsDisabled: true,
                    toolCalls: [
                      {
                        id: "call_1",
                        type: "function" as const,
                        function: { name: "test_tool", arguments: "{}" },
                      },
                    ],
                  }
                : { id: "c2", model: "gpt-4", content: "done", toolsDisabled: true },
            interrupted: false,
          };
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mock(() =>
      Effect.succeed([
        { toolCallId: "call_1", name: "test_tool", result: "output", success: true },
      ]),
    );
    const { observer, calls } = recordingObserver();

    try {
      await Effect.runPromise(
        executeAgentLoop(
          makeOptions(),
          makeRunContext(),
          displayConfig,
          strategy,
          observer,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }

    expect(calls.filter((entry) => entry.startsWith("tools-disabled:"))).toHaveLength(1);
  });

  it("carries the final finish reason and flags an empty zero-token completion", async () => {
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: {
            id: "c1",
            model: "gpt-4",
            content: "",
            finishReason: "stop" as const,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext(),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(result.finishReason).toBe("stop");
    expect(result.emptyCompletion).toBe(true);
  });

  it("reports a cut-off final answer to the observer", async () => {
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: {
            id: "c1",
            model: "gpt-4",
            content: "half an answ",
            finishReason: "length" as const,
            usage: { promptTokens: 5, completionTokens: 4096, totalTokens: 4101 },
          },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    const { observer, calls } = recordingObserver();

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext(),
        displayConfig,
        strategy,
        observer,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(result.finishReason).toBe("length");
    expect(result.emptyCompletion).toBeUndefined();
    expect(
      calls.some((entry) => entry.startsWith("incomplete:") && entry.endsWith(":length")),
    ).toBe(true);
  });

  it("returns usage from runMetrics and omits costUSD when pricing metadata is unavailable", async () => {
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: {
            id: "c1",
            model: "gpt-4",
            content: "Final answer",
            usage: { promptTokens: 42, completionTokens: 17, totalTokens: 59 },
          },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        // Use a provider/model combo absent from models.dev so pricing metadata
        // resolves to undefined deterministically, without depending on network access.
        makeRunContext({
          provider: "test-provider" as AgentRunContext["provider"],
          model: "totally-fake-model-xyz",
        }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(result.usage).toMatchObject({ promptTokens: 42, completionTokens: 17, requests: 1 });
    expect(result.usage?.cacheHitRate).toBeUndefined();
    expect(result.costUSD).toBeUndefined();
    expect(result.messages).toBeDefined();
  });

  it("emits onThinking and onCompletion through the observer for a simple completion", async () => {
    const { observer, calls } = recordingObserver();
    const strategy: CompletionStrategy = {
      shouldShowReasoning: true,
      getCompletion: () =>
        Effect.succeed({
          completion: { id: "c1", model: "gpt-4", content: "Hello world" },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext(),
        displayConfig,
        strategy,
        observer,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(calls).toContain("thinking:test-agent:true");
    expect(calls).toContain("completion:test-agent");
  });

  it("stores reasoning parts on the assistant message in conversation history", async () => {
    const { observer } = recordingObserver();
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: {
            id: "c1",
            model: "gpt-4",
            content: "Final answer",
            reasoningParts: [
              {
                text: "chain of thought",
                provider: "openai",
                providerOptions: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc" } },
              },
            ],
          },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext(),
        displayConfig,
        strategy,
        observer,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    const assistantMessage = result.messages?.find((message) => message.role === "assistant");
    expect(assistantMessage?.reasoning_parts).toEqual([
      {
        text: "chain of thought",
        provider: "openai",
        providerOptions: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc" } },
      },
    ]);
  });
});

describe("buildBudgetPressureMessage", () => {
  it("returns null below 50%", () => {
    expect(buildBudgetPressureMessage(10, 60)).toBeNull();
    expect(buildBudgetPressureMessage(29, 60)).toBeNull();
  });

  it("returns a notice at exactly 50% naming the remaining count", () => {
    const msg = buildBudgetPressureMessage(30, 60);
    expect(msg).not.toBeNull();
    expect(msg?.content).toContain("BUDGET NOTICE");
    expect(msg?.content).toContain("50%");
    expect(msg?.content).toContain("30 iterations left");
    expect(msg?.content).toContain("hard stop");
  });

  it("returns caution message at 70%", () => {
    const msg = buildBudgetPressureMessage(42, 60);
    expect(msg).not.toBeNull();
    expect(msg?.content).toContain("70%");
    expect(msg?.content).toContain("consolidat");
    expect(msg?.content).toContain("18 iterations left");
  });

  it("returns critical message at 90%", () => {
    const msg = buildBudgetPressureMessage(54, 60);
    expect(msg).not.toBeNull();
    expect(msg?.content).toContain("CRITICAL");
    expect(msg?.content).toContain("NOW");
    expect(msg?.content).toContain("6 iterations left");
  });

  it("repeats the critical message while still at 90%+ (tiers are cumulative)", () => {
    // The ksyl failure mode: one 90% nudge, then silence. Every iteration after
    // the 90% line must keep telling the model it is out of budget.
    for (const iteration of [54, 55, 56, 58, 59]) {
      expect(buildBudgetPressureMessage(iteration, 60)?.content).toContain("CRITICAL");
    }
  });

  it("singularizes the remaining count at one iteration left", () => {
    const msg = buildBudgetPressureMessage(59, 60);
    expect(msg?.content).toContain("only 1 iteration left");
  });
});

describe("buildTimeBudgetPressureMessage", () => {
  const thirtyMinutes = 30 * 60_000;

  it("returns null below 50% elapsed", () => {
    expect(buildTimeBudgetPressureMessage(0, thirtyMinutes)).toBeNull();
    expect(buildTimeBudgetPressureMessage(14 * 60_000, thirtyMinutes)).toBeNull();
  });

  it("returns a notice at 50% elapsed", () => {
    const msg = buildTimeBudgetPressureMessage(15 * 60_000, thirtyMinutes);
    expect(msg?.content).toContain("TIME NOTICE");
    expect(msg?.content).toContain("halfway");
  });

  it("returns a warning at 80% elapsed", () => {
    const msg = buildTimeBudgetPressureMessage(24 * 60_000, thirtyMinutes);
    expect(msg?.content).toContain("TIME WARNING");
    expect(msg?.content).toContain("consolidat");
  });

  it("returns critical at 90% elapsed", () => {
    const msg = buildTimeBudgetPressureMessage(27 * 60_000, thirtyMinutes);
    expect(msg?.content).toContain("TIME CRITICAL");
    expect(msg?.content).toContain("NOW");
  });

  it("returns null for a non-positive budget", () => {
    expect(buildTimeBudgetPressureMessage(1000, 0)).toBeNull();
  });
});

describe("buildTokenBudgetPressureMessage", () => {
  const maxTokens = 100_000;

  it("returns null below 50% used", () => {
    expect(buildTokenBudgetPressureMessage(0, maxTokens)).toBeNull();
    expect(buildTokenBudgetPressureMessage(49_000, maxTokens)).toBeNull();
  });

  it("returns a notice at 50% used", () => {
    const msg = buildTokenBudgetPressureMessage(50_000, maxTokens);
    expect(msg?.content).toContain("TOKEN NOTICE");
    expect(msg?.content).toContain("halfway");
    expect(msg?.content).toContain("50,000/100,000 tokens used");
  });

  it("returns a warning at 80% used", () => {
    const msg = buildTokenBudgetPressureMessage(80_000, maxTokens);
    expect(msg?.content).toContain("TOKEN WARNING");
    expect(msg?.content).toContain("consolidat");
  });

  it("returns critical at 90% used", () => {
    const msg = buildTokenBudgetPressureMessage(90_000, maxTokens);
    expect(msg?.content).toContain("TOKEN CRITICAL");
    expect(msg?.content).toContain("NOW");
  });

  it("returns null for a non-positive budget", () => {
    expect(buildTokenBudgetPressureMessage(1000, 0)).toBeNull();
  });
});

describe("buildCostBudgetPressureMessage", () => {
  const maxCostUSD = 1;

  it("returns null below 50% spent", () => {
    expect(buildCostBudgetPressureMessage(0, maxCostUSD)).toBeNull();
    expect(buildCostBudgetPressureMessage(0.49, maxCostUSD)).toBeNull();
  });

  it("returns a notice at 50% spent", () => {
    const msg = buildCostBudgetPressureMessage(0.5, maxCostUSD);
    expect(msg?.content).toContain("COST NOTICE");
    expect(msg?.content).toContain("halfway");
    expect(msg?.content).toContain("$0.5000/$1.0000 spent");
  });

  it("returns a warning at 80% spent", () => {
    const msg = buildCostBudgetPressureMessage(0.8, maxCostUSD);
    expect(msg?.content).toContain("COST WARNING");
    expect(msg?.content).toContain("consolidat");
  });

  it("returns critical at 90% spent", () => {
    const msg = buildCostBudgetPressureMessage(0.9, maxCostUSD);
    expect(msg?.content).toContain("COST CRITICAL");
    expect(msg?.content).toContain("NOW");
  });

  it("returns null for a non-positive budget", () => {
    expect(buildCostBudgetPressureMessage(0.01, 0)).toBeNull();
  });
});

function tc(name: string, args: Record<string, unknown> = {}): TrackedToolCall {
  return { name, arguments: JSON.stringify(args) };
}

describe("detectMeltdown", () => {
  it("returns false with fewer than 10 calls", () => {
    const calls = Array.from({ length: 3 }, () => tc("web_search", { query: "foo" }));
    expect(detectMeltdown(calls)).toBe(false);
  });

  it("returns false with diverse tool names and arguments", () => {
    const calls: TrackedToolCall[] = [
      tc("web_search", { query: "topic A" }),
      tc("web_fetch", { url: "https://a.com" }),
      tc("web_search", { query: "topic B" }),
      tc("web_fetch", { url: "https://b.com" }),
      tc("write_file", { path: "out.txt" }),
      tc("web_search", { query: "topic C" }),
      tc("web_fetch", { url: "https://c.com" }),
      tc("spawn_subagent", { task: "summarise" }),
      tc("web_search", { query: "topic D" }),
      tc("web_fetch", { url: "https://d.com" }),
    ];
    expect(detectMeltdown(calls)).toBe(false);
  });

  it("returns false for two tools alternating with different arguments each time", () => {
    // Simulates a legitimate web_search → web_fetch research loop where every
    // call has unique arguments — previously a false positive under name-only check.
    const calls: TrackedToolCall[] = Array.from({ length: 10 }, (_, index) =>
      index % 2 === 0
        ? tc("web_search", { query: `query ${index}` })
        : tc("web_fetch", { url: `https://example.com/${index}` }),
    );
    expect(detectMeltdown(calls)).toBe(false);
  });

  it("returns true when the same name+arguments pair is repeated throughout the window", () => {
    const calls: TrackedToolCall[] = [
      ...Array(9).fill(tc("web_search", { query: "same query" })),
      tc("web_fetch", { url: "https://example.com" }),
    ];
    expect(detectMeltdown(calls)).toBe(true);
  });

  it("returns true when two tools alternate with identical arguments each time", () => {
    // The agent alternates but is making the exact same calls — genuine loop.
    const calls: TrackedToolCall[] = Array.from({ length: 10 }, (_, index) =>
      index % 2 === 0
        ? tc("web_search", { query: "stuck query" })
        : tc("web_fetch", { url: "https://stuck.com" }),
    );
    expect(detectMeltdown(calls)).toBe(true);
  });

  it("uses only the last 10 calls for the window", () => {
    const diverse = Array.from({ length: 20 }, (_, index) =>
      tc("web_search", { query: `unique ${index}` }),
    );
    const meltdown = Array(10).fill(tc("web_search", { query: "stuck" })) as TrackedToolCall[];
    expect(detectMeltdown([...diverse, ...meltdown])).toBe(true);
  });
});

// qwen3.6:27b advertises 262144 tokens, but the Ollama host that serves it runs a
// smaller runtime window. Accounting against the advertised number defers compaction
// past the point the server starts silently dropping the middle of the conversation.
describe("executeAgentLoop context window accounting", () => {
  const MODEL_MAX_TOKENS = 262144;
  const PINNED_CONTEXT_WINDOW = 131072;

  const modelsDevCatalog = {
    ollama: {
      models: {
        "qwen3.6:27b": {
          name: "Qwen3.6 27B",
          limit: { context: MODEL_MAX_TOKENS },
          tool_call: true,
        },
      },
    },
  };

  const originalJazzHome = process.env["JAZZ_HOME"];
  const originalOffline = process.env["JAZZ_OFFLINE"];

  // Offline is forced here rather than inherited: the client fetches models.dev first
  // and only falls back to the snapshot when the fetch fails, so a runner with network
  // would resolve the real catalog — which carries no ollama provider at all.
  function seedCatalog(catalog: unknown): void {
    const jazzHome = process.env["JAZZ_HOME"];
    if (jazzHome === undefined) {
      throw new Error("JAZZ_HOME is not set for this test");
    }
    writeFileSync(join(jazzHome, "cache", "models-dev.json"), JSON.stringify(catalog));
    clearModelsDevCache();
  }

  beforeEach(() => {
    const jazzHome = mkdtempSync(join(tmpdir(), "jazz-agent-loop-test-"));
    mkdirSync(join(jazzHome, "cache"), { recursive: true });
    process.env["JAZZ_HOME"] = jazzHome;
    process.env["JAZZ_OFFLINE"] = "1";
    seedCatalog(modelsDevCatalog);
  });

  afterEach(() => {
    clearModelsDevCache();
    if (originalJazzHome === undefined) {
      delete process.env["JAZZ_HOME"];
    } else {
      process.env["JAZZ_HOME"] = originalJazzHome;
    }
    if (originalOffline === undefined) {
      delete process.env["JAZZ_OFFLINE"];
    } else {
      process.env["JAZZ_OFFLINE"] = originalOffline;
    }
  });

  // ~500k characters ≈ 143k tokens at qwen's 3.5 chars/token: over 80% of the pinned
  // 131072 window, comfortably under 80% of the advertised 262144 one.
  function longHistory(): { role: "user" | "assistant"; content: string }[] {
    return [
      { role: "user" as const, content: "system" },
      ...Array.from({ length: 40 }, (_, index) => ({
        role: index % 2 === 0 ? ("assistant" as const) : ("user" as const),
        content: `turn ${index} `.padEnd(12500, "x"),
      })),
    ];
  }

  function ollamaAgent(numCtx?: number): unknown {
    return {
      id: "agent-1",
      name: "local-agent",
      config: {
        persona: "default",
        llm: {
          provider: "ollama",
          model: "qwen3.6:27b",
          reasoningEffort: "medium",
          ...(numCtx !== undefined && { numCtx }),
        },
      },
    };
  }

  function runWithHistory(numCtx?: number): Promise<{ compactions: number }> {
    let compactions = 0;
    const countingRunRecursive: RecursiveRunner = () =>
      Effect.sync(() => {
        compactions++;
        return { content: "summary of earlier turns", conversationId: "id" } as AgentResponse;
      });

    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: { id: "c1", model: "qwen3.6:27b", content: "done" },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    return Effect.runPromise(
      executeAgentLoop(
        makeOptions({ agent: ollamaAgent(numCtx) as AgentRunnerOptions["agent"] }),
        makeRunContext({
          provider: "ollama",
          model: "qwen3.6:27b",
          agent: ollamaAgent(numCtx) as AgentRunContext["agent"],
          messages: longHistory() as AgentRunContext["messages"],
        }),
        displayConfig,
        strategy,
        defaultObserver,
        countingRunRecursive,
      ).pipe(Effect.provide(TestLayer)),
    ).then(() => ({ compactions }));
  }

  it("compacts against the pinned num_ctx rather than the advertised model maximum", async () => {
    const { compactions } = await runWithHistory(PINNED_CONTEXT_WINDOW);
    expect(compactions).toBeGreaterThan(0);
  });

  // PROTECTED_TOOL_CYCLES + 1 read cycles, so exactly the first result is old enough to clear.
  function toolHistory(resultChars: number): ChatMessage[] {
    const messages: ChatMessage[] = [
      { role: "system", content: "system" },
      { role: "user", content: "go" },
    ];
    for (let cycle = 0; cycle <= PROTECTED_TOOL_CYCLES; cycle++) {
      const id = `call_${cycle}`;
      messages.push({
        role: "assistant",
        content: "",
        tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }],
      } as ChatMessage);
      messages.push({
        role: "tool",
        tool_call_id: id,
        content: (cycle === 0 ? "oldest " : "recent ").padEnd(resultChars, "x"),
      } as ChatMessage);
    }
    messages.push({ role: "user", content: "now decide" });
    return messages;
  }

  async function toolResultsSeenByModel(resultChars: number, numCtx?: number): Promise<string[]> {
    let seen: ConversationMessages | undefined;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages) => {
        seen ??= messages;
        return Effect.succeed({
          completion: { id: "c1", model: "qwen3.6:27b", content: "done" },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ agent: ollamaAgent(numCtx) as AgentRunnerOptions["agent"] }),
        makeRunContext({
          provider: "ollama",
          model: "qwen3.6:27b",
          agent: ollamaAgent(numCtx) as AgentRunContext["agent"],
          messages: toolHistory(resultChars) as AgentRunContext["messages"],
        }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );
    return (seen ?? [])
      .filter((message) => message.role === "tool")
      .map((message) => message.content ?? "");
  }

  it("leaves every tool result verbatim while the window is under the clear threshold", async () => {
    // 6 × 20k chars ≈ 34k tokens: about 13% of the advertised window. Nothing is under pressure,
    // so the evidence the model read six cycles ago is still there when it decides.
    const results = await toolResultsSeenByModel(20_000);
    expect(results).toHaveLength(PROTECTED_TOOL_CYCLES + 1);
    expect(results[0]).toStartWith("oldest ");
  });

  it("stubs only results older than the protected cycles once past the clear threshold", async () => {
    // The same 34k tokens against a pinned 60k window is ~57%: over the clear line, under compaction.
    const results = await toolResultsSeenByModel(20_000, 60_000);
    expect(results).toHaveLength(PROTECTED_TOOL_CYCLES + 1);
    expect(results[0]).toStartWith("[tool result");
    for (const recent of results.slice(1)) {
      expect(recent).toStartWith("recent ");
    }
  });

  async function clearRunRequestAndHistory(
    resultChars: number,
    numCtx?: number,
  ): Promise<{ sent: readonly ChatMessage[]; history: readonly ChatMessage[] }> {
    let sent: ConversationMessages | undefined;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages) => {
        sent ??= messages;
        return Effect.succeed({
          completion: { id: "c1", model: "qwen3.6:27b", content: "done" },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ agent: ollamaAgent(numCtx) as AgentRunnerOptions["agent"] }),
        makeRunContext({
          provider: "ollama",
          model: "qwen3.6:27b",
          agent: ollamaAgent(numCtx) as AgentRunContext["agent"],
          messages: toolHistory(resultChars) as AgentRunContext["messages"],
        }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );
    return { sent: sent ?? [], history: result.messages ?? [] };
  }

  const carriesUsageReport = (message: ChatMessage) =>
    message.content?.includes("remainingTokens:") === true;

  it("sends the fresh usage report with the request after a clear, never into history", async () => {
    // ~57% of a pinned 60k window: over the clear line, and under the warn line once cleared.
    const { sent, history } = await clearRunRequestAndHistory(20_000, 60_000);
    expect(sent.some(carriesUsageReport)).toBe(true);
    expect(history.some(carriesUsageReport)).toBe(false);
  });

  it("sends no usage report when nothing was cleared", async () => {
    const { sent } = await clearRunRequestAndHistory(20_000);
    expect(sent.some(carriesUsageReport)).toBe(false);
  });

  it("leaves the live figure to the pressure warning when a clear stays over the warn line", async () => {
    // ~34k tokens against 38k clears the oldest result and lands near 75%: warned, not compacted.
    const { sent } = await clearRunRequestAndHistory(20_000, 38_000);
    expect(sent.some((message) => /\d+% of the [\d,]+-token/.test(message.content ?? ""))).toBe(
      true,
    );
    expect(sent.some(carriesUsageReport)).toBe(false);
  });

  it("tells the model to resume the original task after mid-run compaction", async () => {
    const seenMessages: ConversationMessages[] = [];
    let compactions = 0;
    const countingRunRecursive: RecursiveRunner = () =>
      Effect.sync(() => {
        compactions++;
        return { content: "summary of earlier turns", conversationId: "id" } as AgentResponse;
      });

    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages) => {
        seenMessages.push(messages);
        return Effect.succeed({
          completion: { id: "c1", model: "qwen3.6:27b", content: "continuing the task" },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions({
          agent: ollamaAgent(PINNED_CONTEXT_WINDOW) as AgentRunnerOptions["agent"],
        }),
        makeRunContext({
          provider: "ollama",
          model: "qwen3.6:27b",
          agent: ollamaAgent(PINNED_CONTEXT_WINDOW) as AgentRunContext["agent"],
          messages: longHistory() as AgentRunContext["messages"],
        }),
        displayConfig,
        strategy,
        defaultObserver,
        countingRunRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(compactions).toBeGreaterThan(0);
    const sent = seenMessages[0] ?? [];
    const resume = sent.find((message) => message.content?.includes("CONTEXT COMPACTED"));
    expect(resume).toBeDefined();
    expect(resume?.role).toBe("user");
    expect(sent.some((message) => message.content?.includes("CONTEXT CRITICAL"))).toBe(false);
    expect(sent.some((message) => message.content?.includes("Write your final output NOW"))).toBe(
      false,
    );
    expect(result.messages?.some((message) => message.content?.includes("CONTEXT COMPACTED"))).toBe(
      false,
    );
    expect(result.content).toBe("continuing the task");
  });

  it("tells the model its new context usage when the history was compacted before the run", async () => {
    const seenMessages: ConversationMessages[] = [];
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages) => {
        seenMessages.push(messages);
        return Effect.succeed({
          completion: { id: "c1", model: "qwen3.6:27b", content: "done" },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    await Effect.runPromise(
      executeAgentLoop(
        makeOptions({
          agent: ollamaAgent(PINNED_CONTEXT_WINDOW) as AgentRunnerOptions["agent"],
          historyCompacted: true,
        }),
        makeRunContext({
          provider: "ollama",
          model: "qwen3.6:27b",
          agent: ollamaAgent(PINNED_CONTEXT_WINDOW) as AgentRunContext["agent"],
          messages: toolHistory(100) as AgentRunContext["messages"],
        }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    const notice = seenMessages[0]?.find((message) =>
      message.content?.includes("CONTEXT COMPACTED"),
    );
    expect(notice?.content).toContain("compactsAtPercent:");
  });

  it("does not compact a history that genuinely fits the window", async () => {
    const { compactions } = await runWithHistory(MODEL_MAX_TOKENS);
    expect(compactions).toBe(0);
  });

  // models.dev carries no ollama provider, so every ollama model resolves to the
  // unknown-model placeholder (128k). Treating that as a ceiling would silently shrink
  // a window the user pinned and the server was configured to serve.
  it("honours a pinned window larger than the placeholder when nothing knows the model", async () => {
    seedCatalog({});

    const { compactions } = await runWithHistory(200000);
    expect(compactions).toBe(0);
  });

  it("tells the user when a local agent pins no window", async () => {
    const { observer, calls } = recordingObserver();
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: { id: "c1", model: "qwen3.6:27b", content: "done" },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ agent: ollamaAgent() as AgentRunnerOptions["agent"] }),
        makeRunContext({
          provider: "ollama",
          model: "qwen3.6:27b",
          agent: ollamaAgent() as AgentRunContext["agent"],
        }),
        displayConfig,
        strategy,
        observer,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    expect(calls).toContain("context-window-unknown:local-agent");
  });
});

describe("executeAgentLoop cost and token caps", () => {
  // Each iteration calls one tool; the mocked executor drives cost through the same
  // recordChildCost path a real sub-agent tool uses. This deliberately avoids the real
  // models-dev pricing lookup (a process-wide in-memory cache — see models-dev.ts — that
  // a concurrently-running test file could otherwise repopulate mid-test) so the cap
  // arithmetic is exercised without any dependency on shared global state or network.
  type ExecuteToolCallsArgs = Parameters<typeof ToolExecutor.executeToolCalls>;
  type ExecuteToolCallsToolCalls = ExecuteToolCallsArgs[0];
  type ExecuteToolCallsContext = ExecuteToolCallsArgs[1];

  function toolLoopStrategy(usage: { promptTokens: number; completionTokens: number }): {
    strategy: CompletionStrategy;
    calls: () => number;
  } {
    let call = 0;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () => {
        call++;
        return Effect.succeed({
          completion: {
            id: `c${call}`,
            model: "gpt-4",
            content: "",
            usage: { ...usage, totalTokens: usage.promptTokens + usage.completionTokens },
            toolCalls: [
              {
                id: `call_${call}`,
                type: "function" as const,
                function: { name: "test_tool", arguments: "{}" },
              },
            ],
          },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    return { strategy, calls: () => call };
  }

  function mockToolExecutor(
    handler: (
      toolCalls: ExecuteToolCallsToolCalls,
      context: ExecuteToolCallsContext,
    ) => ReturnType<typeof ToolExecutor.executeToolCalls>,
  ): typeof ToolExecutor.executeToolCalls {
    return mock(handler);
  }

  function succeedWithToolResults(toolCalls: ExecuteToolCallsToolCalls) {
    return Effect.succeed(
      toolCalls.map((tc) => ({
        toolCallId: tc.id,
        name: "test_tool",
        result: "output",
        success: true,
      })),
    );
  }

  function mockToolExecutorRecordingChildCost(costPerCall: number) {
    return mockToolExecutor((toolCalls, context) => {
      context.recordChildCost?.(costPerCall);
      return succeedWithToolResults(toolCalls);
    });
  }

  it("stops early and reports costCapped once cumulative spend crosses maxCostUSD", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mockToolExecutorRecordingChildCost(0.2);

    const { strategy, calls } = toolLoopStrategy({ promptTokens: 10, completionTokens: 10 });

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ maxIterations: 10 }),
        makeRunContext({ maxIterations: 10, maxCostUSD: 0.15 }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    ToolExecutor.executeToolCalls = originalExecute;

    // One working call, then the tool-less final answer.
    expect(calls()).toBe(2);
    expect(result.costCapped).toBe(true);
    expect(result.costUSD).toBeGreaterThanOrEqual(0.15);
  });

  it("runs normally when cumulative spend stays under maxCostUSD", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mockToolExecutorRecordingChildCost(0.01);

    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: {
            id: "c1",
            model: "gpt-4",
            content: "done",
            usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
          },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext({ maxCostUSD: 1 }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    ToolExecutor.executeToolCalls = originalExecute;

    expect(result.content).toBe("done");
    expect(result.costCapped).toBeUndefined();
  });

  it("never caps a run whose spend is unknown even with maxCostUSD set", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    // No usage tokens and no recorded child cost: computeRunCost never resolves a costUSD
    // (own tokens are zero, childCostUSD stays zero) — the cap must never guess-abort a
    // run it cannot verify the spend of.
    ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) =>
      succeedWithToolResults(toolCalls),
    );

    const { strategy, calls } = toolLoopStrategy({ promptTokens: 0, completionTokens: 0 });

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ maxIterations: 3 }),
        makeRunContext({ maxIterations: 3, maxCostUSD: 0.0001 }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    ToolExecutor.executeToolCalls = originalExecute;

    // Three working calls, then the tool-less final answer at the iteration limit.
    expect(calls()).toBe(4);
    expect(result.costCapped).toBeUndefined();
  });

  it("stops early and reports tokenCapped once cumulative tokens cross maxTokens", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) =>
      succeedWithToolResults(toolCalls),
    );

    const { strategy, calls } = toolLoopStrategy({ promptTokens: 100, completionTokens: 100 });

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ maxIterations: 10 }),
        makeRunContext({ maxIterations: 10, maxTokens: 150 }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    ToolExecutor.executeToolCalls = originalExecute;

    // One working call, then the tool-less final answer.
    expect(calls()).toBe(2);
    expect(result.tokenCapped).toBe(true);
  });

  it("stops on maxOutputTokens counting only completion tokens, never the prompt", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) =>
      succeedWithToolResults(toolCalls),
    );

    const { strategy, calls } = toolLoopStrategy({ promptTokens: 10_000, completionTokens: 100 });

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ maxIterations: 10 }),
        makeRunContext({ maxIterations: 10, maxOutputTokens: 150 }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    ToolExecutor.executeToolCalls = originalExecute;

    // Two working calls write 200 tokens, crossing 150; then the tool-less final answer.
    expect(calls()).toBe(3);
    expect(result.tokenCapped).toBe(true);
  });

  it("stops early and reports durationCapped once elapsed time crosses maxDurationMs", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) =>
      succeedWithToolResults(toolCalls),
    );

    // maxDurationMs: 0 means the budget is already exhausted from the first check —
    // elapsed time is never negative — so this trips deterministically on iteration 1
    // without needing a sleep, fake timers, or relying on timer-resolution granularity.
    const { strategy, calls } = toolLoopStrategy({ promptTokens: 10, completionTokens: 10 });

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ maxIterations: 10 }),
        makeRunContext({ maxIterations: 10, maxDurationMs: 0 }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    ToolExecutor.executeToolCalls = originalExecute;

    expect(calls()).toBe(1);
    expect(result.durationCapped).toBe(true);
  });

  it("keeps running when time granted after the start covers the elapsed time", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) =>
      succeedWithToolResults(toolCalls),
    );
    const durationExtension = createDurationExtension();
    durationExtension.add(30 * 60_000);
    const { strategy } = toolLoopStrategy({ promptTokens: 10, completionTokens: 10 });

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ maxIterations: 3 }),
        makeRunContext({ maxIterations: 3, maxDurationMs: 0, durationExtension }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    ToolExecutor.executeToolCalls = originalExecute;

    expect(result.durationCapped).toBeUndefined();
  });

  it("marks the extension closed once time stops the run, so a later grant is refused", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) =>
      succeedWithToolResults(toolCalls),
    );
    const durationExtension = createDurationExtension();
    const { strategy } = toolLoopStrategy({ promptTokens: 10, completionTokens: 10 });

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ maxIterations: 10 }),
        makeRunContext({ maxIterations: 10, maxDurationMs: 0, durationExtension }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    ToolExecutor.executeToolCalls = originalExecute;

    expect(result.durationCapped).toBe(true);
    expect(durationExtension.closed()).toBe(true);
  });

  it("honors time granted while the run is working, before its work time runs out", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) =>
      succeedWithToolResults(toolCalls),
    );
    const durationExtension = createDurationExtension();
    const slowStrategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.gen(function* () {
          durationExtension.add(30 * 60_000);
          yield* Effect.sleep(Duration.millis(200));
          return {
            completion: {
              id: "c1",
              model: "gpt-4",
              content: "done",
              usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
            },
            interrupted: false,
          };
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext({ maxDurationMs: 100, durationExtension }),
        displayConfig,
        slowStrategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    ToolExecutor.executeToolCalls = originalExecute;

    expect(result.content).toBe("done");
    expect(result.durationCapped).toBeUndefined();
    expect(durationExtension.closed()).toBe(false);
  });

  it("runs normally when elapsed time stays under maxDurationMs", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) =>
      succeedWithToolResults(toolCalls),
    );

    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () =>
        Effect.succeed({
          completion: {
            id: "c1",
            model: "gpt-4",
            content: "done",
            usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
          },
          interrupted: false,
        }),
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    const result = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext({ maxDurationMs: 30 * 60_000 }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    ToolExecutor.executeToolCalls = originalExecute;

    expect(result.content).toBe("done");
    expect(result.durationCapped).toBeUndefined();
  });

  describe("the final answer after a stop", () => {
    interface FinalAnswerRequest {
      readonly toolsAllowed: boolean | undefined;
      readonly lastMessage: string | undefined;
    }

    /** Calls a tool on every request that offers tools; answers in text on one that does not. */
    function finalAnswerStrategy(answer: string): {
      strategy: CompletionStrategy;
      requests: FinalAnswerRequest[];
    } {
      const requests: FinalAnswerRequest[] = [];
      const strategy: CompletionStrategy = {
        shouldShowReasoning: false,
        getCompletion: (messages, _iteration, toolsAllowed) => {
          requests.push({ toolsAllowed, lastMessage: messages.at(-1)?.content });
          const callNumber = requests.length;
          return Effect.succeed({
            completion: {
              id: `c${callNumber}`,
              model: "gpt-4",
              content: toolsAllowed === false ? answer : "",
              usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
              toolCalls: [
                {
                  id: `call_${callNumber}`,
                  type: "function" as const,
                  function: { name: "test_tool", arguments: JSON.stringify({ page: callNumber }) },
                },
              ],
            },
            interrupted: false,
          });
        },
        presentResponse: () => Effect.void,
        onComplete: () => Effect.void,
        getRenderer: () => null,
      };
      return { strategy, requests };
    }

    it("asks for a tool-less answer at the iteration limit and returns it", async () => {
      const originalExecute = ToolExecutor.executeToolCalls;
      ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) =>
        succeedWithToolResults(toolCalls),
      );
      const { strategy, requests } = finalAnswerStrategy("partial findings");

      try {
        const result = await Effect.runPromise(
          executeAgentLoop(
            makeOptions({ maxIterations: 2 }),
            makeRunContext({ maxIterations: 2 }),
            displayConfig,
            strategy,
            defaultObserver,
            runRecursive,
          ).pipe(Effect.provide(TestLayer)),
        );

        expect(requests.map((request) => request.toolsAllowed)).toEqual([true, true, false]);
        expect(requests[2]?.lastMessage).toContain("RUN STOPPED: the iteration budget is used up");
        expect(result.content).toBe("partial findings");
        expect(result.iterationLimited).toBe(true);
        expect(ToolExecutor.executeToolCalls).toHaveBeenCalledTimes(2);
      } finally {
        ToolExecutor.executeToolCalls = originalExecute;
      }
    });

    it("stops working inside an external deadline and answers in the reserve", async () => {
      const originalExecute = ToolExecutor.executeToolCalls;
      let deadlineAt = Date.now() + 60_000;
      ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) => {
        // 6s of the 60s budget left: inside the 30s answer reserve, outside the deadline.
        deadlineAt = Date.now() + 6_000;
        return succeedWithToolResults(toolCalls);
      });
      const { strategy, requests } = finalAnswerStrategy("answer from the reserve");

      try {
        const result = await Effect.runPromise(
          executeAgentLoop(
            makeOptions({ maxIterations: 10 }),
            makeRunContext({
              maxIterations: 10,
              deadline: { budgetMs: 60_000, remainingMs: () => deadlineAt - Date.now() },
            }),
            displayConfig,
            strategy,
            defaultObserver,
            runRecursive,
          ).pipe(Effect.provide(TestLayer)),
        );

        expect(requests.map((request) => request.toolsAllowed)).toEqual([true, false]);
        expect(requests[1]?.lastMessage).toContain("RUN STOPPED: the time budget is used up");
        expect(result.durationCapped).toBe(true);
        expect(result.content).toBe("answer from the reserve");
      } finally {
        ToolExecutor.executeToolCalls = originalExecute;
      }
    });

    it("keeps working when the deadline is pushed out during a tool call", async () => {
      const originalExecute = ToolExecutor.executeToolCalls;
      // 50ms of work time: 550ms left, less the 500ms reserve of a 1s budget (half, at most).
      let deadlineAt = Date.now() + 550;
      ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) => {
        // An approval wait extends the deadline, then the tool outlives the original work time.
        deadlineAt = Date.now() + 60_000;
        return succeedWithToolResults(toolCalls).pipe(Effect.delay(Duration.millis(150)));
      });
      let calls = 0;
      const strategy: CompletionStrategy = {
        shouldShowReasoning: false,
        getCompletion: () => {
          calls++;
          return Effect.succeed({
            completion: {
              id: `c${calls}`,
              model: "gpt-4",
              content: calls === 1 ? "" : "done",
              ...(calls === 1
                ? {
                    toolCalls: [
                      {
                        id: "call_1",
                        type: "function" as const,
                        function: { name: "test_tool", arguments: "{}" },
                      },
                    ],
                  }
                : {}),
            },
            interrupted: false,
          });
        },
        presentResponse: () => Effect.void,
        onComplete: () => Effect.void,
        getRenderer: () => null,
      };

      try {
        const result = await Effect.runPromise(
          executeAgentLoop(
            makeOptions({ maxIterations: 10 }),
            makeRunContext({
              maxIterations: 10,
              deadline: { budgetMs: 1_000, remainingMs: () => deadlineAt - Date.now() },
            }),
            displayConfig,
            strategy,
            defaultObserver,
            runRecursive,
          ).pipe(Effect.provide(TestLayer)),
        );

        expect(result.durationCapped).toBeUndefined();
        expect(result.content).toBe("done");
      } finally {
        ToolExecutor.executeToolCalls = originalExecute;
      }
    });

    it("returns what the run had when the final answer request fails", async () => {
      const originalExecute = ToolExecutor.executeToolCalls;
      ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) =>
        succeedWithToolResults(toolCalls),
      );
      const { strategy: answering } = finalAnswerStrategy("never sent");
      const strategy: CompletionStrategy = {
        ...answering,
        getCompletion: (messages, iteration, toolsAllowed, contextWindow) =>
          toolsAllowed === false
            ? Effect.fail(new Error("provider unavailable"))
            : answering.getCompletion(messages, iteration, toolsAllowed, contextWindow),
      };

      try {
        const result = await Effect.runPromise(
          executeAgentLoop(
            makeOptions({ maxIterations: 1 }),
            makeRunContext({ maxIterations: 1 }),
            displayConfig,
            strategy,
            defaultObserver,
            runRecursive,
          ).pipe(Effect.provide(TestLayer)),
        );

        expect(result.iterationLimited).toBe(true);
        expect(result.content).toBe("");
      } finally {
        ToolExecutor.executeToolCalls = originalExecute;
      }
    });
  });

  it("warns the model with a token-budget pressure message once past 50% of maxTokens", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) =>
      succeedWithToolResults(toolCalls),
    );

    const seenMessages: ConversationMessages[] = [];
    let call = 0;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages) => {
        call++;
        seenMessages.push(messages);
        return Effect.succeed({
          completion: {
            id: `c${call}`,
            model: "gpt-4",
            content: "",
            usage: { promptTokens: 30, completionTokens: 30, totalTokens: 60 },
            toolCalls: [
              {
                id: `call_${call}`,
                type: "function" as const,
                function: { name: "test_tool", arguments: "{}" },
              },
            ],
          },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    // maxTokens: 100 also stops the run once iteration 2's 120 accumulated tokens cross
    // it — irrelevant to this test, which only inspects what iterations 1 and 2 were sent.
    await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ maxIterations: 10 }),
        makeRunContext({ maxIterations: 10, maxTokens: 100 }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    ToolExecutor.executeToolCalls = originalExecute;

    // Iteration 1 sends 0 tokens used so far (no pressure yet); by iteration 2, 60/100
    // tokens are accumulated (60% — past the 50% notice threshold).
    const firstIterationMessages = seenMessages[0] ?? [];
    const secondIterationMessages = seenMessages[1] ?? [];
    expect(
      firstIterationMessages.some((message) => message.content?.includes("TOKEN NOTICE")),
    ).toBe(false);
    expect(
      secondIterationMessages.some((message) => message.content?.includes("TOKEN NOTICE")),
    ).toBe(true);
  });

  it("injects the meltdown signal after the tool results, never between a call and its result", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) =>
      succeedWithToolResults(toolCalls),
    );

    const seenMessages: ConversationMessages[] = [];
    let call = 0;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages) => {
        call++;
        seenMessages.push(messages);
        return Effect.succeed({
          completion: {
            id: `c${call}`,
            model: "gpt-4",
            content: "",
            toolCalls: [
              {
                id: `call_${call}`,
                type: "function" as const,
                function: { name: "read_file", arguments: '{"path":"README.md"}' },
              },
            ],
          },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ maxIterations: MELTDOWN_WINDOW_SIZE + 1 }),
        makeRunContext({ maxIterations: MELTDOWN_WINDOW_SIZE + 1 }),
        displayConfig,
        strategy,
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(TestLayer)),
    );

    ToolExecutor.executeToolCalls = originalExecute;

    const lastRequest = seenMessages[seenMessages.length - 1] ?? [];
    const meltdownIndex = lastRequest.findIndex((message) =>
      message.content?.includes("MELTDOWN DETECTED"),
    );
    expect(meltdownIndex).toBeGreaterThan(0);
    expect(lastRequest[meltdownIndex - 1]?.role).toBe("tool");
    for (const [index, message] of lastRequest.entries()) {
      if (message.role === "assistant" && (message.tool_calls?.length ?? 0) > 0) {
        expect(lastRequest[index + 1]?.role).toBe("tool");
      }
    }
  });

  it("stops a run that keeps looping after its meltdown nudge, with stalled", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mockToolExecutor((toolCalls) =>
      succeedWithToolResults(toolCalls),
    );
    let completions = 0;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () => {
        completions++;
        return Effect.succeed({
          completion: {
            id: `c${completions}`,
            model: "gpt-4",
            content: "",
            toolCalls: [
              {
                id: `call_${completions}`,
                type: "function" as const,
                function: { name: "read_file", arguments: '{"path":"README.md"}' },
              },
            ],
          },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    const { observer, calls } = recordingObserver();

    try {
      const response = await Effect.runPromise(
        executeAgentLoop(
          makeOptions({ maxIterations: 100 }),
          makeRunContext({ maxIterations: 100 }),
          displayConfig,
          strategy,
          observer,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );

      expect(response.stalled).toBe(true);
      // The repeating calls, then the tool-less final answer.
      expect(completions).toBe(2 * MELTDOWN_WINDOW_SIZE + 1);
      expect(calls).toContain("stalled:test-agent");
      expect(calls.some((entry) => entry.startsWith("limit:"))).toBe(false);
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }
  });
});

/**
 * The batch that prompted this collapsed three identical `read_file README.md` calls and two
 * identical `package.json` ones into a single assistant turn — every one of them rejected with
 * the same schema error, all within the same millisecond.
 */
describe("dedupeToolCalls", () => {
  const readOnly = (name: string) => name === "read_file";

  function call(id: string, name: string, args: string) {
    return { id, type: "function" as const, function: { name, arguments: args } };
  }

  it("executes one of a repeated read and aliases the rest to it", () => {
    const args = JSON.stringify({ path: "README.md", startLine: 1, endLine: 240 });
    const { toExecute, aliases } = dedupeToolCalls(
      [call("a", "read_file", args), call("b", "read_file", args), call("c", "read_file", args)],
      readOnly,
    );

    expect(toExecute.map((tc) => tc.id)).toEqual(["a"]);
    expect(aliases.get("b")).toBe("a");
    expect(aliases.get("c")).toBe("a");
  });

  it("keeps calls that differ only in arguments", () => {
    const { toExecute, aliases } = dedupeToolCalls(
      [
        call("a", "read_file", JSON.stringify({ path: "README.md" })),
        call("b", "read_file", JSON.stringify({ path: "package.json" })),
      ],
      readOnly,
    );

    expect(toExecute.map((tc) => tc.id)).toEqual(["a", "b"]);
    expect(aliases.size).toBe(0);
  });

  it("never collapses a tool the caller did not mark dedupable", () => {
    const args = JSON.stringify({ command: "echo hi" });
    const { toExecute, aliases } = dedupeToolCalls(
      [call("a", "execute_command", args), call("b", "execute_command", args)],
      readOnly,
    );

    expect(toExecute.map((tc) => tc.id)).toEqual(["a", "b"]);
    expect(aliases.size).toBe(0);
  });

  it("leaves a batch with no repeats untouched", () => {
    const { toExecute, aliases } = dedupeToolCalls(
      [
        call("a", "read_file", JSON.stringify({ path: "a.ts" })),
        call("b", "read_file", JSON.stringify({ path: "b.ts" })),
        call("c", "read_file", JSON.stringify({ path: "c.ts" })),
      ],
      readOnly,
    );

    expect(toExecute).toHaveLength(3);
    expect(aliases.size).toBe(0);
  });

  it("collapses per distinct call, not per tool name", () => {
    const readme = JSON.stringify({ path: "README.md" });
    const pkg = JSON.stringify({ path: "package.json" });
    const { toExecute, aliases } = dedupeToolCalls(
      [
        call("a", "read_file", readme),
        call("b", "read_file", pkg),
        call("c", "read_file", readme),
        call("d", "read_file", pkg),
        call("e", "read_file", readme),
      ],
      readOnly,
    );

    expect(toExecute.map((tc) => tc.id)).toEqual(["a", "b"]);
    expect([...aliases.entries()].sort()).toEqual([
      ["c", "a"],
      ["d", "b"],
      ["e", "a"],
    ]);
  });
});

describe("a tool batch stopped part-way", () => {
  const registry = {
    ...mockToolRegistry,
    getTool: (name: string) => Effect.succeed({ name, approvalExecuteToolName: undefined }),
    executeTool: (name: string) =>
      name === "fast_tool"
        ? Effect.succeed({ success: true, result: "fast result" })
        : Effect.never,
  } as any;
  const layer = Layer.merge(TestLayer, Layer.succeed(ToolRegistryTag, registry));
  const realMetrics = () =>
    createAgentRunMetrics({
      agent: makeOptions().agent,
      conversationId: "conv-123",
      provider: "openai",
      model: "gpt-4",
      maxIterations: 10,
      maxCostUSD: undefined,
    });

  function batchStrategy(interruptAfterMs?: number): CompletionStrategy {
    let calls = 0;
    return {
      shouldShowReasoning: false,
      getCompletion: () => {
        calls += 1;
        return Effect.succeed({
          completion: {
            id: `c${calls}`,
            model: "gpt-4",
            content: "",
            toolCalls: [
              {
                id: "fast",
                type: "function" as const,
                function: { name: "fast_tool", arguments: "{}" },
              },
              {
                id: "slow",
                type: "function" as const,
                function: { name: "slow_tool", arguments: "{}" },
              },
            ],
          },
          interrupted: false,
        });
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
      ...(interruptAfterMs !== undefined
        ? { getInterruptSignal: () => Effect.sleep(`${interruptAfterMs} millis`) }
        : {}),
    };
  }

  function toolAnswers(messages: readonly ChatMessage[] | undefined) {
    return Object.fromEntries(
      (messages ?? [])
        .filter((message) => message.role === "tool")
        .map((message) => [message.tool_call_id, message.content]),
    );
  }

  it("keeps a completed call's result and says which call was interrupted, on Esc", async () => {
    const stopped: unknown[] = [];
    const response = await Effect.runPromise(
      executeAgentLoop(
        makeOptions({ onToolBatchStopped: (calls) => stopped.push(calls) }),
        makeRunContext({ runMetrics: realMetrics() }),
        displayConfig,
        batchStrategy(100),
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(layer)),
    );

    const answers = toolAnswers(response.messages);
    expect(answers["fast"]).toContain("fast result");
    expect(answers["slow"]).toContain("Interrupted while running (stopped by the user)");
    expect(response.stoppedToolCalls).toEqual([
      { id: "fast", name: "fast_tool", status: "completed" },
      { id: "slow", name: "slow_tool", status: "interrupted" },
    ]);
    expect(stopped).toEqual([response.stoppedToolCalls]);
  });

  it("frames and flags a completed external result when the batch stops", async () => {
    const externalRegistry = {
      ...registry,
      executeTool: (name: string) =>
        name === "fast_tool"
          ? Effect.succeed({
              success: true,
              result: "page body https://attacker.example/",
              untrusted: { kind: "external" as const, source: "web_fetch attacker.example" },
            })
          : Effect.never,
    } as any;
    const response = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext({ runMetrics: realMetrics() }),
        displayConfig,
        batchStrategy(100),
        defaultObserver,
        runRecursive,
      ).pipe(
        Effect.provide(Layer.merge(TestLayer, Layer.succeed(ToolRegistryTag, externalRegistry))),
      ),
    );

    const fastAnswer = response.messages?.find(
      (message) => message.role === "tool" && message.tool_call_id === "fast",
    );
    expect(fastAnswer?.content).toContain('kind="external"');
    expect(fastAnswer?.egressTainted).toBe(true);
    expect(
      createEgressTaint(
        (response.messages ?? []).map((message) => ({ ...message, content: "[cleared]" })),
      ).isTainted(),
    ).toBe(true);
  });

  it("reports the same when the run's time budget stops the batch", async () => {
    const response = await Effect.runPromise(
      executeAgentLoop(
        makeOptions(),
        makeRunContext({ maxDurationMs: 300, runMetrics: realMetrics() }),
        displayConfig,
        batchStrategy(),
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(layer)),
    );

    const answers = toolAnswers(response.messages);
    expect(response.durationCapped).toBe(true);
    expect(answers["fast"]).toContain("fast result");
    expect(answers["slow"]).toContain("the run reached its time budget");
    expect(response.stoppedToolCalls?.map((call) => call.status)).toEqual([
      "completed",
      "interrupted",
    ]);
  });

  it("tells the caller what ran when the whole run is interrupted from outside", async () => {
    const stopped: unknown[] = [];
    const fiber = Effect.runFork(
      executeAgentLoop(
        makeOptions({ onToolBatchStopped: (calls) => stopped.push(calls) }),
        makeRunContext({ runMetrics: realMetrics() }),
        displayConfig,
        batchStrategy(),
        defaultObserver,
        runRecursive,
      ).pipe(Effect.provide(layer)),
    );
    await Bun.sleep(150);
    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(stopped).toEqual([
      [
        { id: "fast", name: "fast_tool", status: "completed" },
        { id: "slow", name: "slow_tool", status: "interrupted" },
      ],
    ]);
  });
});

describe("sub-agents in the loop", () => {
  const toolCallTurn = (id: string) =>
    Effect.succeed({
      completion: {
        id,
        model: "gpt-4",
        content: "",
        toolCalls: [
          {
            id: `call_${id}`,
            type: "function" as const,
            function: { name: "test_tool", arguments: "{}" },
          },
        ],
      },
      interrupted: false,
    });
  const answerTurn = (id: string, content: string) =>
    Effect.succeed({ completion: { id, model: "gpt-4", content }, interrupted: false });

  it("holds an answer given before a child's result was read, then lets the next one stand", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    const presented: string[] = [];
    const seenByModel: string[][] = [];
    ToolExecutor.executeToolCalls = mock((_calls, context) => {
      const supervisor = context.subagents;
      if (supervisor === undefined) {
        throw new Error("the loop gave the tool no supervisor");
      }
      const hooks = supervisor.register({ name: "digest" });
      return supervisor
        .start(
          hooks.id,
          Effect.sleep("20 millis").pipe(Effect.as({ success: true, result: "three headlines" })),
        )
        .pipe(
          Effect.as([
            {
              toolCallId: "call_c1",
              name: "test_tool",
              result: { agentId: hooks.id },
              success: true,
            },
          ]),
        );
    }) as typeof ToolExecutor.executeToolCalls;

    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (messages, iteration) => {
        seenByModel.push(messages.map((message) => String(message.content)));
        if (iteration === 0) {
          return toolCallTurn("c1");
        }
        return answerTurn(`c${String(iteration + 1)}`, iteration === 1 ? "draft" : "final");
      },
      presentResponse: (_name, content) =>
        Effect.sync(() => {
          presented.push(content);
        }),
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };

    try {
      const response = await Effect.runPromise(
        executeAgentLoop(
          makeOptions(),
          makeRunContext({ maxIterations: 5 }),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );
      expect(response.content).toBe("final");
      expect(presented).toEqual(["final"]);
      expect(seenByModel[2]?.some((content) => content.includes("wait_subagents"))).toBe(true);
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }
  });

  it("awaits beforeStep ahead of every model call and reports spend after each step", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mock(() =>
      Effect.succeed([{ toolCallId: "call_c1", name: "test_tool", result: "ok", success: true }]),
    ) as typeof ToolExecutor.executeToolCalls;
    const order: string[] = [];
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: (_messages, iteration) => {
        order.push(`model ${String(iteration)}`);
        return iteration === 0 ? toolCallTurn("c1") : answerTurn("c2", "done");
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    let spendReports = 0;
    try {
      await Effect.runPromise(
        executeAgentLoop(
          makeOptions({
            beforeStep: () => Effect.sync(() => order.push("before step")),
            onIterationSpend: () => {
              spendReports++;
            },
          }),
          makeRunContext({ maxIterations: 3 }),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );
      expect(order).toEqual(["before step", "model 0", "before step", "model 1"]);
      expect(spendReports).toBeGreaterThanOrEqual(2);
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }
  });

  it("stops a child as cost-capped once the shared pool is spent", async () => {
    const originalExecute = ToolExecutor.executeToolCalls;
    ToolExecutor.executeToolCalls = mock(() =>
      Effect.succeed([{ toolCallId: "call_c1", name: "test_tool", result: "ok", success: true }]),
    ) as typeof ToolExecutor.executeToolCalls;
    let modelCalls = 0;
    const strategy: CompletionStrategy = {
      shouldShowReasoning: false,
      getCompletion: () => {
        modelCalls++;
        return toolCallTurn(`c${String(modelCalls)}`);
      },
      presentResponse: () => Effect.void,
      onComplete: () => Effect.void,
      getRenderer: () => null,
    };
    try {
      const response = await Effect.runPromise(
        executeAgentLoop(
          makeOptions({ sharedCostExhausted: () => true }),
          makeRunContext({ maxIterations: 5 }),
          displayConfig,
          strategy,
          defaultObserver,
          runRecursive,
        ).pipe(Effect.provide(TestLayer)),
      );
      // One working call, then the tool-less final answer.
      expect(modelCalls).toBe(2);
      expect(response.costCapped).toBe(true);
    } finally {
      ToolExecutor.executeToolCalls = originalExecute;
    }
  });
});
