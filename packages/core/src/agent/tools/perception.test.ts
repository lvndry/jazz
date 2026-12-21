import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import { Effect, Layer } from "effect";
import { silentLogger } from "@/core/agent/test-logger";
import type { AgentConfigService } from "@/core/interfaces/agent-config";
import { AgentConfigServiceTag } from "@/core/interfaces/agent-config";
import type { AgentService } from "@/core/interfaces/agent-service";
import { AgentServiceTag } from "@/core/interfaces/agent-service";
import type { LLMService } from "@/core/interfaces/llm";
import { LLMServiceTag } from "@/core/interfaces/llm";
import { LoggerServiceTag } from "@/core/interfaces/logger";
import type { PresentationService } from "@/core/interfaces/presentation";
import { PresentationServiceTag } from "@/core/interfaces/presentation";
import type { TerminalService } from "@/core/interfaces/terminal";
import { TerminalServiceTag } from "@/core/interfaces/terminal";
import { partialFake, standIn } from "@/core/test-support/fakes";
import type { Agent } from "@/core/types/agent";
import type { ToolExecutionContext, ToolExecutionResult } from "@/core/types/tools";
import * as modelsDevActual from "@/core/utils/models-dev";

// Deterministic catalog for the unconfigured-provider lookup: openai has an
// image-capable chat model, everything else is absent.
mock.module("@/core/utils/models-dev", () => ({
  ...modelsDevActual,
  getModelsDevProviderModels: async (providerId: string) => {
    if (providerId !== "openai") {
      throw new Error(`provider ${providerId} not in catalog`);
    }
    return [
      {
        id: "gpt-5-vision",
        displayName: "GPT-5 Vision",
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        metadata: {
          contextWindow: 128000,
          supportsTools: true,
          isReasoningModel: false,
          ingestImage: true,
          ingestPdf: false,
          ingestAudio: false,
          ingestVideo: false,
          generatesImage: false,
          generatesAudio: false,
          generatesVideo: false,
          supportsTemperature: true,
        },
      },
    ];
  },
}));

/**
 * Imported after mock.module so the tool's catalog lookup sees the stub. AgentRunner is imported
 * the same way: Bun can load the module graph again after a mock, and a spy on a statically
 * imported AgentRunner would then sit on a copy the tool never calls.
 */
const { createPerceptionTools, describeGeneratedMedia } = await import("./perception");
const { AgentRunner } = await import("../agent-runner");

const parentAgent: Agent = {
  id: "agent-parent",
  name: "Text Agent",
  description: "",
  config: {
    persona: "default",
    llm: { provider: "mistral", model: "mistral-small" },
  },
  createdAt: new Date(),
  updatedAt: new Date(),
};

function makeContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    agentId: parentAgent.id,
    parentAgent,
    ...overrides,
  } as ToolExecutionContext;
}

function makePresentation(canPrompt: boolean): PresentationService {
  return partialFake<PresentationService>({
    canPromptForApproval: () => canPrompt,
    openEphemeralRegion: () => Effect.succeed("region"),
    appendEphemeralRegion: () => Effect.void,
    collapseEphemeralRegion: () => Effect.void,
  });
}

/** Three providers configured: two media-capable providers and one text-only provider. */
function makeLlmService(): LLMService {
  const textOnly = {
    id: "mistral-small",
    displayName: "Mistral Small",
    supportsTools: true,
    ingestImage: false,
  };
  const visionOnly = {
    id: "gemma4:12b",
    displayName: "Gemma 4 12B",
    supportsTools: false,
    ingestImage: true,
  };
  const openaiVision = {
    id: "gpt-vision",
    displayName: "GPT Vision",
    supportsTools: true,
    ingestImage: true,
  };
  const painter = {
    id: "draws-things",
    displayName: "Draws Things",
    supportsTools: false,
    generatesImage: true,
  };
  return partialFake<LLMService>({
    listProviders: () =>
      Effect.succeed([
        { name: "mistral", configured: true },
        { name: "ollama", configured: true },
        { name: "openai", configured: true },
      ]),
    getProvider: (name: string) =>
      Effect.succeed({
        name,
        supportedModels:
          name === "ollama"
            ? [visionOnly, painter]
            : name === "openai"
              ? [openaiVision]
              : [textOnly],
        defaultModel: "x",
        authenticate: () => Effect.void,
      }),
  });
}

let directory = "";

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "jazz-perception-test-"));
  await mkdir(directory, { recursive: true });
  // Minimal valid PNG header so resolution and probing succeed.
  await writeFile(
    join(directory, "shot.png"),
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from([0, 0, 0, 13]),
      Buffer.from("IHDR", "ascii"),
      Buffer.from([0, 0, 0, 1]),
      Buffer.from([0, 0, 0, 1]),
      Buffer.alloc(9),
    ]),
  );
});

afterAll(async () => {
  await import("node:fs/promises").then((fs) => fs.rm(directory, { recursive: true, force: true }));
});

interface ProposalOutcome {
  readonly success: boolean;
  readonly result: unknown;
  readonly error?: string;
}

function makeTerminal(selectedProvider = "ollama"): TerminalService {
  return partialFake<TerminalService>({
    search: () => Effect.succeed(selectedProvider),
    ask: () => Effect.succeed(undefined),
    success: () => Effect.void,
  });
}

function runProposal(args: Record<string, unknown>, context: ToolExecutionContext) {
  const tools = createPerceptionTools();
  const proposal = tools.find((candidate) => candidate.name === "analyze_media")!;
  const layer = Layer.mergeAll(
    Layer.succeed(LoggerServiceTag, silentLogger),
    Layer.succeed(PresentationServiceTag, makePresentation(true)),
    Layer.succeed(LLMServiceTag, makeLlmService()),
    Layer.succeed(TerminalServiceTag, makeTerminal()),
  );
  return Effect.runPromise(
    proposal.execute(args, context).pipe(Effect.provide(layer)) as Effect.Effect<
      ToolExecutionResult,
      Error,
      never
    >,
  ) as Promise<ProposalOutcome>;
}

describe("analyze_media provider and model selection", () => {
  it("selects a provider, saves its missing API key, and then offers its capable models", async () => {
    let openaiConfigured = false;
    const setCalls: string[] = [];

    const llmService: LLMService = partialFake<LLMService>({
      listProviders: () =>
        Effect.succeed([
          { name: "mistral", configured: true },
          { name: "openai", configured: openaiConfigured },
        ]),
      getProvider: (name: string) =>
        Effect.succeed({
          name,
          supportedModels:
            name === "openai" && openaiConfigured
              ? [
                  {
                    id: "gpt-5",
                    displayName: "GPT-5",
                    supportsTools: true,
                    ingestImage: true,
                    inputPricePerMillion: 1.25,
                  },
                ]
              : [],
          defaultModel: "x",
          authenticate: () => Effect.void,
        }),
    });

    const terminal = {
      search: () => Effect.succeed("openai"),
      ask: () => Effect.succeed("sk-test-key"),
      success: () => Effect.void,
    };
    const configService = {
      set: (_key: string, _value: unknown) =>
        Effect.sync(() => {
          setCalls.push(_key);
          openaiConfigured = true;
        }),
    };

    const tools = createPerceptionTools();
    const proposal = tools.find((candidate) => candidate.name === "analyze_media")!;
    const layer = Layer.mergeAll(
      Layer.succeed(LoggerServiceTag, silentLogger),
      Layer.succeed(PresentationServiceTag, makePresentation(true)),
      Layer.succeed(LLMServiceTag, llmService),
      Layer.succeed(TerminalServiceTag, standIn<TerminalService>(terminal)),
      Layer.succeed(AgentConfigServiceTag, standIn<AgentConfigService>(configService)),
    );

    const outcome = (await Effect.runPromise(
      proposal
        .execute(
          {
            modality: "image",
            task: "what is this?",
            mediaPaths: [join(directory, "shot.png")],
          },
          makeContext(),
        )
        .pipe(Effect.provide(layer)) as Effect.Effect<ToolExecutionResult, Error, never>,
    )) as ProposalOutcome;

    expect(setCalls).toEqual(["llm.openai.api_key"]);
    const result = outcome.result as { approvalRequired: boolean; options?: { id: string }[] };
    expect(result.approvalRequired).toBe(true);
    expect(result.options?.map((option) => option.id)).toEqual(["openai/gpt-5"]);
  });

  it("cancels cleanly when the selected provider's key prompt is cancelled", async () => {
    const llmService: LLMService = partialFake<LLMService>({
      listProviders: () =>
        Effect.succeed([
          { name: "mistral", configured: true },
          { name: "openai", configured: false },
        ]),
      getProvider: (name: string) =>
        Effect.succeed({
          name,
          supportedModels: [],
          defaultModel: "x",
          authenticate: () => Effect.void,
        }),
    });

    const terminal = {
      search: () => Effect.succeed("openai"),
      ask: () => Effect.succeed(undefined),
    };
    const tools = createPerceptionTools();
    const proposal = tools.find((candidate) => candidate.name === "analyze_media")!;
    const layer = Layer.mergeAll(
      Layer.succeed(LoggerServiceTag, silentLogger),
      Layer.succeed(PresentationServiceTag, makePresentation(true)),
      Layer.succeed(LLMServiceTag, llmService),
      Layer.succeed(TerminalServiceTag, standIn<TerminalService>(terminal)),
    );

    const outcome = (await Effect.runPromise(
      proposal
        .execute(
          {
            modality: "image",
            task: "t",
            mediaPaths: [join(directory, "shot.png")],
          },
          makeContext(),
        )
        .pipe(Effect.provide(layer)) as Effect.Effect<ToolExecutionResult, Error, never>,
    )) as ProposalOutcome;

    expect(outcome.success).toBe(false);
    expect(outcome.error).toContain("No API key was added for openai");
  });
});

describe("analyze_media proposal", () => {
  it("fails loudly when a named media file does not resolve", async () => {
    const outcome = await runProposal(
      { modality: "image", task: "describe", mediaPaths: ["/definitely/not/here.png"] },
      makeContext(),
    );
    expect(outcome.success).toBe(false);
    expect(outcome.error).toContain("file not found");
  });

  it("refuses to delegate audio files to a vision companion", async () => {
    const outcome = await runProposal(
      { modality: "image", task: "describe", mediaPaths: ["anything.mp3"] },
      makeContext(),
    );
    expect(outcome.success).toBe(false);
    expect(outcome.error).toContain("audio file was given for image analysis");
  });

  it("proposes picker-style approval listing only models that can actually see", async () => {
    const outcome = await runProposal(
      {
        modality: "image",
        task: "what is in this image?",
        mediaPaths: [join(directory, "shot.png")],
      },
      makeContext(),
    );

    expect(outcome.success).toBe(false);
    const result = outcome.result as {
      approvalRequired: boolean;
      executeToolName: string;
      options: { id: string; label: string; detail: string }[];
      message: string;
    };

    expect(result.approvalRequired).toBe(true);
    expect(result.executeToolName).toBe("execute_analyze_media");
    // The selected provider is ollama; only its image-capable models appear.
    expect(result.options).toHaveLength(1);
    expect(result.options[0]?.id).toBe("ollama/gemma4:12b");
    expect(result.options[0]?.detail).toContain("ollama");
    expect(result.options[0]?.detail).toContain("price unknown");
    expect(result.message).toContain("shot.png");
    expect(result.message).toContain("what is in this image?");
  });
});

function runTool(name: string, args: Record<string, unknown>, context: ToolExecutionContext) {
  const tool = createPerceptionTools().find((candidate) => candidate.name === name)!;
  const layer = Layer.mergeAll(
    Layer.succeed(LoggerServiceTag, silentLogger),
    Layer.succeed(PresentationServiceTag, makePresentation(true)),
    Layer.succeed(LLMServiceTag, makeLlmService()),
    Layer.succeed(TerminalServiceTag, makeTerminal()),
  );
  return Effect.runPromise(
    tool.execute(args, context).pipe(Effect.provide(layer)) as Effect.Effect<
      ToolExecutionResult,
      Error,
      never
    >,
  ) as Promise<ProposalOutcome & { artifacts?: unknown[] }>;
}

describe("generate_media", () => {
  it("offers only models that generate the modality, never the ones that only read it", async () => {
    const outcome = await runTool(
      "generate_media",
      { modality: "image", prompt: "a red circle" },
      makeContext(),
    );

    const result = outcome.result as {
      approvalRequired: boolean;
      executeToolName: string;
      options: { id: string }[];
    };
    expect(result.approvalRequired).toBe(true);
    expect(result.executeToolName).toBe("execute_generate_media");
    expect(result.options.map((option) => option.id)).toEqual(["ollama/draws-things"]);
  });

  it("takes the bound companion instead of asking, so an unattended run can generate", async () => {
    // Asserted through a binding to an undefined companion name: it proves the bound branch
    // was taken without starting a real companion run.
    const outcome = await runTool(
      "generate_media",
      { modality: "image", prompt: "a red circle" },
      makeContext({
        parentAgent: {
          ...parentAgent,
          config: {
            ...parentAgent.config,
            companions: { "generate:image": "no-provider-here" },
          },
        },
      }),
    );

    expect(outcome.success).toBe(false);
    expect(outcome.result).toBeNull();
    expect(outcome.error).toContain('No companion named "no-provider-here"');
  });

  it("keeps a bound companion under the dispatching tool span", async () => {
    let childOptions: Parameters<typeof AgentRunner.runRecursive>[0] | undefined;
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((options) => {
      childOptions = options;
      return Effect.succeed({ content: "", conversationId: options.conversationId ?? "child" });
    });
    try {
      await runTool(
        "generate_media",
        { modality: "image", prompt: "a red circle" },
        makeContext({
          parentAgent: {
            ...parentAgent,
            config: {
              ...parentAgent.config,
              companions: { "generate:image": "ollama/draws-things" },
            },
          },
          toolCallId: "dispatch-call",
          telemetryTraceParent: {
            topRunId: "root-run",
            parentRunId: "parent-run",
            sessionId: "root-session",
          },
        }),
      );
      expect(childOptions?.telemetryParent).toEqual({
        topRunId: "root-run",
        parentRunId: "parent-run",
        parentToolCallId: "dispatch-call",
        sessionId: "root-session",
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("what a generation companion came back with", () => {
  const artifact = {
    kind: "image" as const,
    path: "/tmp/circle.png",
    mediaType: "image/png",
    tool: "ollama/draws-things",
    source: "model" as const,
  };

  it("reports the file it produced, on the result the run loop reads", () => {
    const outcome = describeGeneratedMedia(
      { content: "Here it is.", artifacts: [artifact] },
      "image",
      "ollama/draws-things",
    );

    expect(outcome.success).toBe(true);
    expect((outcome.result as { paths: string[] }).paths).toEqual(["/tmp/circle.png"]);
    expect(outcome.artifacts).toHaveLength(1);
  });

  it("fails when the companion answered in words instead of producing the media", () => {
    // Reporting this as success hands the parent a promise it repeats to the user.
    const outcome = describeGeneratedMedia(
      { content: "I imagine a red circle on white.", artifacts: [] },
      "image",
      "ollama/draws-things",
    );

    expect(outcome.success).toBe(false);
    expect(outcome.error).toContain("no image file");
    expect(outcome.error).toContain("I imagine a red circle");
  });

  it("ignores a file of the wrong modality", () => {
    const outcome = describeGeneratedMedia(
      {
        content: "",
        artifacts: [
          { ...artifact, kind: "audio" as const, path: "/tmp/n.mp3", mediaType: "audio/mpeg" },
        ],
      },
      "image",
      "ollama/draws-things",
    );

    expect(outcome.success).toBe(false);
    expect(outcome.error).toContain("no image file");
  });
});

describe("companion failure recovery", () => {
  const analyzeArgs = () => ({
    modality: "image",
    task: "describe",
    mediaPaths: [join(directory, "shot.png")],
    _selectedOptionId: "openai/gpt-vision",
  });

  function runExecute(options: { canPrompt: boolean; searchAnswer?: string }) {
    const searchPrompts: string[] = [];
    const terminal = partialFake<TerminalService>({
      search: (message: string) => {
        searchPrompts.push(message);
        return Effect.succeed(options.searchAnswer);
      },
    });
    const tool = createPerceptionTools().find(
      (candidate) => candidate.name === "execute_analyze_media",
    )!;
    const layer = Layer.mergeAll(
      Layer.succeed(LoggerServiceTag, silentLogger),
      Layer.succeed(PresentationServiceTag, makePresentation(options.canPrompt)),
      Layer.succeed(LLMServiceTag, makeLlmService()),
      Layer.succeed(TerminalServiceTag, terminal),
    );
    const outcome = Effect.runPromise(
      tool.execute(analyzeArgs(), makeContext()).pipe(Effect.provide(layer)) as Effect.Effect<
        ToolExecutionResult,
        Error,
        never
      >,
    ) as Promise<ProposalOutcome>;
    return { outcome, searchPrompts };
  }

  function stubRunner(failuresBeforeSuccess: number) {
    const modelsRun: string[] = [];
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((runOptions) => {
      modelsRun.push(
        `${runOptions.agent.config.llm.provider}/${runOptions.agent.config.llm.model}`,
      );
      if (modelsRun.length <= failuresBeforeSuccess) {
        return Effect.fail(new Error("402 insufficient credits"));
      }
      return Effect.succeed({
        content: "a cat",
        conversationId: runOptions.conversationId ?? "child",
      });
    });
    return { modelsRun, spy };
  }

  it("offers the remaining models after a failure and runs the one the person picks", async () => {
    const { modelsRun, spy } = stubRunner(1);
    try {
      const { outcome, searchPrompts } = runExecute({
        canPrompt: true,
        searchAnswer: "ollama/gemma4:12b",
      });
      const result = await outcome;
      expect(result.success).toBe(true);
      expect(result.result).toBe("a cat");
      expect(modelsRun).toEqual(["openai/gpt-vision", "ollama/gemma4:12b"]);
      expect(searchPrompts[0]).toContain("openai/gpt-vision failed: 402 insufficient credits");
    } finally {
      spy.mockRestore();
    }
  });

  it("ends with an actionable error when the person declines another model", async () => {
    const { modelsRun, spy } = stubRunner(5);
    try {
      const { outcome } = runExecute({ canPrompt: true, searchAnswer: "__cancel__" });
      const result = await outcome;
      expect(result.success).toBe(false);
      expect(result.error).toContain("openai/gpt-vision failed: 402 insufficient credits");
      expect(result.error).toContain("analyze_media again reopens the model picker");
      expect(modelsRun).toEqual(["openai/gpt-vision"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("never prompts in an unattended session and points at the companion binding", async () => {
    const { spy } = stubRunner(5);
    try {
      const { outcome, searchPrompts } = runExecute({ canPrompt: false });
      const result = await outcome;
      expect(result.success).toBe(false);
      expect(result.error).toContain('companions["analyze:image"]');
      expect(searchPrompts).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("binding the picked companion", () => {
  const imageArgs = () => ({
    modality: "image",
    task: "describe",
    mediaPaths: [join(directory, "shot.png")],
  });

  function makeAgentService(stored: Agent) {
    const updates: Partial<Agent>[] = [];
    const service = partialFake<AgentService>({
      getAgent: () => Effect.succeed(stored),
      updateAgent: (_id: string, update: Partial<Agent>) => {
        updates.push(update);
        return Effect.succeed({ ...stored, ...update });
      },
    });
    return { service, updates };
  }

  function makeLayer(searchPrompts: string[], agentService?: AgentService) {
    const terminal = partialFake<TerminalService>({
      search: (message: string) => {
        searchPrompts.push(message);
        return Effect.succeed("openai");
      },
    });
    const base = Layer.mergeAll(
      Layer.succeed(LoggerServiceTag, silentLogger),
      Layer.succeed(PresentationServiceTag, makePresentation(true)),
      Layer.succeed(LLMServiceTag, makeLlmService()),
      Layer.succeed(TerminalServiceTag, terminal),
    );
    return agentService ? Layer.merge(base, Layer.succeed(AgentServiceTag, agentService)) : base;
  }

  function run(
    tools: ReturnType<typeof createPerceptionTools>,
    name: string,
    args: Record<string, unknown>,
    layer: Layer.Layer<never>,
  ) {
    const tool = tools.find((candidate) => candidate.name === name)!;
    return Effect.runPromise(
      tool.execute(args, makeContext()).pipe(Effect.provide(layer)) as Effect.Effect<
        ToolExecutionResult,
        Error,
        never
      >,
    ) as Promise<ProposalOutcome>;
  }

  it("asks for a provider only once, then reuses the model that did the job", async () => {
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((runOptions) =>
      Effect.succeed({ content: "a cat", conversationId: runOptions.conversationId ?? "child" }),
    );
    try {
      const tools = createPerceptionTools();
      const searchPrompts: string[] = [];
      const { service, updates } = makeAgentService(parentAgent);
      const layer = makeLayer(searchPrompts, service);

      const proposal = await run(tools, "analyze_media", imageArgs(), layer);
      expect((proposal.result as { approvalRequired?: boolean }).approvalRequired).toBe(true);
      expect(searchPrompts).toEqual(["Choose a provider for image understanding:"]);

      const executed = await run(
        tools,
        "execute_analyze_media",
        { ...imageArgs(), _selectedOptionId: "openai/gpt-vision" },
        layer,
      );
      expect(executed.success).toBe(true);
      expect(updates).toEqual([
        {
          config: { ...parentAgent.config, companions: { "analyze:image": "openai/gpt-vision" } },
        },
      ]);

      const second = await run(tools, "analyze_media", imageArgs(), layer);
      expect(second.success).toBe(true);
      expect(second.result).toBe("a cat");
      expect(searchPrompts).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps the binding for the session when the agent cannot be saved", async () => {
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((runOptions) =>
      Effect.succeed({ content: "a cat", conversationId: runOptions.conversationId ?? "child" }),
    );
    try {
      const tools = createPerceptionTools();
      const searchPrompts: string[] = [];
      const missing = partialFake<AgentService>({
        getAgent: () => Effect.fail(new Error("not found")),
        updateAgent: () => Effect.die("unreachable"),
      });
      const layer = makeLayer(searchPrompts, missing);

      const executed = await run(
        tools,
        "execute_analyze_media",
        { ...imageArgs(), _selectedOptionId: "openai/gpt-vision" },
        layer,
      );
      expect(executed.success).toBe(true);

      const second = await run(tools, "analyze_media", imageArgs(), layer);
      expect(second.success).toBe(true);
      expect(searchPrompts).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("named companions", () => {
  const ocr = {
    provider: "vllm" as const,
    model: "paddleocr-vl-1.6",
    base_url: "http://ocr.internal:8150/v1",
    api_key: "ocr-key",
    accepts: ["image" as const],
    prompt: "OCR:",
  };

  function runNamed(
    modality: "image" | "audio",
    companions: Record<string, typeof ocr> = { ocr: ocr },
    agentService?: Partial<AgentService>,
  ) {
    const childRuns: Parameters<typeof AgentRunner.runRecursive>[0][] = [];
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((runOptions) => {
      childRuns.push(runOptions);
      return Effect.succeed({
        content: "TOTAL 4,050.00 EUR",
        conversationId: runOptions.conversationId ?? "child",
      });
    });
    const tools = createPerceptionTools();
    const proposal = tools.find((candidate) => candidate.name === "analyze_media")!;
    const configService = { appConfig: Effect.succeed({ companions }) };
    const layer = Layer.mergeAll(
      Layer.succeed(LoggerServiceTag, silentLogger),
      Layer.succeed(PresentationServiceTag, makePresentation(false)),
      Layer.succeed(LLMServiceTag, makeLlmService()),
      Layer.succeed(AgentConfigServiceTag, standIn<AgentConfigService>(configService)),
      ...(agentService
        ? [Layer.succeed(AgentServiceTag, standIn<AgentService>(agentService))]
        : []),
    );
    const outcome = Effect.runPromise(
      proposal
        .execute(
          {
            modality,
            task: "What is the invoice total?",
            mediaPaths: [join(directory, "shot.png")],
          },
          makeContext({
            parentAgent: {
              ...parentAgent,
              config: {
                ...parentAgent.config,
                companions: { [`analyze:${modality}`]: "ocr" },
              },
            },
          }),
        )
        .pipe(Effect.provide(layer)) as Effect.Effect<ToolExecutionResult, Error, never>,
    ).finally(() => spy.mockRestore()) as Promise<ProposalOutcome>;
    return { outcome, childRuns };
  }

  it("runs on the companion's own server and key, not the provider's global ones", async () => {
    const { outcome, childRuns } = runNamed("image");
    expect((await outcome).success).toBe(true);
    expect(childRuns[0]?.agent.config.llm).toEqual({
      provider: "vllm",
      model: "paddleocr-vl-1.6",
      baseUrls: { vllm: "http://ocr.internal:8150/v1" },
      apiKeys: { vllm: "ocr-key" },
    });
  });

  it("sends the image even though the catalog does not know the model", async () => {
    const { outcome, childRuns } = runNamed("image");
    await outcome;
    expect(childRuns[0]?.declaredAttachmentKinds).toEqual(["image"]);
    expect(childRuns[0]?.initialAttachments?.map((attachment) => attachment.kind)).toEqual([
      "image",
    ]);
  });

  it("sends the fixed prompt instead of the delegation brief, with no system prompt", async () => {
    const { outcome, childRuns } = runNamed("image");
    expect((await outcome).result).toBe("TOTAL 4,050.00 EUR");
    expect(childRuns[0]?.userInput).toBe("OCR:");
    expect(childRuns[0]?.systemPromptOverride).toBe("");
  });

  it("wraps the task as usual when the companion sets no prompt", async () => {
    const { prompt: _prompt, ...withoutPrompt } = ocr;
    const { outcome, childRuns } = runNamed("image", {
      ocr: withoutPrompt as typeof ocr,
    });
    await outcome;
    expect(childRuns[0]?.userInput).toContain("[MODEL COMPANION TASK]");
    expect(childRuns[0]?.userInput).toContain("What is the invoice total?");
    expect(childRuns[0]?.systemPromptOverride).toBeUndefined();
  });

  it("refuses a role whose media the companion does not accept, without running it", async () => {
    await writeFile(join(directory, "note.mp3"), Buffer.from("ID3"));
    const childRuns: unknown[] = [];
    const spy = spyOn(AgentRunner, "runRecursive").mockImplementation((runOptions) => {
      childRuns.push(runOptions);
      return Effect.succeed({ content: "", conversationId: "child" });
    });
    try {
      const tools = createPerceptionTools();
      const proposal = tools.find((candidate) => candidate.name === "analyze_media")!;
      const layer = Layer.mergeAll(
        Layer.succeed(LoggerServiceTag, silentLogger),
        Layer.succeed(PresentationServiceTag, makePresentation(false)),
        Layer.succeed(LLMServiceTag, makeLlmService()),
        Layer.succeed(
          AgentConfigServiceTag,
          partialFake<AgentConfigService>({
            appConfig: Effect.succeed({ companions: { ocr: ocr } }),
          }),
        ),
      );
      const outcome = (await Effect.runPromise(
        proposal
          .execute(
            { modality: "audio", task: "transcribe", mediaPaths: [join(directory, "note.mp3")] },
            makeContext({
              parentAgent: {
                ...parentAgent,
                config: { ...parentAgent.config, companions: { "analyze:audio": "ocr" } },
              },
            }),
          )
          .pipe(Effect.provide(layer)) as Effect.Effect<ToolExecutionResult, Error, never>,
      )) as ProposalOutcome;
      expect(outcome.success).toBe(false);
      expect(outcome.error).toContain('Companion "ocr" does not accept audio');
      expect(childRuns).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("fails with where to define it when the name is not defined, and runs nothing", async () => {
    const { outcome, childRuns } = runNamed("image", {});
    const result = await outcome;
    expect(result.success).toBe(false);
    expect(result.error).toContain('No companion named "ocr"');
    expect(result.error).toContain("~/.jazz/config.json");
    expect(childRuns).toHaveLength(0);
  });

  it("keeps the agent bound to the name, not the model it resolved to", async () => {
    const updates: unknown[] = [];
    const stored = {
      ...parentAgent,
      config: { ...parentAgent.config, companions: { "analyze:image": "ocr" } },
    };
    const { outcome } = runNamed(
      "image",
      { ocr: ocr },
      partialFake<Partial<AgentService>>({
        getAgent: () => Effect.succeed(stored),
        updateAgent: (_id: string, update: unknown) =>
          Effect.sync(() => {
            updates.push(update);
            return stored;
          }),
      }),
    );
    expect((await outcome).success).toBe(true);
    expect(updates).toEqual([]);
  });
});
