import type { StoredReasoningPart } from "./message";

/**
 * How a provider's wire format treats reasoning that Jazz stored from earlier assistant
 * messages.
 *
 * - `none`: the provider cannot accept reasoning back (Ollama and llama.cpp emit it but ignore
 *   it on input), so nothing is replayed.
 * - `current-turn`: reasoning is replayed on assistant messages after the last user message,
 *   which is the tool loop of the in-flight turn.
 * - `all-turns`: reasoning is replayed on every assistant message that has it.
 *
 * `textRequired` marks wire formats that carry only the reasoning text. Parts without text
 * (payload-only parts such as encrypted content) are meaningless there and are skipped.
 */
export interface ReasoningReplayPolicy {
  readonly scope: "none" | "current-turn" | "all-turns";
  readonly textRequired: boolean;
}

const NO_REPLAY: ReasoningReplayPolicy = { scope: "none", textRequired: false };

/**
 * Anthropic requires its signed thinking blocks. OpenAI and ChatGPT continue from the previous
 * reasoning item: by reference when the item is stored, or from its encrypted content when
 * `store` is off, which is always the case for ChatGPT.
 */
const PAYLOAD_PROVIDERS = new Set(["anthropic", "openai", "chatgpt"]);

/**
 * Moonshot thinking models reject an assistant tool-call message that lacks the
 * `reasoning_content` of its own turn.
 */
const MOONSHOT_POLICY: ReasoningReplayPolicy = { scope: "current-turn", textRequired: true };

/**
 * Mirrors the pinned `@ai-sdk/deepseek` rule for pre-V4 model ids: `deepseek-chat`,
 * `deepseek-reasoner` and `deepseek-v1` to `deepseek-v3` families. Every other id is treated
 * as V4 or later.
 */
const DEEPSEEK_LEGACY_MODEL_PATTERN =
  /(^|[/.])deepseek-(?:chat|reasoner|v[1-3](?:\.\d+)?)(?=[-/:.]|$)/;

export function isDeepSeekLegacyModel(modelName: string | undefined): boolean {
  return DEEPSEEK_LEGACY_MODEL_PATTERN.test(modelName ?? "");
}

/**
 * vLLM hands each assistant message's `reasoning_content` to the model's chat template, which
 * decides how much of it to render: Qwen3 templates keep only the current tool loop's, and
 * Qwen4 keeps every turn's by default (`preserve_thinking`). Replaying all of it lets the
 * template choose; holding it back renders every earlier turn as having had no thoughts.
 */
const VLLM_POLICY: ReasoningReplayPolicy = { scope: "all-turns", textRequired: true };

/**
 * DeepSeek V4 and later expect `reasoning_content` on every assistant message, so reasoning
 * from earlier turns is replayed. Legacy ids only read it inside the current turn's tool loop.
 */
export function resolveReasoningReplay(
  providerName: string | undefined,
  modelName?: string,
): ReasoningReplayPolicy {
  const normalized = providerName?.toLowerCase();
  if (!normalized) {
    return NO_REPLAY;
  }
  if (PAYLOAD_PROVIDERS.has(normalized)) {
    return { scope: "current-turn", textRequired: false };
  }
  if (normalized === "moonshotai") {
    return MOONSHOT_POLICY;
  }
  if (normalized === "vllm") {
    return VLLM_POLICY;
  }
  if (normalized === "deepseek") {
    return {
      scope: isDeepSeekLegacyModel(modelName) ? "current-turn" : "all-turns",
      textRequired: true,
    };
  }
  return NO_REPLAY;
}

/**
 * Index of the last user message that starts a turn, or -1. An ephemeral nudge (context, budget,
 * cost, time pressure) rides as a trailing user message but does not start a new turn: counting
 * it would put every assistant message of the in-flight tool loop before the turn and drop its
 * reasoning from a `current-turn` replay.
 */
export function currentTurnStartIndex(
  messages: ReadonlyArray<{ readonly role: string; readonly kind?: string }>,
): number {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
    const message = messages[messageIndex];
    if (message?.role === "user" && message.kind !== "ephemeral") {
      return messageIndex;
    }
  }
  return -1;
}

/**
 * Indices of the assistant messages whose stored reasoning a request to `providerName` replays.
 * Request conversion and context accounting both read this, so the tokens Jazz budgets for are
 * the tokens it sends.
 */
export function replayedReasoningMessageIndices(
  messages: ReadonlyArray<{ readonly role: string; readonly kind?: string }>,
  providerName: string | undefined,
  modelName: string | undefined,
): ReadonlySet<number> {
  const policy = resolveReasoningReplay(providerName, modelName);
  const indices = new Set<number>();
  if (policy.scope === "none") {
    return indices;
  }
  const turnStart = policy.scope === "current-turn" ? currentTurnStartIndex(messages) : -1;
  for (let messageIndex = turnStart + 1; messageIndex < messages.length; messageIndex++) {
    if (messages[messageIndex]?.role === "assistant") {
      indices.add(messageIndex);
    }
  }
  return indices;
}

/**
 * The reasoning text of a message's stored parts that `providerName` produced: the text a replay
 * to that provider sends. Parts from another provider are never replayed to this one.
 */
export function replayableReasoningText(
  message: { readonly reasoning_parts?: ReadonlyArray<StoredReasoningPart> },
  providerName: string,
): string {
  const parts = message.reasoning_parts;
  if (!Array.isArray(parts)) {
    return "";
  }
  const normalizedProviderName = providerName.toLowerCase();
  let text = "";
  for (const part of parts as ReadonlyArray<unknown>) {
    if (typeof part !== "object" || part === null) {
      continue;
    }
    const { provider, text: partText } = part as Record<string, unknown>;
    if (
      typeof provider === "string" &&
      provider.toLowerCase() === normalizedProviderName &&
      typeof partText === "string"
    ) {
      text += partText;
    }
  }
  return text;
}
