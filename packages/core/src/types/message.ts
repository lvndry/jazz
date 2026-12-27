/**
 * @fileoverview Chat message types for LLM communication
 *
 * Defines the data structures used for communicating with LLMs, including
 * message roles (system, user, assistant, tool), content, and tool call metadata.
 * These types follow the OpenAI API format and are compatible with multiple
 * LLM providers through adapter layers.
 */

import type { MessageAttachment } from "./attachment";

/**
 * LLM message types
 */

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface StoredReasoningPart {
  /** Stored verbatim — never sanitized or trimmed; provider signatures validate exact bytes. */
  text: string;
  /** Provider that produced this part (e.g. "anthropic"); replay is gated on exact match. */
  provider: string;
  /** Opaque provider payload from the AI SDK reasoning part (signatures, encrypted content, item ids). */
  providerOptions?: Record<string, Record<string, JsonValue>>;
}

/**
 * Individual chat message in a conversation with an LLM
 *
 * Messages form the conversation context between a user and an AI assistant.
 * Each message has a role, content, and optionally tool-specific metadata.
 */
/** User text the host received directly, which the model may quote as the basis for a memory write. */
export interface MemorySource {
  readonly id: string;
  readonly text: string;
}

/** A memory entry a tool showed the model, declared by the tool that showed it. */
export interface MemoryExposure {
  /** Canonical `<scope>/<rest>` path, as the memory tools address it. */
  readonly path: string;
  /** sha256 of the entry text shown; equals the entry's content hash when `complete`. */
  readonly shownContentHash: string;
  /** Whether the whole entry was shown rather than a partial range. */
  readonly complete: boolean;
}

/** A situational memory entry matched to a user message, as it read when the message was sent. */
export interface RecalledMemory {
  readonly scope: string;
  readonly topic: string;
  readonly summary: string;
  /** Scope-qualified path, as the memory tools address it. */
  readonly path: string;
}

/** An exposure plus the hash of the tool message carrying it, so an edited or cleared message no longer counts. */
export interface MemoryDelivery extends MemoryExposure {
  readonly messageContentHash: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /**
   * For role === "system": length of the leading span of `content` that is identical on every
   * turn of a conversation. A provider with prefix caching puts a cache breakpoint after it so
   * the live remainder (date, preferences, AGENTS.md, skills index) can change without
   * invalidating it. `content` always holds the whole prompt; providers without prefix caching
   * ignore this field.
   */
  stablePrefixLength?: number;
  /**
   * This message's id in its conversation log, set by the log when it is read or saved. Lets a
   * save append only what the log does not hold yet. Storage bookkeeping: never sent to a model.
   */
  entryId?: string;
  /** Retained through compaction so a later turn can still quote it; tool output never carries one. */
  memorySource?: MemorySource;
  /**
   * Host-recorded external-content exposure. Tool delivery sets this and compaction carries it
   * into summaries, so clearing text or resuming a stored conversation cannot relax egress.
   * Never derive this field from model-authored summary text.
   */
  readonly egressTainted?: true;
  /**
   * For role === "user": saved memory entries matched to this message. Rendered after `content`
   * when a request is built, so transcripts, titles and memory quotes see only what was typed.
   */
  recalledMemories?: readonly RecalledMemory[];
  name?: string;
  /**
   * For role === "tool": the id of the tool call this message responds to
   */
  tool_call_id?: string;
  /** Deferred-tier tools this tool result unlocked, in unlock order; later runs of the conversation declare them again. */
  unlockedToolNames?: readonly string[];
  /** Memory entries this tool result showed; counted as exposed only while these exact bytes reach a request. */
  memoryDeliveries?: readonly MemoryDelivery[];
  /**
   * Set when this message's original content has been replaced by a placeholder to
   * reclaim context (see `clearToolResults`). Marks the message as already reclaimed
   * so later passes skip it, and distinguishes a stub from a genuinely short result.
   */
  cleared?: true;
  /**
   * Marks a message's role in compaction rather than its literal content.
   * "summary" is an assistant message holding a compaction summary rather than model
   * output — identified by flag rather than position so summarization can carry it
   * forward as prior state instead of re-summarizing its own previous summary.
   * "task" is a user message holding a task specification (e.g. a workflow's prompt)
   * rather than conversational history — pinned so compaction never summarizes it away,
   * the same way the system message at index 0 is pinned.
   * "continuation" is the synthetic turn-taking nudge compaction re-inserts after every
   * cycle — discarded (not pinned) on the next split, since the rebuild always appends a
   * fresh one; keeping an old instance around too would duplicate it.
   * "ephemeral" is a request-only message (the per-turn context/budget pressure nudge)
   * appended to a single LLM request and never persisted to history. Its content changes
   * every turn (live token counts, percentages), so request assembly must not land the
   * conversation prompt-cache breakpoint on it — the breakpoint belongs on the last
   * persisted message so the stable prefix keeps re-hitting the cache.
   */
  kind?: "summary" | "task" | "continuation" | "ephemeral";
  /**
   * For role === "assistant": include tool calls emitted by the model so that
   * subsequent tool messages are valid according to the OpenAI API.
   *
   * For Google/Gemini models, thought_signature must be preserved to maintain
   * reasoning context across function calls.
   */
  tool_calls?: ReadonlyArray<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
    /**
     * Google Gemini thought_signature - encrypted representation of model's
     * internal reasoning. Must be preserved when present to maintain context.
     */
    thought_signature?: string;
  }>;
  /**
   * For role === "assistant": reasoning blocks captured from the provider,
   * replayed on later requests when the provider and model accept it (Anthropic
   * thinking signatures, OpenAI encrypted reasoning, DeepSeek, Moonshot and
   * vLLM reasoning_content). The adapter's `resolveReasoningReplay` decides which
   * messages replay; parts are kept for every provider regardless.
   */
  reasoning_parts?: ReadonlyArray<StoredReasoningPart>;
  /**
   * Non-text files (image/pdf/audio/video) carried alongside `content`.
   *
   * Held as paths, not bytes — this type is JSON-serialized to conversation history, so
   * inlining media would balloon it. Bytes are loaded (or uploaded) at request time.
   *
   * Because these live outside `content`, anything reasoning about total context size must
   * account for them explicitly; `TokenCounter.countMessage` does, and code that only reads
   * `content` will silently undercount.
   */
  attachments?: ReadonlyArray<MessageAttachment>;
}

/**
 * A non-empty list of chat messages, usually starting with a system message.
 * This type helps ensure that we always have at least one message (typically the system prompt)
 * when communicating with LLMs.
 */
/* Non-empty array of chat messages for LLM requests
 *
 * Ensures that conversations always contain at least one message (typically the
 * system prompt) when sending requests to LLMs. This type-level constraint helps
 * prevent malformed API calls.
 *
 */
export type ConversationMessages = [ChatMessage, ...ChatMessage[]];
