/**
 * Implements `LLMService` on top of Vercel's AI SDK: wires each supported provider's SDK
 * package to a common `ChatCompletionOptions`/`StreamEvent` interface, including streaming,
 * tool calls, attachments, and reasoning.
 */

import { createAlibaba, type AlibabaLanguageModelOptions } from "@ai-sdk/alibaba";
import { anthropic, createAnthropic, type AnthropicProviderOptions } from "@ai-sdk/anthropic";
import { createCerebras } from "@ai-sdk/cerebras";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createFireworks, type FireworksLanguageModelOptions } from "@ai-sdk/fireworks";
import {
  createGoogleGenerativeAI,
  google,
  type GoogleGenerativeAIProviderOptions,
} from "@ai-sdk/google";
import { createGroq, groq } from "@ai-sdk/groq";
import { createMistral } from "@ai-sdk/mistral";
import { createMoonshotAI, type MoonshotAILanguageModelOptions } from "@ai-sdk/moonshotai";
import { createOpenAI, openai, type OpenAIResponsesProviderOptions } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createProviderDefinedToolFactory } from "@ai-sdk/provider-utils";
import { createTogetherAI } from "@ai-sdk/togetherai";
import { createXai, xai, type XaiResponsesProviderOptions } from "@ai-sdk/xai";
import {
  relaxToolArguments,
  type ArgumentRelaxation,
} from "@jazz/core/agent/tools/argument-tolerance";
import { resolveWebSearchRoute } from "@jazz/core/agent/tools/web-search-route";
import { AI_SDK_MAX_RETRIES } from "@jazz/core/constants/agent";
import {
  isLocalServerProvider,
  type LocalServerProvider,
} from "@jazz/core/constants/local-providers";
import {
  AVAILABLE_PROVIDERS,
  OPENROUTER_GATEWAY_MODELS,
  ORCAROUTER_GATEWAY_MODELS,
  type ProviderName,
} from "@jazz/core/constants/models";
import { AgentConfigServiceTag, type AgentConfigService } from "@jazz/core/interfaces/agent-config";
import {
  LLMServiceTag,
  type LLMService,
  type LlamaCppServerModel,
  type OllamaShowExtras,
} from "@jazz/core/interfaces/llm";
import { LoggerServiceTag, type LoggerService } from "@jazz/core/interfaces/logger";
import { contentWithRecalledMemories } from "@jazz/core/memory/recall";
import { LLM_PROVIDER_ENV_VARS, llmProviderApiKeyFromEnv } from "@jazz/core/secrets/registry";
import type {
  ChatCompletionOptions,
  ChatCompletionResponse,
  LLMConfig,
  LLMProvider,
  LLMProviderListItem,
  ModelInfo,
  StreamEvent,
  StreamingResult,
} from "@jazz/core/types";
import {
  describeAttachment,
  inlineAttachmentMessageIndices,
  type MessageAttachment,
} from "@jazz/core/types/attachment";
import { toFinishReason } from "@jazz/core/types/chat";
import type { WebSearchConfig } from "@jazz/core/types/config";
import {
  LLMAuthenticationError,
  LLMConfigurationError,
  type LLMError,
} from "@jazz/core/types/errors";
import type { JsonValue, RecalledMemory } from "@jazz/core/types/message";
import {
  CAPABILITY_REASONING_EFFORTS,
  clampReasoningSelection,
  type CapabilityReasoningEffort,
  type ReasoningControlSurface,
  type ReasoningSelection,
} from "@jazz/core/types/model-capabilities";
import {
  replayedReasoningMessageIndices,
  resolveReasoningReplay,
} from "@jazz/core/types/reasoning-replay";
import { toError } from "@jazz/core/utils/errors";
import { isRecord } from "@jazz/core/utils/is-record";
import { safeParseJson } from "@jazz/core/utils/json";
import { convertToLLMError, errorCauseChainNames } from "@jazz/core/utils/llm-error";
import { ensureObjectSchemaType } from "@jazz/core/utils/mcp-schema-converter";
import { createDeferred } from "@jazz/core/utils/promise";
import {
  configuredProviderApiKey,
  formatProviderDisplayName,
  isChatGPTSignedIn,
  isClaudeCodeEnabled,
  unknownProviderMessage,
} from "@jazz/core/utils/provider-model";
import { sanitize } from "@jazz/core/utils/string";
import { compactToolJsonSchema } from "@jazz/core/utils/tool-json-schema";
import {
  createOpenRouter,
  openrouter as openrouterDefaultInstance,
  type OpenRouterChatSettings,
  type OpenRouterProviderOptions,
  type OpenRouterProviderSettings,
} from "@openrouter/ai-sdk-provider";
import {
  createGateway,
  generateText,
  Output,
  streamText,
  jsonSchema,
  NoSuchProviderError,
  tool,
  type LanguageModel,
  type FilePart,
  type JSONSchema7,
  type ModelMessage,
  type SystemModelMessage,
  type ToolCallPart,
  type ToolModelMessage,
  type ToolSet,
  type TypedToolCall,
  zodSchema,
} from "ai";
import { claudeCode } from "ai-sdk-provider-claude-code";
import { Cause, Chunk, Duration, Effect, Exit, Layer, Option, Queue, Stream } from "effect";
import { createOllama } from "ollama-ai-provider-v2";
import shortUUID from "short-uuid";
import { createMinimax } from "vercel-minimax-ai-provider";
import { createZhipu } from "zhipu-ai-provider";
import { z } from "zod";
import rootPackageJson from "../../../../package.json";
import { normalizeAnthropicToolSchema } from "./anthropic-tool-schema";
import { resolveAttachments, type ResolvedAttachments } from "./attachment-resolver";
import {
  CHATGPT_CODEX_BASE_URL,
  CHATGPT_SIGN_IN_REQUIRED_MESSAGE,
  createChatGPTFetch,
} from "./chatgpt";
import {
  CLAUDE_CODE_SETUP_REQUIRED_MESSAGE,
  bridgeJazzTools,
  isBridgedToolName,
  resolveClaudeCodeBinary,
} from "./claude-code";
import { saveModelGeneratedFiles } from "./generated-files";
import type { GoldenRecorder } from "./golden/fixture";
import { goldenRecorderFromEnv, summarizeRequest } from "./golden/record-env";
import { generateImageCompletion, isImageEndpointModel } from "./image-generation";
import { llmFetch, requestHost } from "./llm-fetch";
import {
  resolveModelCapabilities,
  type ResolvedModelCapabilities,
} from "./model-capabilities/resolver";
import {
  fetchLlamaCppServerModel,
  fetchOllamaModelDetails,
  fetchSglangServerModel,
  fetchVllmServerModel,
  listModelsForProvider,
} from "./model-fetcher";
import {
  PROVIDER_MODELS,
  resolveLocalProviderBaseUrl,
  resolveOllamaRequestBaseUrl,
} from "./models";
import { selectParser } from "./reasoning";
import { extractReasoningParts } from "./reasoning-parts";
import { usageCostUSD, routerBilledCostUSD } from "./router-cost";
import {
  FIRST_CONTENT_TIMEOUT_MS,
  resolveStreamIdleTimeoutMs,
  StreamProcessor,
  type StreamTextResult,
} from "./stream-processor";
import {
  hasToolCallIdentity,
  malformedToolCallError,
  SDK_STOP_CONDITIONS,
  toJazzToolCall,
} from "./tool-call-parts";

/** Diagnostic fields from provider errors that cannot contain request or response content. */
export function safeLLMErrorMetadata(
  error: unknown,
  provider: ProviderName,
  errorType: string,
): Record<string, unknown> {
  const metadata: Record<string, unknown> = { provider, errorType };
  if (error !== null && typeof error === "object") {
    try {
      const record = error as Record<string, unknown>;
      const status = record["status"] ?? record["statusCode"];
      if (
        typeof status === "number" &&
        Number.isInteger(status) &&
        status >= 100 &&
        status <= 599
      ) {
        metadata["statusCode"] = status;
      }
      const causeChain = errorCauseChainNames(error);
      if (causeChain.length > 0) {
        metadata["errorChain"] = causeChain;
      }
    } catch {
      return metadata;
    }
  }
  return metadata;
}

/** DelayedPromise fields on streamText results reject when the stream fails. */
const STREAM_TEXT_PROMISE_FIELDS = [
  "content",
  "text",
  "reasoning",
  "reasoningText",
  "files",
  "sources",
  "toolCalls",
  "staticToolCalls",
  "dynamicToolCalls",
  "staticToolResults",
  "dynamicToolResults",
  "toolResults",
  "finishReason",
  "rawFinishReason",
  "usage",
  "totalUsage",
  "warnings",
  "steps",
  "request",
  "response",
  "providerMetadata",
  "experimental_output",
  "output",
] as const;

/**
 * Feeds one `StreamProcessor` emission into the stream's queue: a chunk is offered,
 * `Option.none()` ends the stream and `Option.some(error)` fails it.
 */
function emitToQueue(
  queue: Queue.Queue<StreamEvent, LLMError | Cause.Done>,
  effect: Effect.Effect<Chunk.Chunk<StreamEvent>, Option.Option<LLMError>>,
): void {
  const exit = Effect.runSyncExit(effect);
  if (Exit.isSuccess(exit)) {
    Queue.offerAllUnsafe(queue, Chunk.toArray(exit.value));
    return;
  }
  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isNone(failure)) {
    Queue.failCauseUnsafe(queue, Cause.die(Cause.squash(exit.cause)));
    return;
  }
  if (Option.isSome(failure.value)) {
    Queue.failCauseUnsafe(queue, Cause.fail(failure.value.value));
    return;
  }
  Queue.endUnsafe(queue);
}

function suppressStreamTextUnhandledRejections(result: StreamTextResult): void {
  for (const field of STREAM_TEXT_PROMISE_FIELDS) {
    const value: unknown = Reflect.get(result, field);
    if (value != null && typeof (value as { then?: unknown }).then === "function") {
      void Promise.resolve(value).catch(() => {});
    }
  }
}

interface AISDKConfig {
  llmConfig?: LLMConfig;
  webSearchConfig?: WebSearchConfig;
}

export function mergeProviderOverridesIntoLLMConfig(
  baseLLMConfig: LLMConfig | undefined,
  overrides: {
    readonly providerApiKeys?: ChatCompletionOptions["providerApiKeys"];
    readonly providerBaseUrls?: ChatCompletionOptions["providerBaseUrls"];
  },
): LLMConfig | undefined {
  const fieldsByOverride = [
    ["api_key", overrides.providerApiKeys],
    ["base_url", overrides.providerBaseUrls],
  ] as const;
  if (
    fieldsByOverride.every(([, byProvider]) => !byProvider || Object.keys(byProvider).length === 0)
  ) {
    return baseLLMConfig;
  }

  const merged: Record<string, unknown> = { ...(baseLLMConfig ?? {}) };
  for (const [field, byProvider] of fieldsByOverride) {
    for (const [provider, value] of Object.entries(byProvider ?? {})) {
      if (typeof value !== "string" || value.length === 0) {
        continue;
      }
      const existingProviderConfig =
        merged[provider] && typeof merged[provider] === "object"
          ? (merged[provider] as Record<string, unknown>)
          : {};
      merged[provider] = {
        ...existingProviderConfig,
        [field]: value,
      };
    }
  }

  return merged;
}

function parseToolArguments(input: string): Record<string, unknown> {
  const parsed = safeParseJson<Record<string, unknown>>(input);
  return Option.match(parsed, {
    onNone: () => ({}),
    onSome: (value) => (value && typeof value === "object" ? value : {}),
  });
}

function toAISDKToolChoice(
  toolChoice: ChatCompletionOptions["toolChoice"],
): AISDKToolChoice | undefined {
  if (!toolChoice) {
    return undefined;
  }
  if (toolChoice === "auto" || toolChoice === "none") {
    return toolChoice;
  }

  return {
    type: "tool",
    toolName: toolChoice.function.name,
  };
}

/**
 * Whether a request to this model carries tools. Gateway meta-models (such as
 * `openrouter/free`) route to various underlying models and always get them.
 * Otherwise the resolved capability decides; the resolver already assumes tool
 * support for a cloud model nothing describes, so `undefined` here means a
 * local server whose model has not reported it.
 */
function modelTakesTools(modelId: string, capabilities: ResolvedModelCapabilities): boolean {
  const isGatewayModel =
    OPENROUTER_GATEWAY_MODELS.has(modelId) || ORCAROUTER_GATEWAY_MODELS.has(modelId);
  return isGatewayModel || (capabilities.supportsTools ?? false);
}

function buildToolConfig(
  supportsTools: boolean,
  tools: ChatCompletionOptions["tools"],
  toolChoice: ChatCompletionOptions["toolChoice"],
): {
  tools: ChatCompletionOptions["tools"] | undefined;
  toolChoice: AISDKToolChoice | undefined;
  toolsDisabled: boolean;
} {
  if (!tools || tools.length === 0 || !supportsTools) {
    return {
      tools: undefined,
      toolChoice: undefined,
      toolsDisabled: !!tools && tools.length > 0 && !supportsTools,
    };
  }

  return {
    tools,
    toolChoice: toAISDKToolChoice(toolChoice),
    toolsDisabled: false,
  };
}

/**
 * File parts for a message's attachments, plus text notes for any that could not be sent.
 *
 * Both halves matter. The parts are what the model sees; the notes are what stops it from
 * inventing the contents of something it never received.
 */
function buildAttachmentParts(
  attachments: ReadonlyArray<MessageAttachment> | undefined,
  resolved: ResolvedAttachments | undefined,
  inlineAllowed: boolean,
): { parts: FilePart[]; notes: string[] } {
  if (attachments === undefined || attachments.length === 0) {
    return { parts: [], notes: [] };
  }

  const parts: FilePart[] = [];
  const notes: string[] = [];

  for (const attachment of attachments) {
    if (!inlineAllowed) {
      notes.push(
        `${describeAttachment(attachment)} was attached earlier in this conversation and is no longer inlined. Read the path again if you need its contents.`,
      );
      continue;
    }

    const payload = resolved?.get(attachment.path);
    if (payload === undefined) {
      notes.push(`${describeAttachment(attachment)} could not be loaded.`);
      continue;
    }
    if (payload.kind === "unavailable") {
      notes.push(`${describeAttachment(attachment)} was not sent: ${payload.reason}`);
      continue;
    }

    parts.push({
      type: "file",
      mediaType: attachment.mediaType,
      filename: attachment.path.split("/").pop() ?? "attachment",
      data: payload.kind === "inline" ? payload.base64 : (payload.reference as FilePart["data"]),
    });
  }

  return { parts, notes };
}

export type ReasoningPartSkipReason =
  "invalid-part" | "invalid-provider" | "invalid-text" | "invalid-provider-options" | "empty-text";

export interface ToCoreMessagesOptions {
  /** Model id, for providers whose reasoning wire format depends on the model generation. */
  readonly modelName?: string;
  /** Called when a stored reasoning part is left out of the request instead of replayed. */
  readonly onReasoningPartSkipped?: (details: {
    readonly messageIndex: number;
    readonly reason: ReasoningPartSkipReason;
  }) => void;
}

/** How many reasoning parts, and how many characters of them, a converted request carries. */
function summarizeReplayedReasoning(messages: ReadonlyArray<ModelMessage>): {
  readonly parts: number;
  readonly characters: number;
} {
  let parts = 0;
  let characters = 0;
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) {
      continue;
    }
    for (const part of message.content) {
      if (part.type === "reasoning") {
        parts += 1;
        characters += part.text.length;
      }
    }
  }
  return { parts, characters };
}

export function toCoreMessages(
  messages: ReadonlyArray<{
    role: "system" | "user" | "assistant" | "tool";
    content: string;
    stablePrefixLength?: number;
    kind?: "summary" | "task" | "continuation" | "ephemeral";
    name?: string;
    tool_call_id?: string;
    tool_calls?: ReadonlyArray<{
      id: string;
      type: "function";
      function: { name: string; arguments: string };
      thought_signature?: string;
    }>;
    reasoning_parts?: ReadonlyArray<{
      text: string;
      provider: string;
      providerOptions?: Record<string, Record<string, JsonValue>>;
    }>;
    attachments?: ReadonlyArray<MessageAttachment>;
    recalledMemories?: ReadonlyArray<RecalledMemory>;
  }>,
  providerName?: ProviderName,
  resolvedAttachments?: ResolvedAttachments,
  conversionOptions?: ToCoreMessagesOptions,
): ModelMessage[] {
  // Aging an attachment out rewrites an earlier message, which moves the prompt-cache
  // breakpoint and costs one cache miss. That happens once per attachment and buys its tokens
  // back on every subsequent turn.
  const inlineAttachmentIndices = inlineAttachmentMessageIndices(messages);

  const normalizedProviderName = providerName?.toLowerCase();
  const reasoningReplay = resolveReasoningReplay(providerName, conversionOptions?.modelName);
  const replayedReasoningIndices = replayedReasoningMessageIndices(
    messages,
    providerName,
    conversionOptions?.modelName,
  );

  const systemSplit = splitSystemPrompt(messages[0], normalizedProviderName);
  let liveSystemMessage: SystemModelMessage | undefined;

  const result = messages.map((message, messageIndex) => {
    const role = message.role;
    const content = sanitize(contentWithRecalledMemories(message));

    if (role === "system") {
      if (messageIndex === 0 && systemSplit !== undefined) {
        liveSystemMessage = { role: "system", content: sanitize(systemSplit.live) };
        return {
          role: "system",
          content: sanitize(systemSplit.stable),
          providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
        } satisfies SystemModelMessage;
      }
      const msg: SystemModelMessage = {
        role: "system",
        content,
      };
      // Enable prompt caching: the system prompt is stable across turns,
      // so caching it gives cost reduction and latency improvement on the cached prefix
      const normalized = providerName?.toLowerCase();
      if (normalized === "anthropic" || normalized === "ai_gateway") {
        (
          msg as SystemModelMessage & { providerOptions?: Record<string, unknown> }
        ).providerOptions = {
          anthropic: { cacheControl: { type: "ephemeral" } },
        };
      } else if (normalized === "openrouter") {
        // OpenRouter supports Anthropic-style prompt caching via its own providerOptions.
        // When routing to Anthropic models (e.g., anthropic/claude-*), this enables cache hits
        // on the system prompt, reducing cost and latency.
        (
          msg as SystemModelMessage & { providerOptions?: Record<string, unknown> }
        ).providerOptions = {
          openrouter: { cacheControl: { type: "ephemeral" } },
        };
      }
      return msg;
    }

    if (role === "user") {
      // Attachments are emitted as AI SDK `FilePart`s, which is the one shape that covers every
      // modality: `mediaType` carries image/pdf/audio/video alike and each provider maps it to
      // its own wire format. (`ImagePart` exists but is deprecated, and would only handle one
      // of the four.)
      const attachmentParts = buildAttachmentParts(
        message.attachments,
        resolvedAttachments,
        inlineAttachmentIndices.has(messageIndex),
      );
      if (attachmentParts.parts.length === 0 && attachmentParts.notes.length === 0) {
        return {
          role: "user" as const,
          content,
        };
      }

      // Unresolvable attachments become text so the model learns the file existed and could not
      // be read. Dropping them silently is the one behaviour to avoid: a model told nothing
      // about a promised screenshot will describe one it never saw.
      const textSegments = [content, ...attachmentParts.notes].filter(
        (segment) => segment.length > 0,
      );
      const userContent: Array<{ type: "text"; text: string } | FilePart> = [];
      if (textSegments.length > 0) {
        userContent.push({ type: "text", text: textSegments.join("\n\n") });
      }
      userContent.push(...attachmentParts.parts);

      return {
        role: "user" as const,
        content: userContent,
      };
    }

    if (role === "assistant") {
      const contentParts: Array<
        | { type: "text"; text: string }
        | {
            type: "reasoning";
            text: string;
            providerOptions?: Record<string, Record<string, JsonValue>>;
          }
        | ToolCallPart
      > = [];

      if (
        Array.isArray(message.reasoning_parts) &&
        normalizedProviderName &&
        replayedReasoningIndices.has(messageIndex)
      ) {
        const skip = (reason: ReasoningPartSkipReason) =>
          conversionOptions?.onReasoningPartSkipped?.({ messageIndex, reason });
        for (const storedPart of message.reasoning_parts as ReadonlyArray<unknown>) {
          if (typeof storedPart !== "object" || storedPart === null) {
            skip("invalid-part");
            continue;
          }
          const { provider, text, providerOptions } = storedPart as Record<string, unknown>;
          if (typeof provider !== "string") {
            skip("invalid-provider");
            continue;
          }
          if (provider.toLowerCase() !== normalizedProviderName) {
            continue;
          }
          if (typeof text !== "string") {
            skip("invalid-text");
            continue;
          }
          if (reasoningReplay.textRequired && text.length === 0) {
            skip("empty-text");
            continue;
          }
          const hasProviderOptions = providerOptions !== undefined && providerOptions !== null;
          if (hasProviderOptions && typeof providerOptions !== "object") {
            skip("invalid-provider-options");
            continue;
          }
          contentParts.push({
            type: "reasoning",
            text,
            ...(hasProviderOptions
              ? { providerOptions: providerOptions as Record<string, Record<string, JsonValue>> }
              : {}),
          });
        }
      }

      if (content && content.length > 0) {
        contentParts.push({ type: "text", text: content });
      }

      if (message.tool_calls && message.tool_calls.length > 0) {
        for (const tc of message.tool_calls) {
          const toolArgs = sanitize(tc.function.arguments);
          const toolCallPart: ToolCallPart = {
            type: "tool-call",
            toolCallId: tc.id,
            toolName: tc.function.name,
            input: parseToolArguments(toolArgs),
          };

          // Preserve thought_signature for Google/Gemini models
          // The AI SDK expects it in providerOptions.google.thoughtSignature format
          if (tc.thought_signature) {
            toolCallPart.providerOptions = {
              google: {
                thoughtSignature: tc.thought_signature,
              },
            };
          }

          contentParts.push(toolCallPart);
        }
      }

      return { role: "assistant" as const, content: contentParts };
    }

    if (role === "tool") {
      const contentParts: ToolModelMessage["content"] = [];

      contentParts.push({
        type: "tool-result",
        toolCallId: message.tool_call_id ?? "",
        toolName: message.name ?? "tool",
        output: { type: "text", value: content },
      });

      return { role: "tool" as const, content: contentParts };
    }

    // Fallback - should not reach here
    throw new Error(`Unsupported message role: ${String(role)}`);
  });

  // The last message may be a per-turn ephemeral nudge (context/budget pressure) whose text
  // changes every turn. Landing the conversation cache breakpoint on it would spend the
  // incremental cache write on content guaranteed to miss next turn, so target the last
  // persisted (non-ephemeral) message instead; the nudge rides as a cheap uncached suffix.
  let breakpointIndex = result.length - 1;
  while (breakpointIndex > 0 && messages[breakpointIndex]?.kind === "ephemeral") {
    breakpointIndex--;
  }

  const converted = applyConversationCacheBreakpoint(
    result,
    normalizedProviderName,
    breakpointIndex,
  );
  // An empty system prompt means "send none", which is what a fixed-prompt companion asks for:
  // some single-task models answer garbage once any long instruction precedes their input.
  // The system prompt is only ever the first message, so ordinary requests skip this, and it is
  // dropped last so the breakpoint index above still lines up with `messages`.
  if (liveSystemMessage !== undefined) {
    return [converted[0]!, liveSystemMessage, ...converted.slice(1)];
  }
  const first = converted[0];
  return first?.role === "system" && first.content.trim() === "" ? converted.slice(1) : converted;
}

/**
 * Providers whose requests carry the system prompt as two blocks, the first ending at a cache
 * breakpoint. OpenRouter and the AI gateway route to arbitrary models, some of which reject a
 * second system message, so they keep the single prompt and its own breakpoint.
 */
const SPLIT_SYSTEM_PROMPT_PROVIDERS = new Set(["anthropic"]);

/**
 * Cut a system prompt at its stable prefix so the part that changes between turns can follow the
 * cache breakpoint instead of invalidating it. `stable + live` is the original prompt. Returns
 * undefined, meaning send one message, when the provider does not take a split or the recorded
 * prefix no longer fits the content.
 */
function splitSystemPrompt(
  message: { role: string; content: string; stablePrefixLength?: number } | undefined,
  providerName: string | undefined,
): { stable: string; live: string } | undefined {
  if (
    message?.role !== "system" ||
    message.stablePrefixLength === undefined ||
    providerName === undefined ||
    !SPLIT_SYSTEM_PROMPT_PROVIDERS.has(providerName)
  ) {
    return undefined;
  }
  const prefixLength = message.stablePrefixLength;
  if (
    !Number.isInteger(prefixLength) ||
    prefixLength <= 0 ||
    prefixLength >= message.content.length
  ) {
    return undefined;
  }
  const stable = message.content.slice(0, prefixLength);
  const live = message.content.slice(prefixLength);
  if (stable.trim() === "" || live.trim() === "") {
    return undefined;
  }
  return { stable, live };
}

/**
 * Put a cache breakpoint on the last function tool so the tool definitions cache on their own.
 * Anthropic orders a request tools, system, messages, so a changed system prompt would otherwise
 * invalidate the tools too. Only the Anthropic provider reads a breakpoint from a tool: the
 * OpenRouter provider drops tool-level options and the gateway's handling is not verified.
 */
export function applyToolsCacheBreakpoint(tools: ToolSet, providerName: string): ToolSet {
  if (providerName !== "anthropic") {
    return tools;
  }
  const names = Object.keys(tools);
  let lastFunctionToolName: string | undefined;
  for (let index = names.length - 1; index >= 0; index--) {
    const name = names[index]!;
    if (tools[name]?.type !== "provider") {
      lastFunctionToolName = name;
      break;
    }
  }
  if (lastFunctionToolName === undefined) {
    return tools;
  }
  const target = tools[lastFunctionToolName]!;
  const existing = target.providerOptions ?? {};
  return {
    ...tools,
    [lastFunctionToolName]: {
      ...target,
      providerOptions: {
        ...existing,
        anthropic: { ...existing["anthropic"], cacheControl: { type: "ephemeral" } },
      },
    },
  };
}

const PREFIX_CACHE_PROVIDERS = new Set(["anthropic", "ai_gateway", "openrouter"]);

function cacheControlProviderOptions(provider: string): Record<string, unknown> {
  if (provider === "openrouter") {
    return { openrouter: { cacheControl: { type: "ephemeral" } } };
  }
  return { anthropic: { cacheControl: { type: "ephemeral" } } };
}

/**
 * Cache the growing conversation prefix, not just the system prompt.
 *
 * Anthropic-style providers honour a breakpoint on the last content part:
 * the next turn reuses everything up to that point at cache-read prices.
 * Rewriting an earlier message (offload, compaction) is one cache miss,
 * then the new prefix is stable again.
 *
 * `targetIndex` selects which message carries the breakpoint (default: the last).
 * Callers point it at the last persisted message so a trailing ephemeral nudge —
 * whose text changes every turn — does not become the cached boundary.
 */
export function applyConversationCacheBreakpoint(
  messages: ModelMessage[],
  providerName: string | undefined,
  targetIndex: number = messages.length - 1,
): ModelMessage[] {
  if (!providerName || !PREFIX_CACHE_PROVIDERS.has(providerName)) {
    return messages;
  }
  if (messages.length < 2) {
    return messages;
  }

  if (targetIndex < 1 || targetIndex > messages.length - 1) {
    return messages;
  }
  const target = messages[targetIndex];
  if (!target || target.role === "system") {
    return messages;
  }

  const cache = cacheControlProviderOptions(providerName);
  const content = target.content;

  if (typeof content === "string") {
    const next = messages.slice();
    next[targetIndex] = {
      ...target,
      content: [{ type: "text", text: content, providerOptions: cache }],
    } as ModelMessage;
    return next;
  }

  if (!Array.isArray(content) || content.length === 0) {
    return messages;
  }

  const parts = content.slice();
  const lastPart = parts[parts.length - 1];
  if (lastPart === undefined || typeof lastPart !== "object") {
    return messages;
  }

  const existing =
    "providerOptions" in lastPart &&
    lastPart.providerOptions &&
    typeof lastPart.providerOptions === "object"
      ? lastPart.providerOptions
      : {};
  parts[parts.length - 1] = {
    ...lastPart,
    providerOptions: { ...existing, ...cache },
  } as (typeof parts)[number];

  const next = messages.slice();
  next[targetIndex] = { ...target, content: parts } as ModelMessage;
  return next;
}

type ModelName = string;
type ProviderOptions = NonNullable<Parameters<typeof generateText>[0]["providerOptions"]>;
type AISDKToolChoice = Parameters<typeof generateText>[0]["toolChoice"];

interface XaiWebSearchConfig {
  allowedDomains?: string[];
  excludedDomains?: string[];
  enableImageSearch?: boolean;
  enableImageUnderstanding?: boolean;
}

interface XaiProviderWithTools {
  tools?: {
    webSearch?: (config?: XaiWebSearchConfig) => ToolSet[string];
  };
}

/**
 * Get provider-native web search tool if supported by the provider
 * Returns the tool instance or null if not supported
 */
export function getProviderNativeWebSearchTool(
  providerName: ProviderName,
  logger?: LoggerService,
): ToolSet[string] | null {
  const normalizedProvider = providerName.toLowerCase();

  try {
    switch (normalizedProvider) {
      // The ChatGPT backend serves the same hosted web search as the OpenAI API.
      case "openai":
      case "chatgpt": {
        const openaiWithTools = openai as typeof openai & {
          tools?: {
            webSearch?: (config?: {
              externalWebAccess?: boolean;
              searchContextSize?: string;
            }) => ToolSet[string];
          };
        };
        if (typeof openaiWithTools.tools?.webSearch === "function") {
          return openaiWithTools.tools.webSearch({
            externalWebAccess: true,
            searchContextSize: "high",
          });
        }
        return null;
      }
      case "anthropic": {
        const anthropicWithTools = anthropic as typeof anthropic & {
          tools?: { webSearch_20250305?: (config?: { maxUses?: number }) => ToolSet[string] };
        };
        if (typeof anthropicWithTools.tools?.webSearch_20250305 === "function") {
          return anthropicWithTools.tools.webSearch_20250305({
            maxUses: 5,
          });
        }
        return null;
      }
      case "google": {
        const googleWithTools = google as typeof google & {
          tools?: { googleSearch?: (config?: Record<string, unknown>) => ToolSet[string] };
        };
        if (typeof googleWithTools.tools?.googleSearch === "function") {
          return googleWithTools.tools.googleSearch({});
        }
        return null;
      }
      case "xai": {
        const xaiWithTools = xai as typeof xai & XaiProviderWithTools;
        if (typeof xaiWithTools.tools?.webSearch === "function") {
          return xaiWithTools.tools.webSearch({});
        }
        return null;
      }
      case "groq": {
        const groqWithTools = groq as typeof groq & {
          tools?: { browserSearch?: (config?: Record<string, unknown>) => ToolSet[string] };
        };
        if (typeof groqWithTools.tools?.browserSearch === "function") {
          return groqWithTools.tools.browserSearch({});
        }
        return null;
      }
      case "openrouter": {
        if (typeof openrouterDefaultInstance.tools?.webSearch === "function") {
          return openrouterDefaultInstance.tools.webSearch({});
        }
        return null;
      }
      default:
        return null;
    }
  } catch {
    if (logger) {
      Effect.runFork(
        logger.warn("Provider-native web search unavailable", {
          provider: providerName,
          errorType: "native_tool_unavailable",
        }),
      );
    }
    return null;
  }
}

const openrouterWebFetchTool = createProviderDefinedToolFactory<unknown, Record<string, never>>({
  id: "openrouter.web_fetch",
  inputSchema: z.object({
    url: z.url().describe("The URL to fetch content from"),
  }),
});

/**
 * Get provider-native web fetch tool if supported by the provider.
 * Currently only OpenRouter supports server-side web fetch.
 */
function getProviderNativeWebFetchTool(providerName: ProviderName): ToolSet[string] | null {
  if (providerName.toLowerCase() === "openrouter") {
    return openrouterWebFetchTool({});
  }
  return null;
}

/**
 * Check if a provider supports native web search
 * This is exposed via LLMService for CLI logic
 */
function checkProviderNativeWebSearchSupport(
  providerName: ProviderName,
  logger?: LoggerService,
): boolean {
  return getProviderNativeWebSearchTool(providerName, logger) !== null;
}

/**
 * Extract all configured providers from LLMConfig with their API keys
 */
/**
 * Environment variable names for each provider's API key.
 * Used as a fallback when no key is configured in the config file.
 */
const PROVIDER_ENV_VARS = LLM_PROVIDER_ENV_VARS;

function getConfiguredProviders(
  llmConfig?: LLMConfig,
): { name: ProviderName; apiKey: string; displayName?: string }[] {
  const providers: { name: ProviderName; apiKey: string; displayName?: string }[] = [];
  const addedProviders = new Set<string>();

  if (llmConfig) {
    if (llmConfig.ai_gateway?.api_key) {
      providers.push({
        name: "ai_gateway",
        displayName: "ai gateway",
        apiKey: llmConfig.ai_gateway.api_key,
      });
      addedProviders.add("ai_gateway");
    }
    if (llmConfig.aiapi_network?.api_key) {
      providers.push({ name: "aiapi_network", apiKey: llmConfig.aiapi_network.api_key });
      addedProviders.add("aiapi_network");
    }
    if (llmConfig.alibaba?.api_key) {
      providers.push({ name: "alibaba", apiKey: llmConfig.alibaba.api_key });
      addedProviders.add("alibaba");
    }
    if (llmConfig.anthropic?.api_key) {
      providers.push({ name: "anthropic", apiKey: llmConfig.anthropic.api_key });
      addedProviders.add("anthropic");
    }
    if (isChatGPTSignedIn(llmConfig)) {
      providers.push({ name: "chatgpt", apiKey: "" });
      addedProviders.add("chatgpt");
    }
    if (isClaudeCodeEnabled(llmConfig)) {
      providers.push({ name: "claude_code", apiKey: "" });
      addedProviders.add("claude_code");
    }
    if (llmConfig.cerebras?.api_key) {
      providers.push({ name: "cerebras", apiKey: llmConfig.cerebras.api_key });
      addedProviders.add("cerebras");
    }
    if (llmConfig.deepseek?.api_key) {
      providers.push({ name: "deepseek", apiKey: llmConfig.deepseek.api_key });
      addedProviders.add("deepseek");
    }
    if (llmConfig.fireworks?.api_key) {
      providers.push({ name: "fireworks", apiKey: llmConfig.fireworks.api_key });
      addedProviders.add("fireworks");
    }
    if (llmConfig.gemini?.api_key) {
      providers.push({ name: "gemini", apiKey: llmConfig.gemini.api_key });
      addedProviders.add("gemini");
    }
    if (llmConfig.groq?.api_key) {
      providers.push({ name: "groq", apiKey: llmConfig.groq.api_key });
      addedProviders.add("groq");
    }
    if (llmConfig.martllm?.api_key) {
      providers.push({ name: "martllm", apiKey: llmConfig.martllm.api_key });
      addedProviders.add("martllm");
    }
    if (llmConfig.minimax?.api_key) {
      providers.push({ name: "minimax", apiKey: llmConfig.minimax.api_key });
      addedProviders.add("minimax");
    }
    if (llmConfig.mistral?.api_key) {
      providers.push({ name: "mistral", apiKey: llmConfig.mistral.api_key });
      addedProviders.add("mistral");
    }
    if (llmConfig.moonshotai?.api_key) {
      providers.push({ name: "moonshotai", apiKey: llmConfig.moonshotai.api_key });
      addedProviders.add("moonshotai");
    }
    if (llmConfig.nodecode?.api_key) {
      providers.push({ name: "nodecode", apiKey: llmConfig.nodecode.api_key });
      addedProviders.add("nodecode");
    }
    if (llmConfig.nvidia?.api_key) {
      providers.push({ name: "nvidia", apiKey: llmConfig.nvidia.api_key });
      addedProviders.add("nvidia");
    }
    if (llmConfig.openai?.api_key) {
      providers.push({ name: "openai", apiKey: llmConfig.openai.api_key });
      addedProviders.add("openai");
    }
    if (llmConfig.openrouter?.api_key) {
      providers.push({ name: "openrouter", apiKey: llmConfig.openrouter.api_key });
      addedProviders.add("openrouter");
    }
    if (llmConfig.orcarouter?.api_key) {
      providers.push({ name: "orcarouter", apiKey: llmConfig.orcarouter.api_key });
      addedProviders.add("orcarouter");
    }
    if (llmConfig.refuseless?.api_key) {
      providers.push({ name: "refuseless", apiKey: llmConfig.refuseless.api_key });
      addedProviders.add("refuseless");
    }
    if (llmConfig.togetherai?.api_key) {
      providers.push({ name: "togetherai", apiKey: llmConfig.togetherai.api_key });
      addedProviders.add("togetherai");
    }
    if (llmConfig.trustedrouter?.api_key) {
      providers.push({ name: "trustedrouter", apiKey: llmConfig.trustedrouter.api_key });
      addedProviders.add("trustedrouter");
    }
    if (llmConfig.xai?.api_key) {
      providers.push({ name: "xai", apiKey: llmConfig.xai.api_key });
      addedProviders.add("xai");
    }
    if (llmConfig.zhipuai?.api_key) {
      providers.push({ name: "zhipuai", apiKey: llmConfig.zhipuai.api_key });
      addedProviders.add("zhipuai");
    }
  }

  // Fallback: check environment variables for providers not yet configured
  for (const providerName of Object.keys(PROVIDER_ENV_VARS)) {
    if (!addedProviders.has(providerName)) {
      const envKey = llmProviderApiKeyFromEnv(providerName);
      if (envKey) {
        providers.push({ name: providerName as ProviderName, apiKey: envKey });
        addedProviders.add(providerName);
      }
    }
  }

  // Local-server providers are always available (no API key required)
  if (!addedProviders.has("ollama")) {
    providers.push({ name: "ollama", apiKey: llmConfig?.ollama?.api_key ?? "" });
  }
  if (!addedProviders.has("llamacpp")) {
    providers.push({ name: "llamacpp", apiKey: llmConfig?.llamacpp?.api_key ?? "" });
  }
  if (!addedProviders.has("vllm")) {
    providers.push({ name: "vllm", apiKey: llmConfig?.vllm?.api_key ?? "" });
  }
  if (!addedProviders.has("sglang")) {
    providers.push({ name: "sglang", apiKey: llmConfig?.sglang?.api_key ?? "" });
  }

  return providers;
}

/** The property a non-object output schema is carried under; see {@link providerOutputSchema}. */
const WRAPPED_OUTPUT_KEY = "result";

/**
 * The schema to send for structured output. Providers' strict modes (OpenAI's among them)
 * require an object at the root, so a union or any other non-object schema is sent as the
 * single property of an object and unwrapped from the result.
 */
function providerOutputSchema(schema: z.ZodTypeAny): {
  schema: ReturnType<typeof jsonSchema>;
  wrapped: boolean;
} {
  const wrapped = !(schema instanceof z.ZodObject);
  const objectSchema = wrapped ? z.object({ [WRAPPED_OUTPUT_KEY]: schema }) : schema;
  return {
    schema: jsonSchema(
      compactToolJsonSchema(
        unionsAsAnyOf(z.toJSONSchema(objectSchema) as Record<string, unknown>),
      ) as JSONSchema7,
      {
        validate: (value) => {
          const parsed = objectSchema.safeParse(value);
          return parsed.success
            ? { success: true, value: parsed.data }
            : { success: false, error: parsed.error };
        },
      },
    ),
    wrapped,
  };
}

/**
 * Zod writes a discriminated union as `oneOf`, which strict structured-output modes (OpenAI's
 * among them) refuse while accepting `anyOf`. Every union here tells its branches apart by a
 * literal field, so at most one branch can match and the two mean the same.
 */
function unionsAsAnyOf(node: unknown): Record<string, unknown> {
  const rewrite = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(rewrite);
    }
    if (!isRecord(value)) {
      return value;
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key === "oneOf" ? "anyOf" : key,
        rewrite(child),
      ]),
    );
  };
  return rewrite(node) as Record<string, unknown>;
}

/**
 * The parsed structured output as JSON text, or undefined when the model produced none. The
 * SDK's `output` getter throws rather than returning undefined in that case, and the caller
 * falls back to the raw text so its own validation can report what went wrong.
 */
function structuredOutputText(
  result: { readonly output: unknown },
  wrapped: boolean,
): string | undefined {
  try {
    const output = result.output;
    if (output === undefined) {
      return undefined;
    }
    return JSON.stringify(wrapped && isRecord(output) ? output[WRAPPED_OUTPUT_KEY] : output);
  } catch {
    return undefined;
  }
}

/**
 * A provider's API key: the configured one, else its environment variable. Completions and
 * local servers' served-model lookups both use this, so a server that requires a key is
 * reachable for both or for neither.
 */
function resolveProviderApiKey(provider: ProviderName, llmConfig?: LLMConfig): string | undefined {
  return configuredProviderApiKey(llmConfig, provider) ?? llmProviderApiKeyFromEnv(provider);
}

/**
 * Keeps the run to Jazz's own tools: Claude Code would otherwise attach the account's claude.ai
 * connectors and defer a large tool list behind a search tool that Jazz's runs do not have.
 */
const CLAUDE_CODE_ISOLATED_ENV = {
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  ENABLE_TOOL_SEARCH: "false",
} as const;

interface ClaudeCodeBridge {
  readonly tools: NonNullable<ChatCompletionOptions["tools"]>;
  readonly toolHost: NonNullable<ChatCompletionOptions["toolHost"]>;
}

/**
 * Claude Code runs its own tool loop, so Jazz's tools reach it through the host callback and
 * the model, not through the AI SDK's `tools`.
 */
function claudeCodeBridgeFor(
  providerName: ProviderName,
  options: ChatCompletionOptions,
): ClaudeCodeBridge | undefined {
  if (
    providerName !== "claude_code" ||
    options.toolHost === undefined ||
    options.tools === undefined ||
    options.tools.length === 0 ||
    options.toolChoice === "none"
  ) {
    return undefined;
  }
  return { tools: options.tools, toolHost: options.toolHost };
}

function selectModel(
  providerName: ProviderName,
  modelId: ModelName,
  llmConfig?: LLMConfig,
  cache?: Map<string, LanguageModel>,
  claudeCodeBridge?: ClaudeCodeBridge,
): LanguageModel {
  // Check cache first
  const cacheKey = `${providerName}:${modelId}:${buildProviderCacheFingerprint(providerName, llmConfig)}`;
  if (cache?.has(cacheKey)) {
    return cache.get(cacheKey)!;
  }

  let model: LanguageModel;
  const resolveApiKey = (provider: ProviderName) => resolveProviderApiKey(provider, llmConfig);

  switch (providerName) {
    case "openai": {
      const apiKey = resolveApiKey("openai");
      model = createOpenAI({ ...(apiKey ? { apiKey } : {}), fetch: llmFetch })(modelId);
      break;
    }
    case "chatgpt": {
      // The fetch replaces this placeholder with the signed-in account's OAuth token.
      model = createOpenAI({
        apiKey: "chatgpt-oauth",
        baseURL: CHATGPT_CODEX_BASE_URL,
        fetch: createChatGPTFetch({ baseFetch: llmFetch }),
      }).responses(modelId);
      break;
    }
    case "claude_code": {
      const binaryPath = resolveClaudeCodeBinary(llmConfig?.claude_code?.cli_path);
      const bridge =
        claudeCodeBridge === undefined
          ? undefined
          : bridgeJazzTools(claudeCodeBridge.tools, claudeCodeBridge.toolHost);
      model = claudeCode(modelId, {
        ...(binaryPath !== undefined ? { pathToClaudeCodeExecutable: binaryPath } : {}),
        tools: [],
        settingSources: [],
        permissionPrompts: "none",
        persistSession: false,
        strictMcpConfig: true,
        env: CLAUDE_CODE_ISOLATED_ENV,
        ...(bridge ?? {}),
      });
      return model;
    }
    case "anthropic": {
      const apiKey = resolveApiKey("anthropic");
      const workspaceId =
        llmConfig?.anthropic?.workspace_id ?? process.env["ANTHROPIC_WORKSPACE_ID"];
      model = createAnthropic({
        ...(apiKey ? { apiKey } : {}),
        ...(workspaceId ? { headers: { "anthropic-workspace-id": workspaceId } } : {}),
        fetch: llmFetch,
      })(modelId);
      break;
    }
    case "gemini": {
      const apiKey = resolveApiKey("gemini");
      model = createGoogleGenerativeAI({ ...(apiKey ? { apiKey } : {}), fetch: llmFetch })(modelId);
      break;
    }
    case "mistral": {
      const apiKey = resolveApiKey("mistral");
      model = createMistral({ ...(apiKey ? { apiKey } : {}), fetch: llmFetch })(modelId);
      break;
    }
    case "xai": {
      const apiKey = resolveApiKey("xai");
      model = createXai({ ...(apiKey ? { apiKey } : {}), fetch: llmFetch })(modelId);
      break;
    }
    case "deepseek": {
      const apiKey = resolveApiKey("deepseek");
      model = createDeepSeek({ ...(apiKey ? { apiKey } : {}), fetch: llmFetch })(modelId);
      break;
    }
    case "moonshotai": {
      const apiKey = resolveApiKey("moonshotai");
      model = createMoonshotAI({ ...(apiKey ? { apiKey } : {}), fetch: llmFetch })(modelId);
      break;
    }
    case "minimax": {
      const apiKey = resolveApiKey("minimax");
      model = createMinimax({ ...(apiKey ? { apiKey } : {}), fetch: llmFetch })(modelId);
      break;
    }
    case "alibaba": {
      const apiKey = resolveApiKey("alibaba");
      model = createAlibaba({ ...(apiKey ? { apiKey } : {}), fetch: llmFetch })(modelId);
      break;
    }
    case "cerebras": {
      const apiKey = resolveApiKey("cerebras");
      model = createCerebras({ ...(apiKey ? { apiKey } : {}), fetch: llmFetch })(modelId);
      break;
    }
    case "fireworks": {
      const apiKey = resolveApiKey("fireworks");
      model = createFireworks({ ...(apiKey ? { apiKey } : {}), fetch: llmFetch })(modelId);
      break;
    }
    case "togetherai": {
      const apiKey = resolveApiKey("togetherai");
      model = createTogetherAI({ ...(apiKey ? { apiKey } : {}), fetch: llmFetch })(modelId);
      break;
    }
    case "ollama": {
      const apiKey = resolveApiKey("ollama")?.trim();
      // X-Client is what our usage proxy (lysk-komodo) tags requests with, so a
      // log line can name jazz without reading the source IP.
      const headers = {
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        "X-Client": `jazz/${rootPackageJson.version}`,
      };
      const baseURL = resolveOllamaRequestBaseUrl(modelId, llmConfig);
      const keepAlive = llmConfig?.ollama?.keep_alive;
      const fetchImpl = apiKey
        ? makeOllamaAuthorizedFetch(apiKey, keepAlive)
        : keepAlive
          ? makeOllamaKeepAliveFetch(keepAlive)
          : llmFetch;
      const ollamaInstance = createOllama({ baseURL, headers, fetch: fetchImpl });
      model = ollamaInstance(modelId);
      break;
    }
    case "llamacpp":
    case "vllm":
    case "sglang": {
      const apiKey = resolveApiKey(providerName);
      const baseURL = resolveLocalProviderBaseUrl(providerName, llmConfig);
      const headers = {
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        "X-Client": `jazz/${rootPackageJson.version}`,
      };
      const localServer = createOpenAICompatible({
        name: providerName,
        baseURL,
        includeUsage: true,
        ...(providerName === "vllm" ? { supportsStructuredOutputs: true } : {}),
        headers,
        fetch: llmFetch,
      });
      model = localServer(modelId);
      break;
    }
    case "openrouter": {
      const apiKey: string | undefined = llmConfig?.openrouter?.api_key;
      const headers: Record<string, string> = {
        "HTTP-Referer": "https://github.com/lvndry/jazz",
        "X-Title": "Jazz",
        "X-OpenRouter-Categories": "cli-agent,personal-agent",
      };
      const config: OpenRouterProviderSettings = {
        ...(apiKey ? { apiKey } : {}),
        compatibility: "strict",
        headers,
        fetch: llmFetch,
      };

      const openrouter = (
        createOpenRouter as (
          config: OpenRouterProviderSettings,
        ) => (modelId: ModelName, settings: OpenRouterChatSettings) => LanguageModel
      )(config);
      model = openrouter(modelId, openRouterChatSettings(llmConfig));
      break;
    }
    case "orcarouter": {
      const apiKey = resolveApiKey("orcarouter");
      const orcarouter = createOpenAICompatible({
        name: "orcarouter",
        baseURL: "https://api.orcarouter.ai/v1",
        includeUsage: true,
        headers: {
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          "X-OrcaRouter-Include-Cost": "true",
        },
        metadataExtractor: {
          extractMetadata: ({ parsedBody }) => {
            const cost = usageCostUSD(parsedBody);
            return Promise.resolve(
              cost === undefined ? undefined : { orcarouter: { billedCostUSD: cost } },
            );
          },
          createStreamExtractor: () => {
            let billedCostUSD: number | undefined;
            return {
              processChunk: (parsedChunk: unknown) => {
                const cost = usageCostUSD(parsedChunk);
                if (cost !== undefined) {
                  billedCostUSD = cost;
                }
              },
              buildMetadata: () =>
                billedCostUSD === undefined ? undefined : { orcarouter: { billedCostUSD } },
            };
          },
        },
        fetch: llmFetch,
      });
      model = orcarouter(modelId);
      break;
    }
    case "aiapi_network": {
      const apiKey = resolveApiKey("aiapi_network");
      const aiApi = createOpenAICompatible({
        name: "aiapi_network",
        baseURL: "https://api.aiapi.network/v1",
        includeUsage: true,
        ...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
        metadataExtractor: {
          extractMetadata: ({ parsedBody }) => {
            const cost = usageCostUSD(parsedBody);
            return Promise.resolve(
              cost === undefined ? undefined : { aiapi_network: { billedCostUSD: cost } },
            );
          },
          createStreamExtractor: () => {
            let billedCostUSD: number | undefined;
            return {
              processChunk: (parsedChunk: unknown) => {
                const cost = usageCostUSD(parsedChunk);
                if (cost !== undefined) {
                  billedCostUSD = cost;
                }
              },
              buildMetadata: () =>
                billedCostUSD === undefined ? undefined : { aiapi_network: { billedCostUSD } },
            };
          },
        },
        fetch: llmFetch,
      });
      model = aiApi(modelId);
      break;
    }
    case "martllm": {
      const apiKey = resolveApiKey("martllm");
      const martllm = createOpenAICompatible({
        name: "martllm",
        baseURL: "https://api.martllm.com/v1",
        includeUsage: true,
        ...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
        metadataExtractor: {
          extractMetadata: ({ parsedBody }) => {
            const cost = usageCostUSD(parsedBody);
            return Promise.resolve(
              cost === undefined ? undefined : { martllm: { billedCostUSD: cost } },
            );
          },
          createStreamExtractor: () => {
            let billedCostUSD: number | undefined;
            return {
              processChunk: (parsedChunk: unknown) => {
                const cost = usageCostUSD(parsedChunk);
                if (cost !== undefined) {
                  billedCostUSD = cost;
                }
              },
              buildMetadata: () =>
                billedCostUSD === undefined ? undefined : { martllm: { billedCostUSD } },
            };
          },
        },
        fetch: llmFetch,
      });
      model = martllm(modelId);
      break;
    }
    case "nodecode": {
      const apiKey = resolveApiKey("nodecode");
      const nodecode = createOpenAICompatible({
        name: "nodecode",
        baseURL: "https://api.nodecode.ai/v1",
        includeUsage: true,
        ...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
        fetch: llmFetch,
      });
      model = nodecode(modelId);
      break;
    }
    case "nvidia": {
      const apiKey = resolveApiKey("nvidia");
      const nvidia = createOpenAICompatible({
        name: "nvidia",
        baseURL: "https://integrate.api.nvidia.com/v1",
        includeUsage: true,
        ...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
        fetch: llmFetch,
      });
      model = nvidia(modelId);
      break;
    }
    case "refuseless": {
      const apiKey = resolveApiKey("refuseless");
      const refuseless = createOpenAICompatible({
        name: "refuseless",
        baseURL: "https://api.refuseless.com/v1",
        includeUsage: true,
        ...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
        fetch: llmFetch,
      });
      model = refuseless(modelId);
      break;
    }
    case "trustedrouter": {
      const apiKey = resolveApiKey("trustedrouter");
      const trustedrouter = createOpenAICompatible({
        name: "trustedrouter",
        baseURL: "https://api.trustedrouter.com/v1",
        includeUsage: true,
        headers: {
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          "HTTP-Referer": "https://github.com/lvndry/jazz",
          "X-Title": "Jazz",
        },
        fetch: llmFetch,
      });
      model = trustedrouter(modelId);
      break;
    }
    case "ai_gateway": {
      const apiKey = resolveApiKey("ai_gateway");
      model = createGateway({ ...(apiKey ? { apiKey } : {}), fetch: llmFetch })(modelId);
      break;
    }
    case "groq": {
      const apiKey = resolveApiKey("groq");
      model = createGroq({ ...(apiKey ? { apiKey } : {}), fetch: llmFetch })(modelId);
      break;
    }
    case "zhipuai": {
      const apiKey = resolveApiKey("zhipuai");
      model = createZhipu({ ...(apiKey ? { apiKey } : {}), fetch: llmFetch })(modelId);
      break;
    }
    default:
      throw new NoSuchProviderError({
        modelId,
        modelType: "languageModel",
        providerId: String(providerName),
        availableProviders: [...AVAILABLE_PROVIDERS],
        message: unknownProviderMessage(String(providerName)),
      });
  }

  // Store in cache
  cache?.set(cacheKey, model);
  return model;
}

/** Guarantee the Bearer token is on every request, including after redirects. */
export function makeOllamaAuthorizedFetch(
  apiKey: string,
  keepAlive?: string,
): typeof globalThis.fetch {
  const inner = keepAlive ? makeOllamaKeepAliveFetch(keepAlive) : llmFetch;
  // Bun's `typeof fetch` demands a `preconnect` member that providers never call.
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    if (!headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${apiKey}`);
    }
    return inner(input, { ...init, headers });
  }) as typeof globalThis.fetch;
}

// ollama-ai-provider-v2 drops keep_alive from the chat body, so splice it into
// POST /api/chat requests here (never overriding an existing value).
export function makeOllamaKeepAliveFetch(keepAlive: string): typeof globalThis.fetch {
  // Bun's `typeof fetch` demands a `preconnect` member that providers never call.
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (init?.method === "POST" && typeof init.body === "string") {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/chat")) {
        try {
          const parsedBody: unknown = JSON.parse(init.body);
          if (
            parsedBody &&
            typeof parsedBody === "object" &&
            (parsedBody as Record<string, unknown>)["keep_alive"] === undefined
          ) {
            (parsedBody as Record<string, unknown>)["keep_alive"] = keepAlive;
            return llmFetch(input, { ...init, body: JSON.stringify(parsedBody) });
          }
        } catch {
          // Non-JSON body — forward unchanged.
        }
      }
    }
    return llmFetch(input, init);
  }) as typeof globalThis.fetch;
}

export function openRouterChatSettings(llmConfig?: LLMConfig): OpenRouterChatSettings {
  const zdr = llmConfig?.openrouter?.zdr === true;
  const sort = llmConfig?.openrouter?.sort;
  const provider = {
    ...(zdr ? { zdr: true } : {}),
    ...(sort !== undefined ? { sort } : {}),
  };
  return {
    usage: { include: true },
    ...(Object.keys(provider).length > 0 ? { provider } : {}),
  };
}

export function buildProviderCacheFingerprint(
  providerName: ProviderName,
  llmConfig?: LLMConfig,
): string {
  if (!llmConfig) {
    return "";
  }

  switch (providerName) {
    case "ollama": {
      const cfg = llmConfig.ollama;
      return `${cfg?.api_key ?? ""}|${cfg?.base_url ?? ""}|${cfg?.keep_alive ?? ""}`;
    }
    case "llamacpp":
    case "vllm":
    case "sglang": {
      const cfg = llmConfig[providerName];
      return `${cfg?.api_key ?? ""}|${cfg?.base_url ?? ""}`;
    }
    case "chatgpt":
      return llmConfig.chatgpt?.account_id ?? "";
    case "claude_code":
      return llmConfig.claude_code?.cli_path ?? "";
    case "anthropic": {
      const cfg = llmConfig.anthropic;
      const workspaceId = cfg?.workspace_id ?? process.env["ANTHROPIC_WORKSPACE_ID"] ?? "";
      return `${cfg?.api_key ?? ""}|${workspaceId}`;
    }
    case "openrouter": {
      const cfg = llmConfig.openrouter;
      return `${cfg?.api_key ?? ""}|${cfg?.zdr === true ? "zdr" : ""}|${cfg?.sort ?? ""}`;
    }
    default: {
      return configuredProviderApiKey(llmConfig, providerName) ?? "";
    }
  }
}

/** Project Jazz's portable effort vocabulary onto providers without an exact profile yet. */
function toProviderEffort(
  selection: ReasoningSelection | undefined,
): "disable" | "low" | "medium" | "high" | undefined {
  if (!selection) {
    return undefined;
  }
  if (selection === "disable") {
    return "disable";
  }
  return selection === "minimal"
    ? "low"
    : selection === "xhigh" || selection === "max"
      ? "high"
      : selection;
}

/**
 * Providers route cached prompt prefixes by this request-level key, so it is the conversation id:
 * each conversation owns its prefix, and an absent id sends no key.
 */
function promptCacheKeyOptions(
  conversationId: string | undefined,
): { promptCacheKey: string } | Record<string, never> {
  return conversationId ? { promptCacheKey: conversationId } : {};
}

/** A portable effort has a deterministic token budget when a template exposes one. */
function reasoningBudget(
  selection: Exclude<ReasoningSelection, "disable">,
  minimum: number,
  maximum: number | undefined,
): number {
  const requested =
    selection === "minimal" || selection === "low"
      ? 1024
      : selection === "medium"
        ? 4096
        : selection === "high"
          ? 16384
          : 32768;
  return Math.min(Math.max(requested, minimum), maximum ?? Number.POSITIVE_INFINITY);
}

/**
 * Serialize only a capability-resolved control. `selection` must already be
 * clamped to the control, so every listed effort is sent verbatim.
 */
function buildResolvedReasoningOptions(
  providerName: ProviderName,
  selection: ReasoningSelection | undefined,
  control: ReasoningControlSurface | { readonly kind: "unknown" } | undefined,
  conversationId?: string,
): ProviderOptions | undefined {
  if (!selection || !control || control.kind === "unknown" || control.kind === "unsupported") {
    return undefined;
  }

  switch (control.transport) {
    case "openai.responses.reasoning-effort": {
      // ChatGPT's Codex backend takes the system prompt as `instructions` and stores nothing,
      // so it gets neither `systemMessageMode` nor a choice about `store`.
      const base: OpenAIResponsesProviderOptions =
        providerName === "chatgpt"
          ? { ...promptCacheKeyOptions(conversationId), store: false }
          : promptCacheKeyOptions(conversationId);
      if (selection === "disable") {
        return { openai: { ...base, reasoningEffort: "none" } };
      }
      return {
        openai: {
          ...base,
          reasoningEffort: selection,
          reasoningSummary: "auto",
          ...(providerName === "chatgpt" ? {} : { systemMessageMode: "system", store: false }),
          include: ["reasoning.encrypted_content"],
        } satisfies OpenAIResponsesProviderOptions,
      };
    }
    case "anthropic.messages.extended-thinking": {
      if (selection === "disable") {
        return undefined;
      }
      return {
        anthropic: {
          thinking: {
            type: "enabled",
            budgetTokens: reasoningBudget(
              selection,
              control.minimumBudgetTokens,
              control.maximumBudgetTokens,
            ),
          },
        } satisfies AnthropicProviderOptions,
      };
    }
    case "anthropic.messages.adaptive-thinking": {
      if (selection === "disable") {
        return undefined;
      }
      return {
        anthropic: {
          thinking: { type: "adaptive" },
          outputConfig: { effort: selection },
        },
      };
    }
    case "ollama.chat.think":
      return { ollama: { think: selection !== "disable" } };
    case "openai-compatible.chat.template-enable-thinking":
      return {
        [providerName]: { chat_template_kwargs: { enable_thinking: selection !== "disable" } },
      };
    case "openai-compatible.chat.reasoning-effort":
      return {
        [providerName]: { reasoningEffort: selection === "disable" ? "none" : selection },
      };
    case "openai-compatible.chat.template-thinking-budget":
    case "vllm.chat.thinking-token-budget":
    case "llamacpp.chat.reasoning-budget-tokens":
      return { [providerName]: budgetReasoningOptions(selection, control) };
  }
}

type BudgetReasoningControl = Extract<ReasoningControlSurface, { readonly kind: "budget" }>;

/**
 * The request fields for a `budget` control. Every level sends `enable_thinking`, so a
 * template that defaults thinking off still thinks. `xhigh` sends no cap and lets the
 * model think as long as it chooses.
 */
function budgetReasoningOptions(
  selection: ReasoningSelection,
  control: BudgetReasoningControl,
): ProviderOptions[string] {
  if (selection === "disable") {
    return { chat_template_kwargs: { enable_thinking: false } };
  }
  const cap =
    selection === "xhigh"
      ? undefined
      : reasoningBudget(selection, control.minimumBudgetTokens, control.maximumBudgetTokens);
  const templateEffort =
    control.templateReasoningEfforts === undefined
      ? undefined
      : templateReasoningEffort(selection, control.templateReasoningEfforts);

  switch (control.transport) {
    case "vllm.chat.thinking-token-budget":
      // vLLM forwards the top-level field into the chat template and also hands it to
      // models served without one (gpt-oss), so it is the one place effort goes.
      return {
        chat_template_kwargs: { enable_thinking: true },
        ...(templateEffort === undefined ? {} : { reasoningEffort: templateEffort }),
        ...(cap === undefined ? {} : { thinking_token_budget: cap }),
      };
    case "llamacpp.chat.reasoning-budget-tokens":
      return {
        chat_template_kwargs: {
          enable_thinking: true,
          ...(templateEffort === undefined ? {} : { reasoning_effort: templateEffort }),
        },
        ...(cap === undefined ? {} : { reasoning_budget_tokens: cap }),
      };
    case "openai-compatible.chat.template-thinking-budget":
      return {
        chat_template_kwargs: {
          enable_thinking: true,
          ...(templateEffort === undefined ? {} : { reasoning_effort: templateEffort }),
          ...(cap === undefined ? {} : { thinking_budget: cap }),
        },
      };
  }
}

/**
 * The template effort to send for a level: the nearest accepted value at or above it,
 * or the strongest accepted one. Leaning up is safe because the budget still caps cost.
 */
function templateReasoningEffort(
  selection: Exclude<ReasoningSelection, "disable">,
  accepted: readonly CapabilityReasoningEffort[],
): CapabilityReasoningEffort | undefined {
  const requestedRank = CAPABILITY_REASONING_EFFORTS.indexOf(selection);
  const ordered = CAPABILITY_REASONING_EFFORTS.filter((effort) => accepted.includes(effort));
  return (
    ordered.find((effort) => CAPABILITY_REASONING_EFFORTS.indexOf(effort) >= requestedRank) ??
    ordered.at(-1)
  );
}

/**
 * Convert a model-neutral selection into provider options.
 *
 * An exact resolved profile is authoritative: the selection is first clamped
 * to the efforts it lists, and a model reported as unsupported is serialized
 * as disabled rather than falling through to a generic provider serializer.
 * Unknown profiles preserve the established serializer.
 */
export function buildProviderOptions(
  providerName: ProviderName,
  options: ChatCompletionOptions,
  control?: ReasoningControlSurface | { readonly kind: "unknown" },
): ProviderOptions | undefined {
  const resolved = buildResolvedReasoningOptions(
    providerName,
    clampReasoningSelection(options.reasoning, control),
    control,
    options.conversationId,
  );
  if (resolved !== undefined) {
    return resolved;
  }
  if (control && control.kind !== "unknown") {
    return buildProviderOptions(providerName, { ...options, reasoning: "disable" });
  }
  const reasoningEffort = toProviderEffort(options.reasoning);
  const normalizedProvider = providerName.toLowerCase();

  switch (normalizedProvider) {
    case "openai": {
      const openaiOptions: OpenAIResponsesProviderOptions = promptCacheKeyOptions(
        options.conversationId,
      );
      if (reasoningEffort && reasoningEffort !== "disable") {
        return {
          openai: {
            ...openaiOptions,
            reasoningEffort,
            reasoningSummary: "auto",
            systemMessageMode: "system",
            store: false,
            include: ["reasoning.encrypted_content"],
          } satisfies OpenAIResponsesProviderOptions,
        };
      }
      return { openai: openaiOptions };
    }
    case "chatgpt": {
      // The Codex backend stores nothing server-side, so reasoning carries across turns only
      // as encrypted content.
      const chatgptOptions: OpenAIResponsesProviderOptions = {
        ...promptCacheKeyOptions(options.conversationId),
        store: false,
      };
      if (reasoningEffort && reasoningEffort !== "disable") {
        return {
          openai: {
            ...chatgptOptions,
            reasoningEffort,
            reasoningSummary: "auto",
            include: ["reasoning.encrypted_content"],
          } satisfies OpenAIResponsesProviderOptions,
        };
      }
      return { openai: chatgptOptions };
    }
    case "anthropic": {
      if (reasoningEffort && reasoningEffort !== "disable") {
        return {
          anthropic: {
            thinking: { type: "enabled" },
          } satisfies AnthropicProviderOptions,
        };
      }
      break;
    }
    case "gemini": {
      if (reasoningEffort && reasoningEffort !== "disable") {
        const geminiProReasoningEffort = options.model.includes("gemini-3")
          ? reasoningEffort
          : undefined;
        return {
          google: {
            thinkingConfig: {
              includeThoughts: true,
              ...(geminiProReasoningEffort ? { thinkingLevel: geminiProReasoningEffort } : {}),
            },
          } satisfies GoogleGenerativeAIProviderOptions,
        };
      }
      break;
    }
    case "xai": {
      const xaiOptions: XaiResponsesProviderOptions = {
        ...promptCacheKeyOptions(options.conversationId),
        ...(reasoningEffort && reasoningEffort !== "disable" ? { reasoningEffort } : {}),
      };
      return Object.keys(xaiOptions).length > 0 ? { xai: xaiOptions } : undefined;
    }
    case "ollama": {
      // Ollama defaults thinking ON when no flag is sent, which empties content and
      // drops tool calls, so disabling must explicitly send think:false.
      const think = reasoningEffort !== undefined && reasoningEffort !== "disable";
      // num_ctx nests under `options`; without it Ollama truncates to a small default.
      const numCtx =
        typeof options.num_ctx === "number" && options.num_ctx > 0 ? options.num_ctx : undefined;
      return {
        ollama: {
          think,
          ...(numCtx ? { options: { num_ctx: numCtx } } : {}),
        },
      };
    }
    case "openrouter": {
      if (reasoningEffort && reasoningEffort !== "disable") {
        // OpenRouter fits each effort to what the routed model accepts, so the full ladder is
        // sent; its provider options have no `max`.
        const effort =
          options.reasoning === "minimal" || options.reasoning === "xhigh"
            ? options.reasoning
            : options.reasoning === "max"
              ? "xhigh"
              : reasoningEffort;
        return {
          openrouter: {
            reasoning: {
              enabled: true,
              effort,
            },
          } satisfies OpenRouterProviderOptions,
        };
      }
      break;
    }
    case "moonshotai": {
      const cacheOptions = promptCacheKeyOptions(options.conversationId);
      if (reasoningEffort && reasoningEffort !== "disable") {
        // Moonshot thinking models (kimi-k2-thinking) support budgeted reasoning
        const budgetMap: Record<string, number> = {
          low: 1024,
          medium: 4096,
          high: 16384,
        };
        return {
          moonshotai: {
            ...cacheOptions,
            thinking: { type: "enabled", budgetTokens: budgetMap[reasoningEffort] ?? 4096 },
            reasoningHistory: "interleaved",
          } satisfies MoonshotAILanguageModelOptions,
        };
      }
      return "promptCacheKey" in cacheOptions ? { moonshotai: cacheOptions } : undefined;
    }
    case "alibaba": {
      if (reasoningEffort && reasoningEffort !== "disable") {
        const budgetMap: Record<string, number> = {
          low: 1024,
          medium: 4096,
          high: 16384,
        };
        return {
          alibaba: {
            enableThinking: true,
            thinkingBudget: budgetMap[reasoningEffort] ?? 4096,
          } satisfies AlibabaLanguageModelOptions,
        };
      }
      break;
    }
    case "cerebras": {
      if (reasoningEffort && reasoningEffort !== "disable") {
        return {
          cerebras: {
            reasoningEffort,
          },
        };
      }
      break;
    }
    case "sglang": {
      if (reasoningEffort) {
        return {
          sglang: { reasoningEffort: reasoningEffort === "disable" ? "none" : reasoningEffort },
        };
      }
      break;
    }
    case "fireworks": {
      if (reasoningEffort && reasoningEffort !== "disable") {
        const budgetMap: Record<string, number> = {
          low: 1024,
          medium: 4096,
          high: 16384,
        };
        return {
          fireworks: {
            thinking: { type: "enabled", budgetTokens: budgetMap[reasoningEffort] ?? 4096 },
            reasoningHistory: "interleaved",
          } satisfies FireworksLanguageModelOptions,
        };
      }
      break;
    }
    case "zhipuai": {
      // The zhipu provider spreads providerOptions.zhipu verbatim into the request
      // body, so `thinking` is passed in the API's native snake_case shape. GLM-4.5+
      // models toggle reasoning on/off only (no effort levels or token budget), so
      // any non-disable effort maps to "enabled".
      if (reasoningEffort === "disable") {
        return { zhipu: { thinking: { type: "disabled" } } };
      }
      if (reasoningEffort) {
        return { zhipu: { thinking: { type: "enabled" } } };
      }
      break;
    }
    default:
      break;
  }

  return undefined;
}

/**
 * Build the AI SDK `inputSchema` for one tool, compacted by {@link compactToolJsonSchema}
 * since it is resent on every request.
 *
 * A raw MCP `jsonSchema` passes through otherwise unchanged. A Zod schema whose top level
 * is a union (e.g. `z.discriminatedUnion`, used by tools like `manage_memory` whose
 * argument shape depends on a `command` field) converts to `{ oneOf: [...] }` with no
 * top-level `type`, which providers like Anthropic reject outright, so it is converted
 * manually and patched with a `type`. Every other Zod schema goes through the AI SDK's
 * own `zodSchema` conversion and keeps its validator. Anthropic requests additionally
 * normalize legacy tuple keywords to draft 2020-12 after compaction.
 */
export function buildToolInputSchema(
  toolDef: {
    function: {
      name?: string;
      parameters: z.ZodTypeAny;
      jsonSchema?: Readonly<Record<string, unknown>>;
    };
  },
  onRelaxed?: (toolName: string, relaxations: readonly ArgumentRelaxation[]) => void,
  providerName?: ProviderName,
) {
  function providerSchema(schema: unknown): JSONSchema7 {
    const compacted = compactToolJsonSchema(schema);
    return (
      providerName === "anthropic" ? normalizeAnthropicToolSchema(compacted) : compacted
    ) as JSONSchema7;
  }
  const advertisedJsonSchema = toolDef.function.jsonSchema;
  if (advertisedJsonSchema !== undefined) {
    return jsonSchema(() => providerSchema(advertisedJsonSchema));
  }
  if (toolDef.function.parameters instanceof z.ZodUnion) {
    return jsonSchema(
      providerSchema(
        ensureObjectSchemaType(
          z.toJSONSchema(toolDef.function.parameters) as Record<string, unknown>,
        ),
      ),
    );
  }
  const converted = zodSchema(toolDef.function.parameters);
  const toolName = toolDef.function.name ?? "";
  const validate: typeof converted.validate =
    converted.validate === undefined
      ? undefined
      : (value) => {
          if (!isRecord(value)) {
            return converted.validate!(value);
          }
          const relaxed = relaxToolArguments(toolName, toolDef.function.parameters, value);
          if (relaxed.relaxations.length > 0) {
            onRelaxed?.(toolName, relaxed.relaxations);
          }
          return converted.validate!(relaxed.args);
        };
  return jsonSchema(
    () => {
      const convertedJsonSchema = converted.jsonSchema;
      return isPromiseLike(convertedJsonSchema)
        ? convertedJsonSchema.then((resolved) => providerSchema(resolved))
        : providerSchema(convertedJsonSchema);
    },
    validate !== undefined ? { validate } : {},
  );
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function schemaCharCount(toolDef: {
  function: { parameters: z.ZodTypeAny; jsonSchema?: Readonly<Record<string, unknown>> };
}): number {
  try {
    const advertised = buildToolInputSchema(toolDef).jsonSchema;
    return isPromiseLike(advertised) ? 0 : JSON.stringify(advertised).length;
  } catch {
    return 0;
  }
}

/** Resolve diagnostics with the same routing as model selection, including Ollama Cloud. */
function localRequestBaseUrl(
  provider: ProviderName,
  modelId: string,
  llmConfig?: LLMConfig,
): string | undefined {
  if (!isLocalServerProvider(provider)) {
    return undefined;
  }
  return provider === "ollama"
    ? resolveOllamaRequestBaseUrl(modelId, llmConfig)
    : resolveLocalProviderBaseUrl(provider, llmConfig);
}

/** The local server's host and port as a log field; hosted providers log theirs per HTTP call. */
function llmEndpointHost(baseUrl: string | undefined): { endpointHost?: string } {
  return baseUrl === undefined ? {} : { endpointHost: requestHost(baseUrl) };
}

/**
 * How old a local server's cached model listing must be before a request for a model missing
 * from it lists the server again. The server can swap its model while Jazz runs, and a model the
 * listing has not seen gets no tools; the floor keeps a model id the server never serves from
 * re-listing on every request.
 */
const LOCAL_MODEL_RELIST_INTERVAL_MS = 30_000;

/**
 * One provider's model listing, cached as of `listedAt`. `lastListAttemptAt` records when the
 * server was last asked to list — whether the listing succeeded, came back without the model, or
 * failed — so a local server is worth asking again once `LOCAL_MODEL_RELIST_INTERVAL_MS` has
 * passed, and no more often than that.
 */
interface ProviderModelListing {
  models: readonly ModelInfo[];
  listedAt: number;
  lastListAttemptAt: number;
}

function newProviderModelListing(
  models: readonly ModelInfo[],
  listedAt: number,
  lastListAttemptAt = listedAt,
): ProviderModelListing {
  return { models, listedAt, lastListAttemptAt };
}

class AISDKService implements LLMService {
  private config: AISDKConfig;
  private readonly providerModels = PROVIDER_MODELS;
  private readonly configService: AgentConfigService;
  private lastSeenConfigRevision = -1;
  // Model instance cache: key = "provider:modelId"
  private readonly modelCache = new Map<string, LanguageModel>();
  private readonly modelInfoCache = new Map<string, ProviderModelListing>();
  /** Listings currently being fetched, one per cache key, so concurrent callers share a request. */
  private readonly inFlightListings = new Map<
    string,
    Effect.Effect<readonly ModelInfo[], LLMConfigurationError, never>
  >();
  private readonly reportedReasoningClamps = new Set<string>();
  /** Writes a scrubbed golden fixture of every streamed model call when JAZZ_GOLDEN_RECORD is set. */
  private goldenRecorder: GoldenRecorder | undefined;

  constructor(
    config: AISDKConfig,
    configService: AgentConfigService,
    private readonly logger: LoggerService,
  ) {
    this.config = config;
    this.configService = configService;
  }

  private isProviderName(name: string): name is ProviderName {
    return Object.hasOwn(this.providerModels, name);
  }

  /**
   * Convert a request's messages to the AI SDK shape, loading attachment payloads first: they
   * are stored as paths and read (or uploaded) here, outside the pure conversion function.
   */
  private async convertRequestMessages(
    options: ChatCompletionOptions,
    providerName: ProviderName,
    effectiveLLMConfig: LLMConfig | undefined,
  ): Promise<ModelMessage[]> {
    const messageConversionStart = Date.now();
    const resolvedAttachments = await resolveAttachments(
      options.messages,
      providerName,
      effectiveLLMConfig,
      this.logger,
    );
    const coreMessages = toCoreMessages(options.messages, providerName, resolvedAttachments, {
      modelName: options.model,
      onReasoningPartSkipped: ({ messageIndex, reason }) => {
        Effect.runFork(
          this.logger.debug("Skipped stored reasoning part during replay", {
            provider: providerName,
            messageIndex,
            reason,
          }),
        );
      },
    });
    Effect.runFork(
      this.logger.debug(
        `[LLM Timing] Message conversion (${options.messages.length} messages) took ${Date.now() - messageConversionStart}ms`,
      ),
    );
    const replayedReasoning = summarizeReplayedReasoning(coreMessages);
    if (replayedReasoning.parts > 0) {
      Effect.runFork(
        this.logger.debug("Replaying stored reasoning", {
          provider: providerName,
          model: options.model,
          scope: resolveReasoningReplay(providerName, options.model).scope,
          ...replayedReasoning,
        }),
      );
    }
    return coreMessages;
  }

  private async refreshRuntimeConfigIfChanged(): Promise<void> {
    const latestRevision = Effect.runSync(this.configService.revision);
    if (latestRevision === this.lastSeenConfigRevision) {
      return;
    }

    const latest = await Effect.runPromise(this.configService.appConfig);
    const llmChanged =
      JSON.stringify(latest.llm ?? {}) !== JSON.stringify(this.config.llmConfig ?? {});

    this.config = {
      ...(latest.llm ? { llmConfig: latest.llm } : {}),
      ...(latest.web_search ? { webSearchConfig: latest.web_search } : {}),
    };
    this.lastSeenConfigRevision = latestRevision;

    if (llmChanged) {
      // Provider instances may capture API keys, so invalidate cached models on key/config changes.
      this.modelCache.clear();
      this.modelInfoCache.clear();
    }
  }

  private providerModelsCacheKey(
    providerName: ProviderName,
    llmConfig: LLMConfig | undefined = this.config.llmConfig,
  ): string {
    return `${providerName}:${buildProviderCacheFingerprint(providerName, llmConfig)}`;
  }

  /** The listing this provider was listed under, or undefined when it never was. */
  private cachedProviderListing(
    providerName: ProviderName,
    llmConfig: LLMConfig | undefined,
  ): ProviderModelListing | undefined {
    return this.modelInfoCache.get(this.providerModelsCacheKey(providerName, llmConfig));
  }

  /**
   * The provider's model listing, listing it again when `refresh` is set. A fresh listing replaces
   * the cached one; every other request reuses it for the life of the process.
   *
   * Concurrent relists of one provider share a single request: the first caller's in-flight listing
   * is what the rest await, so a burst of requests for an unlisted model cannot open a listing per
   * request. A completed listing publishes only while nothing newer took its place, so a slow
   * response cannot overwrite the fresher answer that landed while it was in flight.
   */
  private getProviderModels(
    providerName: ProviderName,
    llmConfig: LLMConfig | undefined = this.config.llmConfig,
    refresh = false,
  ): Effect.Effect<readonly ModelInfo[], LLMConfigurationError, never> {
    const cacheKey = this.providerModelsCacheKey(providerName, llmConfig);
    const cached = this.modelInfoCache.get(cacheKey);
    if (cached && !refresh) {
      return Effect.succeed(cached.models);
    }

    const inFlight = this.inFlightListings.get(cacheKey);
    if (inFlight !== undefined) {
      return inFlight;
    }

    // Claiming the interval here, before the request, is what makes the rate hold whatever the
    // listing returns: a success replaces this entry, a failure keeps it, and an abort leaves the
    // claim standing. Recording it only on success would let a failing or slow server be asked
    // again by every request inside the interval.
    const askedAt = Date.now();
    const asked = this.modelInfoCache.get(cacheKey) ?? newProviderModelListing([], askedAt);
    asked.listedAt = Math.max(asked.listedAt, askedAt);
    asked.lastListAttemptAt = askedAt;
    this.modelInfoCache.set(cacheKey, asked);

    const listing = listModelsForProvider(providerName, {
      apiKey: resolveProviderApiKey(providerName, llmConfig),
      llmConfig,
    }).pipe(
      Effect.tap((models) =>
        Effect.sync(() => {
          const listedAt = Date.now();
          const published = this.modelInfoCache.get(cacheKey);
          // A later listing is the fresher answer; publishing over it would send the server
          // backwards. Keep the claim the request made either way.
          if (published === undefined || listedAt >= published.listedAt) {
            this.modelInfoCache.set(
              cacheKey,
              newProviderModelListing(models, listedAt, published?.lastListAttemptAt ?? listedAt),
            );
          } else {
            published.models = models;
            published.listedAt = listedAt;
          }
        }),
      ),
    );
    const tracked = listing.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          this.inFlightListings.delete(cacheKey);
        }),
      ),
    );
    this.inFlightListings.set(cacheKey, tracked);
    return tracked;
  }

  /**
   * The listing a model picker is shown. A local server whose listing has gone stale is listed
   * again, so a server that swapped its model offers the new one instead of the id it served when
   * Jazz first listed it. A listing that fails keeps the cached one rather than emptying the
   * picker. An authorization failure is not swallowed: the wizard needs it to prompt for a key the
   * server started requiring.
   */
  private getProviderModelsForPicker(
    providerName: ProviderName,
    llmConfig: LLMConfig | undefined = this.config.llmConfig,
  ): Effect.Effect<readonly ModelInfo[], LLMConfigurationError, never> {
    const cached = this.cachedProviderListing(providerName, llmConfig);
    const relist =
      isLocalServerProvider(providerName) &&
      cached !== undefined &&
      this.listingIsStaleEnough(cached);

    return this.getProviderModels(providerName, llmConfig, relist).pipe(
      Effect.catch((error: LLMConfigurationError) => {
        if (cached === undefined || error.reason === "unauthorized") {
          return Effect.fail(error);
        }
        return Effect.succeed(cached.models);
      }),
    );
  }

  private resolveCapabilities(
    providerName: ProviderName,
    modelId: ModelName,
    modelInfo: ModelInfo | undefined,
  ): ResolvedModelCapabilities {
    const operator = this.config.llmConfig?.capabilityOverrides?.[providerName]?.[modelId];
    return resolveModelCapabilities({
      provider: providerName,
      modelId,
      catalog: {
        ...(modelInfo?.isReasoningModel !== undefined && {
          supportsReasoning: modelInfo.isReasoningModel,
        }),
        ...(modelInfo?.supportsTools !== undefined && {
          supportsTools: modelInfo.supportsTools,
        }),
      },
      ...(modelInfo?.reasoningControl !== undefined && {
        live: { reasoning: modelInfo.reasoningControl },
      }),
      ...(operator !== undefined && { operator }),
    });
  }

  /**
   * A listed model as an operator's `capabilityOverrides` entry corrects it, so the agent
   * wizard's tool and reasoning steps agree with what a request will do. Only fields the
   * operator set change; built-in profiles stay out of listings, where they would mark every
   * model of a provider as reasoning.
   */
  private withOperatorOverrides(providerName: ProviderName, model: ModelInfo): ModelInfo {
    if (this.config.llmConfig?.capabilityOverrides?.[providerName]?.[model.id] === undefined) {
      return model;
    }
    const resolved = this.resolveCapabilities(providerName, model.id, model);
    return {
      ...model,
      ...(resolved.source.tools === "operator" && resolved.supportsTools !== undefined
        ? { supportsTools: resolved.supportsTools }
        : {}),
      ...(resolved.source.reasoning === "operator"
        ? { isReasoningModel: resolved.reasoning.kind !== "unsupported" }
        : {}),
    };
  }

  readonly resolveReasoningControl = (
    providerName: ProviderName,
    modelId: string,
  ): Effect.Effect<ReasoningControlSurface | { readonly kind: "unknown" }, never> =>
    Effect.promise(async (signal) => {
      await this.refreshRuntimeConfigIfChanged();
      const modelInfo = await this.resolveModelInfo(providerName, modelId, signal);
      return this.resolveCapabilities(providerName, modelId, modelInfo).reasoning;
    });

  /** Records how a request's reasoning level went on the wire, for debugging a model's thinking. */
  private logReasoningRequest(
    providerName: ProviderName,
    modelId: ModelName,
    requested: ReasoningSelection | undefined,
    control: ReasoningControlSurface | { readonly kind: "unknown" },
    providerOptions: ProviderOptions | undefined,
  ): void {
    if (requested === undefined) {
      return;
    }
    Effect.runFork(
      this.logger.debug("Reasoning request options", {
        provider: providerName,
        model: modelId,
        requested,
        effective: clampReasoningSelection(requested, control),
        controlKind: control.kind,
        ...("transport" in control ? { transport: control.transport } : {}),
        sent: providerOptions ?? null,
      }),
    );
  }

  /** Log once per provider, model, and requested level when the model cannot honor it as asked. */
  private reportReasoningClamp(
    providerName: ProviderName,
    modelId: ModelName,
    requested: ReasoningSelection | undefined,
    control: ReasoningControlSurface | { readonly kind: "unknown" },
  ): void {
    const cappedWithoutProfile =
      control.kind === "unknown" &&
      providerName !== "openrouter" &&
      (requested === "xhigh" || requested === "max");
    const effective = cappedWithoutProfile ? "high" : clampReasoningSelection(requested, control);
    if (effective === requested) {
      return;
    }
    const key = `${providerName}/${modelId}:${requested}`;
    if (this.reportedReasoningClamps.has(key)) {
      return;
    }
    this.reportedReasoningClamps.add(key);
    Effect.runFork(
      this.logger.warn(
        cappedWithoutProfile
          ? `Reasoning "${requested}" is not known to be accepted by ${providerName}/${modelId}; using "${effective}"`
          : `Reasoning "${requested}" is not supported by ${providerName}/${modelId}; using "${effective}"`,
        { provider: providerName, requested, effective },
      ),
    );
  }

  /**
   * The listing entry for one model, or undefined when the provider cannot be listed in time.
   * `signal` is the caller's: aborting it (an interrupted run) abandons the listing request
   * instead of leaving it open until its own timeout.
   *
   * A local server's listing is cached for the life of the process, but the server can swap its
   * model meanwhile. A model missing from a listing that has not been asked in
   * LOCAL_MODEL_RELIST_INTERVAL_MS is therefore looked up once more before it is treated as
   * unknown, because an unknown local model is sent no tools. Asking counts from the moment it is
   * made, so a model id the server never serves costs one listing per interval rather than one per
   * request — including when the listing fails or the caller aborts it.
   */
  private async resolveModelInfo(
    providerName: ProviderName,
    modelId: ModelName,
    signal?: AbortSignal,
    llmConfig?: LLMConfig,
  ): Promise<ModelInfo | undefined> {
    const models = await this.listModelsWithinBudget(providerName, modelId, signal, llmConfig);
    const modelInfo = models.find((model) => model.id === modelId);
    if (modelInfo !== undefined || models.length === 0) {
      return modelInfo;
    }

    const relistedInfo = await this.relistLocalServerOnMiss(
      providerName,
      modelId,
      signal,
      llmConfig,
      models.length,
    );
    if (relistedInfo !== undefined) {
      return relistedInfo;
    }

    Effect.runFork(
      this.logger.debug("Model not in provider listing; using default capabilities", {
        provider: providerName,
        model: modelId,
        listedModelCount: models.length,
      }),
    );
    return undefined;
  }

  /**
   * List a local server again when a model is missing from a listing that has not been asked in
   * LOCAL_MODEL_RELIST_INTERVAL_MS, and return that model's entry from the fresh listing. Undefined
   * when the provider is not a local server, when this listing was asked inside that interval, or
   * when the fresh listing does not have the model either; the caller's abort abandons the relist
   * the same way it abandons the first listing.
   */
  private async relistLocalServerOnMiss(
    providerName: ProviderName,
    modelId: ModelName,
    signal: AbortSignal | undefined,
    llmConfig: LLMConfig | undefined,
    staleListedModelCount: number,
  ): Promise<ModelInfo | undefined> {
    const listing = this.cachedProviderListing(providerName, llmConfig);
    if (!isLocalServerProvider(providerName) || listing === undefined) {
      return undefined;
    }
    const listingAgeMs = Date.now() - listing.listedAt;
    if (!this.listingIsStaleEnough(listing)) {
      return undefined;
    }

    const relisted = await this.listModelsWithinBudget(
      providerName,
      modelId,
      signal,
      llmConfig,
      true,
    );
    const relistedInfo = relisted.find((model) => model.id === modelId);
    Effect.runFork(
      this.logger.debug("Listed a local server again for a model missing from its cached listing", {
        provider: providerName,
        model: modelId,
        listingAgeMs,
        found: relistedInfo !== undefined,
        listedModelCount: relisted.length,
        staleListedModelCount,
      }),
    );
    return relistedInfo;
  }

  /**
   * Whether a local server's cached listing is old enough to be worth asking again: asked more
   * than LOCAL_MODEL_RELIST_INTERVAL_MS ago, however that last ask ended. A no-op miss inside the
   * interval does not push the window on, which is what keeps a request every 29 s from treating a
   * served model as unknown forever.
   */
  private listingIsStaleEnough(listing: ProviderModelListing): boolean {
    return Date.now() - listing.lastListAttemptAt >= LOCAL_MODEL_RELIST_INTERVAL_MS;
  }

  /** The provider's model listing, or an empty list when it cannot be listed in time. */
  private async listModelsWithinBudget(
    providerName: ProviderName,
    modelId: ModelName,
    signal: AbortSignal | undefined,
    llmConfig: LLMConfig | undefined,
    refresh = false,
  ): Promise<readonly ModelInfo[]> {
    const startedAt = Date.now();
    const budgetMs = resolveStreamIdleTimeoutMs(this.config.llmConfig?.streamIdleTimeoutMs);
    return Effect.runPromise(
      this.getProviderModels(providerName, llmConfig, refresh).pipe(
        Effect.timeout(Duration.millis(budgetMs)),
        Effect.catch((error: { readonly _tag?: string }) =>
          this.logger
            .warn("Model listing unavailable; continuing without model metadata", {
              provider: providerName,
              model: modelId,
              reason: error._tag === "TimeoutError" ? "timeout" : "listing_failed",
              errorType: error._tag ?? "unknown",
              budgetMs,
              elapsedMs: Date.now() - startedAt,
            })
            .pipe(Effect.as([] as readonly ModelInfo[])),
        ),
      ),
      signal === undefined ? undefined : { signal },
    ).catch((): readonly ModelInfo[] => {
      Effect.runFork(
        this.logger.debug("Model listing abandoned", {
          provider: providerName,
          model: modelId,
          reason: signal?.aborted === true ? "aborted" : "interrupted",
          elapsedMs: Date.now() - startedAt,
        }),
      );
      return [];
    });
  }

  /**
   * The provider as a model picker sees it: its listed models, its default, and how to
   * authenticate. A local server whose listing has gone stale is listed again, so `/model` and the
   * agent wizards offer the model the server serves now, not the one it served at Jazz's first list.
   */
  readonly getProvider = (
    providerName: ProviderName,
  ): Effect.Effect<LLMProvider, LLMConfigurationError, never> => {
    return Effect.tryPromise({
      try: () => this.refreshRuntimeConfigIfChanged(),
      catch: (error) =>
        new LLMConfigurationError({
          provider: providerName,
          message: `Failed to refresh provider configuration: ${toError(error).message}`,
        }),
    }).pipe(
      Effect.flatMap(() => this.getProviderModelsForPicker(providerName)),
      Effect.map((models) => {
        const provider: LLMProvider = {
          name: providerName,
          supportedModels: models.map((model) => this.withOperatorOverrides(providerName, model)),
          defaultModel: models[0]?.id ?? "",
          authenticate: () => {
            if (providerName === "chatgpt") {
              return isChatGPTSignedIn(this.config.llmConfig)
                ? Effect.succeed(void 0)
                : Effect.fail(
                    new LLMAuthenticationError({
                      provider: providerName,
                      message: CHATGPT_SIGN_IN_REQUIRED_MESSAGE,
                    }),
                  );
            }
            if (providerName === "claude_code") {
              return isClaudeCodeEnabled(this.config.llmConfig)
                ? Effect.succeed(void 0)
                : Effect.fail(
                    new LLMAuthenticationError({
                      provider: providerName,
                      message: CLAUDE_CODE_SETUP_REQUIRED_MESSAGE,
                    }),
                  );
            }
            const apiKey = configuredProviderApiKey(this.config.llmConfig, providerName);

            if (!apiKey) {
              // User-run local servers need a key only when configured to require one.
              if (isLocalServerProvider(providerName)) {
                return Effect.succeed(void 0);
              }
              return Effect.fail(
                new LLMAuthenticationError({
                  provider: providerName,
                  message: "API key not configured",
                }),
              );
            }
            return Effect.succeed(apiKey);
          },
        };

        return provider;
      }),
    );
  };

  listProviders(): Effect.Effect<readonly LLMProviderListItem[], never> {
    const configuredProviders = getConfiguredProviders(this.config.llmConfig);
    const configuredNames = new Set(configuredProviders.map((provider) => provider.name));

    const allProviders = Object.keys(this.providerModels)
      .filter((provider): provider is ProviderName => this.isProviderName(provider))
      .map((name) => ({
        name,
        displayName: formatProviderDisplayName(name),
        configured: configuredNames.has(name),
      }));

    return Effect.succeed(allProviders);
  }

  /**
   * Whether `web_search` should become the model's native search: when the agent's search route
   * is built-in, either because no external provider has a key or because `preferBuiltin` is on
   * and this provider hosts search. Resolved by the same function the tool runs, so the swap and
   * the tool's own provider chain cannot disagree.
   */
  private async webSearchRouteIsBuiltin(
    providerName: ProviderName,
    requestedTools: ChatCompletionOptions["tools"],
    webSearchProviders: ChatCompletionOptions["webSearchProviders"],
  ): Promise<boolean> {
    if (!requestedTools?.some((toolDef) => toolDef.function.name === "web_search")) {
      return false;
    }
    const route = await Effect.runPromise(
      resolveWebSearchRoute(
        this.configService,
        webSearchProviders,
        checkProviderNativeWebSearchSupport(providerName, this.logger),
      ),
    );
    return route.kind === "builtin";
  }

  private prepareTools(
    providerName: ProviderName,
    requestedTools: ChatCompletionOptions["tools"],
    webSearchRouteIsBuiltin: boolean,
  ):
    | { tools: ToolSet; providerNativeToolNames: Set<string>; toolDefinitionChars: number }
    | undefined {
    if (!requestedTools || requestedTools.length === 0 || providerName === "claude_code") {
      return undefined;
    }

    const toolConversionStart = Date.now();
    const tools: ToolSet = {};
    const providerNativeToolNames = new Set<string>();

    // First, map all requested tools to the AI SDK format.
    for (const toolDef of requestedTools) {
      tools[toolDef.function.name] = tool({
        description: toolDef.function.description,
        inputSchema: buildToolInputSchema(
          toolDef,
          (toolName, relaxations) => {
            for (const relaxation of relaxations) {
              Effect.runFork(
                this.logger.debug("tool argument relaxed", {
                  tool: toolName,
                  ...(relaxation.reason === "unknown_field" ? {} : { field: relaxation.field }),
                  reason: relaxation.reason,
                }),
              );
            }
          },
          providerName,
        ),
      });
    }

    const hasWebSearch = requestedTools.some((toolDef) => toolDef.function.name === "web_search");
    if (hasWebSearch) {
      const providerNativeWebSearch = getProviderNativeWebSearchTool(providerName, this.logger);
      if (webSearchRouteIsBuiltin && providerNativeWebSearch) {
        Effect.runFork(
          this.logger.debug("Web search route: provider-native", { provider: providerName }),
        );
        tools["web_search"] = providerNativeWebSearch;
        providerNativeToolNames.add("web_search");
      } else if (webSearchRouteIsBuiltin) {
        Effect.runFork(
          this.logger.debug("Web search route: none", {
            provider: providerName,
            reason: "no external provider has a key and the model provider hosts no native search",
          }),
        );
      } else {
        Effect.runFork(this.logger.debug("Web search route: external provider chain"));
      }
    }

    // Handle the special case for web_fetch.
    const hasWebFetch = requestedTools.some(
      (requestedTool) => requestedTool.function.name === "web_fetch",
    );
    if (hasWebFetch) {
      const providerNativeWebFetch = getProviderNativeWebFetchTool(providerName);
      if (providerNativeWebFetch) {
        Effect.runFork(
          this.logger.debug(`[Web Fetch] Using provider-native web fetch tool for ${providerName}`),
        );
        tools["web_fetch"] = providerNativeWebFetch;
        providerNativeToolNames.add("web_fetch");
      }
    }

    // Estimate tool definition token cost for telemetry
    let toolDefinitionChars = 0;
    for (const toolDef of requestedTools) {
      toolDefinitionChars +=
        toolDef.function.name.length +
        toolDef.function.description.length +
        schemaCharCount(toolDef);
    }

    Effect.runFork(
      this.logger.debug(
        `[Tool Telemetry] ${Object.keys(tools).length} tools, ~${toolDefinitionChars} chars (~${Math.ceil(toolDefinitionChars / 4)} tokens est.) sent to ${providerName}`,
      ),
    );
    Effect.runFork(
      this.logger.debug(
        `[LLM Timing] Tool conversion (${Object.keys(tools).length} tools) took ${Date.now() - toolConversionStart}ms`,
      ),
    );

    const cachedTools = applyToolsCacheBreakpoint(tools, providerName);
    if (cachedTools !== tools) {
      Effect.runFork(
        this.logger.debug("Prompt cache breakpoint placed on the last tool definition", {
          provider: providerName,
          toolCount: Object.keys(tools).length,
        }),
      );
    }

    return { tools: cachedTools, providerNativeToolNames, toolDefinitionChars };
  }

  createChatCompletion(
    providerName: ProviderName,
    options: ChatCompletionOptions,
  ): Effect.Effect<ChatCompletionResponse, LLMError> {
    return Effect.suspend(() => this.createChatCompletionAttempt(providerName, options));
  }

  private createChatCompletionAttempt(
    providerName: ProviderName,
    options: ChatCompletionOptions,
  ): Effect.Effect<ChatCompletionResponse, LLMError> {
    let attemptedUrl: string | undefined;
    let requestStartedAt: number | undefined;
    return Effect.tryPromise({
      try: async (signal) => {
        await this.refreshRuntimeConfigIfChanged();
        const effectiveLLMConfig = mergeProviderOverridesIntoLLMConfig(
          this.config.llmConfig,
          options,
        );
        attemptedUrl = localRequestBaseUrl(providerName, options.model, effectiveLLMConfig);
        const timingStart = Date.now();
        requestStartedAt = timingStart;
        Effect.runFork(
          this.logger.debug("LLM completion started", {
            provider: providerName,
            model: options.model,
            ...llmEndpointHost(attemptedUrl),
          }),
        );

        if (isImageEndpointModel(providerName, options.model)) {
          return generateImageCompletion({
            provider: providerName,
            modelId: options.model,
            apiKey: resolveProviderApiKey(providerName, effectiveLLMConfig),
            messages: options.messages,
            maxRetries: AI_SDK_MAX_RETRIES,
            abortSignal: signal,
          });
        }

        const modelSelectStart = Date.now();
        const model = selectModel(
          providerName,
          options.model,
          effectiveLLMConfig,
          this.modelCache,
          claudeCodeBridgeFor(providerName, options),
        );
        Effect.runFork(
          this.logger.debug(`[LLM Timing] Model selection took ${Date.now() - modelSelectStart}ms`),
        );

        const modelInfo = await this.resolveModelInfo(
          providerName,
          options.model,
          signal,
          effectiveLLMConfig,
        );
        const resolvedCapabilities = this.resolveCapabilities(
          providerName,
          options.model,
          modelInfo,
        );
        const supportsTools = modelTakesTools(options.model, resolvedCapabilities);
        const {
          tools: requestedTools,
          toolChoice: requestedToolChoice,
          toolsDisabled,
        } = buildToolConfig(supportsTools, options.tools, options.toolChoice);

        const prepared = this.prepareTools(
          providerName,
          requestedTools,
          await this.webSearchRouteIsBuiltin(
            providerName,
            requestedTools,
            options.webSearchProviders,
          ),
        );
        const tools = prepared?.tools;
        const providerNativeToolNames = prepared?.providerNativeToolNames ?? new Set<string>();

        this.reportReasoningClamp(
          providerName,
          options.model,
          options.reasoning,
          resolvedCapabilities.reasoning,
        );
        const providerOptions = buildProviderOptions(
          providerName,
          options,
          resolvedCapabilities.reasoning,
        );
        this.logReasoningRequest(
          providerName,
          options.model,
          options.reasoning,
          resolvedCapabilities.reasoning,
          providerOptions,
        );

        const coreMessages = await this.convertRequestMessages(
          options,
          providerName,
          effectiveLLMConfig,
        );

        const generateTextStart = Date.now();
        Effect.runFork(this.logger.debug(`[LLM Timing] Calling generateText...`));
        const outputSchema =
          options.outputSchema !== undefined
            ? providerOutputSchema(options.outputSchema)
            : undefined;
        const result = await generateText({
          model,
          messages: coreMessages,
          allowSystemInMessages: true,
          maxRetries: AI_SDK_MAX_RETRIES,
          ...(outputSchema !== undefined
            ? { output: Output.object({ schema: outputSchema.schema }) }
            : {}),
          ...(typeof options.temperature === "number" && modelInfo?.supportsTemperature !== false
            ? { temperature: options.temperature }
            : {}),
          ...(tools ? { tools } : {}),
          ...(requestedToolChoice ? { toolChoice: requestedToolChoice } : {}),
          ...(providerOptions ? { providerOptions } : {}),
          abortSignal: signal,
          stopWhen: SDK_STOP_CONDITIONS,
        });
        Effect.runFork(
          this.logger.debug(
            `[LLM Timing] generateText completed in ${Date.now() - generateTextStart}ms`,
          ),
        );
        Effect.runFork(
          this.logger.info("LLM completion finished", {
            provider: providerName,
            model: options.model,
            durationMs: Date.now() - timingStart,
            finishReason: result.finishReason,
            inputTokens: result.totalUsage.inputTokens,
            outputTokens: result.totalUsage.outputTokens,
          }),
        );

        if (toolsDisabled) {
          Effect.runFork(
            this.logger.info("Tools skipped because model does not support tools", {
              provider: providerName,
            }),
          );
        }

        const responseModel = options.model;
        const content =
          outputSchema !== undefined
            ? (structuredOutputText(result, outputSchema.wrapped) ?? result.text ?? "")
            : (result.text ?? "");
        // Files the model itself produced. Empty for every text-only model, so this costs
        // nothing on the common path.
        let toolCalls: ChatCompletionResponse["toolCalls"] = undefined;
        let usage: ChatCompletionResponse["usage"] = undefined;

        // Extract usage information
        if (result.usage) {
          const usageData = result.usage;
          const providerMetadata = result.providerMetadata;
          const billedCostUSD = routerBilledCostUSD(providerName, providerMetadata);
          usage = {
            promptTokens: usageData.inputTokens ?? 0,
            completionTokens: usageData.outputTokens ?? 0,
            totalTokens: usageData.totalTokens ?? 0,
            ...(usageData.outputTokenDetails?.reasoningTokens != null && {
              reasoningTokens: usageData.outputTokenDetails.reasoningTokens,
            }),
            ...(usageData.inputTokenDetails?.cacheReadTokens != null && {
              cacheReadTokens: usageData.inputTokenDetails.cacheReadTokens,
            }),
            ...(usageData.inputTokenDetails?.cacheWriteTokens != null && {
              cacheWriteTokens: usageData.inputTokenDetails.cacheWriteTokens,
            }),
            ...(billedCostUSD !== undefined ? { billedCostUSD } : {}),
          };
        }

        // Extract tool calls if present, filtering out provider-native tool calls.
        // Provider-native tools (e.g., OpenAI web search) are handled server-side by the
        // provider during the API call. The results are already embedded in the response
        // content. We must not pass these to Jazz's tool executor.
        if (result.toolCalls && result.toolCalls.length > 0) {
          // Log provider-native tool calls so they're visible to the user
          for (const tc of result.toolCalls) {
            if (providerNativeToolNames.has(tc.toolName)) {
              Effect.runFork(
                this.logger.info("Provider-native tool used", {
                  provider: providerName,
                  toolKind:
                    tc.toolName === "web_search"
                      ? "web_search"
                      : tc.toolName === "web_fetch"
                        ? "web_fetch"
                        : "other",
                }),
              );
            }
          }

          if (!result.toolCalls.every((toolCall) => hasToolCallIdentity(toolCall))) {
            Effect.runFork(
              this.logger.warn("Tool call completed without an id or name, failing the step", {
                provider: providerName,
                model: options.model,
                toolCallCount: result.toolCalls.length,
              }),
            );
            throw malformedToolCallError(providerName);
          }

          const filteredToolCalls = result.toolCalls.filter(
            (tc: TypedToolCall<ToolSet>) =>
              !providerNativeToolNames.has(tc.toolName) && !isBridgedToolName(tc.toolName),
          );

          if (filteredToolCalls.length > 0) {
            toolCalls = filteredToolCalls.map((tc: TypedToolCall<ToolSet>) => toJazzToolCall(tc));
          }
        }

        const generatedArtifacts = await saveModelGeneratedFiles(result.files ?? [], responseModel);

        const reasoningParts = extractReasoningParts(result.response.messages, providerName);

        const resultObj: ChatCompletionResponse = {
          id: shortUUID.generate(),
          model: responseModel,
          content,
          ...(reasoningParts ? { reasoningParts } : {}),
          ...(toolCalls ? { toolCalls } : {}),
          ...(usage ? { usage } : {}),
          ...(toolsDisabled ? { toolsDisabled } : {}),
          finishReason: toFinishReason(result.finishReason),
          ...(generatedArtifacts.length > 0 ? { artifacts: generatedArtifacts } : {}),
          ...(prepared
            ? {
                toolDefinitionChars: prepared.toolDefinitionChars,
                toolDefinitionCount: Object.keys(prepared.tools).length,
              }
            : {}),
        };
        return resultObj;
      },
      catch: (error: unknown) => {
        const llmError = convertToLLMError(error, providerName, attemptedUrl);

        Effect.runFork(
          this.logger.error("LLM request failed", {
            ...safeLLMErrorMetadata(error, providerName, llmError._tag),
            model: options.model,
            mode: "generate",
            ...llmEndpointHost(attemptedUrl),
            ...(requestStartedAt === undefined ? {} : { elapsedMs: Date.now() - requestStartedAt }),
          }),
        );

        return llmError;
      },
    });
  }

  readonly supportsNativeWebSearch = (
    providerName: ProviderName,
  ): Effect.Effect<boolean, never> => {
    return Effect.succeed(checkProviderNativeWebSearchSupport(providerName, this.logger));
  };

  readonly fetchOllamaModelDetails = (
    baseUrl: string,
    model: string,
  ): Effect.Effect<OllamaShowExtras, unknown> => {
    return Effect.tryPromise({
      try: (signal) => fetchOllamaModelDetails(baseUrl, model, signal),
      catch: (error) => error,
    });
  };

  readonly fetchLlamaCppServerModel = (
    baseUrl: string,
    apiKey?: string,
  ): Effect.Effect<LlamaCppServerModel, unknown> => {
    return Effect.tryPromise({
      try: (signal) =>
        fetchLlamaCppServerModel(baseUrl, apiKey ?? resolveProviderApiKey("llamacpp"), signal),
      catch: (error) => error,
    });
  };

  readonly fetchVllmServerModel = (
    baseUrl: string,
    preferredModelId: string,
    apiKey?: string,
  ): Effect.Effect<{ modelId?: string; contextWindow?: number }, unknown> => {
    return Effect.tryPromise({
      try: (signal) =>
        fetchVllmServerModel(
          baseUrl,
          preferredModelId,
          apiKey ?? resolveProviderApiKey("vllm"),
          signal,
        ),
      catch: (error) => error,
    });
  };

  readonly fetchSglangServerModel = (
    baseUrl: string,
    preferredModelId: string,
    apiKey?: string,
  ): Effect.Effect<{ modelId?: string; contextWindow?: number }, unknown> => {
    return Effect.tryPromise({
      try: (signal) =>
        fetchSglangServerModel(
          baseUrl,
          preferredModelId,
          apiKey ?? resolveProviderApiKey("sglang"),
          signal,
        ),
      catch: (error) => error,
    });
  };

  readonly resolveLocalProviderBaseUrl = (
    provider: LocalServerProvider,
    llmConfig?: LLMConfig,
  ): string => {
    return resolveLocalProviderBaseUrl(provider, llmConfig);
  };

  createStreamingChatCompletion(
    providerName: ProviderName,
    options: ChatCompletionOptions,
  ): Effect.Effect<StreamingResult, LLMError> {
    return Effect.suspend(() => this.createStreamingChatCompletionAttempt(providerName, options));
  }

  /**
   * An image-endpoint model produces its picture in one request, so there is nothing to stream:
   * the stream is empty and the picture arrives as the response.
   */
  private createImageGenerationResult(
    providerName: ProviderName,
    options: ChatCompletionOptions,
  ): Effect.Effect<StreamingResult, LLMError> {
    const abortController = new AbortController();
    return Effect.succeed({
      stream: Stream.empty,
      response: Effect.tryPromise({
        try: async () => {
          await this.refreshRuntimeConfigIfChanged();
          const effectiveLLMConfig = mergeProviderOverridesIntoLLMConfig(
            this.config.llmConfig,
            options,
          );
          return generateImageCompletion({
            provider: providerName,
            modelId: options.model,
            apiKey: resolveProviderApiKey(providerName, effectiveLLMConfig),
            messages: options.messages,
            maxRetries: AI_SDK_MAX_RETRIES,
            abortSignal: abortController.signal,
          });
        },
        catch: (error) => {
          const llmError = convertToLLMError(error, providerName, undefined);
          Effect.runFork(
            this.logger.error("LLM request failed", {
              ...safeLLMErrorMetadata(error, providerName, llmError._tag),
              model: options.model,
              mode: "image",
            }),
          );
          return llmError;
        },
      }),
      cancel: Effect.sync(() => abortController.abort()),
    });
  }

  private createStreamingChatCompletionAttempt(
    providerName: ProviderName,
    options: ChatCompletionOptions,
  ): Effect.Effect<StreamingResult, LLMError> {
    let attemptedUrl: string | undefined;
    if (isImageEndpointModel(providerName, options.model)) {
      return this.createImageGenerationResult(providerName, options);
    }
    return Effect.tryPromise({
      try: async (signal) => {
        await this.refreshRuntimeConfigIfChanged();
        const effectiveLLMConfig = mergeProviderOverridesIntoLLMConfig(
          this.config.llmConfig,
          options,
        );
        attemptedUrl = localRequestBaseUrl(providerName, options.model, effectiveLLMConfig);
        const timingStart = Date.now();
        Effect.runFork(
          this.logger.debug("LLM streaming completion started", {
            provider: providerName,
            model: options.model,
          }),
        );

        const modelSelectStart = Date.now();
        const model = selectModel(
          providerName,
          options.model,
          effectiveLLMConfig,
          this.modelCache,
          claudeCodeBridgeFor(providerName, options),
        );
        Effect.runFork(
          this.logger.debug(`[LLM Timing] Model selection took ${Date.now() - modelSelectStart}ms`),
        );

        const modelInfo = await this.resolveModelInfo(
          providerName,
          options.model,
          signal,
          effectiveLLMConfig,
        );
        const resolvedCapabilities = this.resolveCapabilities(
          providerName,
          options.model,
          modelInfo,
        );
        this.reportReasoningClamp(
          providerName,
          options.model,
          options.reasoning,
          resolvedCapabilities.reasoning,
        );
        const providerOptions = buildProviderOptions(
          providerName,
          options,
          resolvedCapabilities.reasoning,
        );
        this.logReasoningRequest(
          providerName,
          options.model,
          options.reasoning,
          resolvedCapabilities.reasoning,
          providerOptions,
        );

        const coreMessages = await this.convertRequestMessages(
          options,
          providerName,
          effectiveLLMConfig,
        );

        return {
          timingStart,
          model,
          modelInfo,
          resolvedCapabilities,
          providerOptions,
          coreMessages,
        };
      },
      catch: (error) => convertToLLMError(error, providerName, attemptedUrl),
    }).pipe(
      Effect.flatMap(
        ({
          timingStart,
          model,
          modelInfo,
          resolvedCapabilities,
          providerOptions,
          coreMessages,
        }) => {
          const abortController = new AbortController();

          const responseDeferred = createDeferred<ChatCompletionResponse>();

          let processorRef: StreamProcessor | null = null;
          let streamSettled = false;
          const stream = Stream.callback<StreamEvent, LLMError>((queue) => {
            const emit = (
              effect: Effect.Effect<Chunk.Chunk<StreamEvent>, Option.Option<LLMError>>,
            ): void => {
              emitToQueue(queue, effect);
            };
            void (async (): Promise<void> => {
              let streamTextResult: StreamTextResult | undefined;
              try {
                const streamTextStart = Date.now();
                Effect.runFork(
                  this.logger.debug(
                    `[LLM Timing] 🚀 Calling streamText at +${streamTextStart - timingStart}ms...`,
                  ),
                );

                const reasoningParser = selectParser({
                  provider: providerName,
                  modelId: options.model,
                  ...(modelInfo?.chatTemplate ? { chatTemplate: modelInfo.chatTemplate } : {}),
                  ...(modelInfo?.capabilities ? { capabilities: modelInfo.capabilities } : {}),
                });
                const supportsTools = modelTakesTools(options.model, resolvedCapabilities);
                const {
                  tools: requestedTools,
                  toolChoice: requestedToolChoice,
                  toolsDisabled,
                } = buildToolConfig(supportsTools, options.tools, options.toolChoice);

                const prepared = this.prepareTools(
                  providerName,
                  requestedTools,
                  await this.webSearchRouteIsBuiltin(
                    providerName,
                    requestedTools,
                    options.webSearchProviders,
                  ),
                );
                const tools = prepared?.tools;

                if (toolsDisabled) {
                  Effect.runFork(
                    this.logger.info("Tools skipped because model does not support tools", {
                      provider: providerName,
                    }),
                  );
                }

                const idleBudgetMs = resolveStreamIdleTimeoutMs(
                  this.config.llmConfig?.streamIdleTimeoutMs,
                );
                Effect.runFork(
                  this.logger.info("LLM stream started", {
                    provider: providerName,
                    model: options.model,
                    ...llmEndpointHost(attemptedUrl),
                    messageCount: coreMessages.length,
                    toolCount: tools === undefined ? 0 : Object.keys(tools).length,
                    reasoning: options.reasoning ?? "default",
                    setupMs: Date.now() - timingStart,
                    idleBudgetMs,
                    firstContentBudgetMs: Math.max(idleBudgetMs, FIRST_CONTENT_TIMEOUT_MS),
                    maxRetries: AI_SDK_MAX_RETRIES,
                  }),
                );
                streamTextResult = streamText({
                  model,
                  messages: coreMessages,
                  allowSystemInMessages: true,
                  maxRetries: AI_SDK_MAX_RETRIES,
                  ...(typeof options.temperature === "number" &&
                  modelInfo?.supportsTemperature !== false
                    ? { temperature: options.temperature }
                    : {}),
                  ...(tools ? { tools } : {}),
                  ...(requestedToolChoice ? { toolChoice: requestedToolChoice } : {}),
                  ...(providerOptions ? { providerOptions } : {}),
                  abortSignal: abortController.signal,
                  stopWhen: SDK_STOP_CONDITIONS,
                  // The stream carries the error to the processor, which reports and retries
                  // it; without this the SDK also dumps the raw error object to stderr.
                  onError: ({ error }) => {
                    Effect.runFork(
                      this.logger.debug(
                        "Provider stream error",
                        safeLLMErrorMetadata(error, providerName, "stream"),
                      ),
                    );
                  },
                });
                const result = streamTextResult;

                Effect.runFork(
                  this.logger.debug(
                    `[LLM Timing] ✓ streamText returned (initialization) in ${Date.now() - streamTextStart}ms`,
                  ),
                );

                const providerNativeToolNames = prepared?.providerNativeToolNames;

                this.goldenRecorder ??= goldenRecorderFromEnv(
                  providerName,
                  options.model,
                  [resolveProviderApiKey(providerName, this.config.llmConfig)].filter(
                    (key): key is string => typeof key === "string",
                  ),
                );
                const callRecording = this.goldenRecorder?.beginCall(
                  summarizeRequest(options.messages, options.tools),
                );

                const processor = new StreamProcessor(
                  {
                    providerName,
                    modelName: options.model,
                    ...(callRecording
                      ? { observePart: (part: unknown) => callRecording.observePart(part) }
                      : {}),
                    streamIdleTimeoutMs: this.config.llmConfig?.streamIdleTimeoutMs,
                    hasReasoningEnabled:
                      options.reasoning !== undefined && options.reasoning !== "disable",
                    startTime: Date.now(),
                    toolsDisabled,
                    ...(providerNativeToolNames && { providerNativeToolNames }),
                    ...(reasoningParser ? { reasoningParser } : {}),
                    ...(prepared
                      ? {
                          toolDefinitionChars: prepared.toolDefinitionChars,
                          toolDefinitionCount: Object.keys(prepared.tools).length,
                        }
                      : {}),
                  },
                  emit,
                  this.logger,
                );
                processorRef = processor;

                // Process the stream and get final response
                const finalResponse = await processor.process(result);
                callRecording?.finish();

                // `files` resolves once the stream finishes, so media a model emitted mid-answer
                // is saved after the text has already been rendered. Awaited here rather than in
                // the processor so streaming stays purely about text deltas.
                const files = await Promise.race([
                  result.files,
                  new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 5_000)),
                ]);
                if (files === undefined) {
                  Effect.runFork(
                    this.logger.warn(
                      "[LLM] Stream finished but `files` never resolved; skipping generated-file capture",
                      { provider: providerName, model: options.model },
                    ),
                  );
                }
                const streamedArtifacts = await saveModelGeneratedFiles(files ?? [], options.model);

                // Resolve deferred for consumers who just await response
                responseDeferred.resolve(
                  streamedArtifacts.length > 0
                    ? { ...finalResponse, artifacts: streamedArtifacts }
                    : finalResponse,
                );

                // Close the stream
                processor.close();
              } catch (error) {
                // Suppress unhandled rejections on streamText DelayedPromise fields.
                // When the stream fails these all reject; we only consume fullStream,
                // so they'd otherwise surface as Bun/Node unhandled-rejection dumps.
                if (streamTextResult) {
                  suppressStreamTextUnhandledRejections(streamTextResult);
                }

                const llmError = convertToLLMError(error, providerName, attemptedUrl);
                Effect.runFork(
                  this.logger.error("LLM request failed", {
                    ...safeLLMErrorMetadata(error, providerName, llmError._tag),
                    model: options.model,
                    mode: "stream",
                    ...llmEndpointHost(attemptedUrl),
                    elapsedMs: Date.now() - timingStart,
                  }),
                );

                void emit(Effect.fail(Option.some(llmError)));

                responseDeferred.reject(llmError);
              } finally {
                streamSettled = true;
                if (processorRef && !abortController.signal.aborted) {
                  processorRef.cancel();
                }
              }
            })();

            // Runs when the consumer stops pulling: an interrupt (Esc, `--timeout`,
            // SIGTERM, an LLM wait timeout) aborts the provider request instead of leaving
            // it streaming tokens nobody reads.
            return Effect.addFinalizer(() =>
              Effect.sync(() => {
                if (streamSettled) {
                  return;
                }
                Effect.runFork(
                  this.logger.info("LLM stream abandoned by consumer", {
                    ...(processorRef?.progress() ?? {
                      provider: providerName,
                      model: options.model,
                      elapsedMs: Date.now() - timingStart,
                    }),
                    reason: "consumer_interrupted",
                  }),
                );
                processorRef?.cancel();
                abortController.abort();
              }),
            );
          });

          return Effect.succeed({
            stream,
            response: Effect.tryPromise({
              try: () => responseDeferred.promise,
              catch: (error) => convertToLLMError(error, providerName, attemptedUrl),
            }),
            cancel: Effect.sync(() => {
              if (processorRef) {
                processorRef.cancel();
              }
              abortController.abort();
            }),
          });
        },
      ), // close Effect.flatMap
    ); // close pipe
  }
}

export function createAISDKServiceLayer(): Layer.Layer<
  LLMService,
  LLMConfigurationError,
  AgentConfigService | LoggerService
> {
  return Layer.effect(
    LLMServiceTag,
    Effect.gen(function* () {
      const configService = yield* AgentConfigServiceTag;
      const logger = yield* LoggerServiceTag;
      const appConfig = yield* configService.appConfig;

      const configuredProviders = getConfiguredProviders(appConfig.llm);

      if (configuredProviders.length === 0) {
        return yield* Effect.fail(
          new LLMConfigurationError({
            provider: "unknown",
            message:
              "No LLM API keys configured. Set config.llm.<provider>.api_key or env (e.g., OPENAI_API_KEY).",
          }),
        );
      }

      const cfg: AISDKConfig = {
        ...(appConfig.llm ? { llmConfig: appConfig.llm } : {}),
        ...(appConfig.web_search ? { webSearchConfig: appConfig.web_search } : {}),
      };
      return new AISDKService(cfg, configService, logger);
    }),
  );
}
