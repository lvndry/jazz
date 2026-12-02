/**
 * Exercises complete agent runs with injected providers and services, including provider
 * requests, tool exposure, lifecycle cleanup, and trusted input attachment boundaries.
 * Run with `bun test packages/core/src/agent/agent-runner.test.ts`.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, mock, spyOn, type Mock } from "bun:test";
import { Effect, Fiber, FileSystem, Layer, Stream } from "effect";
import { z } from "zod";
import {
  DEFAULT_MAX_LIVE_SUBAGENTS,
  DEFAULT_MAX_SUBAGENT_ITERATIONS,
} from "@/core/constants/agent";
import { partialFake, standIn } from "@/core/test-support/fakes";
import type { AgentConfigService } from "../interfaces/agent-config";
import { AgentConfigServiceTag } from "../interfaces/agent-config";
import type { FileSystemContextService } from "../interfaces/fs";
import { FileSystemContextServiceTag } from "../interfaces/fs";
import type { LLMService } from "../interfaces/llm";
import { LLMServiceTag } from "../interfaces/llm";
import type { LoggerService } from "../interfaces/logger";
import { LoggerServiceTag } from "../interfaces/logger";
import type { MCPServerManager } from "../interfaces/mcp-server";
import { MCPServerManagerTag } from "../interfaces/mcp-server";
import { PersonaServiceTag, type PersonaService } from "../interfaces/persona-service";
import {
  PluginRuntimeServiceTag,
  type PluginRuntimeService,
  type PluginSession,
} from "../interfaces/plugin-runtime";
import type { PresentationService } from "../interfaces/presentation";
import { PresentationServiceTag } from "../interfaces/presentation";
import type { TerminalService } from "../interfaces/terminal";
import { TerminalServiceTag } from "../interfaces/terminal";
import type { ToolRegistry } from "../interfaces/tool-registry";
import { ToolRegistryTag, type Tool, type ToolRequirements } from "../interfaces/tool-registry";
import type { SkillService } from "../skills/skill-service";
import { SkillServiceTag } from "../skills/skill-service";
import type { Agent } from "../types/agent";
import type { ChatCompletionOptions } from "../types/chat";
import type { ChatMessage, ConversationMessages } from "../types/message";
import type { ToolDefinition } from "../types/tools";
import {
  AgentRunner,
  createNestedRunExecutor,
  renderSkillRoutingAdvisory,
  resolveDelegationLimits,
  resolveOllamaRunningContextWindow,
  resolveSglangServerModel,
  resolveVllmServerModel,
  runContextBoundary,
  runRecordBoundary,
} from "./agent-runner";
import { createEgressTaint } from "./execution/egress-taint";
import { createAgentRunMetrics } from "./metrics/agent-run-metrics";
import { promptCacheKey, recordCacheUsage, resetCacheLedger } from "./metrics/prompt-cache";
import { observePromptCache } from "./metrics/prompt-cache-observer";
import { createSubagentSupervisor } from "./subagents/supervisor";
import { createSearchToolsTool } from "./tools/search-tools";
import { createSubagentTools } from "./tools/subagent";
import { createToolRegistryLayer } from "./tools/tool-registry";
import { createWebSearchTool } from "./tools/web-search";
import type { AgentRunnerOptions } from "./types";

describe("renderSkillRoutingAdvisory", () => {
  it("renders only a live-roster winner that beats no-skill", () => {
    expect(
      renderSkillRoutingAdvisory(
        {
          status: "answered",
          distribution: {
            skills: [{ name: "pdf", probability: 0.8 }],
            noSkillProbability: 0.2,
          },
        },
        new Set(["pdf"]),
      ),
    ).toContain('"pdf"');
    expect(
      renderSkillRoutingAdvisory(
        {
          status: "answered",
          distribution: {
            skills: [{ name: "forged", probability: 0.9 }],
            noSkillProbability: 0.1,
          },
        },
        new Set(["pdf"]),
      ),
    ).toBeUndefined();
  });
});

// Mock services
const mockLogger = partialFake<LoggerService>({
  debug: mock(() => Effect.void),
  info: mock(() => Effect.void),
  warn: mock(() => Effect.void),
  error: mock(() => Effect.void),
  setLogGroup: mock(() => Effect.void),
  pushLogGroup: mock(() => Effect.void),
  popLogGroup: mock(() => Effect.void),
  clearLogGroup: mock(() => Effect.void),
  writeToFile: mock(() => Effect.void),
  logToolCall: mock(() => Effect.void),
});

const mockPresentationService = partialFake<PresentationService>({
  presentThinking: mock(() => Effect.void),
  createStreamingRenderer: mock(() =>
    Effect.succeed({
      renderEvent: mock(() => Effect.void),
      stop: mock(() => Effect.void),
      handleEvent: mock(() => Effect.void),
      setInterruptHandler: mock(() => Effect.void),
      reset: mock(() => Effect.void),
      flush: mock(() => Effect.void),
    }),
  ),
  renderMarkdown: mock((content: string) => Effect.succeed(content)),
  presentAgentResponse: mock(() => Effect.void),
  presentCompletion: mock(() => Effect.void),
  presentWarning: mock(() => Effect.void),
  presentStatus: mock(() => Effect.void),
  writeOutput: mock(() => Effect.void),
  writeBlankLine: mock(() => Effect.void),
  writeError: mock(() => Effect.void),
  formatToolExecutionStart: mock(() => Effect.succeed("Tool starting")),
  formatToolExecutionComplete: mock(() => Effect.succeed("Tool completed")),
  formatToolResult: mock(() => "Tool result"),
  formatToolExecutionError: mock(() => Effect.succeed("Tool failed")),
  formatToolsDetected: mock(() => Effect.succeed("Tools detected")),
});

const mockTerminalService = partialFake<TerminalService>({});
const mockFileSystem = partialFake<FileSystem.FileSystem>({});
const mockFileSystemContext = partialFake<FileSystemContextService>({
  // AgentRunner reads the working directory to discover AGENTS.md files.
  // Point it at a directory with none so the host machine cannot influence
  // these assertions.
  getCwd: () => Effect.succeed(os.tmpdir()),
});

const BUILTIN_TOOLS_BY_CATEGORY: Record<string, string[]> = {
  skills: ["load_skill", "load_skill_section"],
  todo: ["manage_todos", "list_todos"],
  subagent: ["spawn_subagent", "summarize_context"],
  user_interaction: ["ask_user_question", "ask_file_picker"],
  context: ["context_info", "get_time", "retrieve_tool_result"],
};

const MOCK_TOOL_DEFINITIONS = [
  { function: { name: "tool1", description: "Tool 1 description", parameters: {} } },
  { function: { name: "tool2", description: "Tool 2 description", parameters: {} } },
  { function: { name: "manage_memory", description: "Manage long-term memory", parameters: {} } },
  {
    function: {
      name: "ask_user_question",
      description: "Ask the human a blocking question",
      parameters: {},
    },
  },
  {
    function: {
      name: "ask_file_picker",
      description: "Show an interactive file picker",
      parameters: {},
    },
  },
];

const mockToolRegistry = partialFake<ToolRegistry>({
  registerTool: mock(() => Effect.succeed(undefined)),
  registerForCategory: mock(() => mock(() => Effect.succeed(undefined))),
  listTools: mock(() => Effect.succeed(["tool1", "tool2", "load_skill", "load_skill_section"])),
  listAllTools: mock(() =>
    Effect.succeed([
      "tool1",
      "tool2",
      "manage_memory",
      "load_skill",
      "load_skill_section",
      "ask_user_question",
      "ask_file_picker",
      "spawn_subagent",
      "summarize_context",
      "get_time",
      "manage_todos",
      "list_todos",
      "context_info",
      "retrieve_tool_result",
    ]),
  ),
  getToolsInCategory: mock((categoryId: string) =>
    Effect.succeed(BUILTIN_TOOLS_BY_CATEGORY[categoryId] ?? []),
  ),
  getTool: mock((name: string) =>
    Effect.succeed({
      name,
      approvalExecuteToolName: undefined,
      longRunning: false,
      timeoutMs: undefined,
      function: { name, description: `Description for ${name}` },
    }),
  ),
  getToolDefinitions: mock(() => Effect.succeed(MOCK_TOOL_DEFINITIONS)),
  getToolDefinitionsFor: mock((names: readonly string[]) =>
    Effect.succeed(
      MOCK_TOOL_DEFINITIONS.filter((definition) => names.includes(definition.function.name)),
    ),
  ),
  getToolSummaries: mock(() => Effect.succeed([])),
  // No categories are registered on this mock, so every name is treated as eager — matching
  // the real registry's behavior for uncategorized names.
  partitionByTier: mock((names: readonly string[]) =>
    Effect.succeed({ eager: names, deferred: [] }),
  ),
});

const mockSkillService = partialFake<SkillService>({
  listSkills: mock(() =>
    Effect.succeed([
      { name: "skill1", description: "Skill 1" },
      { name: "skill2", description: "Skill 2" },
    ]),
  ),
});

const mockAppConfig = {
  output: {
    showMetrics: true,
    streaming: {
      enabled: true,
      textBufferMs: 100,
    },
    mode: "markdown" as const,
  },
  llm: {
    openai: { api_key: "test-key" },
  },
};

const mockAgentConfigService = partialFake<AgentConfigService>({
  appConfig: Effect.succeed(mockAppConfig),
  get: mock(() => Effect.succeed(undefined)),
  getOrElse: mock((_key: string, fallback: unknown) => Effect.succeed(fallback)),
  getOrFail: mock(() => Effect.succeed(undefined)),
  has: mock(() => Effect.succeed(false)),
  set: mock(() => Effect.void),
});

const mockLlmService = partialFake<LLMService>({
  getProvider: mock(() =>
    Effect.succeed({
      name: "openai",
      supportedModels: [{ id: "gpt-4", supportsTools: true }],
      defaultModel: "gpt-4",
      authenticate: () => Effect.void,
    }),
  ),
  listProviders: mock(() => Effect.succeed([])),
  createChatCompletion: mock(() => {
    return Effect.succeed({
      id: "test-completion",
      model: "gpt-4",
      content: "Hello world",
    });
  }),
  createStreamingChatCompletion: mock(() => {
    return Effect.succeed({
      stream: Stream.empty,
      response: Effect.succeed({
        id: "test-completion-stream",
        model: "gpt-4",
        content: "Hello world",
      }),
      cancel: Effect.void,
    });
  }),
  supportsNativeWebSearch: mock(() => Effect.succeed(false)),
  resolveReasoningControl: mock(() => Effect.succeed({ kind: "unknown" as const })),
});

describe("resolveDelegationLimits", () => {
  it("hands the tree the configured live limit", () => {
    expect(resolveDelegationLimits({ maxLiveSubagents: 3 }, undefined, true).maxLiveSubagents).toBe(
      3,
    );
  });

  it("defaults the live limit when config leaves it unset", () => {
    expect(resolveDelegationLimits({}, undefined, true).maxLiveSubagents).toBe(
      DEFAULT_MAX_LIVE_SUBAGENTS,
    );
  });

  it("caps unattended sub-agent iterations and leaves attended ones unlimited", () => {
    expect(resolveDelegationLimits({}, undefined, false).maxSubagentIterations).toBe(
      DEFAULT_MAX_SUBAGENT_ITERATIONS,
    );
    expect(resolveDelegationLimits({}, undefined, true).maxSubagentIterations).toBe(Infinity);
  });

  it("prefers the run's requested iterations over config", () => {
    expect(
      resolveDelegationLimits({ maxSubagentIterations: 50 }, 7, false).maxSubagentIterations,
    ).toBe(7);
  });
});

describe("resolveVllmServerModel", () => {
  it("reads the currently served model and context window", async () => {
    const requests: Array<{ baseUrl: string; preferredModelId: string; apiKey?: string }> = [];
    const service: LLMService = {
      ...mockLlmService,
      resolveLocalProviderBaseUrl: () => "http://localhost:8000/v1",
      fetchVllmServerModel: (baseUrl, preferredModelId, apiKey) => {
        requests.push({ baseUrl, preferredModelId, ...(apiKey ? { apiKey } : {}) });
        return Effect.succeed({ modelId: "Qwen/Qwen3-8B", contextWindow: 65536 });
      },
    };
    const served = await Effect.runPromise(
      resolveVllmServerModel("stale-model", {
        vllm: { api_key: "local-key" },
      }).pipe(Effect.provideService(LLMServiceTag, service)),
    );
    expect(served).toEqual({ modelId: "Qwen/Qwen3-8B", contextWindow: 65536 });
    expect(requests).toEqual([
      {
        baseUrl: "http://localhost:8000/v1",
        preferredModelId: "stale-model",
        apiKey: "local-key",
      },
    ]);
  });

  it("keeps running with an unknown window when the server lookup fails", async () => {
    const service: LLMService = {
      ...mockLlmService,
      resolveLocalProviderBaseUrl: () => "http://localhost:8000/v1",
      fetchVllmServerModel: () => Effect.fail(new Error("server unavailable")),
    };
    const served = await Effect.runPromise(
      resolveVllmServerModel("configured-alias").pipe(
        Effect.provideService(LLMServiceTag, service),
      ),
    );
    expect(served).toEqual({});
  });
});

describe("resolveOllamaRunningContextWindow", () => {
  function ollamaService(
    fetchDetails: LLMService["fetchOllamaModelDetails"],
    seenBaseUrls: unknown[] = [],
  ): LLMService {
    return {
      ...mockLlmService,
      resolveLocalProviderBaseUrl: (_provider, llmConfig) => {
        seenBaseUrls.push(llmConfig?.ollama?.base_url);
        return "http://gpu-box:11434/api";
      },
      fetchOllamaModelDetails: fetchDetails,
    };
  }

  it("returns the window the server runs the loaded model at", async () => {
    const seenBaseUrls: unknown[] = [];
    const window = await Effect.runPromise(
      resolveOllamaRunningContextWindow("llama3", {
        ollama: { base_url: "http://gpu-box:11434" },
      }).pipe(
        Effect.provideService(
          LLMServiceTag,
          ollamaService(() => Effect.succeed({ runningContextWindow: 32768 }), seenBaseUrls),
        ),
      ),
    );
    expect(window).toBe(32768);
    expect(seenBaseUrls).toEqual(["http://gpu-box:11434"]);
  });

  it("is undefined while the model is not loaded, so the caller keeps its estimate", async () => {
    const window = await Effect.runPromise(
      resolveOllamaRunningContextWindow("llama3").pipe(
        Effect.provideService(
          LLMServiceTag,
          ollamaService(() => Effect.succeed({ contextWindow: 262144 })),
        ),
      ),
    );
    expect(window).toBeUndefined();
  });

  it("is undefined when the server lookup fails", async () => {
    const window = await Effect.runPromise(
      resolveOllamaRunningContextWindow("llama3").pipe(
        Effect.provideService(
          LLMServiceTag,
          ollamaService(() => Effect.fail(new Error("server unavailable"))),
        ),
      ),
    );
    expect(window).toBeUndefined();
  });

  it("skips the probe for an Ollama cloud model", async () => {
    let probed = false;
    const window = await Effect.runPromise(
      resolveOllamaRunningContextWindow("gpt-oss:120b-cloud").pipe(
        Effect.provideService(
          LLMServiceTag,
          ollamaService(() => {
            probed = true;
            return Effect.succeed({ runningContextWindow: 1 });
          }),
        ),
      ),
    );
    expect(window).toBeUndefined();
    expect(probed).toBe(false);
  });
});

describe("resolveSglangServerModel", () => {
  it("reads the current model and passes its configured key", async () => {
    const requests: Array<{ baseUrl: string; preferredModelId: string; apiKey?: string }> = [];
    const service: LLMService = {
      ...mockLlmService,
      resolveLocalProviderBaseUrl: () => "http://localhost:30000/v1",
      fetchSglangServerModel: (baseUrl, preferredModelId, apiKey) => {
        requests.push({ baseUrl, preferredModelId, ...(apiKey ? { apiKey } : {}) });
        return Effect.succeed({ modelId: "new-model", contextWindow: 32768 });
      },
    };
    expect(
      await Effect.runPromise(
        resolveSglangServerModel("previous-model", { sglang: { api_key: "local-key" } }).pipe(
          Effect.provideService(LLMServiceTag, service),
        ),
      ),
    ).toEqual({ modelId: "new-model", contextWindow: 32768 });
    expect(requests).toEqual([
      {
        baseUrl: "http://localhost:30000/v1",
        preferredModelId: "previous-model",
        apiKey: "local-key",
      },
    ]);
  });

  it("keeps saved settings when the live lookup fails", async () => {
    const service: LLMService = {
      ...mockLlmService,
      resolveLocalProviderBaseUrl: () => "http://localhost:30000/v1",
      fetchSglangServerModel: () => Effect.fail(new Error("server unavailable")),
    };
    expect(
      await Effect.runPromise(
        resolveSglangServerModel("previous-model").pipe(
          Effect.provideService(LLMServiceTag, service),
        ),
      ),
    ).toEqual({});
  });
});

const mockMcpServerManager = partialFake<MCPServerManager>({
  connectServer: mock(() => Effect.fail(new Error("Not implemented"))),
  disconnectServer: mock(() => Effect.void),
  getServerTools: mock(() => Effect.succeed([])),
  discoverTools: mock(() => Effect.succeed([])),
  listServers: mock(() => Effect.succeed([])),
  isConnected: mock(() => Effect.succeed(false)),
  disconnectAllServers: mock(() => Effect.void),
});

// AgentRunner resolves the agent's persona through PersonaService; there is no
// built-in fallback prompt, so a persona that can't be resolved is a hard
// error. Provide a minimal stub that returns a valid "default" persona.
const mockPersonaService = partialFake<PersonaService>({
  getPersonaByIdentifier: mock((identifier: string) =>
    Effect.succeed({
      id: `builtin-${identifier}`,
      name: identifier,
      description: "Test persona",
      systemPrompt: "You are a test assistant.",
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
  ),
});

describe("AgentRunner", () => {
  function createTestLayer(overrides?: {
    readonly llm?: LLMService;
    readonly pluginRuntime?: PluginRuntimeService;
    readonly toolRegistry?: ToolRegistry;
    readonly config?: AgentConfigService;
  }): Layer.Layer<never, never, unknown> {
    return Layer.mergeAll(
      Layer.succeed(LoggerServiceTag, mockLogger),
      Layer.succeed(PresentationServiceTag, mockPresentationService),
      Layer.succeed(ToolRegistryTag, overrides?.toolRegistry ?? mockToolRegistry),
      Layer.succeed(SkillServiceTag, mockSkillService),
      Layer.succeed(AgentConfigServiceTag, overrides?.config ?? mockAgentConfigService),
      Layer.succeed(MCPServerManagerTag, mockMcpServerManager),
      Layer.succeed(LLMServiceTag, overrides?.llm ?? mockLlmService),
      Layer.succeed(TerminalServiceTag, mockTerminalService),
      Layer.succeed(FileSystem.FileSystem, mockFileSystem),
      Layer.succeed(FileSystemContextServiceTag, mockFileSystemContext),
      Layer.succeed(PersonaServiceTag, mockPersonaService),
      ...(overrides?.pluginRuntime
        ? [Layer.succeed(PluginRuntimeServiceTag, overrides.pluginRuntime)]
        : []),
    );
  }

  function runWithTestLayers<A, E>(
    program: Effect.Effect<A, E, unknown>,
    overrides?: {
      readonly llm?: LLMService;
      readonly pluginRuntime?: PluginRuntimeService;
      readonly toolRegistry?: ToolRegistry;
      readonly config?: AgentConfigService;
    },
  ): Promise<A> {
    return Effect.runPromise(
      program.pipe(Effect.provide(createTestLayer(overrides))) as Effect.Effect<A, E, never>,
    );
  }

  const mockAgent: Agent = {
    id: "test-agent-1",
    name: "Test Agent",
    description: "A test agent for unit testing",
    config: {
      persona: "default",
      llm: { provider: "openai", model: "gpt-4" },
      tools: ["tool1", "tool2"],
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const defaultOptions: AgentRunnerOptions = {
    agent: mockAgent,
    userInput: "Hello, how can you help me?",
    conversationId: "test-session-123",
  };

  describe("manual compaction cache reuse", () => {
    const history: ConversationMessages = [
      { role: "system", content: "The conversation's original system prompt." },
      ...Array.from({ length: 24 }, (_, index): ChatMessage => ({
        role: "user",
        content: `Exchange ${index}: ` + "detail ".repeat(300),
      })),
    ];
    const tools: ToolDefinition[] = [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: z.object({ path: z.string() }),
        },
      },
    ];

    it("reuses the real preceding turn's request when compacting its returned history", async () => {
      resetCacheLedger();
      const toolRegistry: ToolRegistry = {
        ...mockToolRegistry,
        getToolDefinitions: () => Effect.succeed([]),
        getToolDefinitionsFor: () => Effect.succeed([]),
      };
      const agent: Agent = {
        ...mockAgent,
        config: {
          ...mockAgent.config,
          tools: [],
          llm: { provider: "openai", model: "gpt-4o", reasoning: "high" },
        },
      };
      const requests: ChatCompletionOptions[] = [];
      const llm: LLMService = {
        ...mockLlmService,
        createChatCompletion: (_provider, request) => {
          requests.push(request);
          return Effect.succeed({
            id: `request-${requests.length}`,
            model: "gpt-4o",
            content: requests.length === 1 ? "Turn completed" : "Cached checkpoint",
            finishReason: "stop",
            usage: {
              promptTokens: 5000,
              completionTokens: 100,
              totalTokens: 5100,
              cacheReadTokens: 4500,
            },
          });
        },
      };
      try {
        const response = await runWithTestLayers(
          AgentRunner.run({
            agent,
            conversationId: "manual-after-turn",
            userInput: "Continue",
            stream: false,
            maxIterations: 1,
            disablePersistence: true,
            conversationHistory: [...history, ...history.slice(1)],
          }),
          { llm, toolRegistry },
        );
        const first = response.messages?.[0];
        if (!first || !response.messages) {
          throw new Error("Turn did not return its history");
        }
        const current: ConversationMessages = [first, ...response.messages.slice(1)];
        const outcome = await runWithTestLayers(
          AgentRunner.compactHistory(current, agent, "manual-after-turn", 32_000),
          { llm, toolRegistry },
        );
        expect(outcome).toBeDefined();
        expect(requests).toHaveLength(2);
        expect(requests[1]?.messages[0]).toEqual(requests[0]?.messages[0]);
        expect(requests[1]?.tools).toEqual(requests[0]?.tools);
        expect(requests[1]?.toolChoice).toBe("none");
        expect(requests[1]?.reasoning).toBe("high");
      } finally {
        resetCacheLedger();
      }
    });

    it.each(["unchanged", "rewritten", "cold", "plugin"] as const)(
      "selects the manual summary path without changing reasoning (%s)",
      async (scenario) => {
        resetCacheLedger();
        const agent: Agent = {
          ...mockAgent,
          config: { ...mockAgent.config, llm: { ...mockAgent.config.llm, reasoning: "high" } },
        };
        const conversationId = "manual-compaction-cache";
        const conversationKey = promptCacheKey(agent.id, conversationId);
        await Effect.runPromise(
          observePromptCache(
            {
              logger: mockLogger,
              runMetrics: createAgentRunMetrics({ agent, conversationId }),
              conversationKey,
              provider: "openai",
              model: "gpt-4",
              emit: undefined,
            },
            tools,
            history,
          ),
        );
        recordCacheUsage(conversationKey, { promptTokens: 5000, cacheReadTokens: 4500 });
        if (scenario === "cold") {
          resetCacheLedger();
        }
        const requests: ChatCompletionOptions[] = [];
        const llm: LLMService = {
          ...mockLlmService,
          createChatCompletion: (_provider, request) => {
            requests.push(request);
            return Effect.succeed({
              id: "cached-summary",
              model: "gpt-4",
              content: "Cached checkpoint",
              finishReason: "stop",
              usage: {
                promptTokens: 5000,
                completionTokens: 100,
                totalTokens: 5100,
                cacheReadTokens: 4500,
              },
            });
          },
        };
        const fallback = spyOn(AgentRunner, "runRecursive").mockImplementation(() =>
          Effect.succeed({ content: "Standalone checkpoint", conversationId }),
        );
        const closePlugin = mock(() => Effect.void);
        const pluginRuntime = partialFake<PluginRuntimeService>({
          openSession: () =>
            Effect.succeed(
              partialFake<PluginSession>({
                runCompactTools: () => Effect.succeed({ status: "abstained", reason: "test" }),
                describeHook: () => undefined,
                close: closePlugin,
              }),
            ),
          emitLifecycleEvent: () => Effect.void,
        });
        const current: ConversationMessages =
          scenario === "rewritten"
            ? [history[0], { role: "user", content: "rewritten" }, ...history.slice(2)]
            : [...history];
        try {
          const outcome = await runWithTestLayers(
            AgentRunner.compactHistory(current, agent, conversationId, 16_000),
            { llm, ...(scenario === "plugin" ? { pluginRuntime } : {}) },
          );
          expect(outcome).toBeDefined();
          if (scenario === "rewritten" || scenario === "cold") {
            expect(requests).toHaveLength(0);
            expect(fallback).toHaveBeenCalled();
            expect(
              outcome?.messages.some(
                (message) =>
                  message.kind === "summary" && message.content === "Standalone checkpoint",
              ),
            ).toBe(true);
          } else {
            expect(fallback).not.toHaveBeenCalled();
            expect(requests).toHaveLength(1);
            expect(requests[0]?.tools).toEqual(tools);
            expect(requests[0]?.messages[0]).toEqual(history[0]);
            expect(requests[0]?.toolChoice).toBe("none");
            expect(requests[0]?.reasoning).toBe("high");
          }
          if (scenario === "plugin") {
            expect(closePlugin).toHaveBeenCalledTimes(1);
          }
        } finally {
          fallback.mockRestore();
          resetCacheLedger();
        }
      },
    );
  });

  describe("runRecursive", () => {
    it("keeps compaction and extraction children in the active trace", async () => {
      let received: AgentRunnerOptions | undefined;
      const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
        received = options;
        return Effect.succeed({
          content: "summary",
          conversationId: options.conversationId ?? "child",
        });
      });
      try {
        const runChild = createNestedRunExecutor(
          {
            topRunId: "top-run",
            parentRunId: "parent-run",
            sessionId: "parent-conversation",
          },
          createAgentRunMetrics({ agent: mockAgent, conversationId: "parent-conversation" }),
        );
        await runWithTestLayers(
          runChild({
            agent: mockAgent,
            userInput: "summarize",
            conversationId: "child-conversation",
          }),
        );
        expect(received?.telemetryParent).toEqual({
          topRunId: "top-run",
          parentRunId: "parent-run",
          sessionId: "parent-conversation",
        });
        expect(received?.conversationId).toBe("child-conversation");
      } finally {
        spy.mockRestore();
      }
    });

    it("folds a nested run's spend into the parent, even when the nested run fails", async () => {
      const parentMetrics = createAgentRunMetrics({
        agent: mockAgent,
        conversationId: "parent-conversation",
      });
      const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
        options.onRunSpend?.({ costUSD: 0.02, costIncomplete: true, totalTokens: 900 });
        return Effect.fail(new Error("summarizer died"));
      });
      try {
        const runChild = createNestedRunExecutor(
          { topRunId: "top", parentRunId: "parent", sessionId: "session" },
          parentMetrics,
        );
        await runWithTestLayers(
          runChild({ agent: mockAgent, userInput: "summarize", conversationId: "child" }).pipe(
            Effect.catch(() => Effect.void),
          ),
        );
        expect(parentMetrics.sideCostUSD).toBeCloseTo(0.02, 8);
        expect(parentMetrics.sideCostUnknown).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    it("charges a nested run that ends after the parent settled as late spend, before returning", async () => {
      const parentMetrics = createAgentRunMetrics({
        agent: mockAgent,
        conversationId: "parent-conversation",
      });
      let parentSettled = false;
      const order: string[] = [];
      const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) =>
        Effect.sync(() => {
          parentSettled = true;
          options.onRunSpend?.({ costUSD: 0.03, costIncomplete: false, totalTokens: 500 });
          return { content: "lessons", conversationId: "child" };
        }),
      );
      try {
        const runChild = createNestedRunExecutor(
          { topRunId: "top", parentRunId: "parent", sessionId: "session" },
          parentMetrics,
          {},
          {
            hasParentSettled: () => parentSettled,
            charge: (spend) =>
              Effect.sleep("5 millis").pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    order.push(`late ${String(spend.costUSD)}`);
                  }),
                ),
              ),
          },
        );
        await runWithTestLayers(
          runChild({ agent: mockAgent, userInput: "extract", conversationId: "child" }).pipe(
            Effect.andThen(
              Effect.sync(() => {
                order.push("returned");
              }),
            ),
          ),
        );
        expect(order).toEqual(["late 0.03", "returned"]);
        expect(parentMetrics.sideCostUSD).toBe(0);
      } finally {
        spy.mockRestore();
      }
    });

    it("should force non-streaming for internal runs", async () => {
      const options = {
        ...defaultOptions,
        conversationId: "test-conv-456",
        stream: true,
        maxIterations: 1,
      };

      const result = await runWithTestLayers(AgentRunner.runRecursive(options));

      expect(result).toBeDefined();
      expect(result.content).toBe("Hello world");
    });
  });

  describe("run", () => {
    it("enforces the configured live limit on subagents requested by the model", async () => {
      const supervisor = await Effect.runPromise(createSubagentSupervisor({ outlivesRuns: true }));
      const children = spyOn(AgentRunner, "runRecursive").mockReturnValue(Effect.never);
      let requests = 0;
      const llm: LLMService = {
        ...mockLlmService,
        createChatCompletion: () => {
          requests += 1;
          return Effect.succeed({
            id: `fanout-${requests}`,
            model: "gpt-4",
            content: requests === 1 ? "" : "done",
            ...(requests === 1
              ? {
                  toolCalls: Array.from({ length: 3 }, (_, index) => ({
                    id: `spawn-${index}`,
                    type: "function" as const,
                    function: {
                      name: "spawn_subagent",
                      arguments: JSON.stringify({ task: `investigation ${index}` }),
                    },
                  })),
                }
              : {}),
          });
        },
      };
      try {
        const program = Effect.gen(function* () {
          const registry = yield* ToolRegistryTag;
          for (const tool of createSubagentTools()) {
            yield* registry.registerTool(tool);
          }
          return yield* AgentRunner.run({
            ...defaultOptions,
            agent: {
              ...mockAgent,
              config: { ...mockAgent.config, tools: ["spawn_subagent"] },
            },
            stream: false,
            maxIterations: 2,
            subagents: supervisor,
          });
        }).pipe(
          Effect.provide(createToolRegistryLayer()),
          Effect.provideService(AgentConfigServiceTag, {
            ...mockAgentConfigService,
            appConfig: mockAgentConfigService.appConfig.pipe(
              Effect.map((config) => ({ ...config, maxLiveSubagents: 2 })),
            ),
          }),
          Effect.provideService(PresentationServiceTag, {
            ...mockPresentationService,
            openEphemeralRegion: () => Effect.succeed("child-region"),
            appendEphemeralRegion: () => Effect.void,
            collapseEphemeralRegion: () => Effect.void,
            signalToolExecutionStarted: () => Effect.void,
          }),
        );
        const response = await runWithTestLayers(program, { llm });
        expect(supervisor.liveCount()).toBe(2);
        const results = response.messages?.filter((message) => message.role === "tool") ?? [];
        expect(results).toHaveLength(3);
        expect(
          results.filter((message) => message.content?.includes("already running")),
        ).toHaveLength(1);
        expect(
          results.some((message) => message.content?.includes("2 sub-agents are already running")),
        ).toBe(true);
      } finally {
        await Effect.runPromise(supervisor.close());
        children.mockRestore();
      }
    });

    it("uses the vLLM model currently served for this run", async () => {
      const requestedModels: string[] = [];
      const preferredModels: string[] = [];
      const llm = partialFake<LLMService>({
        ...mockLlmService,
        resolveLocalProviderBaseUrl: () => "http://localhost:8000/v1",
        fetchVllmServerModel: (_baseUrl: string, preferredModelId: string) => {
          preferredModels.push(preferredModelId);
          return Effect.succeed({ modelId: "Qwen/Qwen3-8B", contextWindow: 65536 });
        },
        createChatCompletion: (_provider: string, options: { model: string }) => {
          requestedModels.push(options.model);
          return Effect.succeed({
            id: "test-completion",
            model: options.model,
            content: "Hello world",
          });
        },
      });
      const agent: Agent = {
        ...mockAgent,
        config: {
          ...mockAgent.config,
          llm: { provider: "vllm", model: "stale-model-from-last-run" },
        },
      };

      await runWithTestLayers(
        AgentRunner.run({ ...defaultOptions, agent, stream: false, maxIterations: 1 }),
        { llm },
      );

      expect(requestedModels).toEqual(["Qwen/Qwen3-8B"]);
      expect(preferredModels).toEqual(["stale-model-from-last-run"]);
    });

    it("uses the SGLang model currently served for this run", async () => {
      const requestedModels: string[] = [];
      const llm = partialFake<LLMService>({
        ...mockLlmService,
        resolveLocalProviderBaseUrl: () => "http://localhost:30000/v1",
        fetchSglangServerModel: () =>
          Effect.succeed({ modelId: "Qwen/Qwen3-8B", contextWindow: 32768 }),
        createChatCompletion: (_provider: string, options: { model: string }) => {
          requestedModels.push(options.model);
          return Effect.succeed({
            id: "test-completion",
            model: options.model,
            content: "Hello world",
          });
        },
      });
      const agent: Agent = {
        ...mockAgent,
        config: { ...mockAgent.config, llm: { provider: "sglang", model: "stale-model" } },
      };

      await runWithTestLayers(
        AgentRunner.run({ ...defaultOptions, agent, stream: false, maxIterations: 1 }),
        { llm },
      );
      expect(requestedModels).toEqual(["Qwen/Qwen3-8B"]);
    });

    it("declares tools an earlier turn unlocked on every later run, after the eager tools", async () => {
      const deferredDefinition = {
        type: "function" as const,
        function: { name: "deferred_tool", description: "A deferred tool", parameters: {} },
      };
      const toolRegistry = partialFake<ToolRegistry>({
        ...mockToolRegistry,
        listAllTools: () => Effect.succeed(["tool1", "tool2", "deferred_tool"]),
        partitionByTier: () =>
          Effect.succeed({ eager: ["tool1", "tool2"], deferred: ["deferred_tool"] }),
        getToolSummaries: () =>
          Effect.succeed([{ name: "deferred_tool", summary: "A deferred tool" }]),
        getToolDefinitionsFor: (names: readonly string[]) =>
          Effect.succeed(
            [...MOCK_TOOL_DEFINITIONS, deferredDefinition].filter((definition) =>
              names.includes(definition.function.name),
            ),
          ),
      });
      const declaredToolNames: string[][] = [];
      const llm = partialFake<LLMService>({
        ...mockLlmService,
        createChatCompletion: (
          _provider: string,
          options: { tools?: { function: { name: string } }[] },
        ) => {
          declaredToolNames.push((options.tools ?? []).map((tool) => tool.function.name));
          return Effect.succeed({ id: "test-completion", model: "gpt-4", content: "done" });
        },
      });
      const unlockingTurn: ChatMessage[] = [
        { role: "user", content: "find it" },
        { role: "assistant", content: "found" },
        {
          role: "tool",
          name: "search_tools",
          tool_call_id: "call-1",
          content: "{}",
          unlockedToolNames: ["deferred_tool"],
        },
      ];

      await runWithTestLayers(
        AgentRunner.run({
          ...defaultOptions,
          stream: false,
          maxIterations: 1,
          conversationHistory: unlockingTurn,
        }),
        { llm, toolRegistry },
      );
      await runWithTestLayers(
        AgentRunner.run({
          ...defaultOptions,
          stream: false,
          maxIterations: 1,
          conversationHistory: [],
        }),
        { llm, toolRegistry },
      );

      const [restored, fresh] = declaredToolNames;
      expect(restored?.at(-1)).toBe("deferred_tool");
      expect(restored?.slice(0, -1)).toEqual(fresh);
      expect(fresh).not.toContain("deferred_tool");
    });

    it("carries a real search_tools unlock from one turn's returned history into the next run", async () => {
      const deferredTool: Tool<ToolRequirements> = {
        name: "linear_create_issue",
        description: "Create a Linear issue in a project. Full schema hidden until fetched.",
        summary: "Create a Linear issue in a project.",
        parameters: z.object({ title: z.string() }),
        hidden: false,
        riskLevel: "read-only",
        disclosure: "internal",
        egress: false,
        execute: () => Effect.succeed({ success: true, result: "" }),
        createSummary: undefined,
      };
      const deferredCategory = {
        id: "deferred-cat",
        displayName: "Deferred",
        loadTier: "deferred" as const,
      };
      const requests: { toolNames: string[]; systemPrompt: string }[] = [];
      const llm = partialFake<LLMService>({
        ...mockLlmService,
        createChatCompletion: (
          _provider: string,
          options: {
            tools?: { function: { name: string } }[];
            messages: ChatMessage[];
          },
        ) => {
          requests.push({
            toolNames: (options.tools ?? []).map((tool) => tool.function.name),
            systemPrompt: options.messages[0]?.content ?? "",
          });
          const isFirstRequest = requests.length === 1;
          return Effect.succeed({
            id: `request-${requests.length}`,
            model: "gpt-4",
            content: isFirstRequest ? "" : "done",
            ...(isFirstRequest
              ? {
                  toolCalls: [
                    {
                      id: "search-1",
                      type: "function" as const,
                      function: {
                        name: "search_tools",
                        arguments: JSON.stringify({ query: "create linear issue" }),
                      },
                    },
                  ],
                }
              : {}),
          });
        },
      });
      const agent: Agent = {
        ...mockAgent,
        config: { ...mockAgent.config, tools: ["search_tools", "linear_create_issue"] },
      };

      const firstTurn = await runWithTestLayers(
        Effect.gen(function* () {
          const registry = yield* ToolRegistryTag;
          yield* registry.registerTool(createSearchToolsTool());
          yield* registry.registerTool(deferredTool, deferredCategory);
          return yield* AgentRunner.run({
            ...defaultOptions,
            agent,
            stream: false,
            maxIterations: 3,
          });
        }).pipe(
          Effect.provide(createToolRegistryLayer()),
          Effect.provideService(PresentationServiceTag, {
            ...mockPresentationService,
            signalToolExecutionStarted: () => Effect.void,
          }),
        ),
        { llm },
      );

      const searchResult = firstTurn.messages?.find((message) => message.name === "search_tools");
      expect(searchResult?.unlockedToolNames).toEqual(["linear_create_issue"]);
      expect(requests[0]?.toolNames).not.toContain("linear_create_issue");
      expect(requests[1]?.toolNames).toContain("linear_create_issue");

      await runWithTestLayers(
        Effect.gen(function* () {
          const registry = yield* ToolRegistryTag;
          yield* registry.registerTool(createSearchToolsTool());
          yield* registry.registerTool(deferredTool, deferredCategory);
          return yield* AgentRunner.run({
            ...defaultOptions,
            agent,
            userInput: "and another one",
            stream: false,
            maxIterations: 1,
            conversationHistory: (firstTurn.messages ?? []).filter(
              (message) => message.role !== "system",
            ),
          });
        }).pipe(
          Effect.provide(createToolRegistryLayer()),
          Effect.provideService(PresentationServiceTag, {
            ...mockPresentationService,
            signalToolExecutionStarted: () => Effect.void,
          }),
        ),
        { llm },
      );

      const secondTurn = requests.at(-1);
      expect(secondTurn?.toolNames).toContain("linear_create_issue");
      expect(requests[0]?.systemPrompt).toContain("linear_create_issue");
      expect(secondTurn?.systemPrompt).not.toContain("linear_create_issue");
    });

    it("records the run's live egress taint on the messages it returns", async () => {
      const liveTaint = createEgressTaint();
      liveTaint.mark("a detached web_fetch");

      const result = await runWithTestLayers(
        AgentRunner.run({
          ...defaultOptions,
          stream: false,
          maxIterations: 1,
          egressTaint: liveTaint,
        }),
      );

      expect(result.messages?.some((message) => message.egressTainted === true)).toBe(true);
      expect(createEgressTaint(result.messages).isTainted()).toBe(true);
    });

    it("should execute agent with streaming when enabled", async () => {
      const options = {
        ...defaultOptions,
        stream: true,
        maxIterations: 1,
      };

      const result = await runWithTestLayers(AgentRunner.run(options));

      expect(result).toBeDefined();
      expect(result.content).toBe("Hello world");
      expect(result.conversationId).toBeDefined();
    });

    it("keeps one plugin session alive through the full non-internal run", async () => {
      const events: string[] = [];
      const session = partialFake<PluginSession>({
        runHook: () =>
          Effect.sync(() => {
            events.push("route");
            return { status: "abstained", reason: "test" } as const;
          }),
        runPolicyHook: () => Effect.succeed({ status: "abstained", reason: "not called" } as const),
        runWorkspace: () => Effect.succeed(undefined),
        describeHook: () => undefined,
        close: () =>
          Effect.sync(() => {
            events.push("close");
          }),
      });
      const pluginRuntime = partialFake<PluginRuntimeService>({
        openSession: () =>
          Effect.sync(() => {
            events.push("open");
            return session;
          }),
        listAgentTools: () => Effect.succeed([]),
      });
      const llm = partialFake<LLMService>({
        ...mockLlmService,
        createChatCompletion: () =>
          Effect.sync(() => {
            expect(events).toEqual(["open", "route"]);
            events.push("llm");
            return { id: "test-completion", model: "gpt-4", content: "Hello world" };
          }),
      });

      await runWithTestLayers(
        AgentRunner.run({ ...defaultOptions, stream: false, maxIterations: 1 }),
        { llm, pluginRuntime },
      );

      expect(events).toEqual(["open", "route", "llm", "close"]);
    });

    it("closes the plugin session when the run fails", async () => {
      let closes = 0;
      const session = partialFake<PluginSession>({
        runHook: () => Effect.succeed({ status: "abstained", reason: "test" } as const),
        runPolicyHook: () => Effect.succeed({ status: "abstained", reason: "not called" } as const),
        runWorkspace: () => Effect.succeed(undefined),
        describeHook: () => undefined,
        close: () =>
          Effect.sync(() => {
            closes += 1;
          }),
      });
      const pluginRuntime = partialFake<PluginRuntimeService>({
        openSession: () => Effect.succeed(session),
        listAgentTools: () => Effect.succeed([]),
      });
      const llm = partialFake<LLMService>({
        ...mockLlmService,
        createChatCompletion: () => Effect.fail(new Error("model unavailable")),
      });

      await expect(
        runWithTestLayers(AgentRunner.run({ ...defaultOptions, stream: false, maxIterations: 1 }), {
          llm,
          pluginRuntime,
        }),
      ).rejects.toThrow("model unavailable");
      expect(closes).toBe(1);
    });

    it("closes the plugin session when the run is interrupted", async () => {
      let enterModel!: () => void;
      const modelEntered = new Promise<void>((resolve) => {
        enterModel = resolve;
      });
      let closes = 0;
      const session = partialFake<PluginSession>({
        runHook: () => Effect.succeed({ status: "abstained", reason: "test" } as const),
        runPolicyHook: () => Effect.succeed({ status: "abstained", reason: "not called" } as const),
        runWorkspace: () => Effect.succeed(undefined),
        describeHook: () => undefined,
        close: () =>
          Effect.sync(() => {
            closes += 1;
          }),
      });
      const pluginRuntime = partialFake<PluginRuntimeService>({
        openSession: () => Effect.succeed(session),
        listAgentTools: () => Effect.succeed([]),
      });
      const llm = partialFake<LLMService>({
        ...mockLlmService,
        createChatCompletion: () => {
          enterModel();
          return Effect.never;
        },
      });
      const program = AgentRunner.run({ ...defaultOptions, stream: false, maxIterations: 1 }).pipe(
        Effect.provide(createTestLayer({ llm, pluginRuntime })),
      ) as Effect.Effect<unknown, unknown, never>;
      const fiber = Effect.runFork(program);

      await modelEntered;
      await Effect.runPromise(Fiber.interrupt(fiber));

      expect(closes).toBe(1);
    });

    /**
     * The regression: a goal cycle parked for approval, its resume timed out, and every later
     * cycle on that conversation failed with "Tool results are missing" before doing any work.
     */
    it("answers tool calls a previous run left unanswered before sending the history", async () => {
      const sent: ChatMessage[][] = [];
      const llm = partialFake<LLMService>({
        ...mockLlmService,
        createChatCompletion: (_provider: string, options: { messages: ChatMessage[] }) => {
          sent.push(options.messages);
          return Effect.succeed({ id: "test-completion", model: "gpt-4", content: "done" });
        },
      });
      const parkedTail: ChatMessage[] = [
        { role: "user", content: "continue the goal" },
        {
          role: "assistant",
          content: "checking",
          tool_calls: [
            {
              id: "call-parked",
              type: "function",
              function: { name: "execute_command", arguments: "{}" },
            },
          ],
        },
      ];

      await runWithTestLayers(
        AgentRunner.run({
          ...defaultOptions,
          stream: false,
          maxIterations: 1,
          conversationHistory: parkedTail,
        }),
        { llm },
      );

      const request = sent[0] ?? [];
      const callIndex = request.findIndex((message) =>
        message.tool_calls?.some((toolCall) => toolCall.id === "call-parked"),
      );
      expect(callIndex).toBeGreaterThanOrEqual(0);
      expect(request[callIndex + 1]).toMatchObject({
        role: "tool",
        tool_call_id: "call-parked",
      });
      expect(parkedTail).toHaveLength(2);
    });
  });

  describe("disablePersistence", () => {
    const agentWithMemoryTool: Agent = {
      ...mockAgent,
      config: { ...mockAgent.config, tools: ["tool1", "tool2", "manage_memory"] },
    };

    function lastRequestedToolNames(): string[] {
      const streamingMock = mockLlmService.createStreamingChatCompletion as Mock<
        LLMService["createStreamingChatCompletion"]
      >;
      const lastCall = streamingMock.mock.calls.at(-1);
      const llmOptions = lastCall?.[1] as { tools?: { function: { name: string } }[] };
      return (llmOptions.tools ?? []).map((tool) => tool.function.name);
    }

    it("withholds manage_memory when disablePersistence is set", async () => {
      const options = {
        ...defaultOptions,
        agent: agentWithMemoryTool,
        stream: true,
        maxIterations: 1,
        disablePersistence: true,
      };

      await runWithTestLayers(AgentRunner.run(options));

      expect(lastRequestedToolNames()).not.toContain("manage_memory");
    });

    it("keeps manage_memory when disablePersistence is not set", async () => {
      const options = {
        ...defaultOptions,
        agent: agentWithMemoryTool,
        stream: true,
        maxIterations: 1,
      };

      await runWithTestLayers(AgentRunner.run(options));

      expect(lastRequestedToolNames()).toContain("manage_memory");
    });
  });

  describe("tool readiness", () => {
    const SECRET_KEY = "sk-secret-value-123";
    const searchAgent: Agent = {
      ...mockAgent,
      config: {
        ...mockAgent.config,
        tools: ["tool1", "web_search"],
        webSearchProviders: ["brave"],
      },
    };

    const agentWithoutProvider: Agent = {
      ...mockAgent,
      config: { ...mockAgent.config, tools: ["tool1", "web_search"] },
    };

    function configWith(settings: {
      readonly globalProviders?: readonly string[];
      readonly keys?: Record<string, string>;
    }): AgentConfigService {
      return standIn<AgentConfigService>({
        ...mockAgentConfigService,
        appConfig: Effect.succeed({
          ...mockAppConfig,
          ...(settings.globalProviders === undefined
            ? {}
            : { web_search: { providers: settings.globalProviders } }),
        }),
        getOrElse: (key: string, fallback: unknown) =>
          Effect.succeed(settings.keys?.[key] ?? fallback),
      });
    }

    function registryWithWebSearch(): ToolRegistry {
      const webSearch = createWebSearchTool();
      return standIn<ToolRegistry>({
        ...mockToolRegistry,
        listAllTools: () => Effect.succeed(["tool1", "tool2", "web_search"]),
        getTool: (name: string) =>
          name === "web_search"
            ? Effect.succeed(webSearch)
            : Effect.succeed({ name, hidden: false, function: { name } }),
        getToolDefinitionsFor: (names: readonly string[]) =>
          Effect.succeed(
            [
              ...MOCK_TOOL_DEFINITIONS,
              { function: { name: "web_search", description: "s" } },
            ].filter((definition) => names.includes(definition.function.name)),
          ),
      });
    }

    function recordingLlm(declared: string[][], nativeSearch = false): LLMService {
      return standIn<LLMService>({
        ...mockLlmService,
        supportsNativeWebSearch: () => Effect.succeed(nativeSearch),
        createChatCompletion: (
          _provider: string,
          options: { tools?: { function: { name: string } }[] },
        ) => {
          declared.push((options.tools ?? []).map((tool) => tool.function.name));
          return Effect.succeed({ id: "test-completion", model: "gpt-4", content: "done" });
        },
      });
    }

    async function declaredToolsOfRun(
      config: AgentConfigService,
      options: { readonly nativeSearch?: boolean; readonly agent?: Agent } = {},
    ): Promise<string[]> {
      const declared: string[][] = [];
      await runWithTestLayers(
        AgentRunner.run({
          ...defaultOptions,
          agent: options.agent ?? searchAgent,
          stream: false,
          maxIterations: 1,
        }),
        {
          llm: recordingLlm(declared, options.nativeSearch),
          toolRegistry: registryWithWebSearch(),
          config,
        },
      );
      return declared[0] ?? [];
    }

    it("offers web_search when the configured provider has a key", async () => {
      const declared = await declaredToolsOfRun(
        configWith({ keys: { "web_search.brave.api_key": SECRET_KEY } }),
      );
      expect(declared).toContain("web_search");
    });

    it("leaves web_search out when the configured provider has no key", async () => {
      const declared = await declaredToolsOfRun(configWith({}));
      expect(declared).not.toContain("web_search");
      expect(declared).toContain("tool1");
    });

    it("leaves web_search out when no provider is configured and the model has no native search", async () => {
      const declared = await declaredToolsOfRun(configWith({}), { agent: agentWithoutProvider });
      expect(declared).not.toContain("web_search");
    });

    it("offers web_search when no order is set and any provider has a key", async () => {
      const declared = await declaredToolsOfRun(
        configWith({ keys: { "web_search.exa.api_key": SECRET_KEY } }),
        { agent: agentWithoutProvider },
      );
      expect(declared).toContain("web_search");
    });

    it("leaves web_search out when only providers off the agent's order have keys", async () => {
      const declared = await declaredToolsOfRun(
        configWith({ keys: { "web_search.exa.api_key": SECRET_KEY } }),
      );
      expect(declared).not.toContain("web_search");
    });

    it("offers web_search without a key when the model hosts native search", async () => {
      const declared = await declaredToolsOfRun(configWith({}), {
        agent: agentWithoutProvider,
        nativeSearch: true,
      });
      expect(declared).toContain("web_search");
    });

    it("declares the same tools across two runs with unchanged readiness", async () => {
      const config = configWith({ keys: { "web_search.brave.api_key": SECRET_KEY } });
      const firstRun = await declaredToolsOfRun(config);
      const secondRun = await declaredToolsOfRun(config);
      expect(secondRun).toEqual(firstRun);

      const unreadyConfig = configWith({});
      expect(await declaredToolsOfRun(unreadyConfig)).toEqual(
        await declaredToolsOfRun(unreadyConfig),
      );
    });

    it("changes the declared tools only when a key appears between runs", async () => {
      const withoutKey = await declaredToolsOfRun(configWith({}));
      const withKey = await declaredToolsOfRun(
        configWith({ keys: { "web_search.brave.api_key": SECRET_KEY } }),
      );
      expect(withoutKey).not.toContain("web_search");
      expect(withKey).toEqual([...withoutKey, "web_search"]);
    });

    it("logs the omission with a reason class and never the key", async () => {
      const debugSpy = spyOn(mockLogger, "debug");
      debugSpy.mockClear();
      await declaredToolsOfRun(configWith({}));
      const logged = JSON.stringify(debugSpy.mock.calls);
      expect(logged).toContain("web_search");
      expect(logged).toContain("missing_credential");

      debugSpy.mockClear();
      await declaredToolsOfRun(configWith({ keys: { "web_search.brave.api_key": SECRET_KEY } }));
      expect(JSON.stringify(debugSpy.mock.calls)).not.toContain(SECRET_KEY);
    });

    it("does not let a deferred index list a tool that is not ready", async () => {
      const webSearch = createWebSearchTool();
      const summaryRequests: (readonly string[])[] = [];
      const registry = standIn<ToolRegistry>({
        ...registryWithWebSearch(),
        getTool: (name: string) =>
          name === "web_search"
            ? Effect.succeed(webSearch)
            : Effect.succeed({ name, hidden: false, function: { name } }),
        partitionByTier: (names: readonly string[]) =>
          Effect.succeed({
            eager: names.filter((name) => name !== "web_search"),
            deferred: names.filter((name) => name === "web_search"),
          }),
        getToolSummaries: (names: readonly string[]) => {
          summaryRequests.push(names);
          return Effect.succeed([]);
        },
      });
      await runWithTestLayers(
        AgentRunner.run({ ...defaultOptions, agent: searchAgent, stream: false, maxIterations: 1 }),
        { llm: recordingLlm([]), toolRegistry: registry, config: configWith({}) },
      );
      expect(summaryRequests.flat()).not.toContain("web_search");
    });
  });

  describe("pinInitialMessage", () => {
    function lastRequestedMessages(): { role: string; kind?: string; content?: string }[] {
      const streamingMock = mockLlmService.createStreamingChatCompletion as Mock<
        LLMService["createStreamingChatCompletion"]
      >;
      const lastCall = streamingMock.mock.calls.at(-1);
      const llmOptions = lastCall?.[1] as {
        messages?: { role: string; kind?: string; content?: string }[];
      };
      return llmOptions.messages ?? [];
    }

    it("tags the initial user message kind: task when set", async () => {
      const options = {
        ...defaultOptions,
        userInput: "Emit exactly two fenced blocks, nothing before or after them.",
        stream: true,
        maxIterations: 1,
        pinInitialMessage: true,
      };

      await runWithTestLayers(AgentRunner.run(options));

      const initialUserMessage = lastRequestedMessages().find((message) => message.role === "user");
      expect(initialUserMessage?.kind).toBe("task");
    });

    it("leaves the initial user message untagged for an ordinary turn", async () => {
      const options = {
        ...defaultOptions,
        stream: true,
        maxIterations: 1,
      };

      await runWithTestLayers(AgentRunner.run(options));

      const initialUserMessage = lastRequestedMessages().find((message) => message.role === "user");
      expect(initialUserMessage?.kind).toBeUndefined();
    });
  });

  describe("queued media attachments", () => {
    const cases: readonly {
      readonly name: string;
      readonly typed: boolean;
      readonly options: Pick<AgentRunnerOptions, "remoteCaller" | "ingestUserInputPaths">;
      readonly attaches: boolean;
      readonly vision?: boolean;
    }[] = [
      { name: "attaches a typed path", typed: true, options: {}, attaches: true },
      { name: "does not attach a background path", typed: false, options: {}, attaches: false },
      {
        name: "does not attach a remote caller's path",
        typed: true,
        options: { remoteCaller: { door: "webhook", name: "uploads" } },
        attaches: false,
      },
      {
        name: "respects disabled path ingestion",
        typed: true,
        options: { ingestUserInputPaths: false },
        attaches: false,
      },
      {
        name: "explains when the model cannot ingest the typed image",
        typed: true,
        options: {},
        attaches: false,
        vision: false,
      },
    ];

    it.each(cases)("$name", async ({ typed, options, attaches, vision = true }) => {
      const directory = await mkdtemp(join(os.tmpdir(), "jazz-queued-media-"));
      try {
        const png = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jA1sAAAAASUVORK5CYII=",
          "base64",
        );
        const imagePath = join(directory, "photo.png");
        const backgroundPath = join(directory, "background.png");
        await Promise.all([writeFile(imagePath, png), writeFile(backgroundPath, png)]);
        const captured: ChatMessage[][] = [];
        const llm: LLMService = {
          ...mockLlmService,
          resolveLocalProviderBaseUrl: () => "http://localhost:11434/api",
          fetchOllamaModelDetails: () =>
            Effect.succeed({ capabilities: vision ? ["vision"] : [], contextWindow: 32768 }),
          createChatCompletion: (_provider, request) => {
            captured.push([...request.messages]);
            return Effect.succeed({ id: "queued-media", model: "test-vision", content: "done" });
          },
        };
        const ownText = "Describe ./photo.png";
        const content = `${ownText}\nBackground output: ${backgroundPath}`;
        let waiting = true;
        await runWithTestLayers(
          AgentRunner.run({
            ...defaultOptions,
            ...options,
            agent: {
              ...mockAgent,
              config: {
                ...mockAgent.config,
                llm: { provider: "ollama", model: "test-vision" },
              },
            },
            stream: false,
            maxIterations: 1,
            checkQueuedMessage: () => {
              if (!waiting) {
                return undefined;
              }
              waiting = false;
              return { content, ...(typed ? { typed: ownText } : {}) };
            },
          }).pipe(
            Effect.provideService(FileSystemContextServiceTag, {
              ...mockFileSystemContext,
              getCwd: () => Effect.succeed(directory),
            }),
          ),
          { llm },
        );
        expect(captured).toHaveLength(1);
        const delivered = captured[0]?.find((message) => message.content.startsWith(ownText));
        expect(delivered).toBeDefined();
        expect(delivered?.attachments?.map((attachment) => attachment.path) ?? []).toEqual(
          attaches ? [imagePath] : [],
        );
        if (!vision) {
          expect(delivered?.content).toContain("this model has no image input");
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  });

  describe("withholdInteractiveTools", () => {
    const agentWithAskTool: Agent = {
      ...mockAgent,
      config: { ...mockAgent.config, tools: ["tool1", "ask_user_question", "ask_file_picker"] },
    };

    function lastRequestedToolNames(): string[] {
      const streamingMock = mockLlmService.createStreamingChatCompletion as Mock<
        LLMService["createStreamingChatCompletion"]
      >;
      const lastCall = streamingMock.mock.calls.at(-1);
      const llmOptions = lastCall?.[1] as { tools?: { function: { name: string } }[] };
      return (llmOptions.tools ?? []).map((tool) => tool.function.name);
    }

    it("withholds the soliciting tools when nobody can answer", async () => {
      await runWithTestLayers(
        AgentRunner.run({
          ...defaultOptions,
          agent: agentWithAskTool,
          stream: true,
          maxIterations: 1,
          withholdInteractiveTools: true,
        }),
      );

      // Not offered rather than failing at call time: a CI run that stops to ask
      // something hangs until its timeout for nobody.
      expect(lastRequestedToolNames()).not.toContain("ask_user_question");
      expect(lastRequestedToolNames()).not.toContain("ask_file_picker");
      expect(lastRequestedToolNames()).toContain("tool1");
    });

    it("keeps them when the surface can relay a question", async () => {
      await runWithTestLayers(
        AgentRunner.run({
          ...defaultOptions,
          agent: agentWithAskTool,
          stream: true,
          maxIterations: 1,
        }),
      );

      expect(lastRequestedToolNames()).toContain("ask_user_question");
    });
  });

  describe("the effective tool set", () => {
    /**
     * Every name the run resolved, aliases and hidden execute halves included — the list
     * `partitionByTier` is handed, which is also the set the executor rejects off-list
     * calls against.
     */
    function lastEffectiveToolNames(): readonly string[] {
      const partitionMock = mockToolRegistry.partitionByTier as Mock<
        ToolRegistry["partitionByTier"]
      >;
      return partitionMock.mock.calls.at(-1)?.[0] ?? [];
    }

    // The registry mock is shared by every test in this file, so a swapped-in `getTool`
    // has to be put back or the next describe inherits tool1's alias.
    const originalGetTool = (
      mockToolRegistry.getTool as Mock<ToolRegistry["getTool"]>
    ).getMockImplementation();
    afterEach(() => {
      const getToolMock = mockToolRegistry.getTool as Mock<ToolRegistry["getTool"]>;
      if (originalGetTool !== undefined) {
        getToolMock.mockImplementation(originalGetTool);
      }
    });

    /** Gives `tool1` an alias and a gated execute half, as the real shell tool has. */
    function withDerivedNames(): void {
      const getToolMock = mockToolRegistry.getTool as Mock<ToolRegistry["getTool"]>;
      getToolMock.mockImplementation((name: string) =>
        Effect.succeed({
          name,
          ...(name === "tool1"
            ? { aliases: ["tool1_alias"], approvalExecuteToolName: "execute_tool1" }
            : { approvalExecuteToolName: undefined }),
          longRunning: false,
          timeoutMs: undefined,
          function: { name, description: `Description for ${name}` },
        } as never),
      );
    }

    it("admits the alias and execute half of a tool it granted", async () => {
      withDerivedNames();

      await runWithTestLayers(
        AgentRunner.run({ ...defaultOptions, stream: true, maxIterations: 1 }),
      );

      // The execute half has to be in here or an approved gated call has nothing to run.
      expect(lastEffectiveToolNames()).toContain("tool1");
      expect(lastEffectiveToolNames()).toContain("tool1_alias");
      expect(lastEffectiveToolNames()).toContain("execute_tool1");
    });

    it("does not let expansion hand back a name the deny list removed", async () => {
      withDerivedNames();

      await runWithTestLayers(
        AgentRunner.run({
          ...defaultOptions,
          agent: {
            ...mockAgent,
            config: { ...mockAgent.config, deniedTools: ["tool1_alias", "execute_tool1"] },
          },
          stream: true,
          maxIterations: 1,
        }),
      );

      // Denying only the alias leaves the tool itself granted — nonsense as a config, but
      // the denial must still hold, or every deny entry is one alias away from meaningless.
      expect(lastEffectiveToolNames()).toContain("tool1");
      expect(lastEffectiveToolNames()).not.toContain("tool1_alias");
      expect(lastEffectiveToolNames()).not.toContain("execute_tool1");
    });
  });

  describe("companion tools", () => {
    function lastEffectiveToolNames(): readonly string[] {
      const partitionMock = mockToolRegistry.partitionByTier as Mock<
        ToolRegistry["partitionByTier"]
      >;
      return partitionMock.mock.calls.at(-1)?.[0] ?? [];
    }
    const originalGetTool = (
      mockToolRegistry.getTool as Mock<ToolRegistry["getTool"]>
    ).getMockImplementation();
    afterEach(() => {
      const getToolMock = mockToolRegistry.getTool as Mock<ToolRegistry["getTool"]>;
      if (originalGetTool !== undefined) {
        getToolMock.mockImplementation(originalGetTool);
      }
    });

    /** Gives `tool1` companions, as `spawn_subagent` has `wait_subagents`. */
    function withCompanions(): void {
      const getToolMock = mockToolRegistry.getTool as Mock<ToolRegistry["getTool"]>;
      getToolMock.mockImplementation((name: string) =>
        Effect.succeed({
          name,
          approvalExecuteToolName: undefined,
          ...(name === "tool1" ? { companionTools: ["manage_memory", "not_registered"] } : {}),
          longRunning: false,
          timeoutMs: undefined,
          function: { name, description: `Description for ${name}` },
        } as never),
      );
    }

    it("grants a tool's registered companions with it", async () => {
      await runWithTestLayers(
        AgentRunner.run({ ...defaultOptions, stream: true, maxIterations: 1 }),
      );
      expect(lastEffectiveToolNames()).not.toContain("manage_memory");

      withCompanions();
      await runWithTestLayers(
        AgentRunner.run({ ...defaultOptions, stream: true, maxIterations: 1 }),
      );
      expect(lastEffectiveToolNames()).toContain("manage_memory");
      expect(lastEffectiveToolNames()).not.toContain("not_registered");
    });

    it("leaves a denied companion denied", async () => {
      withCompanions();
      await runWithTestLayers(
        AgentRunner.run({
          ...defaultOptions,
          agent: {
            ...mockAgent,
            config: { ...mockAgent.config, deniedTools: ["manage_memory"] },
          },
          stream: true,
          maxIterations: 1,
        }),
      );
      expect(lastEffectiveToolNames()).toContain("tool1");
      expect(lastEffectiveToolNames()).not.toContain("manage_memory");
    });
  });

  describe("toolAllowlist", () => {
    function lastRequestedToolNames(): string[] {
      const streamingMock = mockLlmService.createStreamingChatCompletion as Mock<
        LLMService["createStreamingChatCompletion"]
      >;
      const lastCall = streamingMock.mock.calls.at(-1);
      const llmOptions = lastCall?.[1] as { tools?: { function: { name: string } }[] };
      return (llmOptions.tools ?? []).map((tool) => tool.function.name);
    }

    it("withholds tools outside the inherited allowlist", async () => {
      const options = {
        ...defaultOptions,
        agent: { ...mockAgent, config: { ...mockAgent.config, tools: ["tool1", "tool2"] } },
        stream: true,
        maxIterations: 1,
        toolAllowlist: ["tool1"],
      };

      await runWithTestLayers(AgentRunner.run(options));

      const requested = lastRequestedToolNames();
      expect(requested).toContain("tool1");
      expect(requested).not.toContain("tool2");
    });

    it("leaves the toolset untouched when no allowlist is inherited", async () => {
      const options = {
        ...defaultOptions,
        agent: { ...mockAgent, config: { ...mockAgent.config, tools: ["tool1", "tool2"] } },
        stream: true,
        maxIterations: 1,
      };

      await runWithTestLayers(AgentRunner.run(options));

      expect(lastRequestedToolNames()).toContain("tool2");
    });
  });
});

describe("runContextBoundary", () => {
  it("gives an operator's run its paths, AGENTS.md and preferences", () => {
    expect(runContextBoundary("default", {})).toEqual({
      ingestsUserInputPaths: true,
      injectsProjectInstructions: true,
      injectsPreferences: true,
    });
  });

  it("gives a remote caller's run none of the operator's context", () => {
    // A `public` caller must learn nothing about the operator, and a path in its text names
    // a file on this machine it has no right to have uploaded.
    expect(runContextBoundary("default", { remoteCaller: { door: "peer", name: "sam" } })).toEqual({
      ingestsUserInputPaths: false,
      injectsProjectInstructions: false,
      injectsPreferences: false,
    });
  });

  it("stops path ingestion alone when the caller asks for that", () => {
    expect(runContextBoundary("default", { ingestUserInputPaths: false })).toEqual({
      ingestsUserInputPaths: false,
      injectsProjectInstructions: true,
      injectsPreferences: true,
    });
  });

  it("keeps the summarizer off paths and AGENTS.md", () => {
    const boundary = runContextBoundary("summarizer", {});
    expect(boundary.ingestsUserInputPaths).toBe(false);
    expect(boundary.injectsProjectInstructions).toBe(false);
  });
});

describe("runRecordBoundary", () => {
  it("records the limits a resumed run must get back", () => {
    expect(
      runRecordBoundary({
        agent: {} as Agent,
        userInput: "",
        toolAllowlist: ["ls"],
        withholdInteractiveTools: true,
        disablePersistence: true,
        remoteCaller: { door: "webhook", name: "deploys" },
        maxDurationMs: 60_000,
      }),
    ).toEqual({
      toolAllowlist: ["ls"],
      withholdInteractiveTools: true,
      disablePersistence: true,
      remoteCaller: { door: "webhook", name: "deploys" },
      budget: { maxDurationMs: 60_000 },
    });
  });

  it("records nothing for a run with no limits of its own", () => {
    expect(runRecordBoundary({ agent: {} as Agent, userInput: "" })).toEqual({});
  });
});
