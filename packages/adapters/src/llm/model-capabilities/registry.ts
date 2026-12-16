/**
 * Declarative model-control profiles owned by the LLM adapter.
 *
 * Models.dev tells Jazz whether a model broadly supports reasoning and tools,
 * but it deliberately does not describe provider request controls. This module
 * holds only those controls: sparse exact-model exceptions plus provider
 * defaults. A profile never contains raw provider options, so adding an
 * operator override cannot become a request-body injection mechanism.
 */

import type { ProviderName } from "@jazz/core/constants/models";
import type {
  ReasoningControlSurface,
  ReasoningTransport,
} from "@jazz/core/types/model-capabilities";

/** Alias the portable core contract used by config and the UI. */
export type ReasoningControl = ReasoningControlSurface;

/** A partial profile is intentional: sources independently know tools/reasoning. */
export interface CapabilityProfile {
  readonly reasoning?: ReasoningControl;
  readonly supportsTools?: boolean;
}

export interface ProviderCapabilityRegistry {
  readonly default?: CapabilityProfile;
  /** Exact provider-facing IDs only. Family-name and bare-ID matching is unsafe here. */
  readonly models?: Readonly<Record<string, CapabilityProfile>>;
}

export type ModelCapabilityRegistry = Readonly<
  Partial<Record<ProviderName, ProviderCapabilityRegistry>>
>;

/** The GPT-6 family's ladder, per OpenAI's API deployment checklist; `minimal` is not accepted. */
const GPT_6_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** GPT-6 Astra and GPT-6.1 Sol: reasoning cannot be turned off. */
const GPT_6_REASONING_WITHOUT_NONE = {
  reasoning: {
    kind: "effort",
    efforts: GPT_6_EFFORTS,
    canDisableReasoning: false,
    transport: "openai.responses.reasoning-effort",
  },
} as const satisfies CapabilityProfile;

/** GPT-6 Sol and GPT-6 Luna also accept `none`. */
const GPT_6_REASONING_WITH_NONE = {
  reasoning: { ...GPT_6_REASONING_WITHOUT_NONE.reasoning, canDisableReasoning: true },
} as const satisfies CapabilityProfile;

/**
 * vLLM's `thinking_token_budget` and llama.cpp's `reasoning_budget_tokens` take any
 * non-negative token count, and 0 ends thinking at once. Jazz's caps start at 1024,
 * so this floor never changes a cap; it exists because a budget profile needs one.
 */
const ENGINE_MINIMUM_BUDGET_TOKENS = 1;

/**
 * Built-in request-control knowledge. Keep this intentionally sparse: entries
 * exist only where a provider/model's control surface is verified. A missing
 * entry means unknown, never unsupported.
 */
export const BUILTIN_MODEL_CAPABILITY_REGISTRY = {
  openai: {
    models: {
      "gpt-5.1": {
        reasoning: {
          kind: "effort",
          efforts: ["low", "medium", "high"],
          canDisableReasoning: true,
          transport: "openai.responses.reasoning-effort",
        },
      },
      "gpt-6-astra": GPT_6_REASONING_WITHOUT_NONE,
      "gpt-6.1-sol": GPT_6_REASONING_WITHOUT_NONE,
      "gpt-6-sol": GPT_6_REASONING_WITH_NONE,
      "gpt-6-luna": GPT_6_REASONING_WITH_NONE,
    },
  },
  anthropic: {
    models: {
      "claude-opus-4-5": {
        reasoning: {
          kind: "manual",
          minimumBudgetTokens: 1024,
          canDisableReasoning: true,
          transport: "anthropic.messages.extended-thinking",
        },
      },
    },
  },
  nodecode: {
    models: {
      "nodecode-cyber-v1": {
        reasoning: {
          kind: "effort",
          efforts: ["low", "medium", "high", "max"],
          canDisableReasoning: true,
          transport: "openai-compatible.chat.reasoning-effort",
        },
      },
    },
  },
  ollama: {
    default: {
      reasoning: {
        kind: "toggle",
        canDisableReasoning: true,
        transport: "ollama.chat.think",
      },
    },
  },
  llamacpp: {
    default: {
      reasoning: {
        kind: "budget",
        minimumBudgetTokens: ENGINE_MINIMUM_BUDGET_TOKENS,
        canDisableReasoning: true,
        transport: "llamacpp.chat.reasoning-budget-tokens",
      },
    },
  },
  vllm: {
    default: {
      reasoning: {
        kind: "budget",
        minimumBudgetTokens: ENGINE_MINIMUM_BUDGET_TOKENS,
        canDisableReasoning: true,
        transport: "vllm.chat.thinking-token-budget",
      },
    },
  },
  sglang: {
    default: {
      reasoning: {
        kind: "effort",
        efforts: ["low", "medium", "high"],
        canDisableReasoning: true,
        transport: "openai-compatible.chat.reasoning-effort",
      },
    },
  },
} as const satisfies ModelCapabilityRegistry;

/**
 * Providers Jazz reaches through `createOpenAICompatible`. Each accepts every
 * `openai-compatible.*` transport, because those encode the chat-completions
 * wire rather than a vendor. NVIDIA NIM, OrcaRouter and Refuseless ship no built-in profile:
 * NIM rejects unknown top-level request fields, so a guessed control fails the
 * request instead of being ignored. Atlara ships none either: it routes to many
 * vendors whose controls differ by model. Operators opt a model in through
 * `capabilityOverrides`.
 */
const OPENAI_COMPATIBLE_CHAT_PROVIDERS: ReadonlySet<ProviderName> = new Set([
  "llamacpp",
  "vllm",
  "sglang",
  "atlara",
  "nodecode",
  "nvidia",
  "orcarouter",
  "refuseless",
]);

/**
 * A config parser should reject transport/provider mismatches before this
 * module sees them. This defensive runtime check also protects direct callers
 * and prevents a valid closed transport from leaking to the wrong adapter.
 */
export function isTransportValidForProvider(
  provider: ProviderName,
  transport: ReasoningTransport,
): boolean {
  if (transport.startsWith("openai-compatible.")) {
    return OPENAI_COMPATIBLE_CHAT_PROVIDERS.has(provider);
  }
  switch (provider) {
    case "openai":
    case "chatgpt":
      return transport === "openai.responses.reasoning-effort";
    case "anthropic":
      return (
        transport === "anthropic.messages.extended-thinking" ||
        transport === "anthropic.messages.adaptive-thinking"
      );
    case "ollama":
      return transport === "ollama.chat.think";
    case "vllm":
      return transport === "vllm.chat.thinking-token-budget";
    case "llamacpp":
      return transport === "llamacpp.chat.reasoning-budget-tokens";
    default:
      return false;
  }
}
