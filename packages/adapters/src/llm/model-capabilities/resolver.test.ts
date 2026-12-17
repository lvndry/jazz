import type { ProviderName } from "@jazz/core/constants/models";
import type { ReasoningControlSurface } from "@jazz/core/types/model-capabilities";
import { describe, expect, test } from "bun:test";
import { type ModelCapabilityRegistry } from "./registry";
import { resolveModelCapabilities } from "./resolver";

const effort: ReasoningControlSurface = {
  kind: "effort",
  efforts: ["low", "high"],
  canDisableReasoning: true,
  transport: "openai.responses.reasoning-effort",
};

const registry = {
  openai: {
    default: { supportsTools: false },
    models: { "model-a": { reasoning: effort, supportsTools: true } },
  },
} as const satisfies ModelCapabilityRegistry;

function resolve(
  input: Omit<Parameters<typeof resolveModelCapabilities>[0], "provider" | "registry">,
) {
  return resolveModelCapabilities({ provider: "openai" as ProviderName, registry, ...input });
}

describe("resolveModelCapabilities", () => {
  test("the built-in GPT-6 profiles list max, and only Sol and Luna turn reasoning off", () => {
    const control = (modelId: string) =>
      resolveModelCapabilities({ provider: "openai", modelId }).reasoning;
    for (const modelId of ["gpt-6-astra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna"]) {
      expect(control(modelId)).toMatchObject({
        kind: "effort",
        efforts: ["low", "medium", "high", "xhigh", "max"],
      });
    }
    expect(
      ["gpt-6-astra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna"].map(
        (modelId) => (control(modelId) as { canDisableReasoning?: boolean }).canDisableReasoning,
      ),
    ).toEqual([false, false, true, true]);
  });

  test("a model's own listed efforts outrank the built-in profile", () => {
    const listed: ReasoningControlSurface = { ...effort, efforts: ["low", "xhigh"] };
    const result = resolveModelCapabilities({
      provider: "openai",
      modelId: "gpt-6-luna",
      live: { reasoning: listed },
    });

    expect(result.reasoning).toEqual(listed);
    expect(result.source.reasoning).toBe("live");
  });

  test("applies sources independently and preserves their provenance", () => {
    const result = resolve({
      modelId: "model-a",
      catalog: { supportsReasoning: false, supportsTools: false },
      live: { supportsTools: false },
    });

    expect(result.reasoning).toEqual(effort);
    expect(result.supportsTools).toBe(false);
    expect(result.source).toEqual({ reasoning: "builtin-model", tools: "live" });
  });

  test("uses exact model IDs and never applies another model's controls", () => {
    const result = resolve({
      modelId: "model-a:latest",
      catalog: { supportsReasoning: true, supportsTools: true },
    });

    expect(result.reasoning).toEqual({ kind: "unknown" });
    expect(result.supportsTools).toBe(false);
    expect(result.source).toEqual({ reasoning: "catalog", tools: "provider-default" });
  });

  test("operator overrides win over live, builtin, default, and catalog", () => {
    const result = resolve({
      modelId: "model-a",
      catalog: { supportsReasoning: false, supportsTools: false },
      live: {
        reasoning: {
          kind: "effort",
          efforts: ["medium"],
          canDisableReasoning: true,
          transport: "openai.responses.reasoning-effort",
        },
        supportsTools: false,
      },
      operator: {
        reasoning: {
          kind: "effort",
          efforts: ["xhigh"],
          canDisableReasoning: true,
          transport: "openai.responses.reasoning-effort",
        },
        supportsTools: true,
      },
    });

    expect(result.reasoning).toMatchObject({ kind: "effort", efforts: ["xhigh"] });
    expect(result.supportsTools).toBe(true);
    expect(result.source).toEqual({ reasoning: "operator", tools: "operator" });
  });

  test("allows an operator to explicitly mark an otherwise-known control unsupported", () => {
    const result = resolve({
      modelId: "model-a",
      operator: { reasoning: { kind: "unsupported" } },
    });

    expect(result.reasoning).toEqual({ kind: "unsupported" });
    expect(result.source.reasoning).toBe("operator");
  });

  test("rejects a closed transport that does not belong to the selected provider", () => {
    const result = resolve({
      modelId: "unknown",
      catalog: { supportsReasoning: false },
      operator: {
        reasoning: {
          kind: "toggle",
          canDisableReasoning: true,
          transport: "ollama.chat.think",
        },
      },
    });

    expect(result.reasoning).toEqual({ kind: "unsupported" });
    expect(result.source.reasoning).toBe("catalog");
  });

  test("accepts an openai-compatible transport for any OpenAI-compatible provider", () => {
    const override: ReasoningControlSurface = {
      kind: "toggle",
      canDisableReasoning: true,
      transport: "openai-compatible.chat.template-enable-thinking",
    };

    const nvidia = resolveModelCapabilities({
      provider: "nvidia",
      modelId: "qwen/qwen3.5-122b-a10b",
      operator: { reasoning: override },
    });
    expect(nvidia.reasoning).toEqual(override);
    expect(nvidia.source.reasoning).toBe("operator");

    const openai = resolveModelCapabilities({
      provider: "openai",
      modelId: "gpt-5.1",
      operator: { reasoning: override },
    });
    expect(openai.source.reasoning).not.toBe("operator");
  });

  test("keeps engine budget transports on the engine that defines the field", () => {
    const vllmBudget: ReasoningControlSurface = {
      kind: "budget",
      minimumBudgetTokens: 1,
      canDisableReasoning: true,
      transport: "vllm.chat.thinking-token-budget",
    };

    const onVllm = resolveModelCapabilities({
      provider: "vllm",
      modelId: "qwen3.8-27b",
      operator: { reasoning: vllmBudget },
    });
    expect(onVllm.source.reasoning).toBe("operator");

    const onSglang = resolveModelCapabilities({
      provider: "sglang",
      modelId: "qwen3.8-27b",
      operator: { reasoning: vllmBudget },
    });
    expect(onSglang.source.reasoning).not.toBe("operator");
  });

  test("defaults vLLM and llama.cpp to their engine's thinking budget", () => {
    expect(resolveModelCapabilities({ provider: "vllm", modelId: "any" }).reasoning).toMatchObject({
      kind: "budget",
      transport: "vllm.chat.thinking-token-budget",
    });
    expect(
      resolveModelCapabilities({ provider: "llamacpp", modelId: "any" }).reasoning,
    ).toMatchObject({ kind: "budget", transport: "llamacpp.chat.reasoning-budget-tokens" });
  });

  test("ships no built-in NVIDIA NIM reasoning control", () => {
    const result = resolveModelCapabilities({
      provider: "nvidia",
      modelId: "deepseek-ai/deepseek-v4-flash",
      catalog: { supportsReasoning: true },
    });

    expect(result.reasoning).toEqual({ kind: "unknown" });
  });

  test("returns unknown rather than unsupported when no source makes a claim", () => {
    const result = resolve({ modelId: "unknown" });

    expect(result.reasoning).toEqual({ kind: "unknown" });
    expect(result.supportsTools).toBe(false);
    expect(result.source).toEqual({ reasoning: "unknown", tools: "provider-default" });
  });

  test("assumes a cloud model nothing describes takes tools", () => {
    for (const provider of ["anthropic", "openai", "openrouter", "gemini"] as const) {
      const result = resolveModelCapabilities({ provider, modelId: "brand-new-model" });

      expect(result.supportsTools).toBe(true);
      expect(result.source.tools).toBe("assumed");
    }
  });

  test("keeps a catalog's tool verdict over the cloud assumption", () => {
    const result = resolveModelCapabilities({
      provider: "openai",
      modelId: "text-only-model",
      catalog: { supportsTools: false },
    });

    expect(result.supportsTools).toBe(false);
    expect(result.source.tools).toBe("catalog");
  });

  test("leaves a local server's unknown model unknown", () => {
    const result = resolveModelCapabilities({ provider: "llamacpp", modelId: "unprobed.gguf" });

    expect(result.supportsTools).toBeUndefined();
    expect(result.source.tools).toBe("unknown");
  });

  test("resolves the built-in reasoning control for nodecode-cyber-v1 only", () => {
    const cyber = resolveModelCapabilities({
      provider: "nodecode",
      modelId: "nodecode-cyber-v1",
    });
    expect(cyber.reasoning).toEqual({
      kind: "effort",
      efforts: ["low", "medium", "high", "max"],
      canDisableReasoning: true,
      transport: "openai-compatible.chat.reasoning-effort",
    });
    expect(cyber.source.reasoning).toBe("builtin-model");

    const other = resolveModelCapabilities({
      provider: "nodecode",
      modelId: "nodecode-future-v2",
    });
    expect(other.reasoning).toEqual({ kind: "unknown" });
    expect(other.source.reasoning).toBe("unknown");
  });

  test("leaves Hopscotch models unprofiled", () => {
    const glm = resolveModelCapabilities({
      provider: "hopscotch",
      modelId: "z-ai/glm-5.3",
    });
    expect(glm.reasoning).toEqual({ kind: "unknown" });
    expect(glm.source.reasoning).toBe("unknown");
  });
});
