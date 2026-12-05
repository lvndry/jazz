/**
 * The queue of memory suggestions — fact writes, lessons and revisions — kept in one hidden file at the
 * memory root, waiting for the person to keep or ignore them.
 *
 * Every function here must run inside `withMemoryWriteLock`. A malformed queue reads as empty
 * for listing but refuses new suggestions, so a corrupt file never silently swallows one.
 */

import { randomBytes } from "node:crypto";
import * as path from "node:path";
import type {
  FactSuggestion,
  FactSuggestionInput,
  LessonProposal,
  LessonProposalInput,
  MemorySuggestion,
  MemorySuggestionOutcome,
  RevisionSuggestion,
  RevisionSuggestionInput,
} from "@jazz/core/interfaces/memory-suggestion";
import { suggestionDestinationPath } from "@jazz/core/memory/suggestion-destination";
import {
  normalizedWords,
  reconcileSuggestion,
  type SuggestionReconciliation,
} from "@jazz/core/memory/suggestion-reconcile";
import { replaceControlCharacters } from "@jazz/core/utils/control-characters";
import { toError } from "@jazz/core/utils/errors";
import { decodeStateFile, encodeStateFile, type StateFileKind } from "@jazz/core/utils/state-file";
import { isValidStorageKey, writeFileStringAtomic } from "@jazz/core/utils/storage";
import { Effect, FileSystem } from "effect";

const QUEUE_FILENAME = ".pending-memory.json";

/** Bytes of randomness in a suggestion id: 6 hex characters, short enough to type. */
const SUGGESTION_ID_BYTES = 3;

const MAX_RULE_CHARS = 500;
const MAX_MISTAKE_CHARS = 500;
const MAX_REASON_CHARS = 500;

interface SuggestionQueue {
  readonly suggestions: readonly MemorySuggestion[];
}

const EMPTY_QUEUE: SuggestionQueue = { suggestions: [] };

class UnreadableQueue extends Error {
  constructor() {
    super("The pending-memory file is unreadable; new suggestions are paused until it is fixed.");
  }
}

function queuePath(memoryDirectory: string): string {
  return path.join(memoryDirectory, QUEUE_FILENAME);
}

function hasStrings(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => typeof record[key] === "string");
}

function isChange(value: unknown): value is FactSuggestion["change"] {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record["command"] === "create") {
    return hasStrings(record, ["path", "content"]);
  }
  if (record["command"] === "amend") {
    return hasStrings(record, ["path", "previousContent", "content"]);
  }
  return false;
}

function isRevision(value: unknown): value is RevisionSuggestion["change"] {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record["command"] === "delete") {
    return hasStrings(record, ["path", "previousContent"]);
  }
  if (record["command"] === "rewrite") {
    return hasStrings(record, ["path", "previousContent", "content"]);
  }
  return false;
}

function isSuggestion(value: unknown): value is MemorySuggestion {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (
    !hasStrings(record, ["id", "proposedBy", "proposedAt"]) ||
    (record["conversationId"] !== undefined && typeof record["conversationId"] !== "string")
  ) {
    return false;
  }
  if (record["kind"] === "lesson") {
    return (
      hasStrings(record, ["subject", "rule", "mistake", "topic", "scope"]) &&
      (record["previousContent"] === undefined || typeof record["previousContent"] === "string")
    );
  }
  if (record["kind"] === "fact") {
    const keys = record["quotedSentenceKeys"];
    return (
      typeof record["quote"] === "string" &&
      Array.isArray(keys) &&
      keys.every((key) => typeof key === "string") &&
      isChange(record["change"])
    );
  }
  if (record["kind"] === "revision") {
    return typeof record["reason"] === "string" && isRevision(record["change"]);
  }
  return false;
}

const SUGGESTION_QUEUE_KIND: StateFileKind<SuggestionQueue> = {
  noun: "pending memory suggestions",
  schemaVersion: 1,
  parse: (document) => {
    if (typeof document !== "object" || document === null || Array.isArray(document)) {
      return { ok: false, error: "expected a pending-memory record" };
    }
    const suggestions = (document as Record<string, unknown>)["suggestions"];
    if (!Array.isArray(suggestions) || !suggestions.every(isSuggestion)) {
      return { ok: false, error: "expected a list of memory suggestions" };
    }
    return { ok: true, content: { suggestions } };
  },
  serialize: (queue) => ({ ...queue }),
};

function readQueue(
  fs: FileSystem.FileSystem,
  memoryDirectory: string,
): Effect.Effect<SuggestionQueue, Error> {
  const file = queuePath(memoryDirectory);
  return Effect.gen(function* () {
    const exists = yield* fs.exists(file).pipe(Effect.mapError(toError));
    if (!exists) {
      return EMPTY_QUEUE;
    }
    const raw = yield* fs.readFileString(file).pipe(Effect.mapError(toError));
    const decoded = decodeStateFile(raw, file, SUGGESTION_QUEUE_KIND);
    return decoded.status === "ok" ? decoded.content : yield* Effect.fail(new UnreadableQueue());
  });
}

function writeQueue(memoryDirectory: string, queue: SuggestionQueue): Effect.Effect<void, Error> {
  return writeFileStringAtomic(
    queuePath(memoryDirectory),
    encodeStateFile(SUGGESTION_QUEUE_KIND, queue),
  );
}

/** What keeping a revision leaves at its path: nothing for a removal, the new words for a rewrite. */
function revisedContent(suggestion: RevisionSuggestion): string | undefined {
  return suggestion.change.command === "delete"
    ? undefined
    : normalizedWords(suggestion.change.content);
}

function isSameSuggestion(waiting: MemorySuggestion, candidate: MemorySuggestion): boolean {
  if (waiting.kind === "lesson" && candidate.kind === "lesson") {
    return normalizedWords(waiting.rule) === normalizedWords(candidate.rule);
  }
  if (waiting.kind === "fact" && candidate.kind === "fact") {
    return (
      waiting.change.path === candidate.change.path &&
      normalizedWords(waiting.change.content) === normalizedWords(candidate.change.content)
    );
  }
  if (waiting.kind === "revision" && candidate.kind === "revision") {
    return (
      waiting.change.path === candidate.change.path &&
      waiting.change.previousContent === candidate.change.previousContent &&
      revisedContent(waiting) === revisedContent(candidate)
    );
  }
  return false;
}

function enqueue<Suggestion extends MemorySuggestion>(
  fs: FileSystem.FileSystem,
  memoryDirectory: string,
  suggestion: Suggestion,
): Effect.Effect<MemorySuggestionOutcome<Suggestion>, Error> {
  return Effect.gen(function* () {
    const queue = yield* readQueue(fs, memoryDirectory);
    const duplicate = queue.suggestions.find((waiting) => isSameSuggestion(waiting, suggestion));
    if (duplicate !== undefined) {
      return {
        success: true,
        message: "This is already waiting for review.",
        suggestion: duplicate as Suggestion,
      };
    }
    yield* writeQueue(memoryDirectory, { suggestions: [...queue.suggestions, suggestion] });
    return {
      success: true,
      message:
        suggestion.kind === "lesson"
          ? "Lesson proposed; it waits for the user to review."
          : "Suggested; it waits for the user to review.",
      suggestion,
    };
  });
}

function queuedFields(): { id: string; proposedAt: string } {
  return {
    id: randomBytes(SUGGESTION_ID_BYTES).toString("hex"),
    proposedAt: new Date().toISOString(),
  };
}

/** Every waiting suggestion, oldest first. An unreadable queue lists as empty. */
export function listMemorySuggestions(
  fs: FileSystem.FileSystem,
  memoryDirectory: string,
): Effect.Effect<readonly MemorySuggestion[], Error> {
  return readQueue(fs, memoryDirectory).pipe(
    Effect.map((queue) => queue.suggestions),
    Effect.catchIf(
      (error) => error instanceof UnreadableQueue,
      () => Effect.succeed([] as readonly MemorySuggestion[]),
    ),
  );
}

export function addLessonProposal(
  fs: FileSystem.FileSystem,
  memoryDirectory: string,
  input: LessonProposalInput,
): Effect.Effect<MemorySuggestionOutcome<LessonProposal>, Error> {
  return Effect.gen(function* () {
    const rule = replaceControlCharacters(input.rule, " ").trim();
    const mistake = replaceControlCharacters(input.mistake, " ").trim();
    if (!isValidStorageKey(input.scope)) {
      return { success: false, message: `Invalid memory scope name "${input.scope}".` };
    }
    if (rule.length === 0 || rule.length > MAX_RULE_CHARS) {
      return { success: false, message: `A lesson's rule must be 1–${MAX_RULE_CHARS} characters.` };
    }
    if (mistake.length === 0 || mistake.length > MAX_MISTAKE_CHARS) {
      return {
        success: false,
        message: `A lesson's mistake must be 1–${MAX_MISTAKE_CHARS} characters.`,
      };
    }
    return yield* enqueue(fs, memoryDirectory, {
      ...input,
      rule,
      mistake,
      kind: "lesson",
      ...queuedFields(),
    } satisfies LessonProposal);
  });
}

export function addFactSuggestion(
  fs: FileSystem.FileSystem,
  memoryDirectory: string,
  input: FactSuggestionInput,
): Effect.Effect<MemorySuggestionOutcome<FactSuggestion>, Error> {
  return enqueue(fs, memoryDirectory, {
    ...input,
    kind: "fact",
    ...queuedFields(),
  } satisfies FactSuggestion);
}

export function addRevisionSuggestion(
  fs: FileSystem.FileSystem,
  memoryDirectory: string,
  input: RevisionSuggestionInput,
): Effect.Effect<MemorySuggestionOutcome<RevisionSuggestion>, Error> {
  return Effect.gen(function* () {
    const reason = replaceControlCharacters(input.reason, " ").trim();
    if (reason.length === 0 || reason.length > MAX_REASON_CHARS) {
      return {
        success: false,
        message: `A revision's reason must be 1–${MAX_REASON_CHARS} characters.`,
      };
    }
    return yield* enqueue(fs, memoryDirectory, {
      ...input,
      reason,
      kind: "revision",
      ...queuedFields(),
    } satisfies RevisionSuggestion);
  });
}

export function findMemorySuggestion(
  fs: FileSystem.FileSystem,
  memoryDirectory: string,
  id: string,
): Effect.Effect<MemorySuggestion | undefined, Error> {
  return listMemorySuggestions(fs, memoryDirectory).pipe(
    Effect.map((suggestions) => suggestions.find((suggestion) => suggestion.id === id.trim())),
  );
}

/** Remove one suggestion; `false` when none has that id. */
export function removeMemorySuggestion(
  fs: FileSystem.FileSystem,
  memoryDirectory: string,
  id: string,
): Effect.Effect<boolean, Error> {
  return Effect.gen(function* () {
    const queue = yield* readQueue(fs, memoryDirectory);
    const remaining = queue.suggestions.filter((suggestion) => suggestion.id !== id.trim());
    if (remaining.length === queue.suggestions.length) {
      return false;
    }
    yield* writeQueue(memoryDirectory, { suggestions: remaining });
    return true;
  });
}

/** An entry's full text, `undefined` when no entry is there; `readable: false` when it cannot be read. */
export type EntryTextLookup =
  { readonly readable: true; readonly text: string | undefined } | { readonly readable: false };

export interface SettledSuggestion {
  readonly suggestion: MemorySuggestion;
  readonly reason: Extract<SuggestionReconciliation, { status: "settled" }>["reason"];
}

export interface ReconciledQueue {
  readonly waiting: readonly MemorySuggestion[];
  readonly settled: readonly SettledSuggestion[];
  readonly rebased: readonly MemorySuggestion[];
}

/**
 * Reconcile every waiting suggestion with its entry as it is now, and with the sentences no claim
 * may quote any more, then persist the result, so nothing reaches review that keeping could not
 * apply. An entry that cannot be read leaves its
 * suggestion as it was. An unreadable queue reconciles as empty.
 */
export function reconcileMemorySuggestions(
  fs: FileSystem.FileSystem,
  memoryDirectory: string,
  readEntryText: (
    suggestion: MemorySuggestion,
  ) => Effect.Effect<EntryTextLookup, never, FileSystem.FileSystem>,
  revokedSentenceKeys: ReadonlySet<string>,
): Effect.Effect<ReconciledQueue, Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const suggestions = yield* listMemorySuggestions(fs, memoryDirectory);
    const entriesByDestination = new Map<string, EntryTextLookup>();
    const waiting: MemorySuggestion[] = [];
    const settled: SettledSuggestion[] = [];
    const rebased: MemorySuggestion[] = [];
    for (const suggestion of suggestions) {
      const destination = suggestionDestinationPath(suggestion);
      const entry = entriesByDestination.get(destination) ?? (yield* readEntryText(suggestion));
      entriesByDestination.set(destination, entry);
      if (!entry.readable) {
        waiting.push(suggestion);
        continue;
      }
      const reconciliation = reconcileSuggestion(suggestion, entry.text, revokedSentenceKeys);
      if (reconciliation.status === "settled") {
        settled.push({ suggestion, reason: reconciliation.reason });
      } else if (reconciliation.status === "rebased") {
        rebased.push(reconciliation.suggestion);
        waiting.push(reconciliation.suggestion);
      } else {
        waiting.push(suggestion);
      }
    }
    if (settled.length > 0 || rebased.length > 0) {
      yield* writeQueue(memoryDirectory, { suggestions: waiting });
    }
    return { waiting, settled, rebased };
  });
}

/** Replace the waiting suggestion that has `suggestion.id`; `false` when none has it. */
export function replaceMemorySuggestion(
  fs: FileSystem.FileSystem,
  memoryDirectory: string,
  suggestion: MemorySuggestion,
): Effect.Effect<boolean, Error> {
  return Effect.gen(function* () {
    const queue = yield* readQueue(fs, memoryDirectory);
    if (!queue.suggestions.some((waiting) => waiting.id === suggestion.id)) {
      return false;
    }
    yield* writeQueue(memoryDirectory, {
      suggestions: queue.suggestions.map((waiting) =>
        waiting.id === suggestion.id ? suggestion : waiting,
      ),
    });
    return true;
  });
}
