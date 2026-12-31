/**
 * Parses and formats "provider/model" strings, and maps provider ids to
 * their official brand display names.
 */
import { AVAILABLE_PROVIDERS, type ProviderName } from "@/core/constants/models";
import type { LLMConfig } from "@/core/types/config";
import { closestMatch } from "@/core/utils/string";

const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  ai_gateway: "Vercel AI Gateway",
  aiapi_network: "AI API (aiapi.network)",
  alibaba: "Alibaba",
  anthropic: "Anthropic",
  cerebras: "Cerebras",
  chatgpt: "ChatGPT",
  claude_code: "Claude Code",
  deepseek: "DeepSeek",
  fireworks: "Fireworks",
  gemini: "Gemini",
  groq: "Groq",
  llamacpp: "llama.cpp",
  martllm: "MartLLM",
  minimax: "MiniMax",
  mistral: "Mistral",
  moonshotai: "Moonshot AI",
  nodecode: "Nodecode",
  nvidia: "NVIDIA NIM",
  ollama: "Ollama",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  orcarouter: "OrcaRouter",
  refuseless: "Refuseless",
  sglang: "SGLang",
  togetherai: "Together AI",
  trustedrouter: "TrustedRouter",
  vllm: "vLLM",
  xai: "xAI",
  zhipuai: "Z.ai",
};

/**
 * Parse a "provider/model" string into its parts.
 *
 * Splits on the first "/" so slash-bearing model ids (e.g. OpenRouter's
 * "openrouter/anthropic/claude-3.5") keep their full model segment. Each
 * segment is trimmed so values like "openai / gpt-4" normalize cleanly.
 * Returns null when the shape is malformed or the provider is not a known
 * provider.
 */
export function parseProviderModel(
  value: string,
): { provider: ProviderName; model: string } | null {
  const trimmed = value.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0) {
    return null;
  }
  const provider = trimmed.slice(0, slashIndex).trim();
  const model = trimmed.slice(slashIndex + 1).trim();
  if (!provider || !model) {
    return null;
  }
  if (!(AVAILABLE_PROVIDERS as readonly string[]).includes(provider)) {
    return null;
  }
  return { provider: provider as ProviderName, model };
}

/**
 * Combine a provider and model id into the canonical "provider/model" string.
 */
export function formatProviderModel(provider: string, model: string): `${string}/${string}` {
  return `${provider}/${model}`;
}

/**
 * The canonical "provider/model" string for an agent, derived from its `config.llm`.
 */
export function agentModelString(llm: {
  readonly provider: string;
  readonly model: string;
}): `${string}/${string}` {
  return formatProviderModel(llm.provider, llm.model);
}

/**
 * Format a provider identifier with its official brand casing.
 *
 * Unknown providers fall back to title-cased words separated by underscores.
 */
export function formatProviderDisplayName(provider: string): string {
  const known = PROVIDER_DISPLAY_NAMES[provider];
  if (known) {
    return known;
  }
  return provider.replace(/_/g, " ").replace(/\b\w/g, (character) => character.toUpperCase());
}

/**
 * The API key stored in config for a provider, if that provider authenticates with one.
 * ChatGPT signs in with OAuth instead, so its config entry never carries a key.
 */
export function configuredProviderApiKey(
  llmConfig: LLMConfig | undefined,
  provider: ProviderName,
): string | undefined {
  const entry = llmConfig?.[provider];
  return entry !== undefined && "api_key" in entry ? entry.api_key : undefined;
}

/** Whether a ChatGPT subscription sign-in is recorded in config. */
export function isChatGPTSignedIn(llmConfig: LLMConfig | undefined): boolean {
  return (llmConfig?.chatgpt?.account_id ?? "").length > 0;
}

/** Whether the user enabled the Claude Code subscription provider. */
export function isClaudeCodeEnabled(llmConfig: LLMConfig | undefined): boolean {
  return llmConfig?.claude_code?.enabled === true;
}

/**
 * Why an agent's provider is not one Jazz knows, with the provider a typo most
 * likely meant and how to change it.
 */
export function unknownProviderMessage(provider: string): string {
  const suggestion = closestMatch(provider, AVAILABLE_PROVIDERS);
  const guess = suggestion === undefined ? "" : ` Did you mean "${suggestion}"?`;
  return `Jazz has no "${provider}" provider.${guess} Change the agent's provider with \`jazz agent edit <agent>\`.`;
}
