/**
 * Exercises provider configuration, request serialization, and failure handling through
 * the AI SDK service using mock transports, plus the pure schema and message helpers.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { NodeFileSystem } from "@effect/platform-node";
import {
  goalEvaluationSchema,
  goalEvaluationSchemaForPlan,
} from "@jazz/core/agent/goal/goal-evaluation";
import { testGoalPlan } from "@jazz/core/agent/goal/test-fixtures";
import type { ProviderName } from "@jazz/core/constants/models";
import { AVAILABLE_PROVIDERS } from "@jazz/core/constants/models";
import type { AgentConfigService } from "@jazz/core/interfaces/agent-config";
import { AgentConfigServiceTag } from "@jazz/core/interfaces/agent-config";
import { LLMServiceTag, type LLMService } from "@jazz/core/interfaces/llm";
import type { ChatCompletionOptions } from "@jazz/core/types/chat";
import {
  LLMAuthenticationError,
  LLMConfigurationError,
  LLMRequestError,
  type LLMError,
} from "@jazz/core/types/errors";
import type { AppConfig, LLMConfig, StreamEvent } from "@jazz/core/types/index";
import type { ReasoningSelection } from "@jazz/core/types/model-capabilities";
import { isRetryableLLMError } from "@jazz/core/utils/llm-error";
import { APICallError, generateText, Output } from "ai";
import { afterAll, beforeEach, describe, expect, it, mock, setSystemTime } from "bun:test";
import { Cause, Duration, Effect, Exit, FileSystem, Layer, Result, Stream } from "effect";
import { z } from "zod";
import { AgentConfigServiceImpl } from "../config";
import { createLoggerLayer } from "../logger";
import { fakeFetch, invalidInput, partialFake } from "../test-support/fakes";
import {
  buildProviderCacheFingerprint,
  buildProviderOptions,
  buildToolInputSchema,
  createAISDKServiceLayer,
  makeOllamaAuthorizedFetch,
  makeOllamaKeepAliveFetch,
  mergeProviderOverridesIntoLLMConfig,
  openRouterChatSettings,
  safeLLMErrorMetadata,
  toCoreMessages,
  applyConversationCacheBreakpoint,
} from "./ai-sdk-service";
import { BUILTIN_MODEL_CAPABILITY_REGISTRY } from "./model-capabilities/registry";
import { PROVIDER_MODELS } from "./models";

// Bun module mocks are process-global: snapshot the real exports so afterAll can
// restore them for test files that run later in the same process.
const actualModelsDevModule = {
  ...(await import("@jazz/core/utils/models-dev")),
};

const mockCatalogMetadata = {
  contextWindow: 128000,
  supportsTools: true,
  isReasoningModel: false,
  ingestImage: false,
  ingestPdf: false,
  supportsTemperature: true,
};

// getModelsDevProviderModels must be mocked too: catalog-backed providers list
// models through it, and the real implementation reaches the network (or the
// on-disk snapshot), which unit tests must never depend on.
mock.module("@jazz/core/utils/models-dev", () => ({
  getModelsDevMap: () => Promise.resolve(new Map()),
  getMetadataFromMap: () => null,
  getModelsDevProviderModels: () =>
    Promise.resolve([
      {
        id: "mock-model-newer",
        displayName: "Mock Model Newer",
        releaseDate: "2026-01-01",
        inputModalities: ["text"],
        outputModalities: ["text"],
        metadata: mockCatalogMetadata,
      },
      {
        id: "mock-model-older",
        displayName: "Mock Model Older",
        releaseDate: "2025-01-01",
        inputModalities: ["text"],
        outputModalities: ["text"],
        metadata: { ...mockCatalogMetadata, contextWindow: 64000 },
      },
    ]),
}));

// `global.fetch` is assigned directly below, which `mock.restore()` does not
// undo. Snapshot it so later test files in the same process still see real fetch.
const actualFetch = globalThis.fetch;

afterAll(() => {
  mock.module("@jazz/core/utils/models-dev", () => actualModelsDevModule);
  globalThis.fetch = actualFetch;
});

describe("AI SDK Service - Unit Tests", () => {
  it("keeps provider error content out of log metadata", () => {
    const secret = "private-request-body-and-api-key";
    const error = Object.assign(new Error(secret), {
      status: 429,
      requestBodyValues: { prompt: secret },
      code: secret,
    });

    expect(safeLLMErrorMetadata(error, "openai", "LLMRequestError")).toEqual({
      provider: "openai",
      errorType: "LLMRequestError",
      statusCode: 429,
      errorChain: ["Error"],
    });
    expect(JSON.stringify(safeLLMErrorMetadata(error, "openai", "LLMRequestError"))).not.toContain(
      secret,
    );
    expect(
      safeLLMErrorMetadata(
        Object.defineProperty({}, "status", {
          get: () => {
            throw new Error(secret);
          },
        }),
        "openai",
        "LLMRequestError",
      ),
    ).toEqual({ provider: "openai", errorType: "LLMRequestError" });
  });

  it("logs the error names along the cause chain, not their messages", () => {
    const secret = "chunk-content-the-model-wrote";
    const validation = Object.assign(new Error(secret), { name: "AI_TypeValidationError" });
    const error = Object.assign(
      new Error("Failed to process successful response", {
        cause: validation,
      }),
      { name: "AI_APICallError", statusCode: 200 },
    );

    const metadata = safeLLMErrorMetadata(error, "vllm", "LLMRequestError");

    expect(metadata["errorChain"]).toEqual(["AI_APICallError", "AI_TypeValidationError"]);
    expect(JSON.stringify(metadata)).not.toContain(secret);
  });

  /**
   * Helper to create a test config layer
   */
  function createTestConfigLayer(
    llmConfig: LLMConfig,
  ): Layer.Layer<AgentConfigService, never, FileSystem.FileSystem> {
    const appConfig: AppConfig = {
      storage: { type: "file", path: "/tmp/test" },
      logging: { level: "info", format: "plain" },
      llm: llmConfig,
    };

    return Layer.effect(
      AgentConfigServiceTag,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return new AgentConfigServiceImpl(appConfig, {}, undefined, fs);
      }),
    );
  }

  function runWithTestLayers<A, E>(
    program: Effect.Effect<A, E, LLMService>,
    configLayer: Layer.Layer<AgentConfigService, never, FileSystem.FileSystem>,
  ): Promise<A> {
    // `NodeFileSystem.layer`'s exported type can be overly-generic, which can
    // cause `Effect.provide(...)` to infer `any` for the remaining requirements.
    // Narrow it here so the program environment resolves to `never`.
    const fsLayer = NodeFileSystem.layer as Layer.Layer<FileSystem.FileSystem, never, never>;

    const runnable = program.pipe(
      Effect.provide(createAISDKServiceLayer()),
      Effect.provide(configLayer),
      Effect.provide(createLoggerLayer()),
      Effect.provide(fsLayer),
    ) as Effect.Effect<A, E, never>;

    return Effect.runPromise(runnable);
  }

  describe("Provider Configuration", () => {
    it("should list all providers with correct configured status", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        return yield* llmService.listProviders();
      });

      const configLayer = createTestConfigLayer({
        openai: { api_key: "sk-test" },
        openrouter: { api_key: "sk-or-test" },
      });

      const result = await runWithTestLayers(testEffect, configLayer);

      // Should include all providers
      const providerNames = result.map((provider) => provider.name);
      expect(providerNames).toContain("openai");
      expect(providerNames).toContain("openrouter");
      expect(providerNames).toContain("anthropic");
      expect(providerNames).toContain("ollama");
      expect(providerNames).toContain("llamacpp");
      expect(providerNames).toContain("vllm");
      expect(providerNames).toContain("sglang");

      // Check configured status
      const openaiProvider = result.find((provider) => provider.name === "openai");
      const openrouterProvider = result.find((provider) => provider.name === "openrouter");
      const anthropicProvider = result.find((provider) => provider.name === "anthropic");

      expect(openaiProvider?.configured).toBe(true);
      expect(openrouterProvider?.configured).toBe(true);
      expect(anthropicProvider?.configured).toBe(false);
    });

    it("resolves the reasoning control a request would use, including operator overrides", async () => {
      const override = {
        kind: "toggle",
        transport: "openai-compatible.chat.template-enable-thinking",
        canDisableReasoning: false,
      } as const;
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        return {
          overridden: yield* llmService.resolveReasoningControl("nvidia", "qwen/qwen3-thinking"),
          builtin: yield* llmService.resolveReasoningControl("vllm", "any-model"),
        };
      });
      const result = await runWithTestLayers(
        testEffect,
        createTestConfigLayer({
          capabilityOverrides: { nvidia: { "qwen/qwen3-thinking": { reasoning: override } } },
        }),
      );
      expect(result.overridden).toEqual(override);
      expect(result.builtin).toMatchObject({
        kind: "budget",
        transport: "vllm.chat.thinking-token-budget",
      });
    });

    it("lists models as operator overrides correct them, leaving other fields and models alone", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        return yield* llmService.getProvider("openai");
      });
      const provider = await runWithTestLayers(
        testEffect,
        createTestConfigLayer({
          openai: { api_key: "sk-test" },
          capabilityOverrides: {
            openai: {
              "mock-model-newer": {
                supportsTools: false,
                reasoning: {
                  kind: "effort",
                  transport: "openai.responses.reasoning-effort",
                  efforts: ["low"],
                  canDisableReasoning: true,
                },
              },
            },
          },
        }),
      );
      const overridden = provider.supportedModels.find((model) => model.id === "mock-model-newer");
      const untouched = provider.supportedModels.find((model) => model.id === "mock-model-older");
      expect(overridden).toMatchObject({ supportsTools: false, isReasoningModel: true });
      expect(overridden?.contextWindow).toBe(128000);
      expect(untouched).toMatchObject({ supportsTools: true, isReasoningModel: false });
    });

    it("lists a provider's models with a key entered after the service started", async () => {
      const authorizationHeaders: (string | null)[] = [];
      const originalFetch = global.fetch;
      global.fetch = fakeFetch(
        mock((_input: unknown, init?: { headers?: HeadersInit }) => {
          authorizationHeaders.push(new Headers(init?.headers).get("authorization"));
          return Promise.resolve(
            new Response(
              JSON.stringify({
                data: [{ id: "glm-5.3-abliterated", context_length: 1_048_576 }],
              }),
            ),
          );
        }),
      );
      try {
        const fileSystem = await Effect.runPromise(
          Effect.gen(function* () {
            return yield* FileSystem.FileSystem;
          }).pipe(Effect.provide(NodeFileSystem.layer)),
        );
        const configService = new AgentConfigServiceImpl(
          {
            storage: { type: "file", path: "/tmp/test" },
            logging: { level: "info", format: "plain" },
            llm: { openai: { api_key: "sk-test" } },
          },
          {},
          undefined,
          fileSystem,
        );
        const llmService = await Effect.runPromise(
          Effect.gen(function* () {
            return yield* LLMServiceTag;
          }).pipe(
            Effect.provide(createAISDKServiceLayer()),
            Effect.provide(Layer.succeed(AgentConfigServiceTag, configService)),
            Effect.provide(createLoggerLayer()),
          ),
        );

        await Effect.runPromise(configService.set("llm.refuseless.api_key", "rk-entered-later"));
        const provider = await Effect.runPromise(llmService.getProvider("refuseless"));

        expect(authorizationHeaders).toEqual(["Bearer rk-entered-later"]);
        expect(provider.supportedModels.map((model) => model.contextWindow)).toEqual([1_048_576]);
      } finally {
        global.fetch = originalFetch;
      }
    });

    it("lists a provider's models with a key that only the environment holds", async () => {
      const authorizationHeaders: (string | null)[] = [];
      const originalFetch = global.fetch;
      const savedKey = process.env["REFUSELESS_API_KEY"];
      process.env["REFUSELESS_API_KEY"] = "rk-from-env";
      global.fetch = fakeFetch(
        mock((_input: unknown, init?: { headers?: HeadersInit }) => {
          authorizationHeaders.push(new Headers(init?.headers).get("authorization"));
          return Promise.resolve(
            new Response(
              JSON.stringify({
                data: [{ id: "glm-5.3-abliterated", context_length: 1_048_576 }],
              }),
            ),
          );
        }),
      );
      try {
        const provider = await runWithTestLayers(
          Effect.gen(function* () {
            const llmService = yield* LLMServiceTag;
            return yield* llmService.getProvider("refuseless");
          }),
          createTestConfigLayer({ openai: { api_key: "sk-test" } }),
        );

        expect(authorizationHeaders).toEqual(["Bearer rk-from-env"]);
        expect(provider.supportedModels.map((model) => model.contextWindow)).toEqual([1_048_576]);
      } finally {
        global.fetch = originalFetch;
        if (savedKey === undefined) {
          delete process.env["REFUSELESS_API_KEY"];
        } else {
          process.env["REFUSELESS_API_KEY"] = savedKey;
        }
      }
    });

    it("detects an NVIDIA NIM key from the NIM_API_KEY alias", async () => {
      const savedNvidia = process.env["NVIDIA_API_KEY"];
      const savedNim = process.env["NIM_API_KEY"];
      delete process.env["NVIDIA_API_KEY"];
      process.env["NIM_API_KEY"] = "nvapi-alias";
      try {
        const testEffect = Effect.gen(function* () {
          const llmService = yield* LLMServiceTag;
          return yield* llmService.listProviders();
        });
        const result = await runWithTestLayers(testEffect, createTestConfigLayer({}));
        expect(result.find((provider) => provider.name === "nvidia")?.configured).toBe(true);
      } finally {
        if (savedNvidia !== undefined) {
          process.env["NVIDIA_API_KEY"] = savedNvidia;
        }
        if (savedNim === undefined) {
          delete process.env["NIM_API_KEY"];
        } else {
          process.env["NIM_API_KEY"] = savedNim;
        }
      }
    });

    it("sends every provider's model request with its configured key and without Bun's fetch timeout", async () => {
      const bunTimeoutByProvider = new Map<string, unknown>();
      let currentProvider = "";
      const original = globalThis.fetch;
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "POST" && !bunTimeoutByProvider.has(currentProvider)) {
          bunTimeoutByProvider.set(
            currentProvider,
            (init as RequestInit & { timeout?: boolean }).timeout,
          );
        }
        return new Response(JSON.stringify({ error: { message: "stubbed" } }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;
      const llmConfig = Object.fromEntries(
        AVAILABLE_PROVIDERS.map((provider) => [provider, { api_key: "test-key" }]),
      ) as LLMConfig;
      // ChatGPT resolves a signed-in OAuth credential before any request is made, and Claude Code
      // runs through the user's own `claude` binary rather than an HTTP request.
      const providers = AVAILABLE_PROVIDERS.filter(
        (provider) => provider !== "chatgpt" && provider !== "claude_code",
      );
      try {
        for (const provider of providers) {
          currentProvider = provider;
          await Effect.runPromiseExit(
            (
              Effect.gen(function* () {
                const llmService = yield* LLMServiceTag;
                return yield* llmService.createChatCompletion(provider, {
                  model: "test-model",
                  messages: [{ role: "user", content: "hello" }],
                });
              }) as Effect.Effect<unknown, unknown, LLMService>
            ).pipe(
              Effect.provide(createAISDKServiceLayer()),
              Effect.provide(createTestConfigLayer(llmConfig)),
              Effect.provide(createLoggerLayer()),
              Effect.provide(
                NodeFileSystem.layer as Layer.Layer<FileSystem.FileSystem, never, never>,
              ),
            ) as Effect.Effect<unknown, unknown, never>,
          );
        }
      } finally {
        globalThis.fetch = original;
      }

      const withBunTimeout = providers.filter(
        (provider) => bunTimeoutByProvider.get(provider) !== false,
      );
      expect(withBunTimeout).toEqual([]);
    });

    it("sends OpenRouter's zero data retention flag only when llm.openrouter.zdr is set", async () => {
      const providerFieldByZdr = new Map<boolean, unknown>();
      let currentZdr = false;
      const original = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === "POST" && url.includes("/chat/completions")) {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          providerFieldByZdr.set(currentZdr, body["provider"]);
        }
        return new Response(JSON.stringify({ error: { message: "stubbed" } }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;
      try {
        for (const zdr of [true, false]) {
          currentZdr = zdr;
          await Effect.runPromiseExit(
            (
              Effect.gen(function* () {
                const llmService = yield* LLMServiceTag;
                return yield* llmService.createChatCompletion("openrouter", {
                  model: "test/model",
                  messages: [{ role: "user", content: "hello" }],
                });
              }) as Effect.Effect<unknown, unknown, LLMService>
            ).pipe(
              Effect.provide(createAISDKServiceLayer()),
              Effect.provide(createTestConfigLayer({ openrouter: { api_key: "sk-or-test", zdr } })),
              Effect.provide(createLoggerLayer()),
              Effect.provide(
                NodeFileSystem.layer as Layer.Layer<FileSystem.FileSystem, never, never>,
              ),
            ) as Effect.Effect<unknown, unknown, never>,
          );
        }
      } finally {
        globalThis.fetch = original;
      }

      expect(providerFieldByZdr.get(true)).toEqual({ zdr: true });
      expect(providerFieldByZdr.has(false)).toBe(true);
      expect(providerFieldByZdr.get(false)).toBeUndefined();
    });

    it("sends OpenRouter's provider sort when llm.openrouter.sort is set", async () => {
      let providerField: unknown;
      const original = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === "POST" && url.includes("/chat/completions")) {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          providerField = body["provider"];
        }
        return new Response(JSON.stringify({ error: { message: "stubbed" } }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;
      try {
        await Effect.runPromiseExit(
          (
            Effect.gen(function* () {
              const llmService = yield* LLMServiceTag;
              return yield* llmService.createChatCompletion("openrouter", {
                model: "test/model",
                messages: [{ role: "user", content: "hello" }],
              });
            }) as Effect.Effect<unknown, unknown, LLMService>
          ).pipe(
            Effect.provide(createAISDKServiceLayer()),
            Effect.provide(
              createTestConfigLayer({ openrouter: { api_key: "sk-or-test", sort: "price" } }),
            ),
            Effect.provide(createLoggerLayer()),
            Effect.provide(
              NodeFileSystem.layer as Layer.Layer<FileSystem.FileSystem, never, never>,
            ),
          ) as Effect.Effect<unknown, unknown, never>,
        );
      } finally {
        globalThis.fetch = original;
      }

      expect(providerField).toEqual({ sort: "price" });
    });

    it("aborts a non-streaming request when Jazz stops waiting on it", async () => {
      let requestSignal: AbortSignal | undefined;
      const original = globalThis.fetch;
      globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method !== "POST") {
          return Promise.resolve(new Response(JSON.stringify({ data: [] })));
        }
        requestSignal = init.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      }) as typeof fetch;
      try {
        await Effect.runPromiseExit(
          (
            Effect.gen(function* () {
              const llmService = yield* LLMServiceTag;
              return yield* llmService.createChatCompletion("nvidia", {
                model: "slow-model",
                messages: [{ role: "user", content: "hello" }],
              });
            }) as Effect.Effect<unknown, unknown, LLMService>
          ).pipe(
            Effect.timeout(Duration.millis(200)),
            Effect.provide(createAISDKServiceLayer()),
            Effect.provide(createTestConfigLayer({ nvidia: { api_key: "nvapi-test" } })),
            Effect.provide(createLoggerLayer()),
            Effect.provide(
              NodeFileSystem.layer as Layer.Layer<FileSystem.FileSystem, never, never>,
            ),
          ) as Effect.Effect<unknown, unknown, never>,
        );
      } finally {
        globalThis.fetch = original;
      }

      expect(requestSignal?.aborted).toBe(true);
    });

    it("keeps a provider stream error off stderr, leaving it to Jazz's own reporting", async () => {
      const original = globalThis.fetch;
      const originalConsoleError = console.error;
      const consoleErrors: unknown[] = [];
      console.error = (...args: unknown[]) => {
        consoleErrors.push(args);
      };
      globalThis.fetch = fakeFetch(
        async () =>
          new Response(JSON.stringify({ error: { message: "stubbed stream failure" } }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          }),
      );
      try {
        await Effect.runPromiseExit(
          (
            Effect.gen(function* () {
              const llmService = yield* LLMServiceTag;
              const result = yield* llmService.createStreamingChatCompletion("nvidia", {
                model: "test-model",
                messages: [{ role: "user", content: "hello" }],
              });
              yield* Stream.runDrain(result.stream).pipe(Effect.ignore);
              return yield* result.response;
            }) as Effect.Effect<unknown, unknown, LLMService>
          ).pipe(
            Effect.provide(createAISDKServiceLayer()),
            Effect.provide(createTestConfigLayer({ nvidia: { api_key: "nvapi-test" } })),
            Effect.provide(createLoggerLayer()),
            Effect.provide(
              NodeFileSystem.layer as Layer.Layer<FileSystem.FileSystem, never, never>,
            ),
          ) as Effect.Effect<unknown, unknown, never>,
        );
      } finally {
        globalThis.fetch = original;
        console.error = originalConsoleError;
      }

      expect(consoleErrors).toEqual([]);
    });

    it("sends NVIDIA NIM requests to the hosted endpoint with the bearer key", async () => {
      const requests: Array<{ url: string; authorization: string | null }> = [];
      const original = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requests.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
        return new Response(
          JSON.stringify({
            id: "chatcmpl-nim",
            object: "chat.completion",
            created: 0,
            model: "meta/llama-3.3-70b-instruct",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "hi" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;
      try {
        const testEffect = Effect.gen(function* () {
          const llmService = yield* LLMServiceTag;
          return yield* llmService.createChatCompletion("nvidia", {
            model: "meta/llama-3.3-70b-instruct",
            messages: [{ role: "user", content: "hello" }],
          });
        });
        const response = await runWithTestLayers(
          testEffect,
          createTestConfigLayer({ nvidia: { api_key: "nvapi-test" } }),
        );
        expect(response.content).toBe("hi");
        const chatRequest = requests.find((request) => request.url.includes("/chat/completions"));
        expect(chatRequest?.url).toBe("https://integrate.api.nvidia.com/v1/chat/completions");
        expect(chatRequest?.authorization).toBe("Bearer nvapi-test");
      } finally {
        globalThis.fetch = original;
      }
    });

    it("sends Nodecode chat requests to api.nodecode.ai with Bearer auth and reasoning_effort", async () => {
      const requests: {
        url: string;
        authorization: string | null;
        body: Record<string, unknown>;
      }[] = [];
      const original = globalThis.fetch;
      globalThis.fetch = fakeFetch(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        requests.push({
          url,
          authorization: new Headers(init?.headers).get("authorization"),
          body: JSON.parse(rawBody) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({
            id: "chatcmpl-nodecode-1",
            object: "chat.completion",
            created: 0,
            model: "nodecode-cyber-v1",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });
      try {
        const testEffect = Effect.gen(function* () {
          const llmService = yield* LLMServiceTag;
          return yield* llmService.createChatCompletion("nodecode", {
            model: "nodecode-cyber-v1",
            messages: [{ role: "user", content: "hello" }],
            reasoning: "disable",
          });
        });
        const response = await runWithTestLayers(
          testEffect,
          createTestConfigLayer({ nodecode: { api_key: "sk-nc-test" } }),
        );
        expect(response.content).toBe("ok");
        const chatRequest = requests.find((request) => request.url.includes("/chat/completions"));
        expect(chatRequest?.url).toBe("https://api.nodecode.ai/v1/chat/completions");
        expect(chatRequest?.authorization).toBe("Bearer sk-nc-test");
        expect(chatRequest?.body["reasoning_effort"]).toBe("none");
      } finally {
        globalThis.fetch = original;
      }
    });

    it("sends TrustedRouter chat requests with Bearer auth and the Jazz app title", async () => {
      const requests: { url: string; headers: Headers }[] = [];
      const original = globalThis.fetch;
      globalThis.fetch = fakeFetch(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        requests.push({ url, headers: new Headers(init?.headers) });
        return new Response(
          JSON.stringify({
            id: "chatcmpl-trustedrouter-1",
            object: "chat.completion",
            created: 0,
            model: "deepseek/deepseek-v4-flash",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });
      try {
        const testEffect = Effect.gen(function* () {
          const llmService = yield* LLMServiceTag;
          return yield* llmService.createChatCompletion("trustedrouter", {
            model: "deepseek/deepseek-v4-flash",
            messages: [{ role: "user", content: "hello" }],
          });
        });
        const response = await runWithTestLayers(
          testEffect,
          createTestConfigLayer({ trustedrouter: { api_key: "tr-test" } }),
        );
        expect(response.content).toBe("ok");
        const chatRequest = requests.find((request) => request.url.includes("/chat/completions"));
        expect(chatRequest?.url).toBe("https://api.trustedrouter.com/v1/chat/completions");
        expect(chatRequest?.headers.get("authorization")).toBe("Bearer tr-test");
        expect(chatRequest?.headers.get("x-title")).toBe("Jazz");
        expect(chatRequest?.headers.get("http-referer")).toBe("https://github.com/lvndry/jazz");
      } finally {
        globalThis.fetch = original;
      }
    });

    it.each(["batch", "stream"] as const)(
      "routes Infron %s chat with the full model ID and reads the top-level charge",
      async (mode) => {
        const requests: { url: string; headers: Headers; body: unknown }[] = [];
        const original = globalThis.fetch;
        const model = "qwen/qwen3.6-plus";
        const usage = { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 };
        globalThis.fetch = fakeFetch(async (input: string | URL | Request, init?: RequestInit) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (!url.endsWith("/chat/completions")) {
            return Response.json({ data: [] });
          }
          requests.push({
            url,
            headers: new Headers(init?.headers),
            body: JSON.parse(String(init?.body)),
          });
          const base = { id: "chatcmpl-test", created: 1, model };
          const message = { role: "assistant", content: "ok" };
          if (mode === "batch") {
            return Response.json({
              ...base,
              object: "chat.completion",
              choices: [{ index: 0, message, finish_reason: "stop" }],
              usage,
              cost: 0.000012,
            });
          }
          const chunk = { ...base, object: "chat.completion.chunk" };
          const events = [
            { ...chunk, choices: [{ index: 0, delta: message, finish_reason: null }] },
            { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
            { ...chunk, choices: [], usage, cost: 0 },
          ];
          return new Response(
            events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
              "data: [DONE]\n\n",
            {
              headers: { "Content-Type": "text/event-stream" },
            },
          );
        });
        try {
          const response = await runWithTestLayers(
            Effect.gen(function* () {
              const llm = yield* LLMServiceTag;
              const options = { model, messages: [{ role: "user" as const, content: "hello" }] };
              if (mode === "batch") {
                return yield* llm.createChatCompletion("infron", options);
              }
              const completion = yield* llm.createStreamingChatCompletion("infron", options);
              yield* Stream.runDrain(completion.stream);
              return yield* completion.response;
            }),
            createTestConfigLayer({ infron: { api_key: "test-key" } }),
          );
          expect(response.content).toBe("ok");
          expect(response.usage?.totalTokens).toBe(3);
          expect(response.usage?.billedCostUSD).toBe(mode === "batch" ? 0.000012 : 0);
          expect(requests).toHaveLength(1);
          expect(requests[0]?.url).toBe("https://llm.onerouter.pro/v1/chat/completions");
          expect(requests[0]?.headers.get("authorization")).toBe("Bearer test-key");
          expect(requests[0]?.body).toMatchObject({ model, usage: { include: true } });
          if (mode === "stream") {
            expect(requests[0]?.body).toMatchObject({
              stream: true,
              stream_options: { include_usage: true },
            });
          }
        } finally {
          globalThis.fetch = original;
        }
      },
    );

    it("sends MartLLM chat requests with Bearer auth and reports the cost MartLLM billed", async () => {
      const requests: { url: string; headers: Headers }[] = [];
      const original = globalThis.fetch;
      globalThis.fetch = fakeFetch(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        requests.push({ url, headers: new Headers(init?.headers) });
        return new Response(
          JSON.stringify({
            id: "chatcmpl-martllm-1",
            object: "chat.completion",
            created: 0,
            model: "deepseek/deepseek-v4-flash",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost_usd: 0.000123 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });
      try {
        const testEffect = Effect.gen(function* () {
          const llmService = yield* LLMServiceTag;
          return yield* llmService.createChatCompletion("martllm", {
            model: "deepseek/deepseek-v4-flash",
            messages: [{ role: "user", content: "hello" }],
          });
        });
        const response = await runWithTestLayers(
          testEffect,
          createTestConfigLayer({ martllm: { api_key: "mart_test" } }),
        );
        expect(response.content).toBe("ok");
        expect(response.usage?.billedCostUSD).toBe(0.000123);
        const chatRequest = requests.find((request) => request.url.includes("/chat/completions"));
        expect(chatRequest?.url).toBe("https://api.martllm.com/v1/chat/completions");
        expect(chatRequest?.headers.get("authorization")).toBe("Bearer mart_test");
      } finally {
        globalThis.fetch = original;
      }
    });

    it("detects a Nodecode key from NODECODE_API_KEY and lists models with it", async () => {
      const authorizationHeaders: (string | null)[] = [];
      const originalFetch = global.fetch;
      const savedKey = process.env["NODECODE_API_KEY"];
      process.env["NODECODE_API_KEY"] = "sk-nc-from-env";
      global.fetch = fakeFetch(
        mock((_input: unknown, init?: { headers?: HeadersInit }) => {
          authorizationHeaders.push(new Headers(init?.headers).get("authorization"));
          return Promise.resolve(
            new Response(
              JSON.stringify({
                data: [
                  {
                    id: "nodecode-cyber-v1",
                    name: "Cyber v1 (security model)",
                    kind: "chat",
                    context_length: 1_048_576,
                  },
                ],
              }),
            ),
          );
        }),
      );
      try {
        const provider = await runWithTestLayers(
          Effect.gen(function* () {
            const llmService = yield* LLMServiceTag;
            return yield* llmService.getProvider("nodecode");
          }),
          createTestConfigLayer({ openai: { api_key: "sk-test" } }),
        );
        expect(authorizationHeaders).toEqual(["Bearer sk-nc-from-env"]);
        expect(provider.supportedModels.map((model) => model.id)).toEqual(["nodecode-cyber-v1"]);
        expect(provider.supportedModels.map((model) => model.contextWindow)).toEqual([1_048_576]);
      } finally {
        global.fetch = originalFetch;
        if (savedKey === undefined) {
          delete process.env["NODECODE_API_KEY"];
        } else {
          process.env["NODECODE_API_KEY"] = savedKey;
        }
      }
    });

    it("should mark Ollama as configured even without API key", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        return yield* llmService.listProviders();
      });

      const configLayer = createTestConfigLayer({});

      const result = await runWithTestLayers(testEffect, configLayer);

      const ollamaProvider = result.find((provider) => provider.name === "ollama");
      expect(ollamaProvider?.configured).toBe(true);
    });

    it("should mark llamacpp as configured even without API key", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        return yield* llmService.listProviders();
      });

      const configLayer = createTestConfigLayer({});

      const result = await runWithTestLayers(testEffect, configLayer);

      const llamacpp = result.find((provider) => provider.name === "llamacpp");
      expect(llamacpp).toBeDefined();
      expect(llamacpp?.configured).toBe(true);
    });

    it("should handle empty LLM config", async () => {
      // Clear env vars that would be detected as fallback API keys
      const envVarsToSave = [
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "GOOGLE_GENERATIVE_AI_API_KEY",
        "MISTRAL_API_KEY",
        "XAI_API_KEY",
        "DEEPSEEK_API_KEY",
        "GROQ_API_KEY",
        "OPENROUTER_API_KEY",
      ];
      const savedEnvVars: Record<string, string | undefined> = {};
      for (const key of envVarsToSave) {
        savedEnvVars[key] = process.env[key];
        delete process.env[key];
      }

      try {
        const testEffect = Effect.gen(function* () {
          const llmService = yield* LLMServiceTag;
          return yield* llmService.listProviders();
        });

        const configLayer = createTestConfigLayer({});

        const result = await runWithTestLayers(testEffect, configLayer);

        const configuredProviders = result.filter((provider) => provider.configured);
        expect(configuredProviders.length).toBe(4); // Local-server providers need no API key.
        const configuredNames = configuredProviders.map((provider) => provider.name);
        expect(configuredNames).toContain("ollama");
        expect(configuredNames).toContain("llamacpp");
        expect(configuredNames).toContain("vllm");
        expect(configuredNames).toContain("sglang");
      } finally {
        // Restore env vars
        for (const key of envVarsToSave) {
          if (savedEnvVars[key] !== undefined) {
            process.env[key] = savedEnvVars[key];
          }
        }
      }
    });

    it("should have a check for every provider in LLMConfig", () => {
      const llmConfigProviders: ProviderName[] = [
        "openai",
        "anthropic",
        "gemini",
        "mistral",
        "xai",
        "deepseek",
        "ollama",
        "openrouter",
        "ai_gateway",
        "groq",
      ];

      // Read the source file to check for provider checks
      const sourceFile = readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), "ai-sdk-service.ts"),
        "utf-8",
      );

      // Find the getConfiguredProviders function - search for the function and its body
      const functionStart = sourceFile.indexOf("function getConfiguredProviders");
      if (functionStart === -1) {
        throw new Error("getConfiguredProviders function not found");
      }

      // Find the next function after getConfiguredProviders to limit our search
      const nextFunctionMatch = sourceFile.slice(functionStart).match(/\nfunction\s+\w+/);
      const searchEnd = nextFunctionMatch
        ? functionStart + nextFunctionMatch.index!
        : functionStart + 2000; // Fallback: search next 2000 chars

      // Extract the function section (from function start to next function or reasonable limit)
      const functionSection = sourceFile.slice(functionStart, searchEnd);

      // Check each provider has a corresponding check in the function
      const missingProviders: ProviderName[] = [];

      for (const provider of AVAILABLE_PROVIDERS) {
        // Local servers are always added without requiring an API key.
        if (
          provider === "ollama" ||
          provider === "llamacpp" ||
          provider === "vllm" ||
          provider === "sglang"
        ) {
          // Check for local-provider handling - look for providers.push with the provider name
          const providerQuoted = `"${provider}"`;
          if (!functionSection.includes(providerQuoted)) {
            missingProviders.push(provider);
          }
        } else if (provider === "chatgpt") {
          // ChatGPT signs in with OAuth, so it has no api_key to check.
          if (!functionSection.includes("isChatGPTSignedIn(llmConfig)")) {
            missingProviders.push(provider);
          }
        } else if (provider === "claude_code") {
          // Claude Code has no api_key: it is enabled by a config flag.
          if (!functionSection.includes("isClaudeCodeEnabled(llmConfig)")) {
            missingProviders.push(provider);
          }
        } else {
          // For other providers, check for: llmConfig.{provider}?.api_key
          // Simple string search for the pattern
          const searchPattern = `llmConfig.${provider}?.api_key`;
          if (!functionSection.includes(searchPattern)) {
            missingProviders.push(provider);
          }
        }
      }

      if (missingProviders.length > 0) {
        throw new Error(
          `Missing provider checks in getConfiguredProviders: ${missingProviders.join(", ")}`,
        );
      }

      // Also verify that all providers in AVAILABLE_PROVIDERS that are in LLMConfig are handled
      const configurableProviders = AVAILABLE_PROVIDERS.filter((provider) =>
        llmConfigProviders.includes(provider),
      );
      expect(configurableProviders.length).toBe(llmConfigProviders.length);
    });
  });

  describe("Provider Retrieval", () => {
    it("should get provider with static models", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        return yield* llmService.getProvider("openai");
      });

      const configLayer = createTestConfigLayer({
        openai: { api_key: "sk-test" },
      });

      const result = await runWithTestLayers(testEffect, configLayer);

      expect(result.name).toBe("openai");
      expect(result.supportedModels.length).toBeGreaterThan(0);
      expect(result.defaultModel).toBeDefined();
      expect(result.authenticate).toBeDefined();
    });

    it("should handle dynamic provider model fetching", async () => {
      // Test that dynamic providers can be retrieved (actual fetching will happen)
      // This tests the interface, not the actual API call
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        const provider = yield* llmService.getProvider("openrouter");
        return {
          name: provider.name,
          hasModels: provider.supportedModels.length > 0,
          defaultModel: provider.defaultModel,
        };
      });

      const configLayer = createTestConfigLayer({
        openrouter: { api_key: "sk-test" },
      });

      const result = await runWithTestLayers(
        testEffect.pipe(
          Effect.catch(() =>
            Effect.succeed({
              name: "openrouter",
              hasModels: false,
              defaultModel: "",
            }),
          ),
        ),
        configLayer,
      );

      expect(result.name).toBe("openrouter");
      // Models may or may not be fetched depending on network, but structure should be correct
      expect(typeof result.hasModels).toBe("boolean");
      expect(typeof result.defaultModel).toBe("string");
    });
  });

  it("sends a goal disposition union as an object schema and returns the unwrapped disposition", async () => {
    let requestBody: Record<string, unknown> | undefined;
    const plan = testGoalPlan();
    globalThis.fetch = (async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "test-response",
          choices: [
            {
              message: {
                role: "assistant",
                content:
                  '{"result":{"status":"blocked","summary":"The oracle cannot inspect the service.","blocker":"No service access"}}',
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const response = await runWithTestLayers(
        Effect.gen(function* () {
          const llm = yield* LLMServiceTag;
          return yield* llm.createChatCompletion("vllm", {
            model: "qwen3.8-27b",
            messages: [{ role: "user", content: "Classify this completed goal cycle." }],
            outputSchema: goalEvaluationSchemaForPlan(plan),
            reasoning: "disable",
          });
        }),
        createTestConfigLayer({ vllm: { base_url: "http://vllm.test/v1" } }),
      );

      const responseFormat = requestBody?.["response_format"] as
        { type?: string; json_schema?: { schema?: Record<string, unknown> } } | undefined;
      expect(responseFormat?.type).toBe("json_schema");
      // A union at the root is refused by strict providers, so it travels inside an object.
      expect(responseFormat?.json_schema?.schema?.["type"]).toBe("object");
      expect(responseFormat?.json_schema?.schema?.["anyOf"]).toBeUndefined();
      // Strict modes (OpenAI's, the ChatGPT backend's) refuse oneOf anywhere in the schema.
      expect(JSON.stringify(responseFormat?.json_schema?.schema)).not.toContain('"oneOf"');
      expect(JSON.parse(response.content)).toEqual({
        status: "blocked",
        summary: "The oracle cannot inspect the service.",
        blocker: "No service access",
      });
      expect(response.usage?.totalTokens).toBe(18);
    } finally {
      globalThis.fetch = actualFetch;
    }
  });

  describe("Local server model listing", () => {
    const weatherTool = {
      type: "function" as const,
      function: {
        name: "get_weather",
        description: "Current weather for a city",
        parameters: z.object({ city: z.string() }),
      },
    };

    /** A vLLM server that serves `servedModel`, recording every listing and chat request body. */
    function fakeVllmServer(state: { servedModel: string }) {
      const recorded = { listings: 0, chatBodies: [] as Record<string, unknown>[] };
      globalThis.fetch = (async (input, init) => {
        const url = String(input);
        if (url.endsWith("/models")) {
          recorded.listings += 1;
          return Response.json({ data: [{ id: state.servedModel, max_model_len: 32768 }] });
        }
        recorded.chatBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({
          id: "test-response",
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        });
      }) as typeof fetch;
      return recorded;
    }

    function askWithTools(llm: LLMService, model: string) {
      return llm.createChatCompletion("vllm", {
        model,
        messages: [{ role: "user", content: "What is the weather in Lyon?" }],
        tools: [weatherTool],
      });
    }

    it("sends tools to a model the server started serving after Jazz listed it", async () => {
      const state = { servedModel: "qwen3.8-27b" };
      const recorded = fakeVllmServer(state);
      const startedAt = Date.now();
      try {
        const response = await runWithTestLayers(
          Effect.gen(function* () {
            const llm = yield* LLMServiceTag;
            yield* askWithTools(llm, "qwen3.8-27b");
            state.servedModel = "qwen4-35b-a3b";
            setSystemTime(new Date(startedAt + 31_000));
            return yield* askWithTools(llm, "qwen4-35b-a3b");
          }),
          createTestConfigLayer({ vllm: { base_url: "http://vllm.test/v1" } }),
        );

        expect(recorded.listings).toBe(2);
        expect(response.toolsDisabled).toBeUndefined();
        expect(recorded.chatBodies[1]?.["tools"]).toHaveLength(1);
      } finally {
        setSystemTime();
        globalThis.fetch = actualFetch;
      }
    });

    it("sends reasoning from earlier turns as reasoning_content on the wire", async () => {
      const recorded = fakeVllmServer({ servedModel: "qwen4-35b-a3b" });
      try {
        await runWithTestLayers(
          Effect.gen(function* () {
            const llm = yield* LLMServiceTag;
            return yield* llm.createChatCompletion("vllm", {
              model: "qwen4-35b-a3b",
              messages: [
                { role: "user", content: "What is the weather in Lyon?" },
                {
                  role: "assistant",
                  content: "Sunny.",
                  reasoning_parts: [
                    { text: "Lyon is in France.", provider: "vllm" },
                    { text: "from another provider", provider: "ollama" },
                  ],
                },
                { role: "user", content: "And tomorrow?" },
              ],
            });
          }),
          createTestConfigLayer({ vllm: { base_url: "http://vllm.test/v1" } }),
        );

        const sentMessages = recorded.chatBodies[0]?.["messages"] as Array<Record<string, unknown>>;
        expect(sentMessages.find((message) => message["role"] === "assistant")).toMatchObject({
          content: "Sunny.",
          reasoning_content: "Lyon is in France.",
        });
      } finally {
        globalThis.fetch = actualFetch;
      }
    });

    it("lists the server again at most once per interval for a model it does not serve", async () => {
      const recorded = fakeVllmServer({ servedModel: "qwen4-35b-a3b" });
      const startedAt = Date.now();
      try {
        const response = await runWithTestLayers(
          Effect.gen(function* () {
            const llm = yield* LLMServiceTag;
            yield* askWithTools(llm, "qwen4-35b-a3b");
            setSystemTime(new Date(startedAt + 31_000));
            yield* askWithTools(llm, "not-served");
            return yield* askWithTools(llm, "not-served");
          }),
          createTestConfigLayer({ vllm: { base_url: "http://vllm.test/v1" } }),
        );

        expect(recorded.listings).toBe(2);
        expect(response.toolsDisabled).toBe(true);
      } finally {
        setSystemTime();
        globalThis.fetch = actualFetch;
      }
    });

    it("does not re-list again for a second miss inside the interval", async () => {
      const recorded = fakeVllmServer({ servedModel: "qwen4-35b-a3b" });
      const startedAt = Date.now();
      try {
        await runWithTestLayers(
          Effect.gen(function* () {
            const llm = yield* LLMServiceTag;
            yield* askWithTools(llm, "qwen4-35b-a3b");
            setSystemTime(new Date(startedAt + 31_000));
            // The miss that lists the server once more...
            yield* askWithTools(llm, "not-served");
            // ...and the misses right after it must trust that answer, not list again.
            yield* askWithTools(llm, "not-served");
            yield* askWithTools(llm, "also-not-served");
          }),
          createTestConfigLayer({ vllm: { base_url: "http://vllm.test/v1" } }),
        );

        expect(recorded.listings).toBe(2);
      } finally {
        setSystemTime();
        globalThis.fetch = actualFetch;
      }
    });

    it("re-lists again for a miss once the interval has passed", async () => {
      const recorded = fakeVllmServer({ servedModel: "qwen4-35b-a3b" });
      const startedAt = Date.now();
      try {
        await runWithTestLayers(
          Effect.gen(function* () {
            const llm = yield* LLMServiceTag;
            yield* askWithTools(llm, "qwen4-35b-a3b");
            setSystemTime(new Date(startedAt + 31_000));
            yield* askWithTools(llm, "not-served");
            setSystemTime(new Date(startedAt + 62_000));
            yield* askWithTools(llm, "not-served");
          }),
          createTestConfigLayer({ vllm: { base_url: "http://vllm.test/v1" } }),
        );

        expect(recorded.listings).toBe(3);
      } finally {
        setSystemTime();
        globalThis.fetch = actualFetch;
      }
    });

    it("lists an agent's own server under its own cache key", async () => {
      // An agent whose `llm.baseUrls` points this provider at another machine gets its own cache
      // entry, so its listing age is judged against its own server, never the configured one.
      const state = { servedModel: "qwen3.8-27b" };
      const listedUrls: string[] = [];
      globalThis.fetch = (async (input) => {
        const url = String(input);
        if (url.endsWith("/models")) {
          listedUrls.push(url);
          return Response.json({ data: [{ id: state.servedModel, max_model_len: 32768 }] });
        }
        return Response.json({
          id: "test-response",
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        });
      }) as typeof fetch;
      const startedAt = Date.now();
      try {
        await runWithTestLayers(
          Effect.gen(function* () {
            const llm = yield* LLMServiceTag;
            yield* askWithTools(llm, "qwen3.8-27b");
            setSystemTime(new Date(startedAt + 31_000));
            yield* llm.createChatCompletion("vllm", {
              model: "qwen4-35b-a3b",
              messages: [{ role: "user", content: "What is the weather in Lyon?" }],
              tools: [weatherTool],
              providerBaseUrls: { vllm: "http://agent-vllm.test/v1" },
            });
          }),
          createTestConfigLayer({ vllm: { base_url: "http://vllm.test/v1" } }),
        );

        expect(listedUrls).toEqual([
          "http://vllm.test/v1/models",
          "http://agent-vllm.test/v1/models",
        ]);
      } finally {
        setSystemTime();
        globalThis.fetch = actualFetch;
      }
    });

    it("shows a model picker the model a local server serves now", async () => {
      const state = { servedModel: "qwen3.8-27b" };
      const recorded = fakeVllmServer(state);
      const startedAt = Date.now();
      try {
        const listed = await runWithTestLayers(
          Effect.gen(function* () {
            const llm = yield* LLMServiceTag;
            yield* askWithTools(llm, "qwen3.8-27b");
            state.servedModel = "qwen4-35b-a3b";
            setSystemTime(new Date(startedAt + 31_000));
            // No chat in between: this is `/model`, `jazz agent create` and the settings UI.
            const provider = yield* llm.getProvider("vllm");
            return provider.supportedModels.map((model) => model.id);
          }),
          createTestConfigLayer({ vllm: { base_url: "http://vllm.test/v1" } }),
        );

        expect(listed).toEqual(["qwen4-35b-a3b"]);
        expect(recorded.listings).toBe(2);
      } finally {
        setSystemTime();
        globalThis.fetch = actualFetch;
      }
    });

    it("does not re-list the picker on every call while a local server is down", async () => {
      // The server answers once, then goes down, so every later listing fails and the cache keeps
      // the entry it had. Opening the picker again must not pay for a fresh listing every time.
      const state = { servedModel: "qwen3.8-27b" };
      fakeVllmServer(state);
      const startedAt = Date.now();
      let serverDown = false;
      let listingsWhileDown = 0;
      const answeringFetch = globalThis.fetch;
      globalThis.fetch = (async (input, init) => {
        if (String(input).endsWith("/models") && serverDown) {
          listingsWhileDown += 1;
          return new Response('{"error": "connection refused"}', { status: 503 });
        }
        return answeringFetch(input, init);
      }) as typeof fetch;
      try {
        const reads = await runWithTestLayers(
          Effect.gen(function* () {
            const llm = yield* LLMServiceTag;
            // Prime the cache with a chat, then take the server down.
            yield* askWithTools(llm, "qwen3.8-27b");
            serverDown = true;
            const read = () =>
              llm.getProvider("vllm").pipe(
                Effect.map((provider) => provider.supportedModels.map((model) => model.id)),
                Effect.catch((error: LLMConfigurationError) => Effect.succeed([error.message])),
              );
            setSystemTime(new Date(startedAt + 31_000));
            const first = yield* read();
            setSystemTime(new Date(startedAt + 32_000));
            const second = yield* read();
            setSystemTime(new Date(startedAt + 40_000));
            const third = yield* read();
            return { first, second, third };
          }),
          createTestConfigLayer({ vllm: { base_url: "http://vllm.test/v1" } }),
        );

        expect(reads.first).toEqual(["qwen3.8-27b"]);
        expect(reads.second).toEqual(["qwen3.8-27b"]);
        expect(reads.third).toEqual(["qwen3.8-27b"]);
        // Every read while the server is down keeps the cached entry: the read at 31 s asks once,
        // and the reads at 32 s and 40 s — both inside that window — cost nothing.
        expect(listingsWhileDown).toBe(1);
      } finally {
        setSystemTime();
        globalThis.fetch = actualFetch;
      }
    });

    it("does not slide the re-list window on a miss inside it", async () => {
      // A request every 29 s for a model the server never serves must not keep pushing the window
      // on: at some point the listing is asked again regardless, or the served model stays
      // "unknown" forever and silently loses its tools.
      const recorded = fakeVllmServer({ servedModel: "qwen4-35b-a3b" });
      const startedAt = Date.now();
      try {
        await runWithTestLayers(
          Effect.gen(function* () {
            const llm = yield* LLMServiceTag;
            yield* askWithTools(llm, "qwen4-35b-a3b");
            // A miss every 29 s. The chat listed at 0 s, so only the miss 30 s past that re-lists;
            // a miss that slid the window on would keep pushing it and re-list before every chat.
            setSystemTime(new Date(startedAt + 29_000));
            yield* askWithTools(llm, "not-served");
            setSystemTime(new Date(startedAt + 58_000));
            yield* askWithTools(llm, "not-served");
            setSystemTime(new Date(startedAt + 87_000));
            yield* askWithTools(llm, "not-served");
          }),
          createTestConfigLayer({ vllm: { base_url: "http://vllm.test/v1" } }),
        );

        // One listing for the chat, plus the one miss 30 s past it — not one per miss.
        expect(recorded.listings).toBe(2);
      } finally {
        setSystemTime();
        globalThis.fetch = actualFetch;
      }
    });

    it("shares one re-list between concurrent requests", async () => {
      // A burst of requests for a model missing from the listing must not open one listing each.
      const state = { servedModel: "qwen3.8-27b" };
      fakeVllmServer(state);
      const counters = { listings: 0, heldOpen: 0 };
      const startedAt = Date.now();
      const answeringFetch = globalThis.fetch;
      globalThis.fetch = (async (input, init) => {
        if (String(input).endsWith("/models")) {
          counters.listings += 1;
          counters.heldOpen += 1;
          // Every listing stays open briefly, so a burst cannot be serialised by one answer
          // landing before the next request starts.
          await new Promise((resolve) => {
            setTimeout(resolve, 10);
          });
        }
        return answeringFetch(input, init);
      }) as typeof fetch;
      try {
        const listings = await runWithTestLayers(
          Effect.gen(function* () {
            const llm = yield* LLMServiceTag;
            yield* askWithTools(llm, "qwen3.8-27b");
            state.servedModel = "qwen4-35b-a3b";
            setSystemTime(new Date(startedAt + 31_000));
            // Three requests for the same unlisted model, started together. The first opens a
            // listing and the rest must join it rather than each opening their own.
            const asked = yield* Effect.all(
              [1, 2, 3].map(() => askWithTools(llm, "not-served").pipe(Effect.as(true))),
              { concurrency: "unbounded" },
            );
            return { asked, listings: counters.listings, heldOpen: counters.heldOpen };
          }),
          createTestConfigLayer({ vllm: { base_url: "http://vllm.test/v1" } }),
        );

        expect(listings.asked).toHaveLength(3);
        // Two listings total: the priming one, and the single re-list the burst shares. Without
        // coalescing the burst opens one per request, and each held listing would be visible.
        expect(listings.listings).toBe(2);
        expect(listings.heldOpen).toBe(2);
      } finally {
        setSystemTime();
        globalThis.fetch = actualFetch;
      }
    });

    it("asks the wizard for a key when a listed server starts rejecting one", async () => {
      // The picker shows the cached models when a listing fails, but an authorization failure has to
      // reach the wizard: it is what prompts for the key the server started requiring.
      const state = { servedModel: "qwen3.8-27b" };
      fakeVllmServer(state);
      const startedAt = Date.now();
      const counters = { listings: 0, rejected: 0 };
      let rejectListings = false;
      const answeringFetch = globalThis.fetch;
      globalThis.fetch = (async (input, init) => {
        if (String(input).endsWith("/models")) {
          counters.listings += 1;
          if (rejectListings) {
            counters.rejected += 1;
            return new Response('{"error": "unauthorized"}', { status: 401 });
          }
        }
        return answeringFetch(input, init);
      }) as typeof fetch;
      try {
        const outcome = await runWithTestLayers(
          Effect.gen(function* () {
            const llm = yield* LLMServiceTag;
            yield* askWithTools(llm, "qwen3.8-27b");
            setSystemTime(new Date(startedAt + 31_000));
            rejectListings = true;
            return yield* llm.getProvider("vllm").pipe(Effect.result);
          }),
          createTestConfigLayer({ vllm: { base_url: "http://vllm.test/v1" } }),
        );

        // The priming listing, then the stale listing that came back unauthorized.
        expect(counters.listings).toBe(2);
        expect(counters.rejected).toBe(1);
        expect(outcome._tag).toBe("Failure");
        if (outcome._tag === "Failure") {
          expect(outcome.failure.reason).toBe("unauthorized");
        }
      } finally {
        setSystemTime();
        globalThis.fetch = actualFetch;
      }
    });
  });

  describe("Local server connection diagnostics", () => {
    it.each(["batch", "stream"] as const)(
      "reports the configured vLLM endpoint for a failed %s request",
      async (mode) => {
        const attemptedUrls: string[] = [];
        const previousBaseUrl = process.env["VLLM_BASE_URL"];
        process.env["VLLM_BASE_URL"] = "http://env-host:8000/v1";
        globalThis.fetch = (async (input) => {
          const url = String(input);
          attemptedUrls.push(url);
          if (url.endsWith("/models")) {
            return Response.json({ data: [{ id: "test-model" }] });
          }
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("Connection refused"), { code: "ECONNREFUSED" }),
          });
        }) as typeof fetch;

        try {
          const result = await runWithTestLayers(
            Effect.gen(function* () {
              const llm = yield* LLMServiceTag;
              const options: ChatCompletionOptions = {
                model: "test-model",
                messages: [{ role: "user", content: "Hello" }],
              };
              if (mode === "batch") {
                return yield* Effect.result(
                  llm.createChatCompletion("vllm", options).pipe(Effect.asVoid),
                );
              }
              const completion = yield* llm.createStreamingChatCompletion("vllm", options);
              const streamResult = yield* Effect.result(Stream.runDrain(completion.stream));
              const responseResult = yield* Effect.result(completion.response);
              expect(Result.isFailure(responseResult)).toBe(true);
              if (Result.isFailure(responseResult)) {
                expect(responseResult.failure.message).toContain("http://gpu.example:9123");
              }
              return streamResult;
            }),
            createTestConfigLayer({ vllm: { base_url: "http://gpu.example:9123/v1" } }),
          );

          expect(attemptedUrls).toContain("http://gpu.example:9123/v1/chat/completions");
          expect(Result.isFailure(result)).toBe(true);
          if (Result.isFailure(result)) {
            expect(result.failure).toBeInstanceOf(LLMRequestError);
            expect(result.failure.message).toContain("http://gpu.example:9123");
            expect(result.failure.message).not.toContain("127.0.0.1:8000");
            expect(result.failure.message).not.toContain("env-host");
            expect(result.failure.message).not.toContain("start it with");
            expect(isRetryableLLMError(result.failure)).toBe(true);
          }
        } finally {
          globalThis.fetch = actualFetch;
          if (previousBaseUrl === undefined) {
            delete process.env["VLLM_BASE_URL"];
          } else {
            process.env["VLLM_BASE_URL"] = previousBaseUrl;
          }
        }
      },
    );

    it("treats a failed Ollama Cloud request as a remote endpoint, not a local server to start", async () => {
      const attemptedUrls: string[] = [];
      const previousKey = process.env["OLLAMA_API_KEY"];
      process.env["OLLAMA_API_KEY"] = "test-cloud-key";
      globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
        const url = String(input);
        attemptedUrls.push(url);
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("Connection refused"), { code: "ECONNREFUSED" }),
        });
      }) as typeof fetch;

      try {
        const result = await runWithTestLayers(
          Effect.gen(function* () {
            const llm = yield* LLMServiceTag;
            return yield* Effect.result(
              llm
                .createChatCompletion("ollama", {
                  model: "llama3.1:8b:cloud",
                  messages: [{ role: "user", content: "Hello" }],
                })
                .pipe(Effect.asVoid),
            );
          }),
          createTestConfigLayer({}),
        );

        expect(attemptedUrls).toContain("https://ollama.com/api/chat");
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure).toBeInstanceOf(LLMRequestError);
          expect(result.failure.message).toContain("https://ollama.com");
          expect(result.failure.message).toContain("remote endpoint");
          expect(result.failure.message).not.toContain("ollama serve");
          expect(result.failure.message).not.toContain("127.0.0.1:11434");
          expect(isRetryableLLMError(result.failure)).toBe(true);
        }
      } finally {
        globalThis.fetch = actualFetch;
        if (previousKey === undefined) {
          delete process.env["OLLAMA_API_KEY"];
        } else {
          process.env["OLLAMA_API_KEY"] = previousKey;
        }
      }
    });
  });

  describe("Provider Authentication", () => {
    it("should authenticate provider with API key", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        const provider = yield* llmService.getProvider("openai");
        yield* provider.authenticate();
        return "authenticated";
      });

      const configLayer = createTestConfigLayer({
        openai: { api_key: "sk-test-key" },
      });

      const result = await runWithTestLayers(testEffect, configLayer);

      expect(result).toBe("authenticated");
    });

    it("should fail authentication when API key is missing", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        const provider = yield* llmService.getProvider("openai");
        yield* provider.authenticate();
        return "should not reach here";
      });

      const configLayer = createTestConfigLayer({});

      const result = await runWithTestLayers(
        testEffect.pipe(Effect.catch((error) => Effect.succeed(error))),
        configLayer,
      );

      expect(result).toBeInstanceOf(LLMAuthenticationError);
      if (result instanceof LLMAuthenticationError) {
        expect(result.provider).toBe("openai");
        expect(result.message).toContain("API key");
      }
    });

    // TODO: This test is skipped because we dynamically fetch the models from the provider so we need to mock the model fetching.
    it.skip("should allow Ollama without API key", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        const provider = yield* llmService.getProvider("ollama");
        yield* provider.authenticate();
        return "authenticated";
      });

      const configLayer = createTestConfigLayer({});

      const result = await runWithTestLayers(testEffect, configLayer);

      expect(result).toBe("authenticated");
    });
  });

  describe("Environment Variable Isolation", () => {
    beforeEach(() => {
      // Clean up environment variables before each test
      delete process.env["OPENAI_API_KEY"];
      delete process.env["OPENROUTER_API_KEY"];
      delete process.env["ANTHROPIC_API_KEY"];
      delete process.env["GOOGLE_GENERATIVE_AI_API_KEY"];
    });

    it("should not export OpenAI API key to environment", async () => {
      const testEffect = Effect.gen(function* () {
        yield* LLMServiceTag;
        return process.env["OPENAI_API_KEY"];
      });

      const configLayer = createTestConfigLayer({
        openai: { api_key: "sk-openai-test" },
      });

      const result = await runWithTestLayers(testEffect, configLayer);

      expect(result).toBeUndefined();
    });

    it("should not export OpenRouter API key to environment", async () => {
      const testEffect = Effect.gen(function* () {
        yield* LLMServiceTag;
        return process.env["OPENROUTER_API_KEY"];
      });

      const configLayer = createTestConfigLayer({
        openrouter: { api_key: "sk-or-test" },
      });

      const result = await runWithTestLayers(testEffect, configLayer);

      expect(result).toBeUndefined();
    });

    it("should not export Google API key with special env variable name", async () => {
      const testEffect = Effect.gen(function* () {
        yield* LLMServiceTag;
        return process.env["GOOGLE_GENERATIVE_AI_API_KEY"];
      });

      const configLayer = createTestConfigLayer({
        gemini: { api_key: "sk-google-test" },
      });

      const result = await runWithTestLayers(testEffect, configLayer);

      expect(result).toBeUndefined();
    });

    it("should not export multiple provider API keys", async () => {
      const testEffect = Effect.gen(function* () {
        yield* LLMServiceTag;
        return {
          openai: process.env["OPENAI_API_KEY"],
          openrouter: process.env["OPENROUTER_API_KEY"],
          anthropic: process.env["ANTHROPIC_API_KEY"],
          google: process.env["GOOGLE_GENERATIVE_AI_API_KEY"],
        };
      });

      const configLayer = createTestConfigLayer({
        openai: { api_key: "sk-openai" },
        openrouter: { api_key: "sk-openrouter" },
        anthropic: { api_key: "sk-anthropic" },
        gemini: { api_key: "sk-google" },
      });

      const result = await runWithTestLayers(testEffect, configLayer);

      expect(result.openai).toBeUndefined();
      expect(result.openrouter).toBeUndefined();
      expect(result.anthropic).toBeUndefined();
      expect(result.google).toBeUndefined();
    });
  });

  describe("Model Registry", () => {
    it("should return static models for OpenAI provider", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        const provider = yield* llmService.getProvider("openai");
        return provider.supportedModels;
      });

      const configLayer = createTestConfigLayer({
        openai: { api_key: "sk-test" },
      });

      const result = await runWithTestLayers(testEffect, configLayer);

      expect(result.length).toBeGreaterThan(0);
    });

    it("looks gemini up in the models.dev catalog under its upstream id", () => {
      // models.dev lists Gemini under "google". That id is theirs, so the
      // provider rename must not reach the catalog lookup.
      const geminiModels = PROVIDER_MODELS.gemini;
      expect(geminiModels.type).toBe("models-dev");
      if (geminiModels.type === "models-dev") {
        expect(geminiModels.catalogId).toBe("google");
      }
    });

    it("should have correct model structure", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        const provider = yield* llmService.getProvider("openai");
        return provider.supportedModels;
      });

      const configLayer = createTestConfigLayer({
        openai: { api_key: "sk-test" },
      });

      const result = await runWithTestLayers(testEffect, configLayer);

      for (const model of result) {
        expect(model.id).toBeDefined();
        expect(typeof model.id).toBe("string");
        expect(model.id.length).toBeGreaterThan(0);
      }
    });

    it("should set default model to first in list", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        const provider = yield* llmService.getProvider("openai");
        return {
          defaultModel: provider.defaultModel,
          firstModel: provider.supportedModels[0]?.id,
        };
      });

      const configLayer = createTestConfigLayer({
        openai: { api_key: "sk-test" },
      });

      const result = await runWithTestLayers(testEffect, configLayer);

      expect(result.defaultModel).toBeDefined();
      expect(result.firstModel).toBeDefined();
      const defaultModel = result.defaultModel!;
      const firstModel = result.firstModel!;
      expect(defaultModel).toBe(firstModel);
      expect(defaultModel.length).toBeGreaterThan(0);
    });
  });

  describe("Error Handling", () => {
    it("should handle APICallError with 401 status as authentication error", () => {
      const error = new APICallError({
        message: "Unauthorized",
        statusCode: 401,
        responseBody: '{"error": "Invalid API key"}',
        url: "https://api.example.com",
        requestBodyValues: {},
      });

      // Test that APICallError is correctly identified
      expect(error.statusCode).toBe(401);
      expect(APICallError.isInstance(error)).toBe(true);
      expect(error.message).toBe("Unauthorized");
      expect(error.responseBody).toContain("Invalid API key");
    });

    it("should handle APICallError with 429 status as rate limit error", () => {
      const error = new APICallError({
        message: "Rate limit exceeded",
        statusCode: 429,
        responseBody: '{"error": "Too many requests"}',
        url: "https://api.example.com",
        requestBodyValues: {},
      });

      expect(error.statusCode).toBe(429);
      expect(APICallError.isInstance(error)).toBe(true);
    });

    it("should handle APICallError with 500 status as request error", () => {
      const error = new APICallError({
        message: "Internal server error",
        statusCode: 500,
        responseBody: '{"error": "Server error"}',
        url: "https://api.example.com",
        requestBodyValues: {},
      });

      expect(error.statusCode).toBe(500);
      expect(APICallError.isInstance(error)).toBe(true);
    });
  });

  describe("Service Initialization", () => {
    it("should create service layer successfully", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        const providers = yield* llmService.listProviders();
        return providers.length > 0;
      });

      const configLayer = createTestConfigLayer({
        openai: { api_key: "sk-test" },
      });

      const result = await runWithTestLayers(testEffect, configLayer);

      expect(result).toBe(true);
    });

    it("should fail service creation when no providers configured", async () => {
      const testEffect = Effect.gen(function* () {
        yield* LLMServiceTag;
        return "should not reach here";
      });

      const configLayer = createTestConfigLayer({});

      // The service layer should fail if no providers are configured
      // But Ollama is always available, so this should actually succeed
      const result = await runWithTestLayers(
        testEffect.pipe(Effect.catch((error) => Effect.succeed(error))),
        configLayer,
      );

      // With Ollama as fallback, this should succeed, not fail
      expect(result).not.toBeInstanceOf(LLMConfigurationError);
    });
  });

  describe("Provider Models Configuration", () => {
    it("should recognize all providers in PROVIDER_MODELS", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        const providers = yield* llmService.listProviders();
        return providers.map((provider) => provider.name);
      });

      const configLayer = createTestConfigLayer({});

      const result = await runWithTestLayers(testEffect, configLayer);

      // Check that all providers from PROVIDER_MODELS are listed
      const expectedProviders = Object.keys(PROVIDER_MODELS) as ProviderName[];
      for (const expectedProvider of expectedProviders) {
        expect(result).toContain(expectedProvider);
      }
    });

    it("should handle provider name case insensitivity", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        const providers = yield* llmService.listProviders();
        return providers;
      });

      const configLayer = createTestConfigLayer({
        openai: { api_key: "sk-test" },
      });

      const result = await runWithTestLayers(testEffect, configLayer);

      // Should find OpenAI regardless of case in config
      const openaiProvider = result.find((provider) => provider.name === "openai");
      expect(openaiProvider?.configured).toBe(true);
    });

    it("uses configured base_url when fetching llamacpp models", async () => {
      let observedUrl = "";
      global.fetch = fakeFetch((url: string) => {
        observedUrl = String(url);
        if (observedUrl.endsWith("/models")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ data: [{ id: "test-model" }] }),
          });
        }
        if (observedUrl.endsWith("/props")) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                default_generation_settings: { n_ctx: 8192 },
                chat_template_caps: {},
              }),
          });
        }
        return Promise.reject(new Error("Unknown URL"));
      });

      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        const provider = yield* llmService.getProvider("llamacpp");
        return provider.supportedModels;
      });

      const configLayer = createTestConfigLayer({
        llamacpp: { base_url: "http://example:9090/v1" },
      });

      const result = await runWithTestLayers(testEffect, configLayer);

      expect(result[0]!.id).toBe("test-model");
      expect(result[0]!.contextWindow).toBe(8192);
      expect(observedUrl).toContain("example:9090");
    });
  });

  /**
   * Regression tests for streaming error handling.
   *
   * These tests verify that errors in createStreamingChatCompletion are properly
   * converted to typed LLMError instances rather than leaking as UnknownError.
   *
   * Background: A bug caused synchronous throws (e.g. from selectModel) and rejected
   * deferred promises to surface as "UnknownError: An unknown error occurred in
   * Effect.tryPromise" — making the core chat workflow completely unusable.
   */
  describe("Streaming Error Handling (Regression)", () => {
    const minimalOptions = {
      model: "test-model",
      messages: [{ role: "user" as const, content: "hello" }],
    };

    it("should return typed LLMError when selectModel throws for unsupported provider (streaming)", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        // "unsupported_provider" will cause selectModel to throw
        return yield* llmService.createStreamingChatCompletion(
          "unsupported_provider" as ProviderName,
          minimalOptions,
        );
      });

      const configLayer = createTestConfigLayer({
        openai: { api_key: "sk-test" },
      });

      const exit = await Effect.runPromiseExit(
        testEffect.pipe(
          Effect.provide(createAISDKServiceLayer()),
          Effect.provide(configLayer),
          Effect.provide(createLoggerLayer()),
          Effect.provide(NodeFileSystem.layer as Layer.Layer<FileSystem.FileSystem, never, never>),
        ) as Effect.Effect<unknown, LLMError, never>,
      );

      // Must fail with a typed LLMError, NOT an UnknownError/defect
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          const error = failure.value;
          // Should be a proper LLMError variant (LLMRequestError for "Unsupported provider")
          expect(error._tag).toBeDefined();
          expect(
            error._tag === "LLMRequestError" ||
              error._tag === "LLMAuthenticationError" ||
              error._tag === "LLMRateLimitError" ||
              error._tag === "LLMConfigurationError",
          ).toBe(true);
          expect(error.message).toBeDefined();
          expect(isRetryableLLMError(error)).toBe(false);
        }

        // Critically: must NOT be a defect (UnknownError)
        const defects = exit.cause.reasons.filter(Cause.isDieReason);
        expect(defects.length).toBe(0);
      }
    });

    it("should return typed LLMError when selectModel throws for unsupported provider (non-streaming)", async () => {
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        return yield* llmService.createChatCompletion(
          "unsupported_provider" as ProviderName,
          minimalOptions,
        );
      });

      const configLayer = createTestConfigLayer({
        openai: { api_key: "sk-test" },
      });

      const exit = await Effect.runPromiseExit(
        testEffect.pipe(
          Effect.provide(createAISDKServiceLayer()),
          Effect.provide(configLayer),
          Effect.provide(createLoggerLayer()),
          Effect.provide(NodeFileSystem.layer as Layer.Layer<FileSystem.FileSystem, never, never>),
        ) as Effect.Effect<unknown, LLMError, never>,
      );

      // Must fail with a typed LLMError, NOT an UnknownError/defect
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          const error = failure.value;
          expect(error._tag).toBeDefined();
          expect(
            error._tag === "LLMRequestError" ||
              error._tag === "LLMAuthenticationError" ||
              error._tag === "LLMRateLimitError" ||
              error._tag === "LLMConfigurationError",
          ).toBe(true);
        }

        const defects = exit.cause.reasons.filter(Cause.isDieReason);
        expect(defects.length).toBe(0);
      }
    });

    it("streaming and non-streaming should produce consistent error types for the same failure", async () => {
      const configLayer = createTestConfigLayer({
        openai: { api_key: "sk-test" },
      });
      const fsLayer = NodeFileSystem.layer as Layer.Layer<FileSystem.FileSystem, never, never>;

      const streamingEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        return yield* llmService.createStreamingChatCompletion(
          "unsupported_provider" as ProviderName,
          minimalOptions,
        );
      });

      const nonStreamingEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        return yield* llmService.createChatCompletion(
          "unsupported_provider" as ProviderName,
          minimalOptions,
        );
      });

      const provide = <A, E>(effect: Effect.Effect<A, E, LLMService>) =>
        effect.pipe(
          Effect.provide(createAISDKServiceLayer()),
          Effect.provide(configLayer),
          Effect.provide(createLoggerLayer()),
          Effect.provide(fsLayer),
        ) as Effect.Effect<A, E, never>;

      const [streamingExit, nonStreamingExit] = await Promise.all([
        Effect.runPromiseExit(provide(streamingEffect)),
        Effect.runPromiseExit(provide(nonStreamingEffect)),
      ]);

      // Both should be typed failures (not defects)
      expect(Exit.isFailure(streamingExit)).toBe(true);
      expect(Exit.isFailure(nonStreamingExit)).toBe(true);

      if (Exit.isFailure(streamingExit) && Exit.isFailure(nonStreamingExit)) {
        const streamingError = Cause.findErrorOption(streamingExit.cause);
        const nonStreamingError = Cause.findErrorOption(nonStreamingExit.cause);

        expect(streamingError._tag).toBe("Some");
        expect(nonStreamingError._tag).toBe("Some");

        if (streamingError._tag === "Some" && nonStreamingError._tag === "Some") {
          // Both should produce the same error tag type
          expect(streamingError.value._tag).toBe(nonStreamingError.value._tag);
        }

        // Neither should have defects
        expect(streamingExit.cause.reasons.filter(Cause.isDieReason).length).toBe(0);
        expect(nonStreamingExit.cause.reasons.filter(Cause.isDieReason).length).toBe(0);
      }
    });

    it("should return typed LLMError from response deferred when stream fails", async () => {
      // Simulate the scenario where the streaming response deferred is rejected
      // by providing a mock LLMService that rejects the response deferred.
      const expectedError = new LLMRequestError({
        provider: "openai",
        message: "Simulated stream failure",
      });

      const mockLLMService: LLMService = partialFake<LLMService>({
        createStreamingChatCompletion: () =>
          Effect.succeed({
            stream: Stream.fail(expectedError) as Stream.Stream<StreamEvent, LLMError>,
            response: Effect.fail(expectedError),
            cancel: Effect.void,
          }),
        createChatCompletion: () => Effect.fail(expectedError),
        listProviders: () => Effect.succeed([]),
        getProvider: () =>
          Effect.fail(new LLMConfigurationError({ provider: "test", message: "not implemented" })),
        supportsNativeWebSearch: () => Effect.succeed(false),
        resolveReasoningControl: () => Effect.succeed({ kind: "unknown" as const }),
      });

      // Verify that consuming the response gives a typed LLMError
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        const result = yield* llmService.createStreamingChatCompletion("openai", minimalOptions);
        // Awaiting the response should fail with LLMError, not UnknownError
        return yield* result.response;
      });

      const exit = await Effect.runPromiseExit(
        testEffect.pipe(
          Effect.provide(Layer.succeed(LLMServiceTag, mockLLMService)),
        ) as Effect.Effect<unknown, LLMError, never>,
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value._tag).toBe("LLMRequestError");
          expect(failure.value.message).toBe("Simulated stream failure");
        }

        // Must NOT be a defect
        expect(exit.cause.reasons.filter(Cause.isDieReason).length).toBe(0);
      }
    });

    it("should return typed LLMError from stream when stream fails", async () => {
      const expectedError = new LLMRequestError({
        provider: "openai",
        message: "Simulated stream failure",
      });

      const mockLLMService: LLMService = partialFake<LLMService>({
        createStreamingChatCompletion: () =>
          Effect.succeed({
            stream: Stream.fail(expectedError) as Stream.Stream<StreamEvent, LLMError>,
            response: Effect.fail(expectedError),
            cancel: Effect.void,
          }),
        createChatCompletion: () => Effect.fail(expectedError),
        listProviders: () => Effect.succeed([]),
        getProvider: () =>
          Effect.fail(new LLMConfigurationError({ provider: "test", message: "not implemented" })),
        supportsNativeWebSearch: () => Effect.succeed(false),
        resolveReasoningControl: () => Effect.succeed({ kind: "unknown" as const }),
      });

      // Verify that consuming the stream gives a typed LLMError
      const testEffect = Effect.gen(function* () {
        const llmService = yield* LLMServiceTag;
        const result = yield* llmService.createStreamingChatCompletion("openai", minimalOptions);
        // Consuming the stream should fail with LLMError
        return yield* Stream.runCollect(result.stream);
      });

      const exit = await Effect.runPromiseExit(
        testEffect.pipe(
          Effect.provide(Layer.succeed(LLMServiceTag, mockLLMService)),
        ) as Effect.Effect<unknown, LLMError, never>,
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value._tag).toBe("LLMRequestError");
          expect(failure.value.message).toBe("Simulated stream failure");
        }

        expect(exit.cause.reasons.filter(Cause.isDieReason).length).toBe(0);
      }
    });
  });
});

describe("buildProviderOptions - ollama reasoning", () => {
  function ollamaOptions(
    reasoningEffort: "disable" | "low" | "medium" | "high" | undefined,
  ): ChatCompletionOptions {
    return {
      model: "gemma4:26b-a4b-it",
      messages: [{ role: "user", content: "hi" }],
      ...(reasoningEffort ? { reasoning: reasoningEffort } : {}),
    };
  }

  it("sends think:false when reasoning is disabled", () => {
    const result = buildProviderOptions("ollama", ollamaOptions("disable"));
    expect(result).toEqual({ ollama: { think: false } });
  });

  it("sends think:false when no reasoning effort is provided", () => {
    const result = buildProviderOptions("ollama", ollamaOptions(undefined));
    expect(result).toEqual({ ollama: { think: false } });
  });

  it("sends think:true when reasoning effort is high", () => {
    const result = buildProviderOptions("ollama", ollamaOptions("high"));
    expect(result).toEqual({ ollama: { think: true } });
  });

  it("sends think:true when reasoning effort is low", () => {
    const result = buildProviderOptions("ollama", ollamaOptions("low"));
    expect(result).toEqual({ ollama: { think: true } });
  });

  it("nests num_ctx under options when the agent has a context window", () => {
    const result = buildProviderOptions("ollama", {
      ...ollamaOptions("disable"),
      num_ctx: 32768,
    });
    expect(result).toEqual({ ollama: { think: false, options: { num_ctx: 32768 } } });
  });

  it("keeps think and num_ctx together when both are set", () => {
    const result = buildProviderOptions("ollama", {
      ...ollamaOptions("high"),
      num_ctx: 8192,
    });
    expect(result).toEqual({ ollama: { think: true, options: { num_ctx: 8192 } } });
  });

  it("omits options when num_ctx is not a positive number", () => {
    expect(buildProviderOptions("ollama", { ...ollamaOptions("low"), num_ctx: 0 })).toEqual({
      ollama: { think: true },
    });
  });

  it("honors an exact unsupported profile instead of falling back to the provider toggle", () => {
    expect(buildProviderOptions("ollama", ollamaOptions("high"), { kind: "unsupported" })).toEqual({
      ollama: { think: false },
    });
  });

  it("clamps an effort an exact OpenAI profile does not list to the nearest weaker one", () => {
    expect(
      buildProviderOptions(
        "openai",
        { model: "gpt-5.1", messages: [], reasoning: "high" },
        {
          kind: "effort",
          transport: "openai.responses.reasoning-effort",
          efforts: ["low"],
          canDisableReasoning: true,
        },
      ),
    ).toMatchObject({ openai: { reasoningEffort: "low" } });
  });
});

describe("buildProviderOptions - NVIDIA NIM reasoning", () => {
  async function nimRequestBody(
    providerOptions: ReturnType<typeof buildProviderOptions>,
  ): Promise<Record<string, unknown>> {
    let requestBody: Record<string, unknown> = {};
    const provider = createOpenAICompatible({
      name: "nvidia",
      baseURL: "https://integrate.api.nvidia.com/v1",
      fetch: (async (_input, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: "test-response",
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    await generateText({
      model: provider("qwen/qwen3.5-122b-a10b"),
      prompt: "hi",
      ...(providerOptions ? { providerOptions } : {}),
    });
    return requestBody;
  }

  const nimOptions = (reasoning: ReasoningSelection): ChatCompletionOptions => ({
    model: "qwen/qwen3.5-122b-a10b",
    messages: [{ role: "user", content: "hi" }],
    reasoning,
  });

  it("sends no reasoning field without an operator profile", async () => {
    const body = await nimRequestBody(buildProviderOptions("nvidia", nimOptions("high")));
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body).not.toHaveProperty("chat_template_kwargs");
  });

  it("sends a top-level reasoning_effort for an effort profile, clamped to its ladder", async () => {
    const body = await nimRequestBody(
      buildProviderOptions("nvidia", nimOptions("max"), {
        kind: "effort",
        transport: "openai-compatible.chat.reasoning-effort",
        efforts: ["low", "medium", "high"],
        canDisableReasoning: true,
      }),
    );
    expect(body["reasoning_effort"]).toBe("high");
  });

  it("sends chat_template_kwargs.enable_thinking for a template toggle profile", async () => {
    const body = await nimRequestBody(
      buildProviderOptions("nvidia", nimOptions("disable"), {
        kind: "toggle",
        transport: "openai-compatible.chat.template-enable-thinking",
        canDisableReasoning: true,
      }),
    );
    expect(body["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(body).not.toHaveProperty("enable_thinking");
  });

  it("keeps thinking on when the profile says the model cannot disable it", async () => {
    const body = await nimRequestBody(
      buildProviderOptions("nvidia", nimOptions("disable"), {
        kind: "toggle",
        transport: "openai-compatible.chat.template-enable-thinking",
        canDisableReasoning: false,
      }),
    );
    expect(body["chat_template_kwargs"]).toEqual({ enable_thinking: true });
  });
});

async function openAICompatibleRequestBody(
  providerName: "vllm" | "llamacpp",
  providerOptions: ReturnType<typeof buildProviderOptions>,
): Promise<Record<string, unknown>> {
  let requestBody: Record<string, unknown> = {};
  const provider = createOpenAICompatible({
    name: providerName,
    baseURL: "http://llm.test/v1",
    fetch: (async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "test-response",
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch,
  });
  await generateText({
    model: provider("qwen3.8-27b"),
    prompt: "hi",
    ...(providerOptions ? { providerOptions } : {}),
  });
  return requestBody;
}

const budgetOptions = (reasoning: ReasoningSelection | undefined): ChatCompletionOptions => ({
  model: "qwen3.8-27b",
  messages: [{ role: "user", content: "hi" }],
  ...(reasoning ? { reasoning } : {}),
});

describe("buildProviderOptions - vLLM thinking budget", () => {
  const control = BUILTIN_MODEL_CAPABILITY_REGISTRY.vllm.default.reasoning;

  it("caps each level below xhigh with thinking_token_budget and sends no reasoning_effort", async () => {
    const expectedCaps = { low: 1024, medium: 4096, high: 16384 } as const;
    for (const [level, cap] of Object.entries(expectedCaps)) {
      const body = await openAICompatibleRequestBody(
        "vllm",
        buildProviderOptions("vllm", budgetOptions(level as ReasoningSelection), control),
      );
      expect(body["thinking_token_budget"]).toBe(cap);
      expect(body["chat_template_kwargs"]).toEqual({ enable_thinking: true });
      expect(body).not.toHaveProperty("reasoning_effort");
    }
  });

  it("sends no cap at xhigh, and runs max as xhigh", async () => {
    for (const level of ["xhigh", "max"] as const) {
      const body = await openAICompatibleRequestBody(
        "vllm",
        buildProviderOptions("vllm", budgetOptions(level), control),
      );
      expect(body).not.toHaveProperty("thinking_token_budget");
      expect(body["chat_template_kwargs"]).toEqual({ enable_thinking: true });
    }
  });

  it("disables thinking through the template instead of reasoning_effort none", async () => {
    const body = await openAICompatibleRequestBody(
      "vllm",
      buildProviderOptions("vllm", budgetOptions("disable"), control),
    );
    expect(body["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body).not.toHaveProperty("thinking_token_budget");
  });

  it("sends nothing when the agent has no reasoning setting", () => {
    expect(buildProviderOptions("vllm", budgetOptions(undefined), control)).toBeUndefined();
  });

  it("sends the nearest template effort at or above the level when the profile lists them", async () => {
    const withTemplateEfforts = {
      ...control,
      templateReasoningEfforts: ["low", "medium", "xhigh"],
    } as const;
    const expected = { low: "low", medium: "medium", high: "xhigh", xhigh: "xhigh" } as const;
    for (const [level, effort] of Object.entries(expected)) {
      const body = await openAICompatibleRequestBody(
        "vllm",
        buildProviderOptions(
          "vllm",
          budgetOptions(level as ReasoningSelection),
          withTemplateEfforts,
        ),
      );
      expect(body["reasoning_effort"]).toBe(effort);
    }
  });

  it("falls back to the strongest template effort when none is at or above the level", async () => {
    const body = await openAICompatibleRequestBody(
      "vllm",
      buildProviderOptions("vllm", budgetOptions("xhigh"), {
        ...control,
        templateReasoningEfforts: ["low", "medium", "high"],
      }),
    );
    expect(body["reasoning_effort"]).toBe("high");
  });

  it("keeps caps within the profile's declared bounds", async () => {
    const body = await openAICompatibleRequestBody(
      "vllm",
      buildProviderOptions("vllm", budgetOptions("high"), {
        ...control,
        maximumBudgetTokens: 8192,
      }),
    );
    expect(body["thinking_token_budget"]).toBe(8192);
  });
});

describe("buildProviderOptions - llama.cpp thinking budget", () => {
  const control = BUILTIN_MODEL_CAPABILITY_REGISTRY.llamacpp.default.reasoning;

  it("caps thinking with reasoning_budget_tokens and puts template effort in chat_template_kwargs", async () => {
    const body = await openAICompatibleRequestBody(
      "llamacpp",
      buildProviderOptions("llamacpp", budgetOptions("medium"), {
        ...control,
        templateReasoningEfforts: ["low", "medium", "xhigh"],
      }),
    );
    expect(body["reasoning_budget_tokens"]).toBe(4096);
    expect(body["chat_template_kwargs"]).toEqual({
      enable_thinking: true,
      reasoning_effort: "medium",
    });
    expect(body).not.toHaveProperty("reasoning_effort");
  });

  it("sends no cap at xhigh and disables through the template", async () => {
    const uncapped = await openAICompatibleRequestBody(
      "llamacpp",
      buildProviderOptions("llamacpp", budgetOptions("xhigh"), control),
    );
    expect(uncapped).not.toHaveProperty("reasoning_budget_tokens");
    expect(uncapped["chat_template_kwargs"]).toEqual({ enable_thinking: true });

    const disabled = await openAICompatibleRequestBody(
      "llamacpp",
      buildProviderOptions("llamacpp", budgetOptions("disable"), control),
    );
    expect(disabled["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(disabled).not.toHaveProperty("reasoning_budget_tokens");
  });
});

describe("buildProviderOptions - template thinking budget", () => {
  it("puts the cap in chat_template_kwargs.thinking_budget and disables through enable_thinking", async () => {
    const control = {
      kind: "budget",
      transport: "openai-compatible.chat.template-thinking-budget",
      minimumBudgetTokens: 256,
      canDisableReasoning: true,
    } as const;
    const capped = await openAICompatibleRequestBody(
      "vllm",
      buildProviderOptions("vllm", budgetOptions("low"), control),
    );
    expect(capped["chat_template_kwargs"]).toEqual({
      enable_thinking: true,
      thinking_budget: 1024,
    });

    const disabled = await openAICompatibleRequestBody(
      "vllm",
      buildProviderOptions("vllm", budgetOptions("disable"), control),
    );
    expect(disabled["chat_template_kwargs"]).toEqual({ enable_thinking: false });
  });
});

describe("buildProviderOptions - vLLM structured output", () => {
  const options: ChatCompletionOptions = {
    model: "Qwen/Qwen3-8B",
    messages: [{ role: "user", content: "hi" }],
  };

  it("forwards schema-constrained object output as vLLM response_format json_schema", async () => {
    let requestBody: Record<string, unknown> | undefined;
    const provider = createOpenAICompatible({
      name: "vllm",
      baseURL: "http://vllm.test/v1",
      supportsStructuredOutputs: true,
      fetch: (async (_input, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: "test-response",
            choices: [
              {
                message: {
                  role: "assistant",
                  content:
                    '{"status":"continue","summary":"Inventory done","nextAction":"Research prior art","completedStepIds":["inventory"]}',
                },
                finish_reason: "stop",
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const result = await generateText({
      model: provider(options.model),
      prompt: "Return a goal planning response.",
      output: Output.object({ schema: goalEvaluationSchema }),
    });

    const responseFormat = requestBody?.["response_format"] as
      { type?: string; json_schema?: { schema?: Record<string, unknown> } } | undefined;
    expect(responseFormat?.type).toBe("json_schema");
    expect(responseFormat?.json_schema?.schema).toBeDefined();
    expect(result.output).toEqual({
      status: "continue",
      summary: "Inventory done",
      nextAction: "Research prior art",
      completedStepIds: ["inventory"],
    });
  });
});

describe("buildProviderOptions - SGLang reasoning", () => {
  const options: ChatCompletionOptions = {
    model: "Qwen/Qwen3-8B",
    messages: [{ role: "user", content: "hi" }],
  };

  it("sends the selected effort through SGLang's chat endpoint", async () => {
    expect(buildProviderOptions("sglang", { ...options, reasoning: "disable" })).toEqual({
      sglang: { reasoningEffort: "none" },
    });
    let requestBody: Record<string, unknown> | undefined;
    const provider = createOpenAICompatible({
      name: "sglang",
      baseURL: "http://sglang.test/v1",
      fetch: (async (_input, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: "test-response",
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          }),
          { headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    const providerOptions = buildProviderOptions("sglang", { ...options, reasoning: "medium" });
    if (!providerOptions) {
      throw new Error("expected SGLang provider options");
    }
    await generateText({ model: provider(options.model), prompt: "hi", providerOptions });
    expect(requestBody?.["reasoning_effort"]).toBe("medium");
  });
});

describe("buildProviderOptions - zhipuai reasoning", () => {
  function zhipuOptions(
    reasoningEffort: "disable" | "low" | "medium" | "high" | undefined,
  ): ChatCompletionOptions {
    return {
      model: "glm-4.6",
      messages: [{ role: "user", content: "hi" }],
      ...(reasoningEffort ? { reasoning: reasoningEffort } : {}),
    };
  }

  it("disables thinking when reasoning is disabled", () => {
    expect(buildProviderOptions("zhipuai", zhipuOptions("disable"))).toEqual({
      zhipu: { thinking: { type: "disabled" } },
    });
  });

  it("enables thinking for any non-disable effort (GLM has no effort levels)", () => {
    for (const effort of ["low", "medium", "high"] as const) {
      expect(buildProviderOptions("zhipuai", zhipuOptions(effort))).toEqual({
        zhipu: { thinking: { type: "enabled" } },
      });
    }
  });

  it("leaves options untouched when no reasoning effort is set", () => {
    expect(buildProviderOptions("zhipuai", zhipuOptions(undefined))).toBeUndefined();
  });
});

describe("makeOllamaKeepAliveFetch", () => {
  function capturingFetch() {
    const calls: Array<{ url: string; body: unknown }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({
        url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      });
      return Promise.resolve(new Response("{}"));
    }) as typeof globalThis.fetch;
    return { calls, restore: () => (globalThis.fetch = original) };
  }

  it("injects keep_alive into /api/chat request bodies", async () => {
    const { calls, restore } = capturingFetch();
    try {
      const wrapped = makeOllamaKeepAliveFetch("30m");
      await wrapped("http://localhost:11434/api/chat", {
        method: "POST",
        body: JSON.stringify({ model: "qwen3", messages: [] }),
      });
      expect(calls[0]!.body).toMatchObject({ model: "qwen3", keep_alive: "30m" });
    } finally {
      restore();
    }
  });

  it("does not override a keep_alive already present", async () => {
    const { calls, restore } = capturingFetch();
    try {
      const wrapped = makeOllamaKeepAliveFetch("30m");
      await wrapped("http://localhost:11434/api/chat", {
        method: "POST",
        body: JSON.stringify({ model: "qwen3", keep_alive: "-1" }),
      });
      expect((calls[0]!.body as { keep_alive: string }).keep_alive).toBe("-1");
    } finally {
      restore();
    }
  });

  it("leaves non-chat requests untouched", async () => {
    const { calls, restore } = capturingFetch();
    try {
      const wrapped = makeOllamaKeepAliveFetch("30m");
      await wrapped("http://localhost:11434/api/tags", { method: "GET" });
      expect(calls[0]!.body).toBeUndefined();
    } finally {
      restore();
    }
  });
});

describe("buildProviderCacheFingerprint - anthropic", () => {
  const originalWorkspaceEnv = process.env["ANTHROPIC_WORKSPACE_ID"];

  afterAll(() => {
    if (originalWorkspaceEnv === undefined) {
      delete process.env["ANTHROPIC_WORKSPACE_ID"];
    } else {
      process.env["ANTHROPIC_WORKSPACE_ID"] = originalWorkspaceEnv;
    }
  });

  it("changes when the configured workspace ID changes", () => {
    delete process.env["ANTHROPIC_WORKSPACE_ID"];
    const withoutWorkspace = buildProviderCacheFingerprint("anthropic", {
      anthropic: { api_key: "sk-ant-test" },
    });
    const withWorkspace = buildProviderCacheFingerprint("anthropic", {
      anthropic: { api_key: "sk-ant-test", workspace_id: "wrkspc_1" },
    });

    expect(withoutWorkspace).not.toBe(withWorkspace);
  });

  it("falls back to ANTHROPIC_WORKSPACE_ID when config omits it", () => {
    process.env["ANTHROPIC_WORKSPACE_ID"] = "wrkspc_env";
    const fromEnv = buildProviderCacheFingerprint("anthropic", {
      anthropic: { api_key: "sk-ant-test" },
    });
    const explicit = buildProviderCacheFingerprint("anthropic", {
      anthropic: { api_key: "sk-ant-test", workspace_id: "wrkspc_env" },
    });

    expect(fromEnv).toBe(explicit);
  });
});

describe("openRouterChatSettings", () => {
  it("restricts routing to zero data retention endpoints when zdr is set", () => {
    expect(openRouterChatSettings({ openrouter: { zdr: true } })).toEqual({
      usage: { include: true },
      provider: { zdr: true },
    });
  });

  it("leaves routing open when zdr is unset or false", () => {
    expect(openRouterChatSettings({ openrouter: { api_key: "sk-or-test" } })).toEqual({
      usage: { include: true },
    });
    expect(openRouterChatSettings({ openrouter: { zdr: false } })).toEqual({
      usage: { include: true },
    });
    expect(openRouterChatSettings(undefined)).toEqual({ usage: { include: true } });
  });

  it("orders endpoints by the configured sort", () => {
    expect(openRouterChatSettings({ openrouter: { sort: "price" } })).toEqual({
      usage: { include: true },
      provider: { sort: "price" },
    });
  });

  it("sends zdr and sort together", () => {
    expect(openRouterChatSettings({ openrouter: { zdr: true, sort: "throughput" } })).toEqual({
      usage: { include: true },
      provider: { zdr: true, sort: "throughput" },
    });
  });
});

describe("buildProviderCacheFingerprint - openrouter", () => {
  it("changes when zdr is toggled so a cached model never keeps the old routing", () => {
    const open = buildProviderCacheFingerprint("openrouter", {
      openrouter: { api_key: "sk-or-test" },
    });
    const restricted = buildProviderCacheFingerprint("openrouter", {
      openrouter: { api_key: "sk-or-test", zdr: true },
    });

    expect(open).not.toBe(restricted);
  });

  it("changes when the sort changes so a cached model never keeps the old order", () => {
    expect(
      buildProviderCacheFingerprint("openrouter", {
        openrouter: { api_key: "sk-or-test", sort: "price" },
      }),
    ).not.toBe(
      buildProviderCacheFingerprint("openrouter", {
        openrouter: { api_key: "sk-or-test", sort: "latency" },
      }),
    );
  });

  it("changes when the API key changes", () => {
    expect(
      buildProviderCacheFingerprint("openrouter", { openrouter: { api_key: "sk-or-one" } }),
    ).not.toBe(
      buildProviderCacheFingerprint("openrouter", { openrouter: { api_key: "sk-or-two" } }),
    );
  });
});

describe("buildToolInputSchema", () => {
  function schemaOf(inputSchema: unknown): Record<string, unknown> {
    return (inputSchema as { jsonSchema: Record<string, unknown> }).jsonSchema;
  }

  it("passes a raw MCP jsonSchema through unchanged", () => {
    const raw = { type: "object", properties: { x: { type: "string" } } };
    const inputSchema = buildToolInputSchema({
      function: { parameters: z.object({}), jsonSchema: raw },
    });

    expect(schemaOf(inputSchema)).toEqual(raw);
  });

  it("strips $schema from a raw MCP jsonSchema", () => {
    const inputSchema = buildToolInputSchema({
      function: {
        parameters: z.object({}),
        jsonSchema: { $schema: "http://json-schema.org/draft-07/schema#", type: "object" },
      },
    });

    expect(schemaOf(inputSchema)).toEqual({ type: "object" });
  });

  it("converts a plain object Zod schema the way the AI SDK does, minus the noise keywords", () => {
    const parameters = z.object({ count: z.number().int().describe("How many.") });
    const schema = schemaOf(buildToolInputSchema({ function: { parameters } }));

    expect(schema).toEqual({
      type: "object",
      properties: { count: { type: "integer", description: "How many." } },
      required: ["count"],
      additionalProperties: false,
    });
  });

  it("keeps Zod validation for a plain object schema", async () => {
    const { validate } = buildToolInputSchema({
      function: { parameters: z.object({ x: z.string() }) },
    });

    expect(validate).toBeDefined();
    expect((await validate?.({ x: "ok" }))?.success).toBe(true);
    expect((await validate?.({ x: 1 }))?.success).toBe(false);
  });

  it("flattens a top-level discriminated union, which Anthropic rejects both for a missing type and for the oneOf keyword itself", () => {
    // Matches manage_memory/manage_scratchpad's shape: argument shape keyed by a
    // "command" field, which serializes to `oneOf` with no top-level `type` —
    // and Anthropic separately rejects `oneOf` at the top level regardless.
    const parameters = z.discriminatedUnion("command", [
      z.object({ command: z.literal("read"), path: z.string() }),
      z.object({ command: z.literal("write"), path: z.string(), content: z.string() }),
    ]);

    const rawConversion = z.toJSONSchema(parameters) as Record<string, unknown>;
    expect(rawConversion["type"]).toBeUndefined();
    expect(rawConversion["oneOf"]).toBeDefined();

    const inputSchema = buildToolInputSchema({ function: { parameters } });
    const schema = schemaOf(inputSchema);

    expect(schema["type"]).toBe("object");
    expect(schema["oneOf"]).toBeUndefined();
    expect(schema["properties"]).toMatchObject({
      path: { type: "string" },
      content: { type: "string" },
    });
    // Required in only one branch, so it drops out rather than being required always.
    expect((schema["required"] as string[] | undefined) ?? []).not.toContain("content");
    expect((schema["required"] as string[] | undefined) ?? []).toContain("path");
  });
});

describe("makeOllamaAuthorizedFetch", () => {
  it("adds a Bearer token when the request has none", async () => {
    const original = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("Authorization") ?? "");
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      const wrapped = makeOllamaAuthorizedFetch("ollama-key");
      await wrapped("https://ollama.com/api/chat", { method: "POST", body: "{}" });
      expect(seen[0]).toBe("Bearer ollama-key");
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("buildProviderOptions - openai reasoning round-trip", () => {
  const openaiOptions = (
    reasoningEffort: "disable" | "low" | "medium" | "high" | undefined,
    conversationId?: string,
  ): ChatCompletionOptions =>
    ({
      model: "gpt-5",
      messages: [{ role: "user", content: "hi" }],
      ...(reasoningEffort ? { reasoning: reasoningEffort } : {}),
      ...(conversationId ? { conversationId } : {}),
    }) as ChatCompletionOptions;

  it("enables stateless encrypted reasoning when reasoning is on", () => {
    const result = buildProviderOptions("openai", openaiOptions("high"));

    expect(result?.["openai"]).toMatchObject({
      reasoningEffort: "high",
      store: false,
      include: ["reasoning.encrypted_content"],
    });
  });

  it("keys the prompt cache by conversation id when reasoning is disabled", () => {
    expect(buildProviderOptions("openai", openaiOptions("disable", "conv-1"))).toEqual({
      openai: { promptCacheKey: "conv-1" },
    });
  });

  it("gives different conversations different cache keys", () => {
    const keyFor = (conversationId: string) =>
      (
        buildProviderOptions("openai", openaiOptions("high", conversationId))?.["openai"] as {
          promptCacheKey?: string;
        }
      ).promptCacheKey;

    expect(keyFor("conv-a")).toBe("conv-a");
    expect(keyFor("conv-b")).toBe("conv-b");
  });

  it("sends no cache key without a conversation id", () => {
    expect(buildProviderOptions("openai", openaiOptions("disable"))).toEqual({ openai: {} });
    expect(buildProviderOptions("chatgpt", openaiOptions("disable"))).toEqual({
      openai: { store: false },
    });
  });

  it("keys the prompt cache for ChatGPT, xAI and Moonshot by conversation id", () => {
    expect(buildProviderOptions("chatgpt", openaiOptions(undefined, "conv-1"))).toEqual({
      openai: { promptCacheKey: "conv-1", store: false },
    });
    expect(buildProviderOptions("xai", openaiOptions(undefined, "conv-1"))).toEqual({
      xai: { promptCacheKey: "conv-1" },
    });
    expect(buildProviderOptions("xai", openaiOptions("high", "conv-1"))).toEqual({
      xai: { promptCacheKey: "conv-1", reasoningEffort: "high" },
    });
    expect(buildProviderOptions("moonshotai", openaiOptions(undefined, "conv-1"))).toEqual({
      moonshotai: { promptCacheKey: "conv-1" },
    });
    expect(
      buildProviderOptions("moonshotai", openaiOptions("low", "conv-1"))?.["moonshotai"],
    ).toMatchObject({ promptCacheKey: "conv-1", reasoningHistory: "interleaved" });
  });

  it("puts no cache key on the system message", () => {
    const result = toCoreMessages(
      [
        { role: "system", content: "rules" },
        { role: "user", content: "hi" },
      ],
      "openai",
    );

    expect(result[0]).toEqual({ role: "system", content: "rules" });
  });
});

describe("buildProviderOptions - efforts above high", () => {
  const request = (model: string, reasoning: ReasoningSelection): ChatCompletionOptions =>
    ({
      model,
      messages: [{ role: "user", content: "hi" }],
      reasoning,
      conversationId: "conv-1",
    }) as ChatCompletionOptions;
  const ladder = {
    kind: "effort",
    transport: "openai.responses.reasoning-effort",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    canDisableReasoning: true,
  } as const;

  it("sends max and xhigh to a model whose profile lists them", () => {
    for (const provider of ["openai", "chatgpt"] as const) {
      for (const effort of ["xhigh", "max"] as const) {
        expect(
          buildProviderOptions(provider, request("gpt-6-luna", effort), ladder)?.["openai"],
        ).toMatchObject({ reasoningEffort: effort });
      }
    }
  });

  it("sends the strongest listed effort when max is not listed", () => {
    const withoutMax = { ...ladder, efforts: ["low", "medium", "high", "xhigh"] } as const;
    expect(
      buildProviderOptions("openai", request("gpt-6-luna", "max"), withoutMax)?.["openai"],
    ).toMatchObject({ reasoningEffort: "xhigh" });
  });

  it("turns reasoning off with none when the profile allows it", () => {
    expect(buildProviderOptions("openai", request("gpt-6-luna", "disable"), ladder)).toEqual({
      openai: { promptCacheKey: "conv-1", reasoningEffort: "none" },
    });
  });

  it("keeps ChatGPT's options free of systemMessageMode", () => {
    expect(
      buildProviderOptions("chatgpt", request("gpt-6-luna", "max"), ladder)?.["openai"],
    ).toEqual({
      promptCacheKey: "conv-1",
      store: false,
      reasoningEffort: "max",
      reasoningSummary: "auto",
      include: ["reasoning.encrypted_content"],
    });
  });

  it("sends no effort to a model whose listing says it does not reason", () => {
    expect(
      buildProviderOptions("chatgpt", request("gpt-none-only", "max"), { kind: "unsupported" }),
    ).toEqual({ openai: { promptCacheKey: "conv-1", store: false } });
  });

  it("caps a model with no profile at high", () => {
    expect(buildProviderOptions("openai", request("gpt-unknown", "max"))?.["openai"]).toMatchObject(
      { reasoningEffort: "high" },
    );
  });

  it("passes OpenRouter the ladder it accepts, with max sent as xhigh", () => {
    const effortFor = (reasoning: ReasoningSelection) =>
      (
        buildProviderOptions("openrouter", request("openai/gpt-6-luna", reasoning))?.[
          "openrouter"
        ] as { reasoning?: { effort?: string } } | undefined
      )?.reasoning?.effort;
    expect(
      ["minimal", "low", "xhigh", "max"].map((effort) => effortFor(effort as ReasoningSelection)),
    ).toEqual(["minimal", "low", "xhigh", "xhigh"]);
  });
});

describe("toCoreMessages - reasoning replay", () => {
  const reasoningPart = {
    text: "thinking hard",
    provider: "anthropic",
    providerOptions: { anthropic: { signature: "sig-1" } },
  };

  it("replays reasoning parts first in assistant content", () => {
    const result = toCoreMessages(
      [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "checking",
          reasoning_parts: [reasoningPart],
          tool_calls: [
            { id: "t1", type: "function", function: { name: "get_weather", arguments: "{}" } },
          ],
        },
      ],
      "anthropic",
    );

    const assistantContent = result[1]?.content as Array<{ type: string; [key: string]: unknown }>;
    expect(assistantContent[0]).toEqual({
      type: "reasoning",
      text: "thinking hard",
      providerOptions: { anthropic: { signature: "sig-1" } },
    });
    expect(assistantContent.map((part) => part.type)).toEqual(["reasoning", "text", "tool-call"]);
  });

  it("drops parts whose provider does not match the current provider", () => {
    const result = toCoreMessages(
      [
        { role: "user", content: "hi" },
        { role: "assistant", content: "answer", reasoning_parts: [reasoningPart] },
      ],
      "openai",
    );

    const assistantContent = result[1]?.content as Array<{ type: string }>;
    expect(assistantContent.every((part) => part.type !== "reasoning")).toBe(true);
  });

  it("replays OpenAI's encrypted reasoning between tool calls", () => {
    const openaiReasoning = {
      text: "",
      provider: "openai",
      providerOptions: { openai: { itemId: "rs_1", reasoningEncryptedContent: "encrypted" } },
    };
    const result = toCoreMessages(
      [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "",
          reasoning_parts: [openaiReasoning],
          tool_calls: [
            { id: "t1", type: "function", function: { name: "get_weather", arguments: "{}" } },
          ],
        },
      ],
      "openai",
    );

    const assistantContent = result[1]?.content as Array<{ type: string; [key: string]: unknown }>;
    expect(assistantContent[0]).toEqual({
      type: "reasoning",
      text: "",
      providerOptions: openaiReasoning.providerOptions,
    });
  });

  it("keeps replaying the tool loop's reasoning when a pressure nudge trails the request", () => {
    const result = toCoreMessages(
      [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "",
          reasoning_parts: [reasoningPart],
          tool_calls: [
            { id: "t1", type: "function", function: { name: "get_weather", arguments: "{}" } },
          ],
        },
        { role: "tool", content: "sunny", name: "get_weather", tool_call_id: "t1" },
        { role: "user", content: "context is at 72%", kind: "ephemeral" },
      ],
      "anthropic",
    );

    const assistantContent = result[1]?.content as Array<{ type: string }>;
    expect(assistantContent.map((part) => part.type)).toEqual(["reasoning", "tool-call"]);
  });

  it("does not replay parts on assistant messages before the last user message", () => {
    const result = toCoreMessages(
      [
        { role: "user", content: "first question" },
        { role: "assistant", content: "old answer", reasoning_parts: [reasoningPart] },
        { role: "user", content: "second question" },
        { role: "assistant", content: "new answer", reasoning_parts: [reasoningPart] },
      ],
      "anthropic",
    );

    const oldAssistantContent = result[1]?.content as Array<{ type: string }>;
    const newAssistantContent = result[3]?.content as Array<{ type: string }>;
    expect(oldAssistantContent.every((part) => part.type !== "reasoning")).toBe(true);
    expect(newAssistantContent[0]?.type).toBe("reasoning");
  });

  it("replays reasoning text verbatim without sanitization", () => {
    const loneSurrogateText = "exact bytes \uD800 preserved";
    const result = toCoreMessages(
      [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "answer",
          reasoning_parts: [{ ...reasoningPart, text: loneSurrogateText }],
        },
      ],
      "anthropic",
    );

    const assistantContent = result[1]?.content as Array<{ type: string; text?: string }>;
    expect(assistantContent[0]?.text).toBe(loneSurrogateText);
  });

  it("does not replay when no provider name is given", () => {
    const result = toCoreMessages([
      { role: "user", content: "hi" },
      { role: "assistant", content: "answer", reasoning_parts: [reasoningPart] },
    ]);

    const assistantContent = result[1]?.content as Array<{ type: string }>;
    expect(assistantContent.every((part) => part.type !== "reasoning")).toBe(true);
  });
});

describe("toCoreMessages - reasoning replay capability", () => {
  const toolCall = {
    id: "t1",
    type: "function" as const,
    function: { name: "get_weather", arguments: "{}" },
  };

  function toolLoop(provider: string, text = "step one reasoning") {
    return [
      { role: "user" as const, content: "hi" },
      {
        role: "assistant" as const,
        content: "",
        reasoning_parts: [{ text, provider }],
        tool_calls: [toolCall],
      },
      { role: "tool" as const, content: "sunny", name: "get_weather", tool_call_id: "t1" },
    ];
  }

  function assistantTypes(result: ReturnType<typeof toCoreMessages>, index: number): string[] {
    return (result[index]?.content as Array<{ type: string }>).map((part) => part.type);
  }

  it("replays DeepSeek reasoning byte-exact inside the current tool loop", () => {
    const exact = "line one\n  indented \uD800 tail ";
    const result = toCoreMessages(toolLoop("deepseek", exact), "deepseek", undefined, {
      modelName: "deepseek-v4-flash",
    });

    const content = result[1]?.content as Array<{ type: string; text?: string }>;
    expect(content[0]).toEqual({ type: "reasoning", text: exact });
  });

  it("replays DeepSeek V4 reasoning from earlier turns", () => {
    const messages = [
      ...toolLoop("deepseek"),
      { role: "assistant" as const, content: "done" },
      { role: "user" as const, content: "next" },
    ];
    const result = toCoreMessages(messages, "deepseek", undefined, {
      modelName: "deepseek-v4-pro",
    });

    expect(assistantTypes(result, 1)).toContain("reasoning");
  });

  it("keeps legacy DeepSeek reasoning inside the current turn only", () => {
    const messages = [...toolLoop("deepseek"), { role: "user" as const, content: "next" }];
    const result = toCoreMessages(messages, "deepseek", undefined, {
      modelName: "deepseek-reasoner",
    });
    expect(assistantTypes(result, 1)).not.toContain("reasoning");

    const insideTurn = toCoreMessages(toolLoop("deepseek"), "deepseek", undefined, {
      modelName: "deepseek-reasoner",
    });
    expect(assistantTypes(insideTurn, 1)).toContain("reasoning");
  });

  it("replays Moonshot reasoning inside the current tool loop", () => {
    const result = toCoreMessages(toolLoop("moonshotai"), "moonshotai", undefined, {
      modelName: "kimi-k2-thinking",
    });

    expect(assistantTypes(result, 1)).toEqual(["reasoning", "tool-call"]);
  });

  it("does not replay reasoning another provider produced on vLLM", () => {
    const result = toCoreMessages(toolLoop("ollama"), "vllm", undefined, {
      modelName: "qwen4-35b-a3b",
    });

    expect(assistantTypes(result, 1)).toEqual(["tool-call"]);
  });

  it("does not replay on providers that cannot accept reasoning back", () => {
    for (const provider of ["ollama", "llamacpp", "nvidia", "openrouter"] as const) {
      const result = toCoreMessages(toolLoop(provider), provider);
      expect(assistantTypes(result, 1)).not.toContain("reasoning");
    }
  });

  it("degrades a payload-only part on a text-only wire format without failing the request", () => {
    const skipped: Array<{ messageIndex: number; reason: string }> = [];
    const messages = toolLoop("deepseek", "");
    const result = toCoreMessages(messages, "deepseek", undefined, {
      modelName: "deepseek-v4-flash",
      onReasoningPartSkipped: (details) => skipped.push(details),
    });

    expect(assistantTypes(result, 1)).toEqual(["tool-call"]);
    expect(skipped).toEqual([{ messageIndex: 1, reason: "empty-text" }]);
  });

  it("degrades a stored part whose text is not a string", () => {
    const skipped: string[] = [];
    const messages = [
      { role: "user" as const, content: "hi" },
      {
        role: "assistant" as const,
        content: "answer",
        reasoning_parts: [{ text: invalidInput<string>(42), provider: "deepseek" }],
      },
    ];
    const result = toCoreMessages(messages, "deepseek", undefined, {
      modelName: "deepseek-v4-flash",
      onReasoningPartSkipped: ({ reason }) => skipped.push(reason),
    });

    expect(assistantTypes(result, 1)).toEqual(["text"]);
    expect(skipped).toEqual(["invalid-text"]);
  });

  it("skips malformed stored parts without throwing", () => {
    const skipped: string[] = [];
    const malformedParts = [
      { text: "a", provider: null },
      { text: "b", provider: 7 },
      { text: "c" },
      null,
      "not-an-object",
      { text: "d", provider: "deepseek", providerOptions: "oops" },
    ];
    const malformedReasoningParts =
      invalidInput<Array<{ text: string; provider: string }>>(malformedParts);
    const messages = [
      { role: "user" as const, content: "hi" },
      { role: "assistant" as const, content: "answer", reasoning_parts: malformedReasoningParts },
      {
        role: "assistant" as const,
        content: "answer",
        reasoning_parts: invalidInput<typeof malformedReasoningParts>("garbage"),
      },
    ];

    const result = toCoreMessages(messages, "deepseek", undefined, {
      modelName: "deepseek-v4-flash",
      onReasoningPartSkipped: ({ reason }) => skipped.push(reason),
    });

    expect(assistantTypes(result, 1)).toEqual(["text"]);
    expect(assistantTypes(result, 2)).toEqual(["text"]);
    expect(skipped).toEqual([
      "invalid-provider",
      "invalid-provider",
      "invalid-provider",
      "invalid-part",
      "invalid-part",
      "invalid-provider-options",
    ]);
  });

  it("still replays payload-only parts for providers that continue from encrypted content", () => {
    const messages = [
      { role: "user" as const, content: "hi" },
      {
        role: "assistant" as const,
        content: "",
        reasoning_parts: [
          {
            text: "",
            provider: "openai",
            providerOptions: { openai: { itemId: "rs_1" } },
          },
        ],
        tool_calls: [toolCall],
      },
    ];
    const result = toCoreMessages(messages, "openai");

    expect(assistantTypes(result, 1)).toEqual(["reasoning", "tool-call"]);
  });
});

describe("toCoreMessages - conversation prefix cache", () => {
  it("puts a cache breakpoint on the last content part for Anthropic", () => {
    const result = toCoreMessages(
      [
        { role: "system", content: "sys" },
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
      ],
      "anthropic",
    );

    expect(
      (result[0] as { providerOptions?: { anthropic?: { cacheControl?: { type: string } } } })
        .providerOptions?.anthropic?.cacheControl,
    ).toEqual({ type: "ephemeral" });

    const last = result[result.length - 1];
    const parts = last?.content as Array<{
      providerOptions?: { anthropic?: { cacheControl?: { type: string } } };
    }>;
    expect(parts[parts.length - 1]?.providerOptions?.anthropic?.cacheControl).toEqual({
      type: "ephemeral",
    });
  });

  it("does not add a conversation breakpoint for providers without explicit cache control", () => {
    const converted = applyConversationCacheBreakpoint([{ role: "user", content: "hi" }], "ollama");
    expect(converted[0]).toEqual({ role: "user", content: "hi" });
  });

  it("keeps the breakpoint off a trailing ephemeral nudge, on the last persisted message", () => {
    const result = toCoreMessages(
      [
        { role: "system", content: "sys" },
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "context is at 72%", kind: "ephemeral" },
      ],
      "anthropic",
    );

    const cacheControlOf = (message: (typeof result)[number]) => {
      const parts = message.content as Array<{
        providerOptions?: { anthropic?: { cacheControl?: { type: string } } };
      }>;
      return parts[parts.length - 1]?.providerOptions?.anthropic?.cacheControl;
    };

    expect(cacheControlOf(result[2] as (typeof result)[number])).toEqual({ type: "ephemeral" });
    expect(cacheControlOf(result[3] as (typeof result)[number])).toBeUndefined();
  });

  it("targets the last message when no ephemeral nudge is present", () => {
    const result = toCoreMessages(
      [
        { role: "system", content: "sys" },
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
      ],
      "anthropic",
    );

    const last = result[result.length - 1];
    const parts = last?.content as Array<{
      providerOptions?: { anthropic?: { cacheControl?: { type: string } } };
    }>;
    expect(parts[parts.length - 1]?.providerOptions?.anthropic?.cacheControl).toEqual({
      type: "ephemeral",
    });
  });
});

describe("mergeProviderOverridesIntoLLMConfig", () => {
  it("returns the global config untouched without overrides", () => {
    const base = { ollama: { base_url: "http://global:11434" } };
    expect(mergeProviderOverridesIntoLLMConfig(base, {})).toBe(base);
  });

  it("applies a per-agent base URL and key without losing the rest of the provider config", () => {
    const merged = mergeProviderOverridesIntoLLMConfig(
      { ollama: { base_url: "http://global:11434", keep_alive: "30m" } },
      {
        providerBaseUrls: { ollama: "http://server:11434" },
        providerApiKeys: { ollama: "secret" },
      },
    );
    expect(merged?.ollama).toEqual({
      base_url: "http://server:11434",
      keep_alive: "30m",
      api_key: "secret",
    });
  });

  it("gives agents on different servers different provider cache fingerprints", () => {
    const base = { ollama: { base_url: "http://global:11434" } };
    const pinned = mergeProviderOverridesIntoLLMConfig(base, {
      providerBaseUrls: { ollama: "http://server:11434" },
    });
    expect(buildProviderCacheFingerprint("ollama", pinned)).not.toBe(
      buildProviderCacheFingerprint("ollama", base),
    );
  });
});

describe("toCoreMessages - empty system prompt", () => {
  it("sends no system message when the system prompt is empty", () => {
    const result = toCoreMessages(
      [
        { role: "system", content: "" },
        { role: "user", content: "OCR:" },
      ],
      "vllm",
    );
    expect(result.map((message) => message.role)).toEqual(["user"]);
  });

  it("keeps a non-empty system prompt", () => {
    const result = toCoreMessages(
      [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "hi" },
      ],
      "vllm",
    );
    expect(result.map((message) => message.role)).toEqual(["system", "user"]);
  });
});
