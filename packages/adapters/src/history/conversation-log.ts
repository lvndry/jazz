/**
 * Append-only conversation logs — the whole of Jazz's conversation history.
 *
 * One conversation is one file of newline-delimited JSON events at
 * `{historyDirectory}/conversations/{agentId}/{conversationId}.jsonl`. A turn is
 * recorded by appending what is new, so a save costs what changed rather than the
 * length of the conversation.
 *
 * There is no index. An earlier design kept one per agent to avoid reading the logs, then
 * read every log anyway to fill the transcripts back in — so it bought nothing and cost a
 * lock file, an atomic rewrite, a rebuild path, and a second source of truth that could
 * disagree with the first. Reading a whole history measures in single-digit milliseconds;
 * the directory is the index.
 *
 * Three properties matter more than elegance:
 *
 * - **Crash tolerance.** A process killed mid-write leaves a partial final line. Readers
 *   drop unparseable lines rather than rejecting the file, and the next append
 *   re-terminates the record, so at most the interrupted turn is lost.
 * - **Monotonic history.** A save only adds. Each message names the entry it follows, so the
 *   log is a tree (see `conversation-tree.ts`): `/retry` and edits branch, and compaction or
 *   the history cap append a `context` entry naming what the model sees from then on. Nothing
 *   said is ever hidden or removed, and search reads every branch.
 * - **Only what was said.** System prompts are not recorded. They are rebuilt from the
 *   persona, tools and skills on every run, so a stored copy is stale the moment it lands,
 *   and the one reader that ever saw them filtered them straight back out.
 *
 * The UI scrollback follows the same rule as messages: a save only adds. It appends a
 * `ui-append` with the entries added since the last save, a `ui-update` for saved entries whose
 * content changed, and a `ui-reset` when the scrollback starts over (`/clear`); readers show what
 * follows the last reset, and what came before stays in the file. Logs from before version 4
 * wrote whole `ui-transcript` snapshots instead; the first save of such a log drops the UI events
 * an older snapshot superseded.
 *
 * A save needs to know what the log already holds. The process that last wrote a log caches
 * that, keyed by the file's size, modification time and inode, so a chat that saves every
 * turn reads its log once rather than once per turn. Any other writer changes the key, and
 * the next save reads the file again.
 */
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { checkpointTitle } from "@jazz/core/agent/context/checkpoint-title";
import {
  repairToolCallIdentities,
  type ToolCallIdentityRepair,
} from "@jazz/core/agent/context/tool-call-identity";
import { LoggerServiceTag } from "@jazz/core/interfaces/logger";
import { isTerminalOutputKind } from "@jazz/core/interfaces/terminal";
import { typedText } from "@jazz/core/memory/source-trust";
import type { ChatApprovalMode } from "@jazz/core/types/config";
import type { ChatMessage } from "@jazz/core/types/message";
import type { PresentationEntry } from "@jazz/core/types/presentation-content";
import { presentationEntrySchema } from "@jazz/core/types/presentation-content-schema";
import { toError } from "@jazz/core/utils/errors";
import { getHistoryDirectory } from "@jazz/core/utils/paths";
import { stateDirectoryMode, stateFileMode } from "@jazz/core/utils/private-mode";
import { writeFileStringAtomic } from "@jazz/core/utils/storage";
import { storageSafeSegment } from "@jazz/core/utils/storage-id";
import { Effect, FileSystem, Option } from "effect";
import {
  buildConversationTree,
  contextPath,
  conversationBranches,
  type ConversationBranch,
  legacyMessageId,
  planSave,
  treeAppendState,
  type KeepRun,
  type TreeAppendState,
  type TreeEvent,
} from "./conversation-tree";

const CONVERSATION_LOCKS_DIRECTORY_NAME = "conversation-locks";

/**
 * Schema version stamped on every header.
 *
 * 4 gives every message an `id` and the `parentId` it follows, adds `context` and `leaf`
 * entries, and retires `rewrite`. Older logs read as chains and are upgraded on the next save.
 *
 * 3 stores semantic presentation entries with source IDs and structured facts.
 * Version 2 UI text remains readable; the next save upgrades it atomically.
 *
 * 2 dropped the derived `conversationId` field, stopped recording system messages, and moved
 * from one flat directory of `{agent}~{conversation}.jsonl` to a directory per agent.
 *
 * The version only guards events this version may misread or, by appending, corrupt.
 */
export const CONVERSATION_LOG_VERSION = 4;

const CONVERSATIONS_DIRECTORY_NAME = "conversations";
const CONVERSATION_LOG_EXTENSION = ".jsonl";
const ARCHIVE_DIRECTORY_NAME = "archive";
const ARCHIVED_LOG_EXTENSION = ".jsonl.gz";

/** Characters of a message compared when checking whether a log still matches a transcript. */
const MESSAGE_FINGERPRINT_CHARS = 12;

/** Characters of the first user message used when a conversation was never given a title. */
const DERIVED_TITLE_CHARS = 48;

/**
 * Shown for a conversation with neither a title nor a user message yet. A display string only:
 * a conversation without a title has `title: undefined`, so this is never saved.
 */
export const UNTITLED_CONVERSATION_TITLE = "untitled conversation";

/**
 * Header `titleFormat` of logs whose stored titles are all real. Jazz before it saved
 * {@link UNTITLED_CONVERSATION_TITLE} as a title, so in a log without it that string is read as
 * no title; the first save of such a log drops those records and stamps the format.
 */
export const REAL_TITLES_FORMAT = 2;

/**
 * Header `titleFormat` of logs that mark the titles a person gave with `titleSource: "user"`.
 * In an older log an unmarked title counts as a person's when it is not the first user message
 * cut short, which is the only title Jazz derived itself.
 */
export const TITLE_SOURCE_FORMAT = 3;

/**
 * Who named a conversation: `user` for a title a person gave it, which nothing renames;
 * `auto` for one Jazz chose (the first user message, a run's name, a compaction checkpoint's
 * title), which the next checkpoint replaces.
 */
export type ConversationTitleSource = "user" | "auto";

/** How a conversation is named on screen. */
export function displayConversationTitle(title: string | undefined): string {
  return title ?? UNTITLED_CONVERSATION_TITLE;
}

/** Bytes read at a time while looking for the end of a log's header line. */
const HEADER_READ_CHUNK_BYTES = 4096;

/** Logs whose append state one process keeps; a chat touches one, a daemon a handful. */
const MAX_CACHED_APPEND_STATES = 64;

function fingerprint(value: string, chars: number): string {
  return createHash("sha1").update(value).digest("hex").slice(0, chars);
}

/** Directory holding every agent's conversation logs. */
export function getConversationLogsDirectory(historyDirectory?: string): string {
  return path.join(historyDirectory ?? getHistoryDirectory(), CONVERSATIONS_DIRECTORY_NAME);
}

/** Directory holding one agent's conversation logs. */
export function agentConversationsDirectory(agentId: string, historyDirectory?: string): string {
  return path.join(getConversationLogsDirectory(historyDirectory), storageSafeSegment(agentId));
}

/** Path of one conversation's log. */
export function conversationLogPath(
  agentId: string,
  conversationId: string,
  historyDirectory?: string,
): string {
  return conversationLogPathForSegments(
    storageSafeSegment(agentId),
    storageSafeSegment(conversationId),
    historyDirectory,
  );
}

/** `conversationLogPath` for ids already reduced to path segments, as the `work/` layout holds them. */
export function conversationLogPathForSegments(
  agentSegment: string,
  conversationSegment: string,
  historyDirectory?: string,
): string {
  return path.join(
    getConversationLogsDirectory(historyDirectory),
    agentSegment,
    `${conversationSegment}${CONVERSATION_LOG_EXTENSION}`,
  );
}

/** Directory under the history directory where archived conversations and legacy files go. */
export function getHistoryArchiveDirectory(historyDirectory?: string): string {
  return path.join(historyDirectory ?? getHistoryDirectory(), ARCHIVE_DIRECTORY_NAME);
}

/** Where one conversation's log is kept, gzip-compressed, once it is archived. */
export function archivedConversationLogPath(
  agentId: string,
  conversationId: string,
  historyDirectory?: string,
): string {
  return path.join(
    getHistoryArchiveDirectory(historyDirectory),
    CONVERSATIONS_DIRECTORY_NAME,
    storageSafeSegment(agentId),
    `${storageSafeSegment(conversationId)}${ARCHIVED_LOG_EXTENSION}`,
  );
}

/**
 * Cross-process lock held for a whole turn on one conversation (see `conversation-lease.ts`);
 * beside the save locks, out of `conversations/` so listing never sees it.
 */
export function conversationTurnLockPath(
  agentId: string,
  conversationId: string,
  historyDirectory?: string,
): string {
  return conversationTurnLockPathForSegments(
    storageSafeSegment(agentId),
    storageSafeSegment(conversationId),
    historyDirectory,
  );
}

/** `conversationTurnLockPath` for ids already reduced to path segments, as the `work/` layout holds them. */
export function conversationTurnLockPathForSegments(
  agentSegment: string,
  conversationSegment: string,
  historyDirectory?: string,
): string {
  return path.join(
    historyDirectory ?? getHistoryDirectory(),
    CONVERSATION_LOCKS_DIRECTORY_NAME,
    agentSegment,
    `${conversationSegment}.turn`,
  );
}

/** Cross-process lock path for one agent's saves; kept out of `conversations/` so listing never sees it. */
export function agentConversationLockPath(agentId: string, historyDirectory?: string): string {
  return path.join(
    historyDirectory ?? getHistoryDirectory(),
    CONVERSATION_LOCKS_DIRECTORY_NAME,
    `${storageSafeSegment(agentId)}.lock`,
  );
}

export interface ConversationLogHeader {
  readonly type: "conversation";
  readonly version: number;
  readonly agentId: string;
  readonly conversationId: string;
  readonly startedAt: string;
  readonly title?: string;
  readonly titleSource?: "user";
  /** {@link TITLE_SOURCE_FORMAT} for logs created since titles carry their source. */
  readonly titleFormat?: number;
}

export interface ConversationLogMessage {
  readonly type: "message";
  readonly at: string;
  readonly message: ChatMessage;
  /** Absent in logs before version 4; see `legacyMessageId`. */
  readonly id?: string;
  /** The entry this message follows; null starts a root. */
  readonly parentId?: string | null;
}

/** What the model sees from here on: the kept runs, then what follows this entry. */
export interface ConversationLogContext {
  readonly type: "context";
  readonly at: string;
  readonly id: string;
  readonly parentId: string | null;
  readonly keep: readonly KeepRun[];
}

/** The conversation continues from `id` (null: from nothing) instead of the last entry. */
export interface ConversationLogLeaf {
  readonly type: "leaf";
  readonly at: string;
  readonly id: string | null;
}

export interface ConversationLogMeta {
  readonly type: "meta";
  readonly at: string;
  readonly title?: string;
  readonly titleSource?: "user";
  /** Set on the title Jazz's namer wrote, so the conversation is never named twice. */
  readonly generated?: true;
}

/** The approval mode the conversation runs in from here on, until the next such record. */
export interface ConversationLogApprovalMode {
  readonly type: "approval-mode";
  readonly at: string;
  readonly mode: ChatApprovalMode;
}

/** Version 3 and older: compaction replaced the transcript, and what follows starts over. */
export interface ConversationLogRewrite {
  readonly type: "rewrite";
  readonly at: string;
}

/**
 * A full snapshot of the UI-only scrollback, deliberately separate from model-facing messages.
 * Readers replace whatever scrollback they had accumulated.
 */
export interface ConversationLogUiTranscript {
  readonly type: "ui-transcript";
  readonly at: string;
  readonly entries: readonly ConversationUiEntry[];
}

/** Scrollback entries added since the previous save. Readers append them. */
export interface ConversationLogUiAppend {
  readonly type: "ui-append";
  readonly at: string;
  readonly entries: readonly ConversationUiEntry[];
}

/**
 * Entries already in the scrollback whose content changed since they were saved. Readers replace
 * each one in place, by id.
 */
export interface ConversationLogUiUpdate {
  readonly type: "ui-update";
  readonly at: string;
  readonly entries: readonly ConversationUiEntry[];
}

/**
 * The scrollback starts over here (`/clear`, a repaint that is not a continuation). What came
 * before stays in the file; readers show only what follows.
 */
export interface ConversationLogUiReset {
  readonly type: "ui-reset";
  readonly at: string;
}

export type ConversationLogEvent =
  | ConversationLogHeader
  | ConversationLogMessage
  | ConversationLogContext
  | ConversationLogLeaf
  | ConversationLogMeta
  | ConversationLogApprovalMode
  | ConversationLogRewrite
  | ConversationLogUiTranscript
  | ConversationLogUiUpdate
  | ConversationLogUiReset
  | ConversationLogUiAppend;

export type ConversationUiEntry = PresentationEntry;

/** A conversation and everything said in it. */
export interface Conversation {
  readonly agentId: string;
  readonly conversationId: string;
  /**
   * A title a person gave it, else its latest compaction checkpoint's, else the one it started
   * with or its first user message; undefined while it has none of these.
   */
  readonly title: string | undefined;
  readonly titleSource: ConversationTitleSource;
  /** Set once Jazz's namer has written a title for this conversation. */
  readonly titleGenerated?: true;
  readonly startedAt: string;
  /** When the newest message was recorded, or null before anything was said. */
  readonly lastMessageAt: string | null;
  readonly messages: ChatMessage[];
  /** Semantic UI scrollback snapshot, kept separate from messages and never sent to the model. */
  readonly uiTranscript?: readonly ConversationUiEntry[];
  /** The approval mode it was last in; undefined when it never recorded one. */
  readonly approvalMode?: ChatApprovalMode;
}

/**
 * A conversation as handed to a save: the log stamps each message with when it was recorded,
 * and refuses the save unless `basedOn` is the revision it holds.
 */
export type ConversationToSave = Omit<Conversation, "lastMessageAt" | "titleSource"> & {
  readonly basedOn: ConversationRevision;
  /** `user` records `title` as a person's, which nothing renames; any other title only names a new log. */
  readonly titleSource?: ConversationTitleSource;
};

/**
 * A conversation without its transcript.
 *
 * A separate type rather than a `Conversation` with an empty `messages`, because that
 * convention cannot distinguish "not loaded" from "nothing was said" and every caller has
 * to know which one it is holding.
 */
export interface ConversationSummary {
  readonly agentId: string;
  readonly conversationId: string;
  /** Undefined until it is given one or its first user message names it. */
  readonly title: string | undefined;
  readonly startedAt: string;
  /** When the newest message was recorded, or null before anything was said. */
  readonly lastMessageAt: string | null;
  readonly messageCount: number;
}

export interface ConversationLogFileInfo {
  readonly agentId: string;
  readonly conversationId: string;
  readonly filePath: string;
  readonly modifiedAtMs: number;
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Accepts a logged message whose `role` and `content` are well-formed. `system` is absent by
 * design: a log carrying one is from a format that no longer exists, and is dropped rather than
 * replayed into a transcript as a stale prompt.
 */
function isLoggedChatMessage(value: unknown): value is ChatMessage {
  if (!isRecordObject(value) || typeof value["content"] !== "string") {
    return false;
  }
  const calls = value["tool_calls"];
  if (
    calls !== undefined &&
    (!Array.isArray(calls) ||
      !calls.every(
        (call: unknown) =>
          isRecordObject(call) &&
          call["type"] === "function" &&
          isRecordObject(call["function"]) &&
          typeof call["function"]["arguments"] === "string",
      ))
  ) {
    return false;
  }
  const role = value["role"];
  return role === "user" || role === "assistant" || role === "tool";
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Parses one log line, returning `null` for anything unrecognizable.
 *
 * A truncated final line from a killed process lands here as a JSON syntax error; treating
 * it as "no event" is what keeps one bad write from poisoning the whole log.
 * UI batches are atomic: an invalid entry or duplicate ID rejects the event.
 * Standalone calls use version 3; only an explicit version 2 context decodes legacy text.
 */
export function parseConversationLogLine(
  line: string,
  recordIndex = 0,
  version = CONVERSATION_LOG_VERSION,
): ConversationLogEvent | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecordObject(parsed)) {
    return null;
  }

  const at = optionalString(parsed["at"]) ?? new Date(0).toISOString();
  switch (parsed["type"]) {
    case "conversation": {
      const agentId = optionalString(parsed["agentId"]);
      const conversationId = optionalString(parsed["conversationId"]);
      if (!agentId || !conversationId) {
        return null;
      }
      const title = optionalString(parsed["title"]);
      return {
        type: "conversation",
        version:
          typeof parsed["version"] === "number" ? parsed["version"] : CONVERSATION_LOG_VERSION,
        agentId,
        conversationId,
        startedAt: optionalString(parsed["startedAt"]) ?? at,
        ...(title === undefined ? {} : { title }),
        ...(parsed["titleSource"] === "user" ? { titleSource: "user" as const } : {}),
        ...(typeof parsed["titleFormat"] === "number"
          ? { titleFormat: parsed["titleFormat"] }
          : {}),
      };
    }
    case "message": {
      const message = parsed["message"];
      if (!isLoggedChatMessage(message)) {
        return null;
      }
      const id = optionalString(parsed["id"]);
      const parentId = parsed["parentId"];
      return {
        type: "message",
        at,
        message,
        ...(id === undefined ? {} : { id }),
        ...(typeof parentId === "string" || parentId === null ? { parentId } : {}),
      };
    }
    case "context": {
      const id = optionalString(parsed["id"]);
      const parentId = parsed["parentId"];
      const keep = parsed["keep"];
      if (id === undefined || !Array.isArray(keep)) {
        return null;
      }
      const runs: KeepRun[] = [];
      for (const run of keep) {
        if (!isRecordObject(run)) {
          return null;
        }
        const from = optionalString(run["from"]);
        const through = optionalString(run["through"]);
        if (from === undefined || through === undefined) {
          return null;
        }
        runs.push({ from, through });
      }
      return {
        type: "context",
        at,
        id,
        parentId: typeof parentId === "string" ? parentId : null,
        keep: runs,
      };
    }
    case "leaf": {
      const id = parsed["id"];
      if (typeof id !== "string" && id !== null) {
        return null;
      }
      return { type: "leaf", at, id };
    }
    case "meta": {
      const title = optionalString(parsed["title"]);
      if (title === undefined) {
        return null;
      }
      return {
        type: "meta",
        at,
        title,
        ...(parsed["titleSource"] === "user" ? { titleSource: "user" as const } : {}),
        ...(parsed["generated"] === true ? { generated: true as const } : {}),
      };
    }
    case "approval-mode": {
      const mode = parsed["mode"];
      if (mode !== "safe" && mode !== "yolo") {
        return null;
      }
      return { type: "approval-mode", at, mode };
    }
    case "rewrite":
      return { type: "rewrite", at };
    case "ui-reset":
      return { type: "ui-reset", at };
    case "ui-transcript":
    case "ui-append":
    case "ui-update": {
      const entries = parsed["entries"];
      if (!Array.isArray(entries)) {
        return null;
      }
      const accepted: ConversationUiEntry[] = [];
      const ids = new Set<string>();
      for (const [index, entry] of entries.entries()) {
        const validated = presentationEntrySchema.safeParse(entry);
        let source: ConversationUiEntry;
        if (validated.success) {
          source = validated.data;
        } else {
          if (
            version !== 2 ||
            !isRecordObject(entry) ||
            Object.keys(entry).some((key) => key !== "type" && key !== "message") ||
            typeof entry["message"] !== "string" ||
            !isTerminalOutputKind(entry["type"])
          ) {
            return null;
          }
          const type = entry["type"];
          const text = Bun.stripANSI(entry["message"]);
          source = {
            id: `legacy:${recordIndex}:${index}`,
            timestamp: Number.isNaN(Date.parse(at))
              ? new Date(0).toISOString()
              : new Date(at).toISOString(),
            content:
              type === "user"
                ? { kind: "user", text }
                : { kind: "notice", text, tone: type === "streamContent" ? "log" : type },
          };
        }
        if (ids.has(source.id)) {
          return null;
        }
        ids.add(source.id);
        accepted.push(source);
      }
      return { type: parsed["type"], at, entries: accepted };
    }
    default:
      return null;
  }
}

/** Accept an update only when every entry it replaces is in the scrollback, each once. */
function acceptUiUpdateIds(
  entries: readonly ConversationUiEntry[],
  ids: ReadonlySet<string>,
): boolean {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!ids.has(entry.id) || seen.has(entry.id)) {
      return false;
    }
    seen.add(entry.id);
  }
  return true;
}

/** Accept all IDs or leave the current set unchanged when any entry conflicts. */
function acceptUiEntryIds(entries: readonly ConversationUiEntry[], ids: Set<string>): boolean {
  const added = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.id) || added.has(entry.id)) {
      return false;
    }
    added.add(entry.id);
  }
  for (const id of added) {
    ids.add(id);
  }
  return true;
}

/** Retain line positions while applying the header version and atomic UI identity boundary. */
function parseConversationLogRecords(lines: readonly string[]): (ConversationLogEvent | null)[] {
  let version = CONVERSATION_LOG_VERSION;
  let uiIds = new Set<string>();
  return lines.map((line, index) => {
    const event = parseConversationLogLine(line, index, version);
    if (event?.type === "conversation") {
      version = event.version;
    }
    if (event?.type === "ui-transcript" || event?.type === "ui-append") {
      const nextIds = event.type === "ui-transcript" ? new Set<string>() : uiIds;
      if (!acceptUiEntryIds(event.entries, nextIds)) {
        return null;
      }
      uiIds = nextIds;
    }
    if (event?.type === "ui-update" && !acceptUiUpdateIds(event.entries, uiIds)) {
      return null;
    }
    if (event?.type === "ui-reset") {
      uiIds = new Set<string>();
    }
    return event;
  });
}

/**
 * Whether a header or meta title is a real one. In a log from before
 * {@link REAL_TITLES_FORMAT}, the placeholder was stored as if it were a title.
 */
export function isStoredTitle(
  title: string | undefined,
  header: Pick<ConversationLogHeader, "titleFormat"> | null,
): title is string {
  return (
    title !== undefined &&
    ((header?.titleFormat ?? 0) >= REAL_TITLES_FORMAT || title !== UNTITLED_CONVERSATION_TITLE)
  );
}

/**
 * The conversation's title, else the first line of its first user message; undefined when
 * there is neither.
 */
export function deriveConversationTitle(
  title: string | undefined,
  messages: readonly ChatMessage[],
): string | undefined {
  const explicit = title?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }

  const firstUserMessage = messages.find((message) => message.role === "user");
  const typed = firstUserMessage === undefined ? "" : typedText(firstUserMessage);
  const firstLine = typed.replace(/\s+/g, " ").trim();
  if (firstLine.length === 0) {
    return undefined;
  }
  return firstLine.length > DERIVED_TITLE_CHARS
    ? `${firstLine.slice(0, DERIVED_TITLE_CHARS - 1).trimEnd()}…`
    : firstLine;
}

/**
 * Whether an unmarked title in a log from before {@link TITLE_SOURCE_FORMAT} was a person's:
 * anything other than the first user message cut short, which is how Jazz named a conversation
 * itself.
 */
function isLegacyUserTitle(title: string, firstUserMessage: ChatMessage | undefined): boolean {
  if (firstUserMessage === undefined) {
    return true;
  }
  const typed = typedText(firstUserMessage).replace(/\s+/g, " ").trim();
  const stem = title.endsWith("…") ? title.slice(0, -1).trimEnd() : title;
  return stem.length === 0 || !typed.startsWith(stem);
}

/**
 * The title a conversation goes by, and who gave it: the latest title a person gave, else the
 * title of the latest compaction checkpoint in `messages`, else the latest stored title, else
 * the first line of the first user message.
 */
export function resolveConversationTitle(
  events: readonly ConversationLogEvent[],
  messages: readonly ChatMessage[],
): { readonly title: string | undefined; readonly source: ConversationTitleSource } {
  let header: ConversationLogHeader | null = null;
  let firstUserMessage: ChatMessage | undefined;
  for (const event of events) {
    if (event.type === "conversation") {
      header = event;
    } else if (
      event.type === "message" &&
      event.message.role === "user" &&
      firstUserMessage === undefined
    ) {
      firstUserMessage = event.message;
    }
  }
  const marksSource = header?.titleFormat === TITLE_SOURCE_FORMAT;

  let userTitle: string | undefined;
  let storedTitle: string | undefined;
  for (const event of events) {
    if (event.type !== "conversation" && event.type !== "meta") {
      continue;
    }
    if (!isStoredTitle(event.title, header)) {
      continue;
    }
    const isUser =
      event.titleSource === "user" ||
      (!marksSource && isLegacyUserTitle(event.title, firstUserMessage));
    if (isUser) {
      userTitle = event.title;
    } else {
      storedTitle = event.title;
    }
  }
  if (userTitle !== undefined) {
    return { title: userTitle, source: "user" };
  }

  let summaryTitle: string | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.kind === "summary") {
      summaryTitle = checkpointTitle(message.content);
      break;
    }
  }
  return { title: summaryTitle ?? deriveConversationTitle(storedTitle, messages), source: "auto" };
}

/** The part of a log event the conversation tree is built from. */
function treeEvent(event: ConversationLogEvent): TreeEvent {
  switch (event.type) {
    case "message":
      return {
        type: "message",
        at: event.at,
        message: event.message,
        ...(event.id === undefined ? {} : { id: event.id }),
        ...(event.parentId === undefined ? {} : { parentId: event.parentId }),
      };
    case "context":
      return { type: "context", id: event.id, parentId: event.parentId, keep: event.keep };
    case "leaf":
      return { type: "leaf", id: event.id };
    case "rewrite":
      return { type: "rewrite" };
    default:
      return { type: "other" };
  }
}

/**
 * Folds a log's events into the conversation's current state. A stored assistant call without
 * an id or name is repaired in the returned messages only (see `repairToolCallIdentities`);
 * `onRepair` hears what was changed. The log itself is never rewritten.
 */
export function reduceConversationLog(
  events: readonly ConversationLogEvent[],
  onRepair?: (repair: ToolCallIdentityRepair) => void,
): Conversation | null {
  let header: ConversationLogHeader | null = null;
  let lastMessageAt: string | null = null;
  // Undefined until a UI event is read: a log that never saved scrollback is repainted from its
  // messages, while a saved empty snapshot (after `/clear`) must stay empty.
  let uiTranscript: ConversationUiEntry[] | undefined;
  let uiIds = new Set<string>();
  let approvalMode: ChatApprovalMode | undefined;

  for (const event of events) {
    switch (event.type) {
      case "conversation":
        header = event;
        break;
      case "message":
        lastMessageAt = event.at;
        break;
      case "approval-mode":
        approvalMode = event.mode;
        break;
      case "meta":
      case "rewrite":
      case "context":
      case "leaf":
        break;
      case "ui-transcript": {
        const nextIds = new Set<string>();
        if (!acceptUiEntryIds(event.entries, nextIds)) {
          break;
        }
        uiIds = nextIds;
        uiTranscript = [...event.entries];
        break;
      }
      case "ui-append":
        if (!acceptUiEntryIds(event.entries, uiIds)) {
          break;
        }
        uiTranscript ??= [];
        uiTranscript.push(...event.entries);
        break;
      case "ui-update": {
        if (uiTranscript === undefined || !acceptUiUpdateIds(event.entries, uiIds)) {
          break;
        }
        const replacements = new Map(event.entries.map((entry) => [entry.id, entry]));
        uiTranscript = uiTranscript.map((entry) => replacements.get(entry.id) ?? entry);
        break;
      }
      case "ui-reset":
        uiTranscript = [];
        uiIds = new Set<string>();
        break;
    }
  }

  if (!header) {
    return null;
  }
  const pathMessages = contextPath(
    buildConversationTree(events.map(treeEvent), header.conversationId),
  ).messages;
  const repair = repairToolCallIdentities(
    pathMessages.map(({ message }) => message),
    (_message, index) => pathMessages[index]?.id ?? String(index),
  );
  if (repair.repairedCalls > 0 || repair.pairedResults > 0) {
    onRepair?.(repair);
  }
  const messages = repair.messages.map((message, index) => ({
    ...message,
    entryId: pathMessages[index]?.id,
  })) as ChatMessage[];
  const title = resolveConversationTitle(events, messages);
  return {
    agentId: header.agentId,
    conversationId: header.conversationId,
    title: title.title,
    titleSource: title.source,
    ...(events.some((event) => event.type === "meta" && event.generated === true)
      ? { titleGenerated: true as const }
      : {}),
    startedAt: header.startedAt,
    lastMessageAt,
    messages,
    ...(uiTranscript === undefined ? {} : { uiTranscript }),
    ...(approvalMode === undefined ? {} : { approvalMode }),
  };
}

export function summarize(conversation: Conversation): ConversationSummary {
  return {
    agentId: conversation.agentId,
    conversationId: conversation.conversationId,
    title: conversation.title,
    startedAt: conversation.startedAt,
    lastMessageAt: conversation.lastMessageAt,
    messageCount: conversation.messages.length,
  };
}

/**
 * Write a conversation-storage log line through the logger when one is provided. Storage runs
 * from commands and tests that have no logger layer, so a missing one is not an error.
 */
export function logConversationEvent(
  level: "debug" | "info" | "warn" | "error",
  message: string,
  meta: Record<string, unknown>,
): Effect.Effect<void> {
  return Effect.flatMap(Effect.serviceOption(LoggerServiceTag), (logger) =>
    Option.match(logger, {
      onNone: () => Effect.void,
      onSome: (service) => service[level](message, meta),
    }),
  );
}

/**
 * The log's text, or null when there is none. A log that exists but cannot be read is also null,
 * so it is logged: a writer then sees an empty history and its save fails the revision check.
 */
function readLogContent(
  fs: FileSystem.FileSystem,
  logPath: string,
): Effect.Effect<string | null, never> {
  return fs.readFileString(logPath).pipe(
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(null)
        : logConversationEvent("warn", "Conversation log unreadable; treating it as empty", {
            logFile: path.basename(logPath),
            reason: error.reason._tag,
          }).pipe(Effect.as(null)),
    ),
  );
}

/**
 * The first line of a file, read in small chunks so listing a directory of long logs costs
 * their headers rather than their whole bodies. Null when the file cannot be read.
 */
async function readFirstLine(filePath: string): Promise<string | null> {
  let handle: nodeFs.FileHandle | undefined;
  try {
    handle = await nodeFs.open(filePath, "r");
    const chunks: Buffer[] = [];
    let position = 0;
    while (true) {
      const chunk = Buffer.alloc(HEADER_READ_CHUNK_BYTES);
      const { bytesRead } = await handle.read(chunk, 0, HEADER_READ_CHUNK_BYTES, position);
      if (bytesRead === 0) {
        return Buffer.concat(chunks).toString("utf-8");
      }
      const read = chunk.subarray(0, bytesRead);
      const newline = read.indexOf(0x0a);
      if (newline !== -1) {
        chunks.push(read.subarray(0, newline));
        return Buffer.concat(chunks).toString("utf-8");
      }
      chunks.push(read);
      position += bytesRead;
    }
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Refuses a log whose header was written by a newer Jazz, whose events this version may
 * misread or, by appending, corrupt.
 */
function requireReadableLogVersion(
  events: readonly ConversationLogEvent[],
  logPath: string,
): Effect.Effect<void, Error> {
  const header = events.find((event) => event.type === "conversation");
  return header !== undefined && header.version > CONVERSATION_LOG_VERSION
    ? Effect.fail(
        new Error(
          `${logPath} was written by a newer version of Jazz (log version ${header.version}; this version reads up to ${CONVERSATION_LOG_VERSION}). Update Jazz to open it.`,
        ),
      )
    : Effect.void;
}

/** Parses a log body into events, skipping lines a crash left unreadable. */
export function parseConversationLog(content: string): ConversationLogEvent[] {
  return parseConversationLogRecords(content.split("\n")).filter((event) => event !== null);
}

function logToolCallRepair(
  conversationId: string,
  repair: ToolCallIdentityRepair,
): Effect.Effect<void> {
  return logConversationEvent(
    "warn",
    "Repaired tool calls with an empty id or name while loading a conversation",
    {
      conversationId,
      repairedCalls: repair.repairedCalls,
      pairedResults: repair.pairedResults,
    },
  );
}

function countRecordLines(content: string): number {
  let count = 0;
  for (const line of content.split("\n")) {
    if (line.trim().length > 0) {
      count += 1;
    }
  }
  return count;
}

/** Reads a whole conversation log and folds it into a conversation. */
export function readConversationLog(
  agentId: string,
  conversationId: string,
  historyDirectory?: string,
): Effect.Effect<Conversation | null, Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const logPath = conversationLogPath(agentId, conversationId, historyDirectory);
    const content = yield* readLogContent(fs, logPath);
    if (content === null) {
      return null;
    }
    const events = parseConversationLog(content);
    const skippedLines = countRecordLines(content) - events.length;
    if (skippedLines > 0) {
      yield* logConversationEvent("warn", "Conversation log lines skipped while loading", {
        agentId,
        conversationId,
        skippedLines,
        readEvents: events.length,
      });
    }
    yield* requireReadableLogVersion(events, logPath);
    let repair: ToolCallIdentityRepair | undefined;
    const conversation = reduceConversationLog(events, (found) => {
      repair = found;
    });
    if (repair !== undefined) {
      yield* logToolCallRepair(conversationId, repair);
    }
    return conversation;
  });
}

/**
 * One agent's conversation logs, newest-modified first.
 *
 * The ids come from each file's header rather than its path: `storageSafeSegment` is lossy,
 * so a path can name a conversation without being able to reproduce its id.
 */
export function listConversationLogs(
  agentId: string,
  historyDirectory?: string,
): Effect.Effect<ConversationLogFileInfo[], Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = agentConversationsDirectory(agentId, historyDirectory);
    const names = yield* fs
      .readDirectory(directory)
      .pipe(Effect.catch(() => Effect.succeed<string[]>([])));

    const infos: ConversationLogFileInfo[] = [];
    for (const name of names) {
      if (!name.endsWith(CONVERSATION_LOG_EXTENSION)) {
        continue;
      }
      const filePath = path.join(directory, name);
      const info = yield* fs.stat(filePath).pipe(Effect.catch(() => Effect.succeed(null)));
      if (!info || info.type !== "File") {
        continue;
      }

      const headerLine = yield* Effect.promise(() => readFirstLine(filePath));
      if (headerLine === null) {
        continue;
      }
      const header = parseConversationLogLine(headerLine);
      if (header?.type !== "conversation") {
        continue;
      }

      infos.push({
        agentId: header.agentId,
        conversationId: header.conversationId,
        filePath,
        modifiedAtMs: Option.match(info.mtime, {
          onNone: () => 0,
          onSome: (date) => date.getTime(),
        }),
      });
    }

    return infos.sort((left, right) => right.modifiedAtMs - left.modifiedAtMs);
  });
}

/** How many conversation logs an agent has, from the directory listing alone. */
export function countConversationLogs(
  agentId: string,
  historyDirectory?: string,
): Effect.Effect<number, never, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const names = yield* fs
      .readDirectory(agentConversationsDirectory(agentId, historyDirectory))
      .pipe(Effect.catch(() => Effect.succeed<string[]>([])));
    return names.filter((name) => name.endsWith(CONVERSATION_LOG_EXTENSION)).length;
  });
}

/** Every agent that has conversation logs on disk. */
export function listAgentsWithConversations(
  historyDirectory?: string,
): Effect.Effect<string[], Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = getConversationLogsDirectory(historyDirectory);
    const names = yield* fs
      .readDirectory(root)
      .pipe(Effect.catch(() => Effect.succeed<string[]>([])));

    const agents: string[] = [];
    for (const name of names) {
      const info = yield* fs
        .stat(path.join(root, name))
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (info?.type === "Directory") {
        agents.push(name);
      }
    }
    return agents;
  });
}

/** Removes one conversation's live log. `deleteConversation` removes the rest of what was kept for it. */
export function deleteConversationLog(
  agentId: string,
  conversationId: string,
  historyDirectory?: string,
): Effect.Effect<void, never, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const logPath = conversationLogPath(agentId, conversationId, historyDirectory);
    appendStateCache.delete(logPath);
    yield* fs.remove(logPath).pipe(Effect.catch(() => Effect.void));
  });
}

/**
 * Moves one conversation's log out of the live history into the archive, gzip-compressed.
 * The compressed copy is written atomically before the live log is removed, so a crash
 * leaves the conversation in one place or both, never neither. Returns the archive path, or
 * null when there was no log to archive.
 */
export function archiveConversationLog(
  agentId: string,
  conversationId: string,
  historyDirectory?: string,
): Effect.Effect<string | null, Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const logPath = conversationLogPath(agentId, conversationId, historyDirectory);
    const content = yield* fs.readFile(logPath).pipe(Effect.catch(() => Effect.succeed(null)));
    if (content === null) {
      return null;
    }
    const archivePath = archivedConversationLogPath(agentId, conversationId, historyDirectory);
    const temporaryPath = `${archivePath}.${process.pid}.tmp`;
    yield* fs
      .makeDirectory(path.dirname(archivePath), { recursive: true, mode: stateDirectoryMode() })
      .pipe(Effect.mapError(toError));
    yield* fs
      .writeFile(temporaryPath, gzipSync(content), { mode: stateFileMode() })
      .pipe(Effect.mapError(toError));
    yield* fs.rename(temporaryPath, archivePath).pipe(
      Effect.tapError(() => fs.remove(temporaryPath).pipe(Effect.catch(() => Effect.void))),
      Effect.mapError(toError),
    );
    appendStateCache.delete(logPath);
    yield* fs.remove(logPath).pipe(Effect.mapError(toError));
    return archivePath;
  });
}

/**
 * Moves one conversation's live log from one agent to another, with its header naming the new
 * agent. A log the destination agent already holds under the same id is archived first. The
 * new log is written atomically before the old one is removed, so a crash leaves the
 * conversation in one place or both, never neither. Returns false when there was no log to move.
 */
export function moveConversationLog(
  fromAgentId: string,
  toAgentId: string,
  conversationId: string,
  historyDirectory?: string,
): Effect.Effect<boolean, Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const sourcePath = conversationLogPath(fromAgentId, conversationId, historyDirectory);
    const content = yield* readLogContent(fs, sourcePath);
    if (content === null) {
      return false;
    }
    const newlineIndex = content.indexOf("\n");
    const headerLine = newlineIndex === -1 ? content : content.slice(0, newlineIndex);
    const header = parseConversationLogLine(headerLine);
    if (header?.type !== "conversation") {
      return yield* Effect.fail(
        new Error(`${sourcePath} does not start with a conversation header`),
      );
    }
    const movedContent =
      serializeEvent({ ...header, agentId: toAgentId }).replace(/\n$/, "") +
      (newlineIndex === -1 ? "" : content.slice(newlineIndex));

    yield* archiveConversationLog(toAgentId, conversationId, historyDirectory);
    const destinationPath = conversationLogPath(toAgentId, conversationId, historyDirectory);
    yield* writeFileStringAtomic(destinationPath, movedContent);
    appendStateCache.delete(sourcePath);
    appendStateCache.delete(destinationPath);
    yield* fs.remove(sourcePath).pipe(Effect.mapError(toError));
    return true;
  });
}

interface AppendState {
  readonly tree: TreeAppendState;
  /** The title a person gave the conversation, which a save marks again only when it changes. */
  readonly userTitle: string | undefined;
  /** Whether Jazz's namer already wrote a title for this conversation. */
  readonly generatedTitle: boolean;
  /** The approval mode last recorded, which a save records again only when it changes. */
  readonly approvalMode: ChatApprovalMode | undefined;
  readonly uiEntryIds: readonly string[];
  readonly uiEntryFingerprints: readonly string[];
}

function messageFingerprint(message: ChatMessage): string {
  return `${message.role}:${message.content.length}:${fingerprint(message.content, MESSAGE_FINGERPRINT_CHARS)}`;
}

function fingerprintAt(messages: readonly ChatMessage[], index: number): string {
  const message = messages[index];
  return message ? messageFingerprint(message) : "";
}

/**
 * Which saved transcript a writer is building on: how many messages a reader sees and which
 * one is last. A save names the revision it started from, and the log refuses it when the
 * file has moved on since, so a writer can only replace history it has actually read.
 */
export interface ConversationRevision {
  readonly messageCount: number;
  readonly lastMessageFingerprint: string;
}

/** The revision of a transcript, counting only the messages a reader of the log sees. */
export function conversationRevision(messages: readonly ChatMessage[]): ConversationRevision {
  const recorded = messages.filter((message) => message.role !== "system");
  return {
    messageCount: recorded.length,
    lastMessageFingerprint: fingerprintAt(recorded, recorded.length - 1),
  };
}

/** The revision of a conversation that has no saved messages, or no log at all. */
export const EMPTY_CONVERSATION_REVISION: ConversationRevision = conversationRevision([]);

export function sameRevision(left: ConversationRevision, right: ConversationRevision): boolean {
  return (
    left.messageCount === right.messageCount &&
    left.lastMessageFingerprint === right.lastMessageFingerprint
  );
}

/**
 * A save built on a transcript the log no longer holds: another session, run or process
 * saved this conversation after the writer read it, or the writer never read it at all.
 * Nothing is written, so the writer can keep its work under another conversation instead.
 */
export class ConversationChangedError extends Error {
  readonly conversationId: string;

  constructor(conversationId: string) {
    super(`Conversation ${conversationId} was saved elsewhere since this copy of it was read`);
    this.name = "ConversationChangedError";
    this.conversationId = conversationId;
  }
}

/** A save whose UI transcript breaks the schema or repeats an entry id; nothing is written. */
export class InvalidConversationTranscriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidConversationTranscriptError";
  }
}

/** Entries are immutable source facts, so unchanged entries need no repeat serialization. */
const uiEntryFingerprints = new WeakMap<ConversationUiEntry, string>();
const validatedUiEntries = new WeakSet<ConversationUiEntry>();

function uiEntryFingerprint(entry: ConversationUiEntry): string {
  const cached = uiEntryFingerprints.get(entry);
  if (cached !== undefined) {
    return cached;
  }
  const result = createHash("sha256")
    .update(JSON.stringify(presentationEntrySchema.parse(entry)))
    .digest("hex");
  uiEntryFingerprints.set(entry, result);
  return result;
}

/**
 * What to append so the logged scrollback reads as `entries`, adding only. When the saved
 * entries are still there in order, the ones whose content changed are updated in place and the
 * rest is appended; otherwise (`/clear`) the scrollback resets and starts over, and what came
 * before stays in the file.
 */
function uiEvents(
  entries: readonly ConversationUiEntry[],
  saved: Pick<AppendState, "uiEntryIds" | "uiEntryFingerprints">,
  at: string,
): ConversationLogEvent[] {
  const continues =
    entries.length >= saved.uiEntryIds.length &&
    saved.uiEntryIds.every((id, index) => entries[index]?.id === id);
  if (!continues) {
    return [
      { type: "ui-reset", at },
      ...(entries.length > 0 ? [{ type: "ui-append" as const, at, entries }] : []),
    ];
  }
  const changed = entries
    .slice(0, saved.uiEntryIds.length)
    .filter((entry, index) => uiEntryFingerprint(entry) !== saved.uiEntryFingerprints[index]);
  const added = entries.slice(saved.uiEntryIds.length);
  return [
    ...(changed.length > 0 ? [{ type: "ui-update" as const, at, entries: changed }] : []),
    ...(added.length > 0 ? [{ type: "ui-append" as const, at, entries: added }] : []),
  ];
}

function serializeEvent(event: ConversationLogEvent): string {
  return `${JSON.stringify(event)}\n`;
}

function isUiEvent(event: ConversationLogEvent | null): boolean {
  return (
    event?.type === "ui-transcript" ||
    event?.type === "ui-append" ||
    event?.type === "ui-update" ||
    event?.type === "ui-reset"
  );
}

/** What identifies one version of a log file on disk, so a cached append state can be trusted. */
interface LogFileIdentity {
  readonly size: number;
  readonly modifiedAtMs: number;
  readonly inode: number;
}

function sameIdentity(left: LogFileIdentity, right: LogFileIdentity): boolean {
  return (
    left.size === right.size &&
    left.modifiedAtMs === right.modifiedAtMs &&
    left.inode === right.inode
  );
}

interface CachedAppendState {
  readonly identity: LogFileIdentity;
  readonly state: AppendState;
}

/**
 * Append state for logs this process wrote last, in least-recently-saved order. See the file
 * header for why it is safe: an entry is used only while the file on disk is byte-for-byte
 * the one this process left behind.
 */
const appendStateCache = new Map<string, CachedAppendState>();

function rememberAppendState(logPath: string, cached: CachedAppendState): void {
  appendStateCache.delete(logPath);
  appendStateCache.set(logPath, cached);
  while (appendStateCache.size > MAX_CACHED_APPEND_STATES) {
    const oldest = appendStateCache.keys().next();
    if (oldest.done === true) {
      break;
    }
    appendStateCache.delete(oldest.value);
  }
}

function statLogFile(
  fs: FileSystem.FileSystem,
  logPath: string,
): Effect.Effect<LogFileIdentity | null, never> {
  return fs.stat(logPath).pipe(
    Effect.map((info): LogFileIdentity => ({
      size: Number(info.size),
      modifiedAtMs: Option.match(info.mtime, {
        onNone: () => 0,
        onSome: (date) => date.getTime(),
      }),
      inode: Number(Option.getOrElse(info.ino, () => 0n)),
    })),
    Effect.catch(() => Effect.succeed(null)),
  );
}

interface LoadedAppendState {
  /** Null when the file is absent, empty, or holds no readable header. */
  readonly state: AppendState | null;
  readonly needsLeadingNewline: boolean;
}

/**
 * The log with every UI event that a later snapshot supersedes removed, or null when there is
 * nothing to remove. Other lines, unreadable ones included, are kept byte for byte.
 */
export function collapseSupersededUiEvents(content: string): string | null {
  const lines = content.split("\n");
  const events = parseConversationLogRecords(lines);
  let lastSnapshot = -1;
  events.forEach((event, index) => {
    if (event?.type === "ui-transcript") {
      lastSnapshot = index;
    }
  });
  const supersededCount = events.filter(
    (event, index) => index < lastSnapshot && isUiEvent(event),
  ).length;
  if (supersededCount === 0) {
    return null;
  }
  return lines
    .filter((_line, index) => index >= lastSnapshot || !isUiEvent(events[index] ?? null))
    .join("\n");
}

/** Upgrade text-only UI records once; unknown and model-facing lines retain their bytes. */
export function migratePresentationLog(content: string): string | null {
  const lines = content.split("\n");
  const events = parseConversationLogRecords(lines);
  const header = events.find((event) => event?.type === "conversation");
  if (header?.type !== "conversation" || header.version >= CONVERSATION_LOG_VERSION) {
    return null;
  }
  // Messages get the ids and parents a reader of the old format derives (see
  // `conversation-tree.ts`), so a conversation read before the upgrade keeps its ids after it.
  let ordinal = 0;
  let previous: string | null = null;
  const upgraded: string[] = [];
  lines.forEach((line, index) => {
    const event = events[index];
    if (event?.type === "conversation") {
      upgraded.push(JSON.stringify({ ...event, version: CONVERSATION_LOG_VERSION }));
    } else if (event?.type === "ui-transcript" || event?.type === "ui-append") {
      upgraded.push(JSON.stringify(event));
    } else if (event?.type === "message" && event.id === undefined) {
      const id = legacyMessageId(header.conversationId, ordinal);
      upgraded.push(JSON.stringify({ ...event, id, parentId: previous }));
      previous = id;
      ordinal += 1;
    } else if (event?.type === "rewrite") {
      previous = null;
    } else {
      if (event?.type === "message") {
        ordinal += 1;
      }
      upgraded.push(line);
    }
  });
  return upgraded.join("\n");
}

/**
 * Drop the placeholder titles Jazz before {@link REAL_TITLES_FORMAT} stored, and stamp the
 * header with that format, so a later title of the same text is read as a real one. Null when
 * the log is already in that format.
 */
export function migrateLegacyTitles(content: string): string | null {
  const lines = content.split("\n");
  const events = parseConversationLogRecords(lines);
  const header = events.find((event) => event?.type === "conversation");
  if (header?.type !== "conversation" || (header.titleFormat ?? 0) >= REAL_TITLES_FORMAT) {
    return null;
  }
  const kept: string[] = [];
  lines.forEach((line, index) => {
    const event = events[index];
    if (event?.type === "conversation") {
      const { title, ...rest } = event;
      kept.push(
        JSON.stringify({
          ...rest,
          ...(isStoredTitle(title, event) ? { title } : {}),
          titleFormat: REAL_TITLES_FORMAT,
        }),
      );
    } else if (event?.type !== "meta" || isStoredTitle(event.title, header)) {
      kept.push(line);
    }
  });
  return kept.join("\n");
}

function appendStateFromContent(content: string): AppendState | null {
  const events = parseConversationLog(content);
  const conversation = reduceConversationLog(events);
  if (!conversation) {
    return null;
  }
  const uiTranscript = conversation.uiTranscript ?? [];
  return {
    tree: treeAppendState(
      buildConversationTree(events.map(treeEvent), conversation.conversationId),
      messageFingerprint,
    ),
    userTitle: conversation.titleSource === "user" ? conversation.title : undefined,
    generatedTitle: events.some((event) => event.type === "meta" && event.generated === true),
    approvalMode: conversation.approvalMode,
    uiEntryIds: uiTranscript.map((entry) => entry.id),
    uiEntryFingerprints: uiTranscript.map(uiEntryFingerprint),
  };
}

function loadAppendState(
  fs: FileSystem.FileSystem,
  logPath: string,
): Effect.Effect<LoadedAppendState, Error> {
  return Effect.gen(function* () {
    const identity = yield* statLogFile(fs, logPath);
    const cached = appendStateCache.get(logPath);
    if (identity !== null && cached !== undefined && sameIdentity(cached.identity, identity)) {
      return { state: cached.state, needsLeadingNewline: false };
    }
    appendStateCache.delete(logPath);

    const read = yield* readLogContent(fs, logPath);
    if (read === null) {
      return { state: null, needsLeadingNewline: false };
    }

    yield* requireReadableLogVersion(parseConversationLog(read), logPath);
    let content = migratePresentationLog(read) ?? read;
    content = migrateLegacyTitles(content) ?? content;
    const migrated = content !== read;
    const collapsed = collapseSupersededUiEvents(content);
    if (collapsed !== null) {
      content = collapsed;
    }
    if (content !== read) {
      yield* writeFileStringAtomic(logPath, content, {
        mode: stateFileMode(),
      });
      yield* logConversationEvent(
        migrated ? "info" : "debug",
        "Conversation log rewritten while loading",
        {
          logFile: path.basename(logPath),
          migrated,
          collapsedUiEvents: collapsed !== null,
          bytesBefore: Buffer.byteLength(read),
          bytesAfter: Buffer.byteLength(content),
        },
      );
    }

    // A crash can leave the last line half-written; the next append has to start on a
    // fresh line or it would corrupt an otherwise readable record too.
    const needsLeadingNewline = content.length > 0 && !content.endsWith("\n");
    return { state: appendStateFromContent(content), needsLeadingNewline };
  });
}

/**
 * The revision a conversation's log holds now: a stat when this process wrote the log last and
 * nobody touched it since, a full read otherwise. For a writer checking whether someone else
 * saved before it starts a turn.
 */
export function savedConversationRevision(
  agentId: string,
  conversationId: string,
  historyDirectory?: string,
): Effect.Effect<ConversationRevision, Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const logPath = conversationLogPath(agentId, conversationId, historyDirectory);
    const identity = yield* statLogFile(fs, logPath);
    const cached = appendStateCache.get(logPath);
    if (identity !== null && cached !== undefined && sameIdentity(cached.identity, identity)) {
      return pathRevision(cached.state.tree);
    }
    const conversation = yield* readConversationLog(agentId, conversationId, historyDirectory);
    return conversationRevision(conversation?.messages ?? []);
  });
}

function pathRevision(tree: TreeAppendState): ConversationRevision {
  return {
    messageCount: tree.path.length,
    lastMessageFingerprint: tree.path[tree.path.length - 1]?.fingerprint ?? "",
  };
}

/** Every place a saved conversation can continue from, for `/tree`. */
export function readConversationBranches(
  agentId: string,
  conversationId: string,
  historyDirectory?: string,
): Effect.Effect<readonly ConversationBranch[], Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const read = yield* readLogContent(
      fs,
      conversationLogPath(agentId, conversationId, historyDirectory),
    );
    if (read === null) {
      return [];
    }
    const events = parseConversationLog(read);
    return conversationBranches(buildConversationTree(events.map(treeEvent), conversationId));
  });
}

/**
 * Continue the conversation from entry `to` (null: from nothing) by appending a `leaf` event:
 * the entries after it stay in the file, on the branch left behind. Refused like a save when
 * the log moved on since `basedOn`, and when `to` names no entry. Succeeds with the
 * conversation as it now reads.
 */
export function recordLeafMove(
  input: {
    readonly agentId: string;
    readonly conversationId: string;
    readonly to: string | null;
    readonly basedOn: ConversationRevision;
  },
  historyDirectory?: string,
): Effect.Effect<Conversation, Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const logPath = conversationLogPath(input.agentId, input.conversationId, historyDirectory);
    const loaded = yield* loadAppendState(fs, logPath);
    if (loaded.state === null) {
      return yield* Effect.fail(new Error(`Conversation ${input.conversationId} is not saved.`));
    }
    if (!sameRevision(input.basedOn, pathRevision(loaded.state.tree))) {
      return yield* Effect.fail(new ConversationChangedError(input.conversationId));
    }
    if (input.to !== null && !loaded.state.tree.parents.has(input.to)) {
      return yield* Effect.fail(
        new Error(`Conversation ${input.conversationId} has no entry ${input.to}.`),
      );
    }
    const chunks = [
      ...(loaded.needsLeadingNewline ? ["\n"] : []),
      serializeEvent({ type: "leaf", at: new Date().toISOString(), id: input.to }),
    ];
    yield* fs
      .writeFileString(logPath, chunks.join(""), { flag: "a", mode: stateFileMode() })
      .pipe(Effect.mapError(toError));
    appendStateCache.delete(logPath);
    const conversation = yield* readConversationLog(
      input.agentId,
      input.conversationId,
      historyDirectory,
    );
    if (conversation === null) {
      return yield* Effect.fail(
        new Error(`Conversation ${input.conversationId} could not be read.`),
      );
    }
    return conversation;
  });
}

/**
 * Records a title Jazz chose for a saved conversation, as an `auto` title marked `generated`: it
 * names the conversation until a person renames it or a compaction checkpoint carries its own.
 * Leaves the log alone when a person already named it or the namer already did. Succeeds with
 * whether the title was written.
 */
export function recordGeneratedTitle(
  input: {
    readonly agentId: string;
    readonly conversationId: string;
    readonly title: string;
  },
  historyDirectory?: string,
): Effect.Effect<boolean, Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const logPath = conversationLogPath(input.agentId, input.conversationId, historyDirectory);
    const loaded = yield* loadAppendState(fs, logPath);
    if (loaded.state === null) {
      return yield* Effect.fail(new Error(`Conversation ${input.conversationId} is not saved.`));
    }
    const title = input.title.trim();
    if (title.length === 0 || loaded.state.userTitle !== undefined || loaded.state.generatedTitle) {
      return false;
    }
    const chunks = [
      ...(loaded.needsLeadingNewline ? ["\n"] : []),
      serializeEvent({ type: "meta", at: new Date().toISOString(), title, generated: true }),
    ];
    yield* fs
      .writeFileString(logPath, chunks.join(""), { flag: "a", mode: stateFileMode() })
      .pipe(Effect.mapError(toError));
    appendStateCache.delete(logPath);
    return true;
  });
}

/**
 * Records the approval mode a saved conversation is now in, so resuming it starts in that mode.
 * Leaves the log alone when it already records that mode. Succeeds with false, writing nothing,
 * when the conversation is not saved yet: its first save records the mode.
 */
export function recordApprovalMode(
  input: {
    readonly agentId: string;
    readonly conversationId: string;
    readonly mode: ChatApprovalMode;
  },
  historyDirectory?: string,
): Effect.Effect<boolean, Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const logPath = conversationLogPath(input.agentId, input.conversationId, historyDirectory);
    const loaded = yield* loadAppendState(fs, logPath);
    if (loaded.state === null || loaded.state.approvalMode === input.mode) {
      return false;
    }
    const chunks = [
      ...(loaded.needsLeadingNewline ? ["\n"] : []),
      serializeEvent({ type: "approval-mode", at: new Date().toISOString(), mode: input.mode }),
    ];
    yield* fs
      .writeFileString(logPath, chunks.join(""), { flag: "a", mode: stateFileMode() })
      .pipe(Effect.mapError(toError));
    appendStateCache.delete(logPath);
    return true;
  });
}

export interface ConversationTranscriptInput {
  readonly agentId: string;
  readonly conversationId: string;
  readonly title: string | undefined;
  readonly titleSource?: ConversationTitleSource;
  readonly startedAt: string;
  readonly messages: readonly ChatMessage[];
  readonly uiTranscript?: readonly ConversationUiEntry[];
  /** The approval mode the conversation is in; recorded when it differs from the last one. */
  readonly approvalMode?: ChatApprovalMode;
  /** The saved revision these messages were built on; see {@link ConversationRevision}. */
  readonly basedOn: ConversationRevision;
}

/**
 * Records the current state of a conversation, appending only what is new.
 *
 * Callers hand over the whole transcript — that is the shape the chat loop already has — and
 * `planSave` works out what to add: the new messages after the leaf, a branch when the
 * transcript cut back and continued, or a `context` entry when it reshaped what the model sees
 * (compaction, the history cap). Each message is stamped with its `entryId`, so the next save
 * recognises it. The UI scrollback is compared the same way (see `uiEvents`).
 *
 * A save whose `basedOn` is not the log's current revision fails with
 * {@link ConversationChangedError} and writes nothing, so a writer only builds on history it
 * has read. Succeeds with the revision the log now holds, for the next save.
 */
export function recordConversationTranscript(
  input: ConversationTranscriptInput,
  historyDirectory?: string,
): Effect.Effect<ConversationRevision, Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const logPath = conversationLogPath(input.agentId, input.conversationId, historyDirectory);

    // Dropped before anything else so the append bookkeeping counts the same messages a
    // reader will see. The system prompt is rebuilt from the persona, tools and skills on
    // every run, so recording one stores a copy that is already stale.
    const messages = input.messages.filter((message) => message.role !== "system");
    if (input.uiTranscript !== undefined) {
      const ids = new Set<string>();
      for (const entry of input.uiTranscript) {
        if (!validatedUiEntries.has(entry)) {
          const parsed = presentationEntrySchema.safeParse(entry);
          if (!parsed.success) {
            const issue = parsed.error.issues[0];
            const where = issue?.path.join(".") ?? "";
            yield* logConversationEvent("warn", "Conversation save rejected: invalid UI entry", {
              agentId: input.agentId,
              conversationId: input.conversationId,
              reason: "invalid_ui_entry",
              entryKind: entry.content?.kind ?? "unknown",
              schemaPath: where,
              issueCode: issue?.code ?? "unknown",
              uiEntryCount: input.uiTranscript.length,
            });
            return yield* Effect.fail(
              new InvalidConversationTranscriptError(
                `Invalid ${entry.content?.kind ?? "unknown"} entry ${entry.id} in conversation history: ` +
                  `${where.length > 0 ? `${where}: ` : ""}${issue?.message ?? "does not match the schema"}`,
              ),
            );
          }
        }
        if (ids.has(entry.id)) {
          yield* logConversationEvent("warn", "Conversation save rejected: duplicate UI entry id", {
            agentId: input.agentId,
            conversationId: input.conversationId,
            reason: "duplicate_ui_entry_id",
            entryKind: entry.content?.kind ?? "unknown",
            uiEntryCount: input.uiTranscript.length,
          });
          return yield* Effect.fail(
            new InvalidConversationTranscriptError(
              `Conversation history has a duplicate entry id ${entry.id}`,
            ),
          );
        }
        ids.add(entry.id);
        validatedUiEntries.add(entry);
      }
    }

    yield* fs
      .makeDirectory(path.dirname(logPath), { recursive: true, mode: stateDirectoryMode() })
      .pipe(Effect.mapError(toError));

    const loaded = yield* loadAppendState(fs, logPath);

    const savedRevision =
      loaded.state === null ? EMPTY_CONVERSATION_REVISION : pathRevision(loaded.state.tree);
    if (!sameRevision(input.basedOn, savedRevision)) {
      yield* logConversationEvent("warn", "Conversation save conflict: log changed since read", {
        agentId: input.agentId,
        conversationId: input.conversationId,
        reason: "revision_mismatch",
        basedOnMessageCount: input.basedOn.messageCount,
        savedMessageCount: savedRevision.messageCount,
        sameLength: input.basedOn.messageCount === savedRevision.messageCount,
        logState: loaded.state === null ? "absent" : "present",
      });
      return yield* Effect.fail(new ConversationChangedError(input.conversationId));
    }

    let state = loaded.state;
    const createsLog = state === null;
    const chunks: string[] = [];
    if (loaded.needsLeadingNewline) {
      chunks.push("\n");
    }

    const title = (input.title ?? "").trim();
    const userTitle = input.titleSource === "user" && title.length > 0 ? title : undefined;
    if (!state) {
      chunks.push(
        serializeEvent({
          type: "conversation",
          version: CONVERSATION_LOG_VERSION,
          agentId: input.agentId,
          conversationId: input.conversationId,
          startedAt: input.startedAt,
          ...(title.length === 0 ? {} : { title }),
          ...(userTitle === undefined ? {} : { titleSource: "user" as const }),
          titleFormat: TITLE_SOURCE_FORMAT,
        }),
      );
      state = {
        tree: { leafId: null, path: [], afterContext: 0, contextId: null, parents: new Map() },
        userTitle,
        generatedTitle: false,
        approvalMode: undefined,
        uiEntryIds: [],
        uiEntryFingerprints: [],
      };
    }

    const now = new Date().toISOString();
    const plan = planSave(state.tree, messages, messageFingerprint);
    for (const entry of plan.entries) {
      switch (entry.type) {
        case "message": {
          const { entryId: _entryId, ...message } = entry.message;
          chunks.push(
            serializeEvent({
              type: "message",
              at: now,
              id: entry.id,
              parentId: entry.parentId,
              message,
            }),
          );
          break;
        }
        case "context":
          chunks.push(
            serializeEvent({
              type: "context",
              at: now,
              id: entry.id,
              parentId: entry.parentId,
              keep: entry.keep,
            }),
          );
          break;
        case "leaf":
          chunks.push(serializeEvent({ type: "leaf", at: now, id: entry.id }));
          break;
      }
    }

    if (userTitle !== undefined && userTitle !== state.userTitle) {
      chunks.push(serializeEvent({ type: "meta", at: now, title: userTitle, titleSource: "user" }));
    }

    const approvalMode = input.approvalMode ?? state.approvalMode;
    if (approvalMode !== state.approvalMode && approvalMode !== undefined) {
      chunks.push(serializeEvent({ type: "approval-mode", at: now, mode: approvalMode }));
    }

    let nextUiEntryIds = state.uiEntryIds;
    let nextUiEntryFingerprints = state.uiEntryFingerprints;
    const uiTranscript = input.uiTranscript;
    if (uiTranscript !== undefined) {
      for (const event of uiEvents(uiTranscript, state, now)) {
        chunks.push(serializeEvent(event));
      }
      nextUiEntryIds = uiTranscript.map((entry) => entry.id);
      nextUiEntryFingerprints = uiTranscript.map(uiEntryFingerprint);
    }

    if (chunks.length > 0) {
      const appended = chunks.join("");
      yield* fs
        .writeFileString(logPath, appended, { flag: "a", mode: stateFileMode() })
        .pipe(Effect.mapError(toError));
      yield* logConversationEvent("debug", "Conversation log appended", {
        agentId: input.agentId,
        conversationId: input.conversationId,
        createsLog,
        appendedRecords: chunks.length,
        appendedBytes: Buffer.byteLength(appended),
        messageCount: messages.length,
      });
    }

    plan.ids.forEach((id, index) => {
      const message = messages[index];
      if (message !== undefined && Object.isExtensible(message)) {
        message.entryId = id;
      }
    });

    const identity = yield* statLogFile(fs, logPath);
    if (identity !== null) {
      rememberAppendState(logPath, {
        identity,
        state: {
          tree: plan.state,
          userTitle: userTitle ?? state.userTitle,
          generatedTitle: state.generatedTitle,
          approvalMode,
          uiEntryIds: nextUiEntryIds,
          uiEntryFingerprints: nextUiEntryFingerprints,
        },
      });
    }
    return conversationRevision(messages);
  });
}
