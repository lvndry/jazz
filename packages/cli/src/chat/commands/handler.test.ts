import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NodeFileSystem } from "@effect/platform-node";
import { createFileSystemContextServiceLayer } from "@jazz/adapters/fs";
import {
  conversationRevision,
  EMPTY_CONVERSATION_REVISION,
  loadConversation,
  saveConversation,
} from "@jazz/adapters/history/conversation-history-service";
import { agentConversationsDirectory } from "@jazz/adapters/history/conversation-log";
import { AgentRunner } from "@jazz/core/agent/agent-runner";
import { detachedResultMessage } from "@jazz/core/agent/execution/egress-taint";
import { frameMidTurnUserMessage } from "@jazz/core/agent/execution/mid-turn-message";
import { silentLogger } from "@jazz/core/agent/test-logger";
import { matchForbiddenCommand } from "@jazz/core/agent/tools/shell";
import { AgentConfigServiceTag, type AgentConfigService } from "@jazz/core/interfaces/agent-config";
import { AgentServiceTag, type AgentService } from "@jazz/core/interfaces/agent-service";
import {
  FileSystemContextServiceTag,
  type FileSystemContextService,
} from "@jazz/core/interfaces/fs";
import { GoalStoreTag } from "@jazz/core/interfaces/goal-store";
import { JazzStateServiceTag, type JazzStateService } from "@jazz/core/interfaces/jazz-state";
import { JobQueueServiceTag } from "@jazz/core/interfaces/job-queue-service";
import { type LLMService, LLMServiceTag } from "@jazz/core/interfaces/llm";
import { LoggerServiceTag, type LoggerService } from "@jazz/core/interfaces/logger";
import { MCPServerManagerTag } from "@jazz/core/interfaces/mcp-server";
import { MemoryServiceTag } from "@jazz/core/interfaces/memory-service";
import { OccupancyServiceTag } from "@jazz/core/interfaces/occupancy";
import { PeerLedgerServiceTag, PeerTokenServiceTag } from "@jazz/core/interfaces/peers";
import { PersonaServiceTag } from "@jazz/core/interfaces/persona-service";
import {
  PluginRuntimeServiceTag,
  type PluginRuntimeService,
} from "@jazz/core/interfaces/plugin-runtime";
import {
  PresentationServiceTag,
  type PresentationService,
} from "@jazz/core/interfaces/presentation";
import { ReminderServiceTag } from "@jazz/core/interfaces/reminder-service";
import {
  isTerminalReport,
  type PromptChoice,
  TerminalServiceTag,
  type TerminalService,
} from "@jazz/core/interfaces/terminal";
import { ToolRegistryTag, type ToolRegistry } from "@jazz/core/interfaces/tool-registry";
import { WakeTriggerServiceTag } from "@jazz/core/interfaces/wake-trigger-service";
import { WorkspaceServiceTag } from "@jazz/core/interfaces/workspace-service";
import {
  SkillServiceTag,
  type SkillService,
  type SkillsBySource,
} from "@jazz/core/skills/skill-service";
import type { Agent } from "@jazz/core/types/agent";
import { GenerationInterruptedError, LLMRequestError } from "@jazz/core/types/errors";
import type { ChatMessage, ConversationMessages } from "@jazz/core/types/message";
import { WorkflowServiceTag } from "@jazz/core/workflows/workflow-service";
import { describe, test, expect, afterAll, beforeEach, afterEach, mock, spyOn } from "bun:test";
import { Clock, Deferred, Effect, Fiber, type FileSystem, Layer } from "effect";
import { TestClock } from "effect/testing";
import * as conversationNaming from "@/cli/chat/name-conversation";
import * as reflection from "@/cli/chat/reflect-in-background";
import * as chatSession from "@/cli/chat/session";
import { ChatServiceImpl } from "@/cli/chat-service";
import * as agentCreation from "@/cli/commands/create-agent";
import { reasoningChoicesFor } from "@/cli/helpers/reasoning";
import { getGlyphs } from "@/cli/ui/glyphs";
import { forceSendQueue } from "@/cli/ui/queue-force-send";
import { reportPlainText } from "@/cli/ui/report-layout";
import { store } from "@/cli/ui/store";
import { partialFake, type PartialMembers } from "../../test-support/partial-fake";
import * as chatGoal from "./goal";
import * as commandHandlers from "./handler";
import { handleSpecialCommand } from "./handler";
import * as chatLoop from "./loop";
import type { CommandContext, CommandResult } from "./types";

let tmpDir = "";

// Bun module mocks are process-global: snapshot the real exports so afterAll can
// restore them for test files that run later in the same process.
const actualPathsModule = {
  ...(await import("@jazz/core/utils/paths")),
};

mock.module("@jazz/core/utils/paths", () => ({
  ...actualPathsModule,
  getHistoryDirectory: () => tmpDir,
  getUserDataDirectory: () => tmpDir,
  getGlobalUserDataDirectory: () => tmpDir,
  getPackageRootDirectory: () => null,
  getBuiltinSkillsDirectory: () => null,
  getGlobalSkillsDirectory: () => tmpDir,
  getAgentsSkillsDirectory: () => tmpDir,
  getBuiltinPersonasDirectory: () => null,
  getGlobalWorkflowsDirectory: () => tmpDir,
}));

afterAll(() => {
  mock.module("@jazz/core/utils/paths", () => actualPathsModule);
});

const TEST_AGENT_ID = "test-agent-resume";

const testAgent: Agent = {
  id: TEST_AGENT_ID,
  name: "Test Agent",
  description: "Test agent for resume command tests",
  config: {
    persona: "default",
    llm: { provider: "openai", model: "gpt-4" },
    tools: [],
  },
  createdAt: new Date(),
  updatedAt: new Date(),
};

const testRecord = {
  conversationId: "conv-to-resume",
  title: "A past conversation",
  agentId: TEST_AGENT_ID,
  startedAt: new Date(Date.now() - 3600_000).toISOString(),
  updatedAt: new Date(Date.now() - 3000_000).toISOString(),
  messageCount: 2,
  messages: [
    { role: "user" as const, content: "Hello" },
    { role: "assistant" as const, content: "Hi there" },
  ] as ChatMessage[],
  basedOn: EMPTY_CONVERSATION_REVISION,
};

function runEffect<A>(eff: Effect.Effect<A, unknown, FileSystem.FileSystem>) {
  return Effect.runPromise(eff.pipe(Effect.provide(NodeFileSystem.layer)));
}

/** Minimal presentation layer: /compact drives a live region, so the handler needs one. */
function mockPresentationLayer(
  overrides: Partial<PresentationService> = {},
): Layer.Layer<PresentationService> {
  return Layer.succeed(
    PresentationServiceTag,
    partialFake<PresentationService>({
      openEphemeralRegion: () => Effect.succeed("region-test"),
      appendEphemeralRegion: () => Effect.void,
      collapseEphemeralRegion: () => Effect.void,
      ...overrides,
    }),
  );
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jazz-resume-handler-test-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Typed terminal fixture; unexpected interactive choices fail rather than silently succeeding. */
function terminalFixture(overrides: Partial<TerminalService> = {}): TerminalService {
  return {
    isInteractive: false,
    info: () => Effect.void,
    success: () => Effect.void,
    error: () => Effect.void,
    warn: () => Effect.void,
    log: () => Effect.succeed(undefined),
    user: () => Effect.void,
    debug: () => Effect.void,
    heading: () => Effect.void,
    list: () => Effect.void,
    clear: () => Effect.void,
    ask: () => Effect.die("Unexpected text prompt"),
    password: () => Effect.die("Unexpected password prompt"),
    select: () => Effect.die("Unexpected selection"),
    confirm: () => Effect.die("Unexpected confirmation"),
    search: () => Effect.die("Unexpected search"),
    checkbox: () => Effect.die("Unexpected checkbox"),
    setTitle: () => Effect.void,
    ...overrides,
  };
}

/** What a terminal would print for one logged message, a command report included. */
function outputText(message: unknown): string {
  return isTerminalReport(message) ? reportPlainText(message, getGlyphs()) : String(message);
}

describe("handleSpecialCommand /skills", () => {
  const context: CommandContext = {
    agent: testAgent,
    conversationHistory: [],
    conversationId: "test-session",
    conversationRevision: EMPTY_CONVERSATION_REVISION,
    sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
    sessionTurnCount: 0,
    sessionLimits: {},
    sessionStartedAt: new Date(),
  };
  const inventory: SkillsBySource = {
    builtin: [
      {
        name: "calendar",
        description: "Manage events",
        source: "builtin" as const,
        path: "/calendar",
      },
    ],
    global: [],
    agents: [],
    local: [],
    plugin: [{ name: "research", description: "Read papers", source: "plugin" as const, path: "" }],
  };
  const skillService: SkillService = {
    listSkills: () => Effect.succeed([...inventory.builtin, ...inventory.plugin]),
    listSkillsBySource: () => Effect.succeed(inventory),
    loadSkill: () => Effect.die("unused"),
    loadSkillSection: () => Effect.die("unused"),
  };

  test("publishes one interactive catalog including plugin skills", async () => {
    const layer = Layer.merge(
      Layer.succeed(TerminalServiceTag, { isInteractive: true } as TerminalService),
      Layer.succeed(SkillServiceTag, skillService),
    );
    const pending = Effect.runPromise(
      handleSpecialCommand({ type: "skills", args: [] }, context).pipe(
        Effect.provide(layer),
      ) as Effect.Effect<CommandResult, Error, never>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.getActiveMenuSnapshot()).toEqual({
      kind: "skills",
      skills: [...inventory.builtin, ...inventory.plugin],
    });
    store.completePrompt({ kind: "exit" });
    expect(await pending).toEqual({ shouldContinue: true });
  });

  test("prints the complete inventory for a non-interactive terminal", async () => {
    const lines: string[] = [];
    const layer = Layer.merge(
      Layer.succeed(
        TerminalServiceTag,
        partialFake<TerminalService>({
          isInteractive: false,
          log: (message: string) =>
            Effect.sync(() => {
              lines.push(outputText(message));
              return undefined;
            }),
        }),
      ),
      Layer.succeed(SkillServiceTag, skillService),
    );
    await Effect.runPromise(
      handleSpecialCommand({ type: "skills", args: [] }, context).pipe(
        Effect.provide(layer),
      ) as Effect.Effect<CommandResult, Error, never>,
    );
    expect(lines.join("\n")).toContain("calendar");
    expect(lines.join("\n")).toContain("research");
    expect(store.getActiveMenuSnapshot()).toBeNull();
  });
});

describe("agent creation and fresh conversations", () => {
  const context: CommandContext = {
    agent: testAgent,
    conversationHistory: testRecord.messages,
    conversationId: "current-session",
    conversationRevision: EMPTY_CONVERSATION_REVISION,
    sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
    sessionTurnCount: 0,
    sessionLimits: {},
    sessionStartedAt: new Date(),
  };
  test("/create opens agent creation without changing the current agent or conversation", async () => {
    const create = spyOn(agentCreation, "createAgentCommand").mockReturnValue(Effect.void);
    try {
      const result = await Effect.runPromise(
        handleSpecialCommand({ type: "create", args: [] }, context).pipe(
          Effect.provideService(TerminalServiceTag, terminalFixture()),
        ) as Effect.Effect<CommandResult, unknown, never>,
      );
      expect(create).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ shouldContinue: true, skipTranscriptRepaint: true });
    } finally {
      create.mockRestore();
    }
  });

  test("/new saves the current history, begins a fresh conversation, and labels the result /new", async () => {
    const reportLabels: string[] = [];
    const terminal = terminalFixture({
      log: (message) =>
        Effect.sync(() => {
          if (isTerminalReport(message)) {
            reportLabels.push(message.label);
          }
          return undefined;
        }),
    });
    const result = await Effect.runPromise(
      handleSpecialCommand({ type: "start", args: [] }, context).pipe(
        Effect.provideService(TerminalServiceTag, terminal),
      ) as Effect.Effect<CommandResult, unknown, never>,
    );
    expect(reportLabels).toEqual(["new"]);
    expect(result.newConversationId).toBeString();
    expect(result.newConversationId).not.toBe(context.conversationId);
    expect(result.newHistory).toEqual([]);
    expect(result.saveCurrentHistory).toBe(true);
    expect(result.newAgent).toBeUndefined();
  });
});

/** Services for production chat-loop tests; unused dependencies fail when invoked. */
function chatLoopLayer(
  terminal: TerminalService,
  config: AgentConfigService,
  state: JazzStateService,
  fsContext: FileSystemContextService,
) {
  return Layer.mergeAll(
    NodeFileSystem.layer,
    Layer.succeed(TerminalServiceTag, terminal),
    Layer.succeed(LoggerServiceTag, silentLogger),
    Layer.succeed(FileSystemContextServiceTag, fsContext),
    Layer.succeed(AgentConfigServiceTag, config),
    Layer.succeed(JazzStateServiceTag, state),
    Layer.mock(SkillServiceTag, { listSkills: () => Effect.succeed([]) }),
    Layer.mock(LLMServiceTag, {
      resolveLocalProviderBaseUrl: () => {
        throw new Error("Unexpected model discovery");
      },
    }),
    Layer.mock(MCPServerManagerTag, { disconnectAllServers: () => Effect.void }),
    Layer.mock(AgentServiceTag, {}),
    Layer.mock(PersonaServiceTag, {}),
    Layer.mock(GoalStoreTag, {}),
    Layer.mock(WorkspaceServiceTag, {}),
    Layer.mock(JobQueueServiceTag, {}),
    Layer.mock(MemoryServiceTag, {}),
    Layer.mock(OccupancyServiceTag, {}),
    Layer.mock(PeerLedgerServiceTag, {}),
    Layer.mock(PeerTokenServiceTag, {}),
    Layer.mock(ReminderServiceTag, {}),
    Layer.mock(WakeTriggerServiceTag, {}),
    Layer.mock(WorkflowServiceTag, {}),
    Layer.mock(PresentationServiceTag, {
      formatToolArguments: () => {
        throw new Error("Unexpected tool arguments");
      },
      formatToolResult: () => {
        throw new Error("Unexpected tool result");
      },
    }),
    Layer.mock(ToolRegistryTag, {
      registerForCategory: () => () => Effect.die("Unexpected tool registration"),
    }),
  );
}

describe("conversation titles through the chat loop", () => {
  test("keeps one renamed conversation through agent changes, final saves, and a resumed session", async () => {
    const title = `Long 研究 🪷\n${"User title ".repeat(1000).trim()}`;
    const otherAgent = { ...testAgent, id: "another-agent", name: "Another agent" };
    const setup = spyOn(chatSession, "setupAgent").mockReturnValue(Effect.void);
    const initialize = spyOn(chatSession, "initializeSession").mockReturnValue(Effect.void);
    const directory = spyOn(chatSession, "updateWorkingDirectoryInStore").mockImplementation(
      () => {},
    );
    const handoff = spyOn(chatGoal, "offerGoalHandoffs").mockReturnValue(Effect.void);
    const goals = spyOn(chatGoal, "announceWaitingGoals").mockReturnValue(Effect.void);
    const loops = spyOn(chatLoop, "announceWaitingLoops").mockReturnValue(Effect.void);
    const originalHandle = commandHandlers.handleSpecialCommand;
    const handle = spyOn(commandHandlers, "handleSpecialCommand").mockImplementation(
      (command, context) =>
        command.type === "switch"
          ? Effect.succeed({ shouldContinue: true, newAgent: otherAgent })
          : originalHandle(command, context),
    );
    try {
      const config = {
        appConfig: Effect.succeed({
          storage: { type: "file", path: tmpDir },
          logging: { level: "info", format: "plain" },
        }),
      } as AgentConfigService;
      const state: JazzStateService = {
        get: () => Effect.succeed(undefined),
        set: () => Effect.void,
        load: () => Effect.succeed({}),
      };
      const cwdUpdates: { agentId: string; path: string }[] = [];
      const fsContext: FileSystemContextService = {
        getCwd: () => Effect.succeed(tmpDir),
        setCwd: (key, path) =>
          Effect.sync(() => void cwdUpdates.push({ agentId: key.agentId, path })),
        resolvePath: () => Effect.die("Unexpected path resolution"),
        findDirectory: () => Effect.die("Unexpected directory search"),
        resolvePathForMkdir: () => Effect.die("Unexpected mkdir"),
        escapePath: (value) => value,
      };
      async function session(agent: Agent, messages: string[]) {
        const terminal = terminalFixture({
          ask: (message) =>
            Effect.sync(() => (message === "Conversation title:" ? undefined : messages.shift())),
        });
        const layer = chatLoopLayer(terminal, config, state, fsContext);
        return Effect.runPromise(
          new ChatServiceImpl()
            .startChatSession(agent, { conversationId: "rename-loop" })
            .pipe(Effect.provide(layer)),
        );
      }
      expect(
        (await session(testAgent, [`/rename ${title}`, "/switch another-agent", "/exit"]))
          .messagesReceived,
      ).toBe(2);
      expect(await runEffect(loadConversation(testAgent.id, "rename-loop", tmpDir))).toBeNull();
      expect((await runEffect(loadConversation(otherAgent.id, "rename-loop", tmpDir)))?.title).toBe(
        title,
      );
      expect(cwdUpdates).toEqual([{ agentId: otherAgent.id, path: tmpDir }]);
      expect((await session(otherAgent, ["/rename", "/exit"])).messagesReceived).toBe(1);
      expect((await runEffect(loadConversation(otherAgent.id, "rename-loop", tmpDir)))?.title).toBe(
        title,
      );
      await session(otherAgent, ["/new", "/rename Fresh branch", "/exit"]);
      const freshId = store.getCurrentConversationSnapshot()?.conversationId;
      expect(freshId).not.toBe("rename-loop");
      expect((await runEffect(loadConversation(otherAgent.id, freshId ?? "", tmpDir)))?.title).toBe(
        "Fresh branch",
      );
      expect((await runEffect(loadConversation(otherAgent.id, "rename-loop", tmpDir)))?.title).toBe(
        title,
      );
    } finally {
      handle.mockRestore();
      setup.mockRestore();
      initialize.mockRestore();
      directory.mockRestore();
      handoff.mockRestore();
      goals.mockRestore();
      loops.mockRestore();
      store.registerModeSwitchHandler(null);
    }
  });
});

describe("queued messages through the production chat loop", () => {
  for (const outcome of ["clean", "interrupt-flush", "failed-draft"] as const) {
    test(`${outcome}: steering and follow-ups stay in their intended turns`, async () => {
      const setup = spyOn(chatSession, "setupAgent").mockReturnValue(Effect.void);
      const initialize = spyOn(chatSession, "initializeSession").mockReturnValue(Effect.void);
      const directory = spyOn(chatSession, "updateWorkingDirectoryInStore").mockImplementation(
        () => {},
      );
      const handoff = spyOn(chatGoal, "offerGoalHandoffs").mockReturnValue(Effect.void);
      const turns: string[] = [];
      const steering: unknown[] = [];
      const drafts: (string | undefined)[] = [];
      const run = spyOn(AgentRunner, "run").mockImplementation((options) =>
        Effect.suspend((): ReturnType<typeof AgentRunner.run> => {
          turns.push(options.userInput);
          if (turns.length === 1) {
            store.appendToQueue("then summarize", "followup");
            store.appendToQueue("use staging");
            steering.push(options.checkQueuedMessage?.());
            if (outcome === "interrupt-flush") {
              store.appendToQueue("finally explain", "followup");
              forceSendQueue("", () => undefined);
              return Effect.fail(new GenerationInterruptedError({ reason: "user interrupted" }));
            }
            if (outcome === "failed-draft") {
              return Effect.fail(
                new LLMRequestError({
                  provider: "openai",
                  message: "bad request",
                  permanent: true,
                }),
              );
            }
          }
          return Effect.succeed({ conversationId: "queue-loop", content: "done", messages: [] });
        }),
      );
      store.clearQueue();
      store.consumeFlushQueue();
      try {
        const terminal = terminalFixture({
          ask: (_message, options) =>
            Effect.sync(() => {
              drafts.push(options?.defaultValue);
              return "/exit";
            }),
        });
        const layer = chatLoopLayer(
          terminal,
          partialFake<AgentConfigService>({ appConfig: Effect.succeed({}) }),
          {
            get: () => Effect.succeed(undefined),
            set: () => Effect.void,
            load: () => Effect.succeed({}),
          },
          partialFake<FileSystemContextService>({ getCwd: () => Effect.succeed(tmpDir) }),
        );
        const result = await Effect.runPromise(
          new ChatServiceImpl()
            .startChatSession(testAgent, {
              conversationId: "queue-loop",
              initialMessage: "start",
              ephemeral: true,
            })
            .pipe(Effect.provide(layer)),
        );
        expect(result.reason).toBe("exit");
        expect(steering).toEqual([
          { content: frameMidTurnUserMessage("use staging"), typed: "use staging" },
        ]);
        expect(turns).toEqual(
          outcome === "failed-draft"
            ? ["start"]
            : outcome === "interrupt-flush"
              ? ["start", "then summarize", "finally explain"]
              : ["start", "then summarize"],
        );
        expect(drafts).toEqual([outcome === "failed-draft" ? "then summarize" : undefined]);
        expect(store.getMessageQueueSnapshot()).toEqual([]);
      } finally {
        run.mockRestore();
        setup.mockRestore();
        initialize.mockRestore();
        directory.mockRestore();
        handoff.mockRestore();
        store.clearQueue();
        store.consumeFlushQueue();
        store.registerModeSwitchHandler(null);
      }
    });
  }
});

describe("failed-turn spend through the production chat loop", () => {
  for (const fails of [true, false]) {
    test(`keeps usage and retry spend exactly once (${fails ? "failed" : "successful"} turn)`, async () => {
      const setup = spyOn(chatSession, "setupAgent").mockReturnValue(Effect.void);
      const initialize = spyOn(chatSession, "initializeSession").mockReturnValue(Effect.void);
      const directory = spyOn(chatSession, "updateWorkingDirectoryInStore").mockImplementation(
        () => {},
      );
      const handoff = spyOn(chatGoal, "offerGoalHandoffs").mockReturnValue(Effect.void);
      const usage = { requests: 1, promptTokens: 0, completionTokens: 0 };
      const retryWaste = { retries: 2, wastedUSD: 0.25, lowerBound: false };
      const seen: CommandContext["sessionUsage"][] = [];
      const reports: string[] = [];
      const original = commandHandlers.handleSpecialCommand;
      const handle = spyOn(commandHandlers, "handleSpecialCommand").mockImplementation(
        (command, context) => {
          if (command.type === "cost") {
            seen.push({ ...context.sessionUsage });
          }
          return original(command, context);
        },
      );
      const run = spyOn(AgentRunner, "run").mockImplementation((options) =>
        Effect.suspend((): ReturnType<typeof AgentRunner.run> => {
          options.onRunSpend?.({
            totalTokens: 0,
            costUSD: 0.25,
            costIncomplete: false,
            usage,
            retryWaste,
          });
          return fails
            ? Effect.fail(
                new LLMRequestError({ provider: "openai", message: "failed", permanent: true }),
              )
            : Effect.succeed({
                conversationId: "spend-loop",
                content: "done",
                messages: [],
                usage,
                retryWaste,
              });
        }),
      );
      store.clearQueue();
      store.consumeFlushQueue();
      try {
        const commands = ["/cost", "/exit"];
        const layer = chatLoopLayer(
          terminalFixture({
            ask: () => Effect.sync(() => commands.shift() ?? "/exit"),
            log: (message) =>
              Effect.sync(() => {
                if (isTerminalReport(message)) {
                  reports.push(outputText(message));
                }
                return undefined;
              }),
          }),
          partialFake<AgentConfigService>({ appConfig: Effect.succeed({}) }),
          {
            get: () => Effect.succeed(undefined),
            set: () => Effect.void,
            load: () => Effect.succeed({}),
          },
          partialFake<FileSystemContextService>({ getCwd: () => Effect.succeed(tmpDir) }),
        );
        await Effect.runPromise(
          new ChatServiceImpl()
            .startChatSession(testAgent, {
              conversationId: "spend-loop",
              initialMessage: "start",
              ephemeral: true,
            })
            .pipe(Effect.provide(layer)),
        );
        expect(seen).toEqual([{ ...usage, retries: 2, wastedUSD: 0.25 }]);
        expect(reports.join("\n")).toContain("retries: 2");
        expect(reports.join("\n")).toContain("$0.25");
      } finally {
        handle.mockRestore();
        run.mockRestore();
        setup.mockRestore();
        initialize.mockRestore();
        directory.mockRestore();
        handoff.mockRestore();
        store.clearQueue();
        store.consumeFlushQueue();
        store.registerModeSwitchHandler(null);
      }
    });
  }
});

describe("detached results through the production chat loop", () => {
  test("a completion queued before /new never reaches the new conversation", async () => {
    const setup = spyOn(chatSession, "setupAgent").mockReturnValue(Effect.void);
    const initialize = spyOn(chatSession, "initializeSession").mockReturnValue(Effect.void);
    const directory = spyOn(chatSession, "updateWorkingDirectoryInStore").mockImplementation(
      () => {},
    );
    const handoff = spyOn(chatGoal, "offerGoalHandoffs").mockReturnValue(Effect.void);
    const turns: string[] = [];
    const queued: unknown[] = [];
    const run = spyOn(AgentRunner, "run").mockImplementation((options) =>
      Effect.sync(() => {
        turns.push(options.userInput);
        queued.push(options.checkQueuedMessage?.());
        if (turns.length === 1) {
          options.onDetachedToolComplete?.({
            toolName: "execute_command",
            summary: "OLD-CONVERSATION-RESULT",
          });
          store.appendToQueue("/new");
          store.appendToQueue("next question");
        }
        return {
          conversationId: options.conversationId ?? "detached-loop",
          content: "done",
          messages: [],
        };
      }),
    );
    store.clearQueue();
    store.consumeFlushQueue();
    try {
      const layer = chatLoopLayer(
        terminalFixture({ ask: () => Effect.succeed("/exit") }),
        partialFake<AgentConfigService>({ appConfig: Effect.succeed({}) }),
        {
          get: () => Effect.succeed(undefined),
          set: () => Effect.void,
          load: () => Effect.succeed({}),
        },
        partialFake<FileSystemContextService>({ getCwd: () => Effect.succeed(tmpDir) }),
      );
      await Effect.runPromise(
        new ChatServiceImpl()
          .startChatSession(testAgent, {
            conversationId: "detached-loop",
            initialMessage: "start",
            ephemeral: true,
          })
          .pipe(Effect.provide(layer)),
      );
      expect(turns).toEqual(["start", "next question"]);
      expect(queued).toEqual([undefined, undefined]);
    } finally {
      run.mockRestore();
      setup.mockRestore();
      initialize.mockRestore();
      directory.mockRestore();
      handoff.mockRestore();
      store.clearQueue();
      store.consumeFlushQueue();
      store.registerModeSwitchHandler(null);
    }
  });
});

describe("handleSpecialCommand /export", () => {
  test("writes what the person typed, not the model-facing wording of a mid-turn message", async () => {
    const framed = frameMidTurnUserMessage("use staging");
    const targetPath = path.join(tmpDir, "export.md");
    const context: CommandContext = {
      agent: testAgent,
      conversationHistory: [
        { role: "user", content: "deploy the app" },
        { role: "assistant", content: "Deploying." },
        {
          role: "user",
          content: framed,
          memorySource: { id: "user:run:step-1", text: "use staging" },
        },
        { role: "assistant", content: "Deployed to staging." },
      ],
      conversationId: "export-session",
      conversationRevision: EMPTY_CONVERSATION_REVISION,
      sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
      sessionTurnCount: 0,
      sessionLimits: {},
      sessionStartedAt: new Date(),
    };
    await runEffect(
      handleSpecialCommand({ type: "export", args: [targetPath] }, context).pipe(
        Effect.provideService(TerminalServiceTag, terminalFixture({ success: () => Effect.void })),
      ) as Effect.Effect<CommandResult, unknown, FileSystem.FileSystem>,
    );
    const exported = fs.readFileSync(targetPath, "utf8");
    expect(exported).toContain("## You\n\ndeploy the app\n");
    expect(exported).toContain("## You\n\nuse staging\n");
    expect(exported).not.toContain(framed);
    expect(exported).toContain("Deployed to staging.");
  });

  test("keeps a background result delivered in the same message as a mid-turn message", async () => {
    const framed = frameMidTurnUserMessage("use staging");
    const background = detachedResultMessage("build finished: 0 errors");
    const targetPath = path.join(tmpDir, "export-with-background.md");
    const context: CommandContext = {
      agent: testAgent,
      conversationHistory: [
        {
          role: "user",
          content: `${framed}\n\n${background}`,
          memorySource: { id: "user:run:step-1", text: "use staging" },
        },
      ],
      conversationId: "export-session",
      conversationRevision: EMPTY_CONVERSATION_REVISION,
      sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
      sessionTurnCount: 0,
      sessionLimits: {},
      sessionStartedAt: new Date(),
    };
    await runEffect(
      handleSpecialCommand({ type: "export", args: [targetPath] }, context).pipe(
        Effect.provideService(TerminalServiceTag, terminalFixture({ success: () => Effect.void })),
      ) as Effect.Effect<CommandResult, unknown, FileSystem.FileSystem>,
    );
    const exported = fs.readFileSync(targetPath, "utf8");
    expect(exported).toContain(`## You\n\nuse staging\n\n${background}\n`);
    expect(exported).not.toContain(framed);
  });
});

describe("handleSpecialCommand /rename", () => {
  const context: CommandContext = {
    agent: testAgent,
    conversationHistory: [],
    conversationId: "rename-session",
    conversationRevision: EMPTY_CONVERSATION_REVISION,
    sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
    sessionTurnCount: 0,
    sessionLimits: {},
    sessionStartedAt: new Date("2026-09-29T12:00:00Z"),
  };
  function run(args: string[], overrides: Partial<CommandContext> = {}, answer?: string) {
    const errors: string[] = [];
    let promptOptions: Parameters<TerminalService["ask"]>[1];
    const terminal = terminalFixture({
      success: () => Effect.void,
      error: (message: string) =>
        Effect.sync(() => {
          errors.push(message);
        }),
      ask: (_message: string, options: Parameters<TerminalService["ask"]>[1]) =>
        Effect.sync(() => {
          promptOptions = options;
          return answer;
        }),
    });
    return {
      errors,
      options: () => promptOptions,
      outcome: runEffect(
        handleSpecialCommand({ type: "rename", args }, { ...context, ...overrides }).pipe(
          Effect.provideService(TerminalServiceTag, terminal),
        ) as Effect.Effect<CommandResult, unknown, FileSystem.FileSystem>,
      ),
    };
  }

  test("names a previously unsaved conversation with the complete user title", async () => {
    const title = `Unicode 🪷  ${"complete title ".repeat(1000).trim()}`;
    const result = await run([title]).outcome;
    expect(result.newConversationTitle).toBe(title);
    const saved = await runEffect(loadConversation(testAgent.id, context.conversationId, tmpDir));
    expect(saved?.title).toBe(title);
    expect(saved?.messages).toEqual([]);
    expect(saved?.startedAt).toBe(context.sessionStartedAt.toISOString());
  });

  test("bare rename edits the saved title and preserves its history and UI transcript", async () => {
    await runEffect(
      saveConversation(
        {
          ...testRecord,
          conversationId: context.conversationId,
          uiTranscript: [
            {
              id: "prior UI",
              timestamp: "2026-08-01T10:00:00.000Z",
              content: { kind: "notice" as const, tone: "log" as const, text: "prior UI" },
            },
          ],
        },
        tmpDir,
      ),
    );
    const rename = run(
      [],
      {
        conversationHistory: testRecord.messages,
        conversationRevision: conversationRevision(testRecord.messages),
      },
      "New  title 🪷",
    );
    const renamed = await rename.outcome;
    expect(renamed.conversationRevision).toEqual(conversationRevision(testRecord.messages));
    expect(rename.options()?.defaultValue).toBe(testRecord.title);
    expect(rename.options()?.cancellable).toBe(true);
    const saved = await runEffect(loadConversation(testAgent.id, context.conversationId, tmpDir));
    expect(saved?.title).toBe("New  title 🪷");
    expect(saved?.messages).toEqual(testRecord.messages);
    expect(saved?.uiTranscript).toEqual([
      {
        id: "prior UI",
        timestamp: "2026-08-01T10:00:00.000Z",
        content: { kind: "notice" as const, tone: "log" as const, text: "prior UI" },
      },
    ]);
  });

  test("cancelling leaves the title untouched and ephemeral rename writes no conversation", async () => {
    expect((await run([]).outcome).newConversationTitle).toBeUndefined();
    expect(
      await runEffect(loadConversation(testAgent.id, context.conversationId, tmpDir)),
    ).toBeNull();
    expect((await run(["memory only"], { ephemeral: true }).outcome).newConversationTitle).toBe(
      "memory only",
    );
    expect(
      await runEffect(loadConversation(testAgent.id, context.conversationId, tmpDir)),
    ).toBeNull();
  });

  test("reports storage errors without claiming that the rename succeeded", async () => {
    const blocked = agentConversationsDirectory(testAgent.id, tmpDir);
    fs.mkdirSync(path.dirname(blocked), { recursive: true });
    fs.writeFileSync(blocked, "do not overwrite");
    const rename = run(["cannot save"]);
    const result = await rename.outcome;
    expect(result.newConversationTitle).toBeUndefined();
    expect(rename.errors.join("\n")).toContain("Could not rename conversation");
    expect(fs.readFileSync(blocked, "utf8")).toBe("do not overwrite");
  });
});

describe("handleSpecialCommand resume", () => {
  test("switches the chat to the resumed conversation instead of copying it into the current one", async () => {
    await runEffect(saveConversation(testRecord, tmpDir));

    const mockTerminal: PartialMembers<TerminalService> = {
      search: mock(() => Effect.succeed("conv-to-resume")) as TerminalService["search"],
      success: mock(() => Effect.void),
      log: mock(() => Effect.succeed(undefined)),
      info: mock(() => Effect.void),
    };

    const terminalLayer = Layer.succeed(
      TerminalServiceTag,
      partialFake<TerminalService>(mockTerminal),
    );
    const jazzStateLayer = Layer.succeed(
      JazzStateServiceTag,
      partialFake<JazzStateService>({
        get: () => Effect.succeed(undefined),
        set: () => Effect.void,
        load: () => Effect.succeed({}),
      }),
    );
    const testLayer = Layer.mergeAll(terminalLayer, jazzStateLayer, NodeFileSystem.layer);

    const context: CommandContext = {
      agent: testAgent,
      conversationHistory: [],
      conversationId: "test-session",
      conversationRevision: EMPTY_CONVERSATION_REVISION,
      sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
      sessionTurnCount: 0,
      sessionLimits: {},
      sessionStartedAt: new Date(Date.now() - 1800_000),
    };

    const result = await Effect.runPromise(
      handleSpecialCommand({ type: "resume", args: [] }, context).pipe(
        Effect.provide(testLayer),
        // The resume path only touches the provided services; the rest of the
        // handler's requirements are deliberately left unsatisfied.
      ) as Effect.Effect<CommandResult, unknown, never>,
    );

    expect(result.newConversationId).toBe(testRecord.conversationId);
    expect(result.conversationRevision).toEqual(conversationRevision(testRecord.messages));
    expect(result.saveCurrentHistory).toBe(true);
    expect(result.newConversationTitle).toBe(testRecord.title);
    expect(result.newHistory?.map((message) => message.content)).toEqual([
      expect.stringContaining("Resuming conversation from"),
      "Hello",
      "Hi there",
    ]);
  });

  /** The regression: `/retry` resent the model-facing content, source tag and all. */
  test("/retry resends what was typed, without model-facing notes", async () => {
    const terminalLayer = Layer.succeed(
      TerminalServiceTag,
      partialFake<TerminalService>({
        warn: mock(() => Effect.void),
        log: mock(() => Effect.void),
      }),
    );
    const context: CommandContext = {
      agent: testAgent,
      conversationHistory: [
        {
          role: "user",
          content: "pick a fruit\n\n[notes about an attachment]",
          memorySource: { id: "user:abc", text: "pick a fruit" },
        },
        { role: "assistant", content: "MANGO" },
      ],
      conversationId: "test-session",
      conversationRevision: EMPTY_CONVERSATION_REVISION,
      sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
      sessionTurnCount: 0,
      sessionLimits: {},
      sessionStartedAt: new Date(),
    };
    const result = await Effect.runPromise(
      handleSpecialCommand({ type: "retry", args: [] }, context).pipe(
        Effect.provide(Layer.mergeAll(terminalLayer, NodeFileSystem.layer)),
      ) as Effect.Effect<CommandResult, unknown, never>,
    );
    expect(result.resendMessage).toBe("pick a fruit");
    expect(result.newHistory).toEqual([]);
  });

  test("does not replace history when this agent has no past conversations", async () => {
    const info = mock(() => Effect.void);
    const mockTerminal: PartialMembers<TerminalService> = {
      info,
      log: mock(() => Effect.succeed(undefined)),
    };

    const terminalLayer = Layer.succeed(
      TerminalServiceTag,
      partialFake<TerminalService>(mockTerminal),
    );
    const jazzStateLayer = Layer.succeed(
      JazzStateServiceTag,
      partialFake<JazzStateService>({
        get: () => Effect.succeed(undefined),
        set: () => Effect.void,
        load: () => Effect.succeed({}),
      }),
    );
    const testLayer = Layer.mergeAll(terminalLayer, jazzStateLayer, NodeFileSystem.layer);

    const context: CommandContext = {
      agent: testAgent,
      conversationHistory: [{ role: "user", content: "still on screen" }],
      conversationId: "test-session",
      conversationRevision: EMPTY_CONVERSATION_REVISION,
      sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
      sessionTurnCount: 0,
      sessionLimits: {},
      sessionStartedAt: new Date(Date.now() - 1800_000),
    };

    const result = await Effect.runPromise(
      handleSpecialCommand({ type: "resume", args: [] }, context).pipe(
        Effect.provide(testLayer),
        // The resume path only touches the provided services; the rest of the
        // handler's requirements are deliberately left unsatisfied.
      ) as Effect.Effect<CommandResult, unknown, never>,
    );

    expect(result).toEqual({ shouldContinue: true });
    expect(info).toHaveBeenCalled();
  });
});

describe("handleSpecialCommand /detach", () => {
  test("refuses a handoff while later messages are still queued", async () => {
    const warnings: string[] = [];
    const terminal = partialFake<TerminalService>({
      isInteractive: true,
      warn: (message: string) => {
        warnings.push(message);
        return Effect.void;
      },
    });
    const context: CommandContext = {
      agent: testAgent,
      conversationId: "test-session",
      conversationRevision: EMPTY_CONVERSATION_REVISION,
      conversationHistory: [{ role: "user", content: "Keep working" }],
      queuedAfterCommand: true,
      sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
      sessionTurnCount: 1,
      sessionLimits: {},
      sessionStartedAt: new Date(),
    };
    const result = await Effect.runPromise(
      handleSpecialCommand({ type: "detach", args: ["nightbox"] }, context).pipe(
        Effect.provide(Layer.succeed(TerminalServiceTag, terminal)),
      ) as Effect.Effect<CommandResult, unknown, never>,
    );
    expect(result.shouldContinue).toBe(true);
    expect(warnings).toEqual([
      "Messages are queued after /detach. Clear or send them before moving this conversation.",
    ]);
  });
});

describe("handleSpecialCommand shell escape", () => {
  test("executes the command and returns its bounded result as agent context", async () => {
    const output: string[] = [];
    const mockTerminal: PartialMembers<TerminalService> = {
      log: mock((message: string) => {
        output.push(message);
        return Effect.succeed(undefined);
      }) as TerminalService["log"],
      error: mock(() => Effect.void),
    };
    const mockLogger: Partial<LoggerService> = {
      info: mock(() => Effect.void),
    };
    const fsContextLayer = createFileSystemContextServiceLayer().pipe(
      Layer.provide(NodeFileSystem.layer),
    );
    const layers = Layer.mergeAll(
      Layer.succeed(TerminalServiceTag, mockTerminal as TerminalService),
      Layer.succeed(LoggerServiceTag, mockLogger as LoggerService),
      fsContextLayer,
    );

    const result = await Effect.runPromise(
      handleSpecialCommand(
        { type: "shell", args: ["printf 'alpha'"] },
        {
          agent: testAgent,
          conversationHistory: [],
          conversationId: "test-session",
          conversationRevision: EMPTY_CONVERSATION_REVISION,
          sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
          sessionTurnCount: 0,
          sessionLimits: {},
          sessionStartedAt: new Date(),
        },
      ).pipe(Effect.provide(layers)) as Effect.Effect<CommandResult, unknown, never>,
    );

    expect(output).toEqual(["alpha"]);
    expect(result.messageForAgent).toContain("Exit code: 0");
    expect(result.messageForAgent).toContain("alpha");
  });

  test("shows the operator the output and gives the agent its redacted form", async () => {
    const output: string[] = [];
    const mockTerminal: PartialMembers<TerminalService> = {
      log: mock((message: string) => {
        output.push(message);
        return Effect.succeed(undefined);
      }) as TerminalService["log"],
      error: mock(() => Effect.void),
    };
    const mockLogger: Partial<LoggerService> = { info: mock(() => Effect.void) };
    const fsContextLayer = createFileSystemContextServiceLayer().pipe(
      Layer.provide(NodeFileSystem.layer),
    );
    const layers = Layer.mergeAll(
      Layer.succeed(TerminalServiceTag, mockTerminal as TerminalService),
      Layer.succeed(LoggerServiceTag, mockLogger as LoggerService),
      fsContextLayer,
    );

    const result = await Effect.runPromise(
      handleSpecialCommand(
        { type: "shell", args: ["printf 'DB_PASSWORD=%s%s' hunter2 hunter2"] },
        {
          agent: testAgent,
          conversationHistory: [],
          conversationId: "test-session",
          conversationRevision: EMPTY_CONVERSATION_REVISION,
          sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
          sessionTurnCount: 0,
          sessionLimits: {},
          sessionStartedAt: new Date(),
        },
      ).pipe(Effect.provide(layers)) as Effect.Effect<CommandResult, unknown, never>,
    );

    expect(output).toEqual(["DB_PASSWORD=hunter2hunter2"]);
    expect(result.messageForAgent).toContain("DB_PASSWORD=[redacted:DB_PASSWORD]");
    expect(result.messageForAgent).not.toContain("hunter2hunter2");
  });

  test("runs the operator's command even when the agent denylist would block it", async () => {
    const output: string[] = [];
    const mockTerminal: PartialMembers<TerminalService> = {
      log: mock((message: string) => {
        output.push(message);
        return Effect.succeed(undefined);
      }) as TerminalService["log"],
      error: mock(() => Effect.void),
    };
    const mockLogger: Partial<LoggerService> = { info: mock(() => Effect.void) };
    const fsContextLayer = createFileSystemContextServiceLayer().pipe(
      Layer.provide(NodeFileSystem.layer),
    );
    const layers = Layer.mergeAll(
      Layer.succeed(TerminalServiceTag, mockTerminal as TerminalService),
      Layer.succeed(LoggerServiceTag, mockLogger as LoggerService),
      fsContextLayer,
    );
    const missingDirectory = "./jazz-handler-test-missing-directory";
    const command = `rm -rf ${missingDirectory} && printf removed`;
    expect(matchForbiddenCommand(command)).not.toBeNull();

    const result = await Effect.runPromise(
      handleSpecialCommand(
        { type: "shell", args: [command] },
        {
          agent: testAgent,
          conversationHistory: [],
          conversationId: "test-session",
          conversationRevision: EMPTY_CONVERSATION_REVISION,
          sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
          sessionTurnCount: 0,
          sessionLimits: {},
          sessionStartedAt: new Date(),
        },
      ).pipe(Effect.provide(layers)) as Effect.Effect<CommandResult, unknown, never>,
    );

    expect(output).toEqual(["removed"]);
    expect(result.messageForAgent).not.toContain("blocked");
  });
});

describe("handleSpecialCommand /reasoning", () => {
  const baseContext: CommandContext = {
    agent: {
      ...testAgent,
      config: { ...testAgent.config, llm: { ...testAgent.config.llm, reasoning: "disable" } },
    },
    conversationHistory: [],
    conversationId: "test-session",
    conversationRevision: EMPTY_CONVERSATION_REVISION,
    sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
    sessionTurnCount: 0,
    sessionLimits: {},
    sessionStartedAt: new Date(),
  };

  const lowToHigh = {
    kind: "effort",
    transport: "openai-compatible.chat.reasoning-effort",
    efforts: ["low", "medium", "high"],
    canDisableReasoning: true,
  } as const;

  function reasoningTerminal(overrides: PartialMembers<TerminalService> = {}) {
    return {
      isInteractive: false,
      select: mock(() => Effect.succeed(undefined)) as TerminalService["select"],
      success: mock(() => Effect.void),
      log: mock(() => Effect.succeed(undefined)),
      error: mock(() => Effect.void),
      info: mock(() => Effect.void),
      warn: mock(() => Effect.void),
      ...overrides,
    } satisfies PartialMembers<TerminalService>;
  }

  function runReasoning(
    args: string[],
    terminal: PartialMembers<TerminalService>,
    control: Parameters<typeof reasoningChoicesFor>[0] = { kind: "unknown" },
  ): Promise<CommandResult> {
    const llmService: PartialMembers<LLMService> = {
      resolveReasoningControl: () => Effect.succeed(control ?? { kind: "unknown" }),
    };
    const layers = Layer.mergeAll(
      Layer.succeed(TerminalServiceTag, partialFake<TerminalService>(terminal)),
      Layer.succeed(LLMServiceTag, partialFake<LLMService>(llmService)),
    );
    return Effect.runPromise(
      handleSpecialCommand({ type: "reasoning", args }, baseContext).pipe(
        Effect.provide(layers),
      ) as Effect.Effect<CommandResult, unknown, never>,
    );
  }

  test("sets reasoning effort for this session without persisting it", async () => {
    const terminal = reasoningTerminal();

    const result = await runReasoning(["high"], terminal);

    expect(result.newAgent?.config.llm.reasoning).toBe("high");
    // The change is session-scoped: the original agent object is untouched.
    expect(baseContext.agent.config.llm.reasoning).toBe("disable");
    expect(terminal.success).toHaveBeenCalled();
  });

  test("rejects an invalid level and leaves the agent unchanged", async () => {
    const terminal = reasoningTerminal();

    const result = await runReasoning(["bogus"], terminal);

    expect(result.newAgent).toBeUndefined();
    expect(terminal.error).toHaveBeenCalled();
  });

  test("opens the picker in interactive mode and applies the chosen level", async () => {
    const terminal = reasoningTerminal({
      isInteractive: true,
      select: mock(() => Effect.succeed("medium")),
    });

    const result = await runReasoning([], terminal);

    expect(result.newAgent?.config.llm.reasoning).toBe("medium");
  });

  test("offers only the levels the model accepts", async () => {
    const select = mock(
      (_message: string, _options: { choices: readonly PromptChoice<string>[] }) =>
        Effect.succeed("high"),
    );
    const terminal = reasoningTerminal({
      isInteractive: true,
      select: select,
    });

    await runReasoning([], terminal, lowToHigh);

    const [, options] = select.mock.calls[0]!;
    expect(options.choices.map((choice) => choice.value)).toEqual([
      "low",
      "medium",
      "high",
      "disable",
    ]);
  });

  test("applies and announces the level the model runs a typed unsupported level at", async () => {
    const terminal = reasoningTerminal();

    const result = await runReasoning(["max"], terminal, lowToHigh);

    expect(result.newAgent?.config.llm.reasoning).toBe("high");
    expect(terminal.warn).toHaveBeenCalledWith(
      expect.stringContaining("does not support max; it runs at high"),
    );
  });

  test("skips the picker for a model that does not reason", async () => {
    const terminal = reasoningTerminal({ isInteractive: true });

    const result = await runReasoning([], terminal, { kind: "unsupported" });

    expect(result.newAgent).toBeUndefined();
    expect(terminal.select).not.toHaveBeenCalled();
    expect(terminal.info).toHaveBeenCalledWith(expect.stringContaining("does not reason"));
  });
});

describe("handleSpecialCommand /compact", () => {
  const history: ChatMessage[] = [
    { role: "system", content: "system" },
    { role: "user", content: "first ask" },
    { role: "assistant", content: "first answer" },
    { role: "user", content: "second ask" },
    { role: "assistant", content: "second answer" },
  ];

  const context: CommandContext = {
    agent: testAgent,
    conversationHistory: history,
    conversationId: "conv-compact",
    conversationRevision: EMPTY_CONVERSATION_REVISION,
    sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
    sessionTurnCount: 0,
    sessionLimits: {},
    sessionStartedAt: new Date(),
  };

  function compactCommand(
    terminal: PartialMembers<TerminalService> = {},
    presentation: Partial<PresentationService> = {},
  ): Effect.Effect<CommandResult, unknown, never> {
    const mockTerminal: PartialMembers<TerminalService> = {
      info: mock(() => Effect.void),
      success: mock(() => Effect.void),
      warn: mock(() => Effect.void),
      error: mock(() => Effect.void),
      log: mock(() => Effect.succeed(undefined)),
      ...terminal,
    };
    const terminalLayer = Layer.succeed(
      TerminalServiceTag,
      partialFake<TerminalService>(mockTerminal),
    );
    return handleSpecialCommand({ type: "compact", args: [] }, context).pipe(
      Effect.provide(
        Layer.mergeAll(
          terminalLayer,
          mockPresentationLayer(presentation),
          Layer.succeed(LoggerServiceTag, silentLogger),
        ),
      ),
    ) as Effect.Effect<CommandResult, unknown, never>;
  }

  function runCompact(
    terminal: PartialMembers<TerminalService> = {},
    presentation: Partial<PresentationService> = {},
  ): Promise<CommandResult> {
    return Effect.runPromise(compactCommand(terminal, presentation));
  }

  test("animates the compaction spinner and keeps the current phase across refreshes", async () => {
    const frames: string[] = [];
    const summarizing = Deferred.makeUnsafe<void>();
    const spy = spyOn(AgentRunner, "compactHistory").mockImplementation(
      (_history, _agent, _conversationId, _window, onPhase) =>
        Effect.gen(function* () {
          if (onPhase) {
            yield* onPhase({ phase: "summarize-start", messageCount: 4 });
          }
          yield* Deferred.succeed(summarizing, undefined);
          yield* Effect.sleep(450);
          return undefined;
        }),
    );
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const clock = yield* Clock.Clock;
          const now = spyOn(Date, "now").mockImplementation(() => clock.currentTimeMillisUnsafe());
          try {
            const command = yield* compactCommand(
              {},
              {
                replaceEphemeralRegion: (_regionId, text) =>
                  Effect.sync(() => {
                    frames.push(text);
                  }),
              },
            ).pipe(Effect.forkChild);
            yield* Deferred.await(summarizing);
            yield* TestClock.adjust(450);
            yield* Fiber.join(command);
          } finally {
            now.mockRestore();
          }
        }).pipe(Effect.provide(TestClock.layer())),
      );

      expect(frames.length).toBeGreaterThanOrEqual(4);
      for (const frame of frames.slice(1)) {
        expect(frame).toContain("Summarizing 4 older messages…");
        expect(frame).toEndWith("% context");
      }
      const marks = frames.map((frame) => frame.split("\n").at(-1)?.charAt(0));
      expect(new Set(marks).size).toBeGreaterThan(1);
    } finally {
      spy.mockRestore();
    }
  });

  test("replaces the history with the compacted one, recent messages included", async () => {
    const compacted: ConversationMessages = [
      { role: "system", content: "system" },
      { role: "assistant", content: "summary of the first exchange", kind: "summary" },
      { role: "user", content: "Continue the task.", kind: "continuation" },
      { role: "user", content: "second ask" },
      { role: "assistant", content: "second answer" },
    ];
    let received: { messages: readonly ChatMessage[]; conversationId: string } | undefined;
    const spy = spyOn(AgentRunner, "compactHistory").mockImplementation(
      (messages, _agent, conversationId) => {
        received = { messages, conversationId };
        return Effect.succeed({
          messages: compacted,
          tokensBefore: 900,
          tokensAfter: 400,
        });
      },
    );

    try {
      const result = await runCompact();

      expect(received?.conversationId).toBe("conv-compact");
      expect(received?.messages).toEqual(history);
      expect(result.newHistory).toEqual(compacted);
    } finally {
      spy.mockRestore();
    }
  });

  test("keeps the chat busy and the queue open while compaction runs, then frees it", async () => {
    let releaseCompaction: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseCompaction = resolve;
    });
    const spy = spyOn(AgentRunner, "compactHistory").mockImplementation(() =>
      Effect.promise(() => gate).pipe(Effect.as(undefined)),
    );
    store.setChatBusy(false);
    store.consumeFlushQueue();
    try {
      const running = runCompact();
      await Bun.sleep(50);
      expect(store.getChatBusySnapshot()).toBe(true);

      store.appendToQueue("typed during compaction");
      releaseCompaction();
      await running;

      expect(store.getChatBusySnapshot()).toBe(false);
      expect(store.peekQueue()).toBe("typed during compaction");
    } finally {
      spy.mockRestore();
      store.setChatBusy(false);
    }
  });

  test("leaves the history alone when nothing is old enough to compact", async () => {
    const spy = spyOn(AgentRunner, "compactHistory").mockImplementation(() =>
      Effect.succeed(undefined),
    );

    try {
      const result = await runCompact();
      expect(result.newHistory).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  test("reports a failed compaction and keeps the history", async () => {
    const error = mock(() => Effect.void);
    const spy = spyOn(AgentRunner, "compactHistory").mockImplementation(() =>
      Effect.fail(new Error("provider down")),
    );

    try {
      const result = await runCompact({ error });
      expect(result.newHistory).toBeUndefined();
      expect(error).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test("accounts against the llama.cpp served window, not the advertised fallback", async () => {
    const llamaAgent: Agent = {
      ...testAgent,
      config: { ...testAgent.config, llm: { provider: "llamacpp", model: "local-model" } },
    };
    const llamaContext: CommandContext = { ...context, agent: llamaAgent };

    let receivedContextWindow: number | undefined;
    const spy = spyOn(AgentRunner, "compactHistory").mockImplementation(
      (_messages, _agent, _conversationId, contextWindowTokens) => {
        receivedContextWindow = contextWindowTokens;
        return Effect.succeed(undefined);
      },
    );

    const mockLLMService: PartialMembers<LLMService> = {
      resolveLocalProviderBaseUrl: () => "http://localhost:8080",
      fetchLlamaCppServerModel: () => Effect.succeed({ contextWindow: 8000 }),
    };
    const mockAgentConfigService: PartialMembers<AgentConfigService> = {
      appConfig: Effect.succeed({}) as AgentConfigService["appConfig"],
    };
    const mockTerminal: PartialMembers<TerminalService> = {
      info: mock(() => Effect.void),
      success: mock(() => Effect.void),
      warn: mock(() => Effect.void),
      error: mock(() => Effect.void),
      log: mock(() => Effect.succeed(undefined)),
    };
    const layers = Layer.mergeAll(
      Layer.succeed(TerminalServiceTag, partialFake<TerminalService>(mockTerminal)),
      Layer.succeed(LLMServiceTag, partialFake<LLMService>(mockLLMService)),
      Layer.succeed(AgentConfigServiceTag, partialFake<AgentConfigService>(mockAgentConfigService)),
      mockPresentationLayer(),
    );

    try {
      await Effect.runPromise(
        handleSpecialCommand({ type: "compact", args: [] }, llamaContext).pipe(
          Effect.provide(layers),
        ) as Effect.Effect<CommandResult, unknown, never>,
      );

      expect(receivedContextWindow).toBe(8000);
    } finally {
      spy.mockRestore();
    }
  });

  test("accounts against the currently served vLLM model's window during manual compaction", async () => {
    const vllmAgent: Agent = {
      ...testAgent,
      config: { ...testAgent.config, llm: { provider: "vllm", model: "org/selected" } },
    };
    let receivedContextWindow: number | undefined;
    const spy = spyOn(AgentRunner, "compactHistory").mockImplementation(
      (_messages, _agent, _conversationId, contextWindowTokens) => {
        receivedContextWindow = contextWindowTokens;
        return Effect.succeed(undefined);
      },
    );
    const mockLLMService: PartialMembers<LLMService> = {
      resolveLocalProviderBaseUrl: () => "http://localhost:8000/v1",
      fetchVllmServerModel: () => Effect.succeed({ modelId: "org/live", contextWindow: 32768 }),
    };
    const layers = Layer.mergeAll(
      Layer.succeed(
        TerminalServiceTag,
        partialFake<TerminalService>({
          info: () => Effect.void,
          success: () => Effect.void,
          warn: () => Effect.void,
          error: () => Effect.void,
          log: () => Effect.succeed(undefined),
        }),
      ),
      Layer.succeed(LLMServiceTag, mockLLMService as LLMService),
      Layer.succeed(
        AgentConfigServiceTag,
        partialFake<AgentConfigService>({
          appConfig: Effect.succeed({}),
        }),
      ),
      mockPresentationLayer(),
    );

    try {
      await Effect.runPromise(
        handleSpecialCommand({ type: "compact", args: [] }, { ...context, agent: vllmAgent }).pipe(
          Effect.provide(layers),
        ) as Effect.Effect<CommandResult, unknown, never>,
      );
      expect(receivedContextWindow).toBe(32768);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("handleSpecialCommand /tools", () => {
  test("includes builtin categories not present in the agent's own config.tools", async () => {
    const logged: string[] = [];
    const mockTerminal: PartialMembers<TerminalService> = {
      log: mock((message: string) => {
        logged.push(outputText(message));
        return Effect.succeed(undefined);
      }) as TerminalService["log"],
      warn: mock(() => Effect.void),
    };

    // An agent whose config only ever selected file_management/http/shell_commands —
    // no context/search_tools/todo/etc were ever explicitly picked.
    const agentToolsByCategory: Record<string, readonly string[]> = {
      "File Management": ["ls", "read_file"],
      HTTP: ["http_request"],
      "Shell Commands": ["execute_command"],
      Context: ["context_info", "get_time"],
      "Tool Search": ["search_tools"],
    };

    const mockToolRegistry: Partial<ToolRegistry> = {
      listToolsByCategory: () => Effect.succeed(agentToolsByCategory),
      getToolsInCategory: (categoryId: string) =>
        Effect.succeed(
          categoryId === "context"
            ? ["context_info", "get_time"]
            : categoryId === "search_tools"
              ? ["search_tools"]
              : [],
        ),
    };

    const mockAgentConfigService: PartialMembers<AgentConfigService> = {
      appConfig: Effect.succeed({}) as AgentConfigService["appConfig"],
      getOrElse: <A>(_key: string, fallback: A) => Effect.succeed(fallback),
    };
    const mockLLMService: PartialMembers<LLMService> = {
      supportsNativeWebSearch: () => Effect.succeed(false),
      resolveReasoningControl: () => Effect.succeed({ kind: "unknown" as const }),
    };

    const layers = Layer.mergeAll(
      Layer.succeed(TerminalServiceTag, partialFake<TerminalService>(mockTerminal)),
      Layer.succeed(ToolRegistryTag, partialFake<ToolRegistry>(mockToolRegistry)),
      Layer.succeed(AgentConfigServiceTag, partialFake<AgentConfigService>(mockAgentConfigService)),
      Layer.succeed(LLMServiceTag, partialFake<LLMService>(mockLLMService)),
      // PersonaServiceTag deliberately not provided: Effect.serviceOption resolves to
      // None, matching a persona/agent with no explicit toolProfile.
    );

    const context: CommandContext = {
      agent: { ...testAgent, config: { ...testAgent.config, tools: ["http_request"] } },
      conversationHistory: [],
      conversationId: "test-session",
      conversationRevision: EMPTY_CONVERSATION_REVISION,
      sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
      sessionTurnCount: 0,
      sessionLimits: {},
      sessionStartedAt: new Date(),
    };

    await Effect.runPromise(
      handleSpecialCommand({ type: "tools", args: [] }, context).pipe(
        Effect.provide(layers),
      ) as Effect.Effect<CommandResult, unknown, never>,
    );

    const output = logged.join("\n");
    expect(output).toContain("http_request");
    // Builtin categories, auto-injected at runtime, must show even though they were
    // never in agent.config.tools.
    expect(output).toContain("context_info");
    expect(output).toContain("search_tools");
  });
});

describe("handleSpecialCommand /agents", () => {
  test("delegates to the /switch picker in interactive mode", async () => {
    const mockTerminal: PartialMembers<TerminalService> = {
      isInteractive: true,
      search: mock(() => Effect.succeed("other-agent-id")),
      success: mock(() => Effect.void),
      log: mock(() => Effect.succeed(undefined)),
      error: mock(() => Effect.void),
      info: mock(() => Effect.void),
      warn: mock(() => Effect.void),
    };
    const agentService = partialFake<AgentService>({
      listAgents: () =>
        Effect.succeed([
          testAgent,
          {
            ...testAgent,
            id: "other-agent-id",
            name: "Other",
            config: { ...testAgent.config, reasoning: { mode: "disabled" } },
          },
        ]),
      getAgent: () =>
        Effect.succeed({
          ...testAgent,
          id: "other-agent-id",
          name: "Other",
          config: { ...testAgent.config, reasoning: { mode: "disabled" } },
        }),
    });
    const agentServiceTag = (await import("@jazz/core/interfaces/agent-service")).AgentServiceTag;
    const layers = Layer.mergeAll(
      Layer.succeed(TerminalServiceTag, partialFake<TerminalService>(mockTerminal)),
      Layer.succeed(agentServiceTag, agentService),
    );

    const context: CommandContext = {
      agent: testAgent,
      conversationHistory: [],
      conversationId: "test-session",
      conversationRevision: EMPTY_CONVERSATION_REVISION,
      sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
      sessionTurnCount: 0,
      sessionLimits: {},
      sessionStartedAt: new Date(),
      lastUsedAgentId: null,
    };

    const result = await Effect.runPromise(
      handleSpecialCommand({ type: "agents", args: [] }, context).pipe(
        Effect.provide(layers),
      ) as Effect.Effect<CommandResult, unknown, never>,
    );

    expect(result.newAgent?.id).toBe("other-agent-id");
  });
});

describe("handleSpecialCommand /peers", () => {
  test("lists configured peers with what they may learn and whether they can be asked", async () => {
    const logged: string[] = [];
    const mockTerminal: PartialMembers<TerminalService> = {
      log: mock((message: string) => {
        logged.push(outputText(message));
        return Effect.succeed(undefined);
      }) as TerminalService["log"],
      warn: mock(() => Effect.void),
      info: mock(() => Effect.void),
    };

    const mockAgentConfigService: PartialMembers<AgentConfigService> = {
      appConfig: Effect.succeed({
        peers: [
          { name: "bob", url: "http://100.101.102.103:4747/peer/ask", disclosure: "internal" },
          { name: "alice", disclosure: "public" },
          { name: "carol", url: "http://100.101.102.104:4747/peer/ask" },
        ],
      }),
    };

    const layers = Layer.mergeAll(
      Layer.succeed(TerminalServiceTag, partialFake<TerminalService>(mockTerminal)),
      Layer.succeed(AgentConfigServiceTag, partialFake<AgentConfigService>(mockAgentConfigService)),
    );

    const context: CommandContext = {
      agent: testAgent,
      conversationHistory: [],
      conversationId: "test-session",
      conversationRevision: EMPTY_CONVERSATION_REVISION,
      sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
      sessionTurnCount: 0,
      sessionLimits: {},
      sessionStartedAt: new Date(),
    };

    await Effect.runPromise(
      handleSpecialCommand({ type: "peers", args: [] }, context).pipe(
        Effect.provide(layers),
      ) as Effect.Effect<CommandResult, unknown, never>,
    );

    const output = logged.join("\n");
    expect(output).toContain("bob");
    expect(output).toContain("http://100.101.102.103:4747/peer/ask");
    expect(output).toContain("alice");
    // alice has no url — shown as an explicit placeholder, not omitted.
    expect(output).toContain("none, so it cannot be asked");
    // carol has no disclosure — still shown, via describeTier's own "none" default.
    expect(output.slice(output.indexOf("carol"))).toContain("may learn");
  });

  test("tells you how to add one when none are configured", async () => {
    const infoMessages: string[] = [];
    const mockTerminal: PartialMembers<TerminalService> = {
      log: mock((message: unknown) => {
        infoMessages.push(outputText(message));
        return Effect.succeed(undefined);
      }) as TerminalService["log"],
      warn: mock(() => Effect.void),
      info: mock(() => Effect.void),
    };

    const mockAgentConfigService: PartialMembers<AgentConfigService> = {
      appConfig: Effect.succeed({}) as AgentConfigService["appConfig"],
    };

    const layers = Layer.mergeAll(
      Layer.succeed(TerminalServiceTag, partialFake<TerminalService>(mockTerminal)),
      Layer.succeed(AgentConfigServiceTag, partialFake<AgentConfigService>(mockAgentConfigService)),
    );

    const context: CommandContext = {
      agent: testAgent,
      conversationHistory: [],
      conversationId: "test-session",
      conversationRevision: EMPTY_CONVERSATION_REVISION,
      sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
      sessionTurnCount: 0,
      sessionLimits: {},
      sessionStartedAt: new Date(),
    };

    await Effect.runPromise(
      handleSpecialCommand({ type: "peers", args: [] }, context).pipe(
        Effect.provide(layers),
      ) as Effect.Effect<CommandResult, unknown, never>,
    );

    expect(infoMessages.join("\n")).toContain("jazz peers invite");
  });
});

describe("handleSpecialCommand /runPluginCommand", () => {
  const context: CommandContext = {
    agent: testAgent,
    conversationHistory: [],
    conversationId: "test-session",
    conversationRevision: EMPTY_CONVERSATION_REVISION,
    sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
    sessionTurnCount: 0,
    sessionLimits: {},
    sessionStartedAt: new Date(),
  };

  const terminalLayer = Layer.succeed(
    TerminalServiceTag,
    partialFake<TerminalService>({
      info: () => Effect.void,
      success: () => Effect.void,
      warn: () => Effect.void,
      error: () => Effect.void,
      log: () => Effect.succeed(undefined),
    }),
  );

  function runtimeLayer(
    runAgentCommand: PluginRuntimeService["runAgentCommand"],
  ): Layer.Layer<PluginRuntimeService | TerminalService> {
    return Layer.merge(
      terminalLayer,
      Layer.succeed(PluginRuntimeServiceTag, {
        openSession: () => Effect.die("unused"),
        listAgentTools: () => Effect.succeed([]),
        runAgentTool: () => Effect.succeed({ content: "" }),
        prepareAgentTool: () => Effect.succeed({ message: "Review plugin call", prepared: null }),
        executePreparedAgentTool: () => Effect.succeed({ content: "done" }),
        listAgentCommands: () => Effect.succeed([]),
        runAgentCommand,
        listAllPersonas: () => Effect.succeed([]),
        listAllSkills: () => Effect.succeed([]),
        emitLifecycleEvent: () => Effect.void,
        hasNotificationPlugin: () => Effect.succeed(false),
        listConversationOverrides: () => Effect.succeed(new Map()),
        setConversationOverride: () => Effect.void,
        clearConversationOverrides: () => Effect.void,
        hasLoadedDigest: () => Effect.succeed(false),
      }),
    );
  }

  test("sends the plugin command's message to the agent", async () => {
    let received: { agentId: string; name: string; args: readonly string[] } | undefined;
    const layer = runtimeLayer((agentId, name, args) => {
      received = { agentId, name, args };
      return Effect.succeed({ message: `Greet ${args.join(" ")} warmly.` });
    });
    const result = await Effect.runPromise(
      handleSpecialCommand({ type: "runPluginCommand", args: ["greet", "Ada"] }, context).pipe(
        Effect.provide(layer),
      ) as Effect.Effect<CommandResult, unknown, never>,
    );
    expect(received).toEqual({ agentId: testAgent.id, name: "greet", args: ["Ada"] });
    expect(result.resendMessage).toBe("Greet Ada warmly.");
  });

  test("is a quiet no-op when the command returns no message", async () => {
    const layer = runtimeLayer(() => Effect.succeed({}));
    const result = await Effect.runPromise(
      handleSpecialCommand({ type: "runPluginCommand", args: ["greet"] }, context).pipe(
        Effect.provide(layer),
      ) as Effect.Effect<CommandResult, unknown, never>,
    );
    expect(result).toEqual({ shouldContinue: true });
  });

  test("is a quiet no-op when no plugin runtime is available", async () => {
    const result = await Effect.runPromise(
      handleSpecialCommand({ type: "runPluginCommand", args: ["greet"] }, context).pipe(
        Effect.provide(terminalLayer),
      ) as Effect.Effect<CommandResult, unknown, never>,
    );
    expect(result).toEqual({ shouldContinue: true });
  });
});

describe("handleSpecialCommand /mode", () => {
  const context: CommandContext = {
    agent: testAgent,
    conversationHistory: [],
    conversationId: "test-session",
    conversationRevision: EMPTY_CONVERSATION_REVISION,
    sessionUsage: { requests: 0, promptTokens: 0, completionTokens: 0 },
    sessionTurnCount: 0,
    sessionLimits: {},
    sessionStartedAt: new Date(),
    autoApprovePolicy: true,
  };
  const quietTerminal = Layer.succeed(
    TerminalServiceTag,
    partialFake<TerminalService>({
      isInteractive: false,
      success: () => Effect.void,
      log: () => Effect.void,
    }),
  );
  const run = (args: string[]) =>
    Effect.runPromise(
      handleSpecialCommand({ type: "mode", args }, context).pipe(
        Effect.provide(quietTerminal),
      ) as Effect.Effect<CommandResult, Error, never>,
    );

  test("/mode safe returns to the low-risk tier, not to no policy", async () => {
    expect((await run(["safe"])).newApprovalMode).toBe("safe");
  });

  test("/mode yolo approves everything", async () => {
    expect((await run(["yolo"])).newApprovalMode).toBe("yolo");
  });
});

describe("conversation naming through the production chat loop", () => {
  const answer = "Spring, a pot one size up, and a chunky mix.";
  const namedSpend = { totalTokens: 120, costUSD: 0.002, costKnown: true };

  async function namingSession(input: {
    readonly conversationId: string;
    readonly namer: (call: number) => ReturnType<typeof conversationNaming.nameSavedConversation>;
    readonly commands: (() => Effect.Effect<string>)[];
  }) {
    const setup = spyOn(chatSession, "setupAgent").mockReturnValue(Effect.void);
    const initialize = spyOn(chatSession, "initializeSession").mockReturnValue(Effect.void);
    const directory = spyOn(chatSession, "updateWorkingDirectoryInStore").mockImplementation(
      () => {},
    );
    const goalHandoff = spyOn(chatGoal, "offerGoalHandoffs").mockReturnValue(Effect.void);
    const reflect = spyOn(reflection, "reflectInBackground").mockReturnValue(Effect.void);
    let namerCall = 0;
    const namer = spyOn(conversationNaming, "nameSavedConversation").mockImplementation(() => {
      namerCall += 1;
      return input.namer(namerCall);
    });
    const handedOff: string[] = [];
    const handoff = spyOn(
      conversationNaming,
      "nameConversationInDetachedProcess",
    ).mockImplementation((_agentId, conversationId) =>
      Effect.sync(() => {
        handedOff.push(conversationId);
      }),
    );
    const run = spyOn(AgentRunner, "run").mockImplementation((options) =>
      Effect.sync(() => ({
        conversationId: options.conversationId ?? input.conversationId,
        content: answer,
        messages: [
          ...(options.conversationHistory ?? []),
          { role: "user" as const, content: options.userInput },
          { role: "assistant" as const, content: answer },
        ],
      })),
    );
    const titles: string[] = [];
    const costReports: string[] = [];
    const usageAtCost: CommandContext["sessionUsage"][] = [];
    const original = commandHandlers.handleSpecialCommand;
    const handle = spyOn(commandHandlers, "handleSpecialCommand").mockImplementation(
      (command, context) => {
        if (command.type === "cost") {
          usageAtCost.push({ ...context.sessionUsage });
        }
        return original(command, context);
      },
    );
    const commands = [...input.commands];
    store.clearQueue();
    store.consumeFlushQueue();
    try {
      const layer = chatLoopLayer(
        terminalFixture({
          ask: () => commands.shift()?.() ?? Effect.succeed("/exit"),
          log: (message) =>
            Effect.sync(() => {
              if (isTerminalReport(message)) {
                costReports.push(outputText(message));
              }
              return undefined;
            }),
          setTitle: (title) =>
            Effect.sync(() => {
              titles.push(title);
            }),
        }),
        partialFake<AgentConfigService>({ appConfig: Effect.succeed({}) }),
        {
          get: () => Effect.succeed(undefined),
          set: () => Effect.void,
          load: () => Effect.succeed({}),
        },
        partialFake<FileSystemContextService>({ getCwd: () => Effect.succeed(tmpDir) }),
      );
      await Effect.runPromise(
        new ChatServiceImpl()
          .startChatSession(testAgent, {
            conversationId: input.conversationId,
            initialMessage: "how do I repot a monstera?",
          })
          .pipe(Effect.provide(layer)),
      );
      return { handedOff, titles, usageAtCost, costReports, namerCalls: namerCall };
    } finally {
      handle.mockRestore();
      run.mockRestore();
      handoff.mockRestore();
      namer.mockRestore();
      reflect.mockRestore();
      goalHandoff.mockRestore();
      directory.mockRestore();
      initialize.mockRestore();
      setup.mockRestore();
      store.clearQueue();
      store.consumeFlushQueue();
      store.registerModeSwitchHandler(null);
    }
  }

  const afterNamerSettles = (command: string) =>
    Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20))).pipe(
      Effect.as(command),
    );

  test("shows a finished title in the tab and counts its cost, without a handoff", async () => {
    const result = await namingSession({
      conversationId: "naming-finished",
      namer: () =>
        Effect.succeed({ kind: "asked", title: "Repotting a monstera", spend: namedSpend }),
      commands: [() => afterNamerSettles("/cost")],
    });

    expect(result.namerCalls).toBe(1);
    expect(result.titles).toContain("🎷 Repotting a monstera");
    expect(result.usageAtCost.map((usage) => usage.sideCostUSD)).toEqual([0.002]);
    expect(result.costReports.join("\n")).toMatch(/naming\s+\$0\.00/);
    expect(result.handedOff).toEqual([]);
  });

  test("tries again on a later turn when the first answer was not saved yet", async () => {
    const result = await namingSession({
      conversationId: "naming-retry",
      namer: (call) =>
        call === 1
          ? Effect.succeed({ kind: "skipped", reason: "not-saved" } as const)
          : Effect.succeed({ kind: "asked", title: "Repotting a monstera", spend: namedSpend }),
      commands: [() => afterNamerSettles("and a pot size?"), () => afterNamerSettles("/exit")],
    });

    expect(result.namerCalls).toBe(2);
    expect(result.titles).toContain("🎷 Repotting a monstera");
  });

  test("hands a namer still running at exit to a detached process, once", async () => {
    const result = await namingSession({
      conversationId: "naming-pending",
      namer: () => Effect.never,
      commands: [],
    });

    expect(result.namerCalls).toBe(1);
    expect(result.handedOff).toEqual(["naming-pending"]);
  });

  test("a namer finishing after /new charges and titles only its own conversation", async () => {
    const release = Effect.runSync(Deferred.make<void>());
    const result = await namingSession({
      conversationId: "naming-left",
      namer: () =>
        Deferred.await(release).pipe(
          Effect.as({ kind: "asked", title: "Repotting a monstera", spend: namedSpend } as const),
        ),
      commands: [
        () => Effect.succeed("/new"),
        () => Deferred.succeed(release, undefined).pipe(Effect.andThen(afterNamerSettles("/cost"))),
      ],
    });

    expect(result.usageAtCost.map((usage) => usage.sideCostUSD)).toEqual([undefined]);
    expect(result.titles.at(-1)).toBe(`🎷 Jazz - ${testAgent.name}`);
    expect(result.handedOff).toEqual([]);
  });
});
