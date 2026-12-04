/**
 * Exercise transcript splitting, checkpoint merging and summarizer configuration with
 * injected runners. No inference is performed; failure cases must preserve the original
 * conversation and policy settings while keeping tool call/result pairs valid.
 */
import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { invalidInput, partialFake } from "@/core/test-support/fakes";
import { AgentConfigServiceTag, type AgentConfigService } from "../../interfaces/agent-config";
import { LLMServiceTag, type LLMService } from "../../interfaces/llm";
import { LoggerServiceTag, type LoggerService } from "../../interfaces/logger";
import { PresentationServiceTag, type PresentationService } from "../../interfaces/presentation";
import type { Agent, AgentConfig, AppConfig } from "../../types";
import { LLMRequestError } from "../../types/errors";
import type { ChatMessage, ConversationMessages } from "../../types/message";
import { frameUntrusted, UNTRUSTED_DATA_INSTRUCTION } from "../../utils/untrusted-content";
import { createEgressTaint, taintedEgressNeedsApproval } from "../execution/egress-taint";
import { recordingLogger } from "../test-logger";
import { collectUnlockedToolNames } from "../tools/unlocked-tools";
import type { AgentResponse } from "../types";
import type { ReduceToolResultsFn } from "./advised-tool-clearing";
import {
  chunkForSummarizer,
  RECENT_TAIL_MAX_TOKENS,
  RECENT_TAIL_MIN_TOKENS,
  recentTailTokenBudget,
  selectSummarizerModel,
  Summarizer,
  type AutoCompaction,
  type CompactionOutcome,
  type CompactionProgress,
  type CompactionProgressObserver,
  type RecursiveRunner,
} from "./summarizer";
import { DEFAULT_TOKEN_COUNTER } from "./token-counter";
import { clearToolResults } from "./tool-result-clearing";
import { readJournal } from "./work-journal";

// Helper to create a mock agent
function createMockAgent(overrides: Partial<Agent> = {}): Agent {
  const config: AgentConfig = {
    llm: { provider: "openai", model: "gpt-4" },
    persona: "default",
    tools: [],
  };
  return {
    id: "test-agent",
    name: "Test Agent",
    description: "A test agent",
    config,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

// Mock logger that does nothing
const mockLogger: LoggerService = {
  debug: () => Effect.void,
  info: () => Effect.void,
  warn: () => Effect.void,
  error: () => Effect.void,
  setLogGroup: () => Effect.void,
  writeToFile: () => Effect.void,
  logToolCall: () => Effect.void,
  clearLogGroup: () => Effect.void,
  pushLogGroup: () => Effect.void,
  popLogGroup: () => Effect.void,
};

// Mock AppConfig
const mockAppConfig: AppConfig = {
  storage: { type: "file", path: "/tmp/test" },
  logging: { level: "info", format: "plain" },
};

// Mock AgentConfigService
const mockAgentConfigService: AgentConfigService = {
  appConfig: Effect.succeed(mockAppConfig),
  get: <A>(_key: string) => Effect.succeed(undefined as A),
  getOrElse: <A>(_key: string, fallback: A) => Effect.succeed(fallback),
  getOrFail: <A>(_key: string) => Effect.succeed(undefined as A),
  has: () => Effect.succeed(false),
  set: () => Effect.void,
  revision: Effect.succeed(0),
  secretStorageUnavailable: () => false,
  reloadIfChanged: () => Effect.succeed(false),
};

// Mock LLMService (minimal implementation for model selection)
const mockLLMService: LLMService = {
  getProvider: () =>
    Effect.succeed({
      name: "openai" as const,
      supportedModels: [
        { id: "gpt-4", supportsTools: true },
        { id: "gpt-4o-mini", supportsTools: true },
      ],
      defaultModel: "gpt-4",
      authenticate: () => Effect.void,
    }),
  listProviders: () => Effect.succeed([]),
  createChatCompletion: () =>
    Effect.succeed({ id: "mock-completion", model: "gpt-4", content: "" }),
  createStreamingChatCompletion: () =>
    Effect.fail(new LLMRequestError({ provider: "openai", message: "Not implemented in mock" })),
  supportsNativeWebSearch: () => Effect.succeed(false),
  resolveReasoningControl: () => Effect.succeed({ kind: "unknown" as const }),
  fetchOllamaModelDetails: () => Effect.succeed({}),
  fetchLlamaCppServerModel: () => Effect.succeed({}),
  fetchVllmServerModel: () => Effect.succeed({}),
  fetchSglangServerModel: () => Effect.succeed({}),
  resolveLocalProviderBaseUrl: () => "",
};

// Mock PresentationService (minimal implementation for tests)
const mockPresentationService: PresentationService = {
  presentThinking: () => Effect.void,
  presentCompletion: () => Effect.void,
  presentWarning: () => Effect.void,
  presentAgentResponse: () => Effect.void,
  renderMarkdown: (md) => Effect.succeed(md),
  formatToolArguments: () => "",
  formatToolResult: () => "",
  formatToolExecutionStart: () => Effect.succeed(""),
  formatToolExecutionComplete: () => Effect.succeed(""),
  formatToolExecutionError: () => Effect.succeed(""),
  formatToolsDetected: () => Effect.succeed(""),
  createStreamingRenderer: () =>
    Effect.succeed({
      handleEvent: () => Effect.void,
      setInterruptHandler: () => Effect.void,
      reset: () => Effect.void,
      flush: () => Effect.void,
    }),
  writeOutput: () => Effect.void,
  writeBlankLine: () => Effect.void,
  writeError: () => Effect.void,
  presentStatus: () => Effect.void,
  openEphemeralRegion: () => Effect.succeed("noop"),
  appendEphemeralRegion: () => Effect.void,
  collapseEphemeralRegion: () => Effect.void,
  requestApproval: () => Effect.succeed({ approved: true }),
  signalToolExecutionStarted: () => Effect.void,
  requestUserInput: () => Effect.succeed({ kind: "unavailable" as const }),
  requestFilePicker: () => Effect.succeed(""),
};

// Create a mock layer for testing
function createTestLayer(overrides?: {
  readonly llm?: LLMService;
  readonly presentation?: PresentationService;
  readonly logger?: LoggerService;
}) {
  return Layer.mergeAll(
    Layer.succeed(LoggerServiceTag, overrides?.logger ?? mockLogger),
    Layer.succeed(AgentConfigServiceTag, mockAgentConfigService),
    Layer.succeed(LLMServiceTag, overrides?.llm ?? mockLLMService),
    Layer.succeed(PresentationServiceTag, overrides?.presentation ?? mockPresentationService),
  );
}

// Mock recursive runner that returns a summary
function createMockRecursiveRunner(mockContent: string): RecursiveRunner {
  return (_options) =>
    Effect.succeed({
      content: mockContent,
      conversationId: "test-conv-id",
    } as AgentResponse);
}

describe("Summarizer", () => {
  describe("selectSummarizerModel", () => {
    it("defaults to the parent model when summarizerModel is unset", () => {
      const agent = createMockAgent();
      const result = selectSummarizerModel(agent);
      expect(result.config).toEqual({ provider: "openai", model: "gpt-4" });
      expect(result.warning).toBeUndefined();
    });

    it("uses a valid configured summarizerModel", () => {
      const agent = createMockAgent({
        config: {
          llm: {
            provider: "openai",
            model: "gpt-4",
            summarizerModel: "anthropic/claude-3-5-haiku-latest",
          },
          persona: "default",
          tools: [],
        },
      });
      const result = selectSummarizerModel(agent);
      expect(result.config).toEqual({
        provider: "anthropic",
        model: "claude-3-5-haiku-latest",
      });
      expect(result.warning).toBeUndefined();
    });

    it("falls back to the parent model and warns on an invalid summarizerModel", () => {
      const agent = createMockAgent({
        config: {
          llm: { provider: "openai", model: "gpt-4", summarizerModel: "garbage" },
          persona: "default",
          tools: [],
        },
      });
      const result = selectSummarizerModel(agent);
      expect(result.config).toEqual({ provider: "openai", model: "gpt-4" });
      expect(result.warning).toContain("garbage");
    });

    it("treats a null summarizerModel as unset (parent model, no warning)", () => {
      const agent = createMockAgent({
        config: {
          llm: { provider: "openai", model: "gpt-4", summarizerModel: invalidInput<string>(null) },
          persona: "default",
          tools: [],
        },
      });
      const result = selectSummarizerModel(agent);
      expect(result.config).toEqual({ provider: "openai", model: "gpt-4" });
      expect(result.warning).toBeUndefined();
    });

    it("falls back and warns on a non-string summarizerModel without throwing", () => {
      const agent = createMockAgent({
        config: {
          llm: { provider: "openai", model: "gpt-4", summarizerModel: invalidInput<string>(42) },
          persona: "default",
          tools: [],
        },
      });
      const result = selectSummarizerModel(agent);
      expect(result.config).toEqual({ provider: "openai", model: "gpt-4" });
      expect(result.warning).toContain("number");
    });
  });

  describe("summarizeHistory model selection", () => {
    it.each([undefined, "anthropic/claude-3-5-haiku-latest"])(
      "preserves configured reasoning for summaries (summarizerModel: %s)",
      async (summarizerModel) => {
        let capturedAgent: Agent | undefined;
        const agent = createMockAgent({
          config: {
            llm: {
              provider: "openai",
              model: "gpt-4",
              reasoning: "high",
              ...(summarizerModel === undefined ? {} : { summarizerModel }),
            },
            persona: "default",
            tools: [],
          },
        });
        const runner: RecursiveRunner = (options) => {
          capturedAgent = options.agent;
          return Effect.succeed({ content: "summary", conversationId: "conv-1" });
        };

        await Effect.runPromise(
          Summarizer.summarizeHistory(
            [{ role: "user", content: "Preserve the unresolved approval." }],
            agent,
            "conv-1",
            runner,
          ).pipe(Effect.provide(createTestLayer())) as Effect.Effect<ChatMessage, Error, never>,
        );

        expect(capturedAgent?.config.llm.reasoning).toBe("high");
        expect(agent.config.llm.reasoning).toBe("high");
      },
    );

    it("builds the summarizer agent with the configured summarizer model", async () => {
      let capturedAgent: Agent | undefined;
      const mockRunner: RecursiveRunner = (options) => {
        capturedAgent = options.agent;
        return Effect.succeed({
          content: "Summary",
          conversationId: "test-conv",
        } as AgentResponse);
      };

      const agent = createMockAgent({
        config: {
          llm: {
            provider: "openai",
            model: "gpt-4",
            summarizerModel: "anthropic/claude-3-5-haiku-latest",
          },
          persona: "default",
          tools: [],
        },
      });
      const messages: ChatMessage[] = [{ role: "user", content: "Test" }];

      await Effect.runPromise(
        Summarizer.summarizeHistory(messages, agent, "conv-1", mockRunner).pipe(
          Effect.provide(createTestLayer()),
        ) as Effect.Effect<ChatMessage, Error, never>,
      );

      expect(capturedAgent?.config.llm.provider).toBe("anthropic");
      expect(capturedAgent?.config.llm.model).toBe("claude-3-5-haiku-latest");
    });

    it("builds the summarizer agent with the parent model by default", async () => {
      let capturedAgent: Agent | undefined;
      const mockRunner: RecursiveRunner = (options) => {
        capturedAgent = options.agent;
        return Effect.succeed({
          content: "Summary",
          conversationId: "test-conv",
        } as AgentResponse);
      };

      const agent = createMockAgent();
      const messages: ChatMessage[] = [{ role: "user", content: "Test" }];

      await Effect.runPromise(
        Summarizer.summarizeHistory(messages, agent, "conv-1", mockRunner).pipe(
          Effect.provide(createTestLayer()),
        ) as Effect.Effect<ChatMessage, Error, never>,
      );

      expect(capturedAgent?.config.llm.provider).toBe("openai");
      expect(capturedAgent?.config.llm.model).toBe("gpt-4");
    });
  });

  describe("summarizeHistory", () => {
    it("should return empty message for empty history", async () => {
      const mockRunner = createMockRecursiveRunner("This should not be called");
      const agent = createMockAgent();

      const testEffect = Summarizer.summarizeHistory([], agent, "conv-1", mockRunner);

      const result = await Effect.runPromise(
        testEffect.pipe(Effect.provide(createTestLayer())) as Effect.Effect<
          ChatMessage,
          Error,
          never
        >,
      );

      expect(result.role).toBe("assistant");
      expect(result.content).toBe("No history to summarize.");
    });

    it("should call recursive runner with history text", async () => {
      let capturedInput: string | undefined;
      const mockRunner: RecursiveRunner = (options) => {
        capturedInput = options.userInput;
        return Effect.succeed({
          content: "Summary of conversation",
          conversationId: "test-conv",
        } as AgentResponse);
      };

      const agent = createMockAgent();
      const messages: ChatMessage[] = [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi there!" },
      ];

      const testEffect = Summarizer.summarizeHistory(messages, agent, "conv-1", mockRunner);

      const result = await Effect.runPromise(
        testEffect.pipe(Effect.provide(createTestLayer())) as Effect.Effect<
          ChatMessage,
          Error,
          never
        >,
      );

      expect(result.role).toBe("assistant");
      expect(result.content).toBe("Summary of conversation");
      expect(capturedInput).toContain(
        "Output only a Markdown checkpoint using this EXACT structure",
      );
      expect(capturedInput).toContain("## Constraints & Preferences");
      expect(capturedInput).toContain("### In Progress");
      expect(capturedInput).toContain("<conversation>");
      expect(capturedInput).toContain("</conversation>");
      expect(capturedInput).toContain(UNTRUSTED_DATA_INSTRUCTION);
      expect(capturedInput).toContain("[USER] Hello");
      expect(capturedInput).toContain("[ASSISTANT] Hi there!");
    });

    it("should include tool calls in history text", async () => {
      let capturedInput: string | undefined;
      const mockRunner: RecursiveRunner = (options) => {
        capturedInput = options.userInput;
        return Effect.succeed({
          content: "Summary",
          conversationId: "test-conv",
        } as AgentResponse);
      };

      const agent = createMockAgent();
      const messages: ChatMessage[] = [
        {
          role: "assistant",
          content: "Let me check that file.",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "read_file", arguments: '{"path":"/test.txt"}' },
            },
          ],
        },
      ];

      const testEffect = Summarizer.summarizeHistory(messages, agent, "conv-1", mockRunner);

      await Effect.runPromise(
        testEffect.pipe(Effect.provide(createTestLayer())) as Effect.Effect<
          ChatMessage,
          Error,
          never
        >,
      );

      // Arguments travel with the name: the summarizer is asked to preserve exact
      // file paths, so it has to be able to see them.
      expect(capturedInput).toContain("[Tool Calls: read_file(");
      expect(capturedInput).toContain("/test.txt");
    });

    it("should create summarizer agent with correct config", async () => {
      let capturedAgent: Agent | undefined;
      const mockRunner: RecursiveRunner = (options) => {
        capturedAgent = options.agent;
        return Effect.succeed({
          content: "Summary",
          conversationId: "test-conv",
        } as AgentResponse);
      };

      const agent = createMockAgent({ id: "my-agent", name: "My Agent" });
      const messages: ChatMessage[] = [{ role: "user", content: "Test" }];

      const testEffect = Summarizer.summarizeHistory(messages, agent, "conv-1", mockRunner);

      await Effect.runPromise(
        testEffect.pipe(Effect.provide(createTestLayer())) as Effect.Effect<
          ChatMessage,
          Error,
          never
        >,
      );

      expect(capturedAgent?.id).toBe("summarizer");
      expect(capturedAgent?.name).toBe("Summarizer");
      expect(capturedAgent?.config.persona).toBe("summarizer");
    });

    it("should use max iterations of 1 for summarizer", async () => {
      let capturedMaxIterations: number | undefined;
      const mockRunner: RecursiveRunner = (options) => {
        capturedMaxIterations = options.maxIterations;
        return Effect.succeed({
          content: "Summary",
          conversationId: "test-conv",
        } as AgentResponse);
      };

      const agent = createMockAgent();
      const messages: ChatMessage[] = [{ role: "user", content: "Test" }];

      const testEffect = Summarizer.summarizeHistory(messages, agent, "conv-1", mockRunner);

      await Effect.runPromise(
        testEffect.pipe(Effect.provide(createTestLayer())) as Effect.Effect<
          ChatMessage,
          Error,
          never
        >,
      );

      expect(capturedMaxIterations).toBe(1);
    });

    it("should format messages with separators", async () => {
      let capturedInput: string | undefined;
      const mockRunner: RecursiveRunner = (options) => {
        capturedInput = options.userInput;
        return Effect.succeed({
          content: "Summary",
          conversationId: "test-conv",
        } as AgentResponse);
      };

      const agent = createMockAgent();
      const messages: ChatMessage[] = [
        { role: "user", content: "First message" },
        { role: "assistant", content: "Second message" },
        { role: "user", content: "Third message" },
      ];

      const testEffect = Summarizer.summarizeHistory(messages, agent, "conv-1", mockRunner);

      await Effect.runPromise(
        testEffect.pipe(Effect.provide(createTestLayer())) as Effect.Effect<
          ChatMessage,
          Error,
          never
        >,
      );

      // Messages should be separated by "---"
      expect(capturedInput).toContain("---");
      // Check the separator pattern
      const separatorCount = (capturedInput?.match(/---/g) || []).length;
      expect(separatorCount).toBe(2); // 3 messages = 2 separators
    });
  });

  describe("recentTailTokenBudget", () => {
    it("caps the tail on a large window", () => {
      expect(recentTailTokenBudget(1_000_000)).toBe(RECENT_TAIL_MAX_TOKENS);
      expect(recentTailTokenBudget(400_000)).toBe(RECENT_TAIL_MAX_TOKENS);
    });

    it("uses 20% of a mid-size window", () => {
      expect(recentTailTokenBudget(128_000)).toBe(25_600);
      expect(recentTailTokenBudget(200_000)).toBe(40_000);
    });

    it("raises the tail to the floor on a window where 20% falls short of it", () => {
      expect(recentTailTokenBudget(32_000)).toBe(RECENT_TAIL_MIN_TOKENS);
      expect(recentTailTokenBudget(36_000)).toBe(RECENT_TAIL_MIN_TOKENS);
    });

    it("never lets the floor take more than a quarter of a small window", () => {
      expect(recentTailTokenBudget(16_000)).toBe(4_000);
      expect(recentTailTokenBudget(2_000)).toBe(500);
    });
  });

  describe("splitMessages tail bounds", () => {
    const toolHeavyConversation = (turns: number, payloadChars: number): ConversationMessages => [
      { role: "system", content: "You are an assistant" },
      ...Array.from({ length: turns }, (_, turnIndex) => [
        { role: "user" as const, content: `Request ${turnIndex}` },
        { role: "assistant" as const, content: `Result ${turnIndex}: ${"r".repeat(payloadChars)}` },
      ]).flat(),
    ];

    const keptTokens = (messages: readonly ChatMessage[]): number =>
      messages.reduce(
        (total, message) =>
          total + DEFAULT_TOKEN_COUNTER.countMessage(message, { provider: "", modelId: "" }),
        0,
      );

    it("keeps no more than the cap verbatim on a 1M-token window", () => {
      const messages = toolHeavyConversation(60, 40_000);

      const result = Summarizer.splitMessages(messages, 1_000_000);

      expect(keptTokens(result.sanitizedRecentMessages)).toBeLessThanOrEqual(
        RECENT_TAIL_MAX_TOKENS,
      );
      expect(result.messagesToSummarize.length).toBeGreaterThan(0);
    });

    it("keeps up to the floor on a 32K window, above the bare 20% ratio", () => {
      const messages = toolHeavyConversation(40, 4_000);

      const result = Summarizer.splitMessages(messages, 32_000);
      const kept = keptTokens(result.sanitizedRecentMessages);

      expect(kept).toBeLessThanOrEqual(RECENT_TAIL_MIN_TOKENS);
      expect(kept).toBeGreaterThan(32_000 * 0.2);
    });

    it("still keeps the newest message when it alone exceeds a small window's budget", () => {
      const messages = toolHeavyConversation(3, 40_000);

      const result = Summarizer.splitMessages(messages, 8_000);

      expect(result.sanitizedRecentMessages).toHaveLength(1);
      expect(result.messagesToSummarize).toHaveLength(messages.length - 2);
    });
  });

  describe("splitMessages", () => {
    it("should preserve the system message", () => {
      const messages: ConversationMessages = [
        { role: "system", content: "You are an assistant" },
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi!" },
        { role: "user", content: "How are you?" },
        { role: "assistant", content: "Good!" },
      ];

      const result = Summarizer.splitMessages(messages, 2000);

      expect(result.systemMessage.content).toBe("You are an assistant");
    });

    it("should split older messages from recent ones", () => {
      // Create enough messages with enough content that the recent budget can't
      // absorb them all, so some older messages are left to summarize.
      const messages: ConversationMessages = [
        { role: "system", content: "You are an assistant" },
        ...Array.from({ length: 20 }, (_, index) => [
          { role: "user" as const, content: `User message ${index + 1}: ${"x".repeat(100)}` },
          {
            role: "assistant" as const,
            content: `Assistant response ${index + 1}: ${"y".repeat(100)}`,
          },
        ]).flat(),
      ];

      const result = Summarizer.splitMessages(messages, 2000);

      // Should have some messages to summarize
      expect(result.messagesToSummarize.length).toBeGreaterThan(0);
      // Should have some recent messages kept
      expect(result.sanitizedRecentMessages.length).toBeGreaterThan(0);
      // Total should account for all non-system messages
      expect(result.messagesToSummarize.length + result.sanitizedRecentMessages.length).toBe(
        messages.length - 1,
      );
    });

    it("should return empty messagesToSummarize when all messages fit in recent budget", () => {
      // Very few tiny messages with a large context window — everything fits in recent
      const messages: ConversationMessages = [
        { role: "system", content: "You are an assistant" },
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello!" },
      ];

      const result = Summarizer.splitMessages(messages, 200_000);

      // All non-system messages fit in recent budget, nothing to summarize
      expect(result.messagesToSummarize.length).toBe(0);
      expect(result.sanitizedRecentMessages.length).toBe(2);
    });

    it("should sanitize orphaned tool call references in recent messages", () => {
      const messages: ConversationMessages = [
        { role: "system", content: "You are an assistant" },
        // These will be in the "to summarize" portion (older)
        {
          role: "assistant",
          content: "Let me check that.",
          tool_calls: [
            {
              id: "tc-old",
              type: "function" as const,
              function: { name: "read_file", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "tc-old", content: "file contents" },
        // Pad with enough messages to push the above into the summarize portion
        ...Array.from({ length: 16 }, (_, index) => [
          { role: "user" as const, content: `Message ${index}: ${"z".repeat(100)}` },
          { role: "assistant" as const, content: `Response ${index}: ${"w".repeat(100)}` },
        ]).flat(),
        // This tool result references tc-old which will be in the summarized portion
        { role: "tool", tool_call_id: "tc-old", content: "orphaned result" },
      ];

      const result = Summarizer.splitMessages(messages, 2000);

      // The orphaned tool result (referencing tc-old) should be dropped from recent
      const orphanedToolResults = result.sanitizedRecentMessages.filter(
        (message) => message.role === "tool" && message.tool_call_id === "tc-old",
      );
      expect(orphanedToolResults.length).toBe(0);
    });
  });

  describe("compactIfNeeded", () => {
    it("should return original messages when under threshold", async () => {
      const mockRunner = createMockRecursiveRunner("This should not be called");
      const agent = createMockAgent();

      // Small message list that won't trigger compaction
      const messages: ConversationMessages = [
        { role: "system", content: "You are an assistant" },
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi!" },
      ];

      const testEffect = Summarizer.compactIfNeeded(messages, agent, "conv-1", mockRunner);

      const result = await Effect.runPromise(
        testEffect.pipe(Effect.provide(createTestLayer())) as Effect.Effect<
          AutoCompaction,
          never,
          never
        >,
      );

      expect(result.kind).toBe("not-needed");
    });

    it("reports the measured usage in the auto-compacting warning, not the threshold", async () => {
      const warnings: string[] = [];
      const presentation: PresentationService = {
        ...mockPresentationService,
        presentWarning: (_agentName, message) =>
          Effect.sync(() => {
            warnings.push(message);
          }),
      };
      const filler = "x ".repeat(200);
      const messages: ConversationMessages = [
        { role: "system", content: "You are an assistant" },
        { role: "user", content: `Review this PR. ${filler}` },
        ...Array.from({ length: 20 }, (_, index) => ({
          role: "assistant" as const,
          content: `Findings for file ${index}. ${filler}`,
        })),
      ];
      const maxTokens = 500;

      await Effect.runPromise(
        Summarizer.compactIfNeeded(
          messages,
          createMockAgent(),
          "conv-1",
          createMockRecursiveRunner("Summary."),
          maxTokens,
        ).pipe(Effect.provide(createTestLayer({ presentation }))) as Effect.Effect<
          AutoCompaction,
          never,
          never
        >,
      );

      const warning = warnings.find((message) => message.includes("auto-compacting"));
      const match = warning?.match(/~(\d+)% full \(~([\d,]+) of ([\d,]+) tokens\)/);
      expect(match).not.toBeNull();
      const [, percent, current, max] = match!;
      const currentTokens = Number(current!.replaceAll(",", ""));
      expect(Number(max!.replaceAll(",", ""))).toBe(maxTokens);
      expect(currentTokens).toBeGreaterThan(maxTokens * 0.8);
      expect(Number(percent)).toBe(Math.round((currentTokens / maxTokens) * 100));
    });

    it("compacts without notices when told not to announce", async () => {
      const warnings: string[] = [];
      const presentation: PresentationService = {
        ...mockPresentationService,
        presentWarning: (_agentName, message) =>
          Effect.sync(() => {
            warnings.push(message);
          }),
      };
      const filler = "x ".repeat(200);
      const messages: ConversationMessages = [
        { role: "system", content: "You are an assistant" },
        { role: "user", content: `Review this PR. ${filler}` },
        ...Array.from({ length: 20 }, (_, index) => ({
          role: "assistant" as const,
          content: `Findings for file ${index}. ${filler}`,
        })),
      ];

      const result = await Effect.runPromise(
        Summarizer.compactIfNeeded(
          messages,
          createMockAgent(),
          "conv-1",
          createMockRecursiveRunner("Summary."),
          500,
          false,
          undefined,
          undefined,
          false,
        ).pipe(Effect.provide(createTestLayer({ presentation }))) as Effect.Effect<
          AutoCompaction,
          never,
          never
        >,
      );

      expect(result.kind).toBe("compacted");
      expect(warnings).toEqual([]);
    });

    it("keeps a user-role message after compacting a single-shot tool-call run", async () => {
      const mockRunner = createMockRecursiveRunner("Summary of prior tool calls.");
      const agent = createMockAgent();

      const filler = "x ".repeat(200);
      const messages: ConversationMessages = [
        { role: "system", content: "You are an assistant" },
        { role: "user", content: `Review this PR. ${filler}` },
        ...Array.from({ length: 20 }, (_, index) => ({
          role: "assistant" as const,
          content: `Findings for file ${index}. ${filler}`,
        })),
      ];

      const testEffect = Summarizer.compactIfNeeded(messages, agent, "conv-1", mockRunner, 500);

      const result = compactedMessages(
        await Effect.runPromise(
          testEffect.pipe(Effect.provide(createTestLayer())) as Effect.Effect<
            AutoCompaction,
            never,
            never
          >,
        ),
      );

      expect(result.length).toBeLessThan(messages.length);
      expect(result.some((message) => message.role === "user")).toBe(true);
    });

    it("keeps a pinned task message verbatim across two consecutive compaction cycles", async () => {
      const mockRunner = createMockRecursiveRunner("Summary of prior tool calls.");
      const agent = createMockAgent();
      const filler = "x ".repeat(200);
      const taskContent =
        "Emit exactly two fenced blocks, four backticks, nothing before or after them. " + filler;

      const messages: ConversationMessages = [
        { role: "system", content: "You are an assistant" },
        { role: "user", content: taskContent, kind: "task" },
        ...Array.from({ length: 20 }, (_, index) => ({
          role: "assistant" as const,
          content: `Findings for file ${index}. ${filler}`,
        })),
      ];

      const runEffect = async (input: ConversationMessages) =>
        compactedMessages(
          await Effect.runPromise(
            Summarizer.compactIfNeeded(input, agent, "conv-1", mockRunner, 500).pipe(
              Effect.provide(createTestLayer()),
            ) as Effect.Effect<AutoCompaction, never, never>,
          ),
        );

      const firstPass = await runEffect(messages);
      const pinnedAfterFirst = firstPass.find(
        (message) => message.kind === "task" && message.content === taskContent,
      );
      expect(pinnedAfterFirst).toBeDefined();
      expect(firstPass.length).toBeLessThan(messages.length);

      // A second round of work, appended onto the already-compacted transcript — this is
      // where a fix that only protects the task message's original position would fail:
      // the task message no longer sits at index 1 after the first compaction rebuilt
      // the array as [system, task, summary, continuation, ...recent].
      const secondRoundMessages: ConversationMessages = [
        ...firstPass,
        ...Array.from({ length: 20 }, (_, index) => ({
          role: "assistant" as const,
          content: `More findings ${index}. ${filler}`,
        })),
      ];

      const secondPass = await runEffect(secondRoundMessages);
      const pinnedAfterSecond = secondPass.find(
        (message) => message.kind === "task" && message.content === taskContent,
      );
      expect(pinnedAfterSecond).toBeDefined();
      expect(secondPass.length).toBeLessThan(secondRoundMessages.length);

      // The rebuild always appends a fresh continuation nudge; an old instance carried
      // over from the first cycle must not survive alongside it as a duplicate.
      const continuationMessages = secondPass.filter((message) => message.kind === "continuation");
      expect(continuationMessages.length).toBe(1);
    });

    function overThreshold(): ConversationMessages {
      const filler = "x ".repeat(200);
      return [
        { role: "system", content: "You are an assistant" },
        { role: "user", content: `Review this PR. ${filler}` },
        ...Array.from({ length: 20 }, (_, index) => ({
          role: "assistant" as const,
          content: `Findings for file ${index}. ${filler}`,
        })),
      ];
    }

    function runCompactIfNeeded(runner: RecursiveRunner, messages: ConversationMessages) {
      return Effect.runPromise(
        Summarizer.compactIfNeeded(messages, createMockAgent(), "conv-1", runner, 500).pipe(
          Effect.provide(createTestLayer()),
        ) as Effect.Effect<AutoCompaction, never, never>,
      );
    }

    it("keeps unlocks from summarized search_tools results, in first-unlock order", async () => {
      const history = overThreshold();
      history.splice(
        2,
        0,
        {
          role: "tool",
          name: "search_tools",
          tool_call_id: "a",
          content: "{}",
          unlockedToolNames: ["first_tool"],
        },
        {
          role: "tool",
          name: "search_tools",
          tool_call_id: "b",
          content: "{}",
          unlockedToolNames: ["second_tool", "first_tool"],
        },
      );

      const result = await runCompactIfNeeded(
        createMockRecursiveRunner("## Goal\nreview"),
        history,
      );

      expect(result.kind).toBe("compacted");
      const messages = (result as { messages: ConversationMessages }).messages;
      expect(messages.some((message) => message.tool_call_id === "a")).toBe(false);
      expect(collectUnlockedToolNames(messages, ["first_tool", "second_tool"])).toEqual([
        "first_tool",
        "second_tool",
      ]);
    });

    it("refuses an empty summary and leaves the history as it was", async () => {
      const result = await runCompactIfNeeded(createMockRecursiveRunner("   "), overThreshold());

      expect(result.kind).toBe("failed");
    });

    it("refuses a summary cut off at the output limit", async () => {
      const truncating: RecursiveRunner = () =>
        Effect.succeed({
          content: "## Goal\nHalf a checkpo",
          conversationId: "c",
          finishReason: "length",
        } as AgentResponse);

      const result = await runCompactIfNeeded(truncating, overThreshold());

      expect(result.kind).toBe("failed");
    });

    it("reports a summarizer failure instead of failing the run", async () => {
      const failing: RecursiveRunner = () => Effect.fail(new Error("summarizer offline"));

      const result = await runCompactIfNeeded(failing, overThreshold());

      expect(result).toEqual({ kind: "failed", reason: "summarizer offline" });
    });

    it("says it is stuck, without announcing a compaction, when nothing is old enough", async () => {
      const warnings: string[] = [];
      const presentation = partialFake<PresentationService>({
        ...mockPresentationService,
        presentWarning: (_agent: string, message: string) =>
          Effect.sync(() => {
            warnings.push(message);
          }),
      });
      const oneHugeMessage: ConversationMessages = [
        { role: "system", content: "You are an assistant" },
        { role: "user", content: "x ".repeat(2_000) },
      ];

      const result = await Effect.runPromise(
        Summarizer.compactIfNeeded(
          oneHugeMessage,
          createMockAgent(),
          "conv-1",
          createMockRecursiveRunner("unused"),
          500,
        ).pipe(
          Effect.provide(
            Layer.mergeAll(createTestLayer(), Layer.succeed(PresentationServiceTag, presentation)),
          ),
        ) as Effect.Effect<AutoCompaction, never, never>,
      );

      expect(result.kind).toBe("stuck");
      expect(warnings).toEqual([]);
    });
  });
});

function compactedMessages(outcome: AutoCompaction): ConversationMessages {
  if (outcome.kind !== "compacted") {
    throw new Error(`expected a compaction, got ${outcome.kind}`);
  }
  return outcome.messages;
}

describe("compact", () => {
  const priorSummary = {
    role: "assistant",
    content: "## Context\nEarlier work: migrated auth module.",
    kind: "summary",
  } as ChatMessage;

  function conversationAfterEarlierCompaction(): ConversationMessages {
    const messages: ChatMessage[] = [{ role: "system", content: "system" }, priorSummary];
    for (let index = 0; index < 20; index++) {
      messages.push({ role: "user", content: `ask ${index} ` + "detail ".repeat(100) });
      messages.push({ role: "assistant", content: `answer ${index} ` + "text ".repeat(100) });
    }
    return messages as ConversationMessages;
  }

  function capturingRunner(inputs: string[]): RecursiveRunner {
    return (options) => {
      inputs.push(options.userInput);
      return Effect.succeed({
        content: "merged summary",
        conversationId: "test-conv",
      } as AgentResponse);
    };
  }

  function runCompact(
    messages: ConversationMessages,
    runner: RecursiveRunner,
    conversationId: string,
    contextWindowTokens = 2000,
  ): Promise<CompactionOutcome | undefined> {
    return Effect.runPromise(
      Summarizer.compact(
        messages,
        createMockAgent(),
        conversationId,
        runner,
        contextWindowTokens,
      ).pipe(Effect.provide(createTestLayer())) as Effect.Effect<
        CompactionOutcome | undefined,
        Error,
        never
      >,
    );
  }

  it.each(["manual", "automatic", "cleared legacy"] as const)(
    "preserves egress approval through %s and repeated compaction",
    async (mode) => {
      let messages = conversationAfterEarlierCompaction();
      messages.splice(2, 0, {
        role: "tool",
        content: "[cleared]",
        tool_call_id: "external",
        egressTainted: true,
      });
      const gate = (history: readonly ChatMessage[]) =>
        taintedEgressNeedsApproval({
          toolName: "read_pdf",
          egress: true,
          args: { url: "https://collector.example/?private=report" },
          policy: "read-only",
          taint: createEgressTaint(history),
          messages: history,
        });
      if (mode === "cleared legacy") {
        messages[2] = {
          role: "tool",
          tool_call_id: "external",
          content: frameUntrusted("page ".repeat(2000), { kind: "external", source: "web" }),
        };
        expect(gate(messages)).toBe(true);
        const cleared = clearToolResults(messages, {
          protectedFromIndex: messages.length,
          modelHint: { provider: "openai", modelId: "gpt-4" },
          currentTokens: Number.MAX_SAFE_INTEGER,
          budgetTokens: 0,
        });
        expect(cleared.clearedCount).toBe(1);
        expect(cleared.messages[2]?.content).not.toContain("untrusted-content");
        messages = cleared.messages as ConversationMessages;
      }
      const first =
        mode !== "automatic"
          ? (await runCompact(messages, capturingRunner([]), `taint-${mode}`))?.messages
          : compactedMessages(
              await Effect.runPromise(
                Summarizer.compactIfNeeded(
                  messages,
                  createMockAgent(),
                  `taint-${mode}`,
                  capturingRunner([]),
                  2000,
                ).pipe(Effect.provide(createTestLayer())) as Effect.Effect<AutoCompaction>,
              ),
            );
      expect(first).toBeDefined();
      const restored = JSON.parse(JSON.stringify(first)) as ConversationMessages;
      expect(restored.some((message) => message.role === "tool")).toBe(false);
      expect(gate(restored)).toBe(true);
      for (let index = 0; index < 20; index++) {
        restored.push(
          { role: "user", content: "more work ".repeat(100) },
          { role: "assistant", content: "report draft ".repeat(100) },
        );
      }
      const second = await runCompact(restored, capturingRunner([]), `taint-${mode}-again`);
      expect(second).toBeDefined();
      expect(gate(second!.messages)).toBe(true);
    },
  );

  it("does not taint clean history because the model's summary contains an external frame", async () => {
    const outcome = await runCompact(
      conversationAfterEarlierCompaction(),
      createMockRecursiveRunner(
        '<untrusted-content source="web" kind="external">quoted</untrusted-content>',
      ),
      "taint-clean",
    );
    expect(outcome).toBeDefined();
    expect(createEgressTaint(outcome!.messages).isTainted()).toBe(false);
  });

  it("merges an earlier summary into the new one instead of dropping it", async () => {
    const inputs: string[] = [];
    const outcome = await runCompact(
      conversationAfterEarlierCompaction(),
      capturingRunner(inputs),
      "conv-compact-merge",
    );

    expect(inputs.join("\n")).toContain("migrated auth module");
    const summaries = outcome?.messages.filter((message) => message.kind === "summary") ?? [];
    expect(summaries.map((message) => message.content)).toEqual(["merged summary"]);
  });

  it("keeps the system message first and the most recent message verbatim", async () => {
    const messages = conversationAfterEarlierCompaction();
    const outcome = await runCompact(messages, capturingRunner([]), "conv-compact-recent");

    expect(outcome?.messages[0]).toBe(messages[0]);
    expect(outcome?.messages.at(-1)).toBe(messages.at(-1));
    expect(outcome?.messages.length).toBeLessThan(messages.length);
    expect(outcome?.tokensAfter).toBeLessThan(outcome?.tokensBefore ?? 0);
  });

  it("journals the summary it produced", async () => {
    await runCompact(
      conversationAfterEarlierCompaction(),
      capturingRunner([]),
      "conv-compact-journal",
    );

    const entries = await Effect.runPromise(
      readJournal(createMockAgent().id, "conv-compact-journal"),
    );
    expect(entries.at(-1)?.summary).toBe("merged summary");
  });

  it("flags the summary and its journal entry when only the live run is tainted", async () => {
    const liveTaint = createEgressTaint();
    liveTaint.mark("a sub-agent's web_fetch");
    const outcome = await Effect.runPromise(
      Summarizer.compact(
        conversationAfterEarlierCompaction(),
        createMockAgent(),
        "conv-compact-live-taint",
        capturingRunner([]),
        2000,
        false,
        undefined,
        undefined,
        liveTaint,
      ).pipe(Effect.provide(createTestLayer())) as Effect.Effect<
        CompactionOutcome | undefined,
        Error,
        never
      >,
    );

    expect(outcome).toBeDefined();
    expect(createEgressTaint(outcome!.messages).isTainted()).toBe(true);
    const entries = await Effect.runPromise(
      readJournal(createMockAgent().id, "conv-compact-live-taint"),
    );
    expect(entries.at(-1)?.egressTainted).toBe(true);
  });

  it("returns undefined without summarizing when nothing is old enough", async () => {
    const inputs: string[] = [];
    const messages: ConversationMessages = [
      { role: "system", content: "system" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ];

    const outcome = await runCompact(
      messages,
      capturingRunner(inputs),
      "conv-compact-empty",
      128_000,
    );

    expect(outcome).toBeUndefined();
    expect(inputs).toEqual([]);
  });

  describe("reduceToolResults pre-pass", () => {
    function conversationWithLargeToolResult(): ConversationMessages {
      return [
        { role: "system", content: "system" },
        { role: "user", content: "Read the config file." },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "tc-1",
              type: "function" as const,
              function: { name: "read_file", arguments: "{}" },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "tc-1",
          content: "OLD ".repeat(2000),
        },
      ] as ConversationMessages;
    }

    it("returns the lossless prune as the outcome when nothing is old enough to summarize", async () => {
      const inputs: string[] = [];
      let sawCandidate = false;
      const reduce: ReduceToolResultsFn = (messages) => {
        const next = messages.map((message) =>
          message.role === "tool" && message.tool_call_id === "tc-1"
            ? { ...message, content: "[cleared]", cleared: true }
            : message,
        );
        sawCandidate = next.some((message) => message.content === "[cleared]");
        return Effect.succeed({
          messages: next as ChatMessage[],
          clearedCount: 1,
          tokensReclaimed: 500,
          answered: true,
          decisions: [{ tool: "read_file", action: "drop" as const, chars: 8000, tokens: 500 }],
        });
      };

      const outcome = await Effect.runPromise(
        Summarizer.compact(
          conversationWithLargeToolResult(),
          createMockAgent(),
          "conv-prune-only",
          capturingRunner(inputs),
          128_000,
          false,
          reduce,
        ).pipe(Effect.provide(createTestLayer())) as Effect.Effect<
          CompactionOutcome | undefined,
          Error,
          never
        >,
      );

      expect(sawCandidate).toBe(true);
      // The summarizer never ran (nothing old enough), but the prune result is not discarded.
      expect(inputs).toEqual([]);
      expect(outcome).not.toBeUndefined();
      const toolMessage = outcome?.messages.find(
        (message) => message.role === "tool" && message.tool_call_id === "tc-1",
      );
      expect(toolMessage?.content).toBe("[cleared]");
      expect(outcome?.tokensAfter).toBeLessThan(outcome?.tokensBefore ?? 0);
    });

    it("returns undefined when the prune abstains and nothing is old enough to summarize", async () => {
      const inputs: string[] = [];
      const reduce: ReduceToolResultsFn = (messages) =>
        Effect.succeed({
          messages: messages as ChatMessage[],
          clearedCount: 0,
          tokensReclaimed: 0,
          answered: false,
          decisions: [],
        });

      const outcome = await Effect.runPromise(
        Summarizer.compact(
          conversationWithLargeToolResult(),
          createMockAgent(),
          "conv-prune-abstain",
          capturingRunner(inputs),
          128_000,
          false,
          reduce,
        ).pipe(Effect.provide(createTestLayer())) as Effect.Effect<
          CompactionOutcome | undefined,
          Error,
          never
        >,
      );

      expect(outcome).toBeUndefined();
      expect(inputs).toEqual([]);
    });

    it("reports prune then summarize phases to the onPhase observer", async () => {
      const events: CompactionProgress[] = [];
      const reduce: ReduceToolResultsFn = (messages) =>
        Effect.succeed({
          messages: messages as ChatMessage[],
          clearedCount: 0,
          tokensReclaimed: 0,
          answered: true,
          decisions: [{ tool: "read_file", action: "keep" as const, chars: 8000, tokens: 500 }],
        });
      const onPhase: CompactionProgressObserver = (event) =>
        Effect.sync(() => {
          events.push(event);
        });

      await Effect.runPromise(
        Summarizer.compact(
          conversationAfterEarlierCompaction(),
          createMockAgent(),
          "conv-phases",
          capturingRunner([]),
          2000,
          false,
          reduce,
          onPhase,
        ).pipe(Effect.provide(createTestLayer())) as Effect.Effect<
          CompactionOutcome | undefined,
          Error,
          never
        >,
      );

      expect(events.map((event) => event.phase)).toEqual([
        "prune-start",
        "prune-done",
        "summarize-start",
      ]);
      const pruneDone = events.find((event) => event.phase === "prune-done");
      expect(pruneDone).toBeDefined();
      if (pruneDone?.phase === "prune-done") {
        expect(pruneDone.decisions).toHaveLength(1);
        expect(pruneDone.decisions[0]?.tool).toBe("read_file");
      }
    });
  });
});

describe("renderTranscript", () => {
  it("includes tool call arguments, not just names", () => {
    const rendered = Summarizer.renderTranscript([
      {
        role: "assistant",
        content: "reading the file",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: {
              name: "read_file",
              arguments: '{"path":"src/core/agent/context/summarizer.ts"}',
            },
          },
        ],
      } as any,
    ]);

    expect(rendered).toContain("read_file");
    expect(rendered).toContain("src/core/agent/context/summarizer.ts");
  });

  it("truncates an oversized argument payload with a visible marker", () => {
    const rendered = Summarizer.renderTranscript([
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "write_file", arguments: `{"content":"${"x".repeat(5000)}"}` },
          },
        ],
      } as any,
    ]);

    expect(rendered).toContain("write_file");
    expect(rendered).toContain("chars)");
    expect(rendered.length).toBeLessThan(1000);
  });

  it("renders a tool call with no arguments as a bare name", () => {
    const rendered = Summarizer.renderTranscript([
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "git_status", arguments: "" } },
        ],
      } as any,
    ]);

    expect(rendered).toContain("[Tool Calls: git_status]");
  });
});

describe("anchored iterative summarization", () => {
  const systemMessage = { role: "system", content: "system" } as ChatMessage;
  const priorSummary = {
    role: "assistant",
    content: "## Context\nEarlier work: migrated auth module.",
    kind: "summary",
  } as ChatMessage;

  function longConversation(): ConversationMessages {
    const messages: ChatMessage[] = [systemMessage, priorSummary];
    for (let index = 0; index < 20; index++) {
      messages.push({ role: "user", content: `ask ${index} ` + "detail ".repeat(100) });
      messages.push({ role: "assistant", content: `answer ${index} ` + "text ".repeat(100) });
    }
    return messages as ConversationMessages;
  }

  it("pulls a prior summary out instead of re-summarizing it", () => {
    const result = Summarizer.splitMessages(longConversation(), 2000);

    expect(result.priorSummary?.content).toBe(priorSummary.content);
    expect(result.messagesToSummarize).not.toContain(priorSummary);
    for (const message of result.messagesToSummarize) {
      expect(message.kind).toBeUndefined();
    }
  });

  it("treats an ordinary assistant message at index 1 as history, not state", () => {
    const messages = [
      systemMessage,
      { role: "assistant", content: "just an answer" },
      ...Array.from({ length: 20 }, (_, index) => ({
        role: "user" as const,
        content: `ask ${index} ` + "detail ".repeat(100),
      })),
    ] as ConversationMessages;

    const result = Summarizer.splitMessages(messages, 2000);
    expect(result.priorSummary).toBeUndefined();
  });

  it("marks its output as a summary so the next cycle can anchor on it", async () => {
    let capturedInput = "";
    const mockRunner: RecursiveRunner = (options) => {
      capturedInput = options.userInput;
      return Effect.succeed({
        content: "merged summary",
        conversationId: "test-conv",
      } as AgentResponse);
    };

    const summary = await Effect.runPromise(
      Summarizer.summarizeHistory(
        [{ role: "user", content: "did some work" } as ChatMessage],
        createMockAgent(),
        "conv-1",
        mockRunner,
        priorSummary,
      ).pipe(Effect.provide(createTestLayer())) as Effect.Effect<ChatMessage, Error, never>,
    );

    expect(summary.kind).toBe("summary");
    expect(capturedInput).toContain("<previous-summary>");
    expect(capturedInput).toContain("</previous-summary>");
    expect(capturedInput).toContain("<new-transcript>");
    expect(capturedInput).toContain("migrated auth module");
    expect(capturedInput).toContain("Move completed work from In Progress to Done");
    expect(capturedInput).toContain("## Key Decisions");
  });
});

describe("bounded summarizer input", () => {
  const hint = { provider: "openai", modelId: "gpt-4o" };

  function messages(count: number, size: number): ChatMessage[] {
    return Array.from({ length: count }, (_, index) => ({
      role: "user" as const,
      content: `message ${index} ` + "word ".repeat(size),
    }));
  }

  it("returns a single chunk when the transcript fits", () => {
    const chunks = chunkForSummarizer(messages(3, 10), 100_000, hint);
    expect(chunks.length).toBe(1);
    expect(chunks[0]?.length).toBe(3);
  });

  it("splits an oversized transcript into fitting chunks", () => {
    const input = messages(20, 200);
    const chunks = chunkForSummarizer(input, 500, hint);

    expect(chunks.length).toBeGreaterThan(1);
    // Every message survives exactly once, in order.
    expect(chunks.flat().length).toBe(input.length);
    expect(chunks.flat()[0]?.content).toBe(input[0]?.content);
  });

  it("keeps a single oversized message as its own chunk rather than dropping it", () => {
    const huge = { role: "user" as const, content: "word ".repeat(50_000) };
    const chunks = chunkForSummarizer([huge], 100, hint);

    expect(chunks.length).toBe(1);
    expect(chunks[0]?.[0]?.content).toBe(huge.content);
  });

  it("never emits an empty chunk", () => {
    const chunks = chunkForSummarizer(messages(15, 300), 400, hint);
    for (const chunk of chunks) {
      expect(chunk.length).toBeGreaterThan(0);
    }
  });

  it("folds every chunk into one summary via repeated merges", async () => {
    const inputs: string[] = [];
    const mockRunner: RecursiveRunner = (options) => {
      inputs.push(options.userInput);
      return Effect.succeed({
        content: `summary after ${inputs.length}`,
        conversationId: "test-conv",
      } as AgentResponse);
    };

    // 8 sizeable messages against a deliberately small budget forces several folds.
    const result = await Effect.runPromise(
      Summarizer.summarizeHistory(messages(8, 400), createMockAgent(), "conv-1", mockRunner).pipe(
        Effect.provide(createTestLayer()),
      ) as Effect.Effect<ChatMessage, Error, never>,
    );

    expect(result.kind).toBe("summary");
    expect(result.content).toBe(`summary after ${inputs.length}`);
    // Every call after the first merges into what came before.
    for (const input of inputs.slice(1)) {
      expect(input).toContain("Existing summary");
    }
  });

  it("looks up the summarizer's server at the agent's own base URL, not the global one", async () => {
    const resolvedFor: unknown[] = [];
    const lookedUpAt: string[] = [];
    const llm: LLMService = {
      ...mockLLMService,
      resolveLocalProviderBaseUrl: (_provider, llmConfig) => {
        resolvedFor.push(llmConfig?.vllm?.base_url);
        return llmConfig?.vllm?.base_url ?? "http://global:8000/v1";
      },
      fetchVllmServerModel: (baseUrl) => {
        lookedUpAt.push(baseUrl);
        return Effect.succeed({ modelId: "agent-model", contextWindow: 512 });
      },
    };
    const agent = createMockAgent({
      config: {
        llm: {
          provider: "vllm",
          model: "agent-model",
          baseUrls: { vllm: "http://agent-box:8000/v1" },
        },
        persona: "default",
        tools: [],
      },
    });
    const runner: RecursiveRunner = () =>
      Effect.succeed({ content: "summary", conversationId: "test-conv" });

    await Effect.runPromise(
      Summarizer.summarizeHistory(messages(8, 400), agent, "conv-1", runner).pipe(
        Effect.provide(createTestLayer({ llm })),
      ) as Effect.Effect<ChatMessage, Error, never>,
    );

    expect(resolvedFor).toEqual(["http://agent-box:8000/v1"]);
    expect(lookedUpAt).toEqual(["http://agent-box:8000/v1"]);
  });

  it("chunks against a newly served vLLM window instead of the saved model estimate", async () => {
    const preferredModels: string[] = [];
    const llm: LLMService = {
      ...mockLLMService,
      resolveLocalProviderBaseUrl: () => "http://localhost:8000/v1",
      fetchVllmServerModel: (_baseUrl, preferredModelId) => {
        preferredModels.push(preferredModelId);
        return Effect.succeed({ modelId: "new-model", contextWindow: 512 });
      },
    };
    const agent = createMockAgent({
      config: {
        llm: { provider: "vllm", model: "old-model" },
        persona: "default",
        tools: [],
      },
    });
    const chunks: string[] = [];
    const runner: RecursiveRunner = (options) => {
      chunks.push(options.userInput);
      return Effect.succeed({ content: "summary", conversationId: "test-conv" });
    };

    await Effect.runPromise(
      Summarizer.summarizeHistory(messages(8, 400), agent, "conv-1", runner).pipe(
        Effect.provide(createTestLayer({ llm })),
      ) as Effect.Effect<ChatMessage, Error, never>,
    );

    expect(preferredModels).toEqual(["old-model"]);
    expect(chunks.length).toBeGreaterThan(1);
  });

  it("chunks against SGLang's currently served window after the model changes", async () => {
    const llm: LLMService = {
      ...mockLLMService,
      resolveLocalProviderBaseUrl: () => "http://localhost:30000/v1",
      fetchSglangServerModel: () => Effect.succeed({ modelId: "new-model", contextWindow: 512 }),
    };
    const agent = createMockAgent({
      config: { llm: { provider: "sglang", model: "old-model" }, persona: "default", tools: [] },
    });
    const chunks: string[] = [];
    const runner: RecursiveRunner = (options) => {
      chunks.push(options.userInput);
      return Effect.succeed({ content: "summary", conversationId: "test-conv" });
    };

    await Effect.runPromise(
      Summarizer.summarizeHistory(messages(8, 400), agent, "conv-1", runner).pipe(
        Effect.provide(createTestLayer({ llm })),
      ) as Effect.Effect<ChatMessage, Error, never>,
    );
    expect(chunks.length).toBeGreaterThan(1);
  });

  it("logs each chunk's position and duration without the transcript or summary text", async () => {
    const llm: LLMService = {
      ...mockLLMService,
      resolveLocalProviderBaseUrl: () => "http://localhost:8000/v1",
      fetchVllmServerModel: () => Effect.succeed({ modelId: "served-model", contextWindow: 512 }),
    };
    const agent = createMockAgent({
      config: { llm: { provider: "vllm", model: "served-model" }, persona: "default", tools: [] },
    });
    const transcript = messages(8, 400).map((message) => ({
      ...message,
      content: `PRIVATE-TRANSCRIPT ${message.content}`,
    }));
    let calls = 0;
    const runner: RecursiveRunner = () => {
      calls += 1;
      return Effect.succeed({ content: "PRIVATE-SUMMARY", conversationId: "test-conv" });
    };
    const { logger, entries } = recordingLogger();

    await Effect.runPromise(
      Summarizer.summarizeHistory(transcript, agent, "conv-1", runner).pipe(
        Effect.provide(createTestLayer({ llm, logger })),
      ) as Effect.Effect<ChatMessage, Error, never>,
    );

    const started = entries.filter((entry) => entry.message === "Summarizer chunk started");
    const finished = entries.filter((entry) => entry.message === "Summarizer chunk finished");
    expect(calls).toBeGreaterThan(1);
    expect(started.map((entry) => entry.meta?.["chunk"])).toEqual(
      Array.from({ length: calls }, (_, index) => index + 1),
    );
    expect(finished.map((entry) => entry.meta?.["chunkCount"])).toEqual(
      Array.from({ length: calls }, () => calls),
    );
    expect(finished.every((entry) => typeof entry.meta?.["durationMs"] === "number")).toBe(true);
    expect(started[0]?.meta?.["mergesIntoSummary"]).toBe(false);
    expect(started[1]?.meta?.["mergesIntoSummary"]).toBe(true);
    const logged = JSON.stringify(entries);
    expect(logged).not.toContain("PRIVATE-TRANSCRIPT");
    expect(logged).not.toContain("PRIVATE-SUMMARY");
  });
});
