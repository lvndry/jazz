/**
 * Service contract for `MemoryService` — file-backed memory exposed as a
 * virtual filesystem the agent mutates via tool calls, partitioned into
 * named scopes (e.g. "personal", "finance", "github-project-a").
 *
 * Memory is shared: every agent can read and write every scope. Scopes are
 * topics that agents create as a conversation calls for them, discovered
 * from the memory directory rather than configured per agent.
 */
import { Context, Effect, FileSystem } from "effect";
import type { MemoryEntryMetadata, MemoryFileProvenance } from "./memory-provenance";
import type {
  FactSuggestion,
  FactSuggestionInput,
  LessonProposal,
  LessonProposalInput,
  MemorySuggestion,
  MemorySuggestionOutcome,
  MemorySuggestionResolution,
  RevisionSuggestion,
  RevisionSuggestionInput,
} from "./memory-suggestion";

/** A memory entry as listings and the prompt see it: where it lives and its first line. */
export interface MemoryEntrySummary {
  /** Scope-qualified path, as the memory tools address it. */
  readonly path: string;
  /** The scope that contributed this entry. */
  readonly scope: string;
  /** `undefined` means the entry is in force on every task. */
  readonly topic: string | undefined;
  /** First non-empty line: entries are one thought each, so this is the point. */
  readonly summary: string;
}

/** An entry with its text, for searching. */
export interface MemoryEntryDocument extends MemoryEntrySummary {
  /** Everything after the summary line: the user's quoted words. */
  readonly body: string;
}

/** A scope-eligible entry captured before a model request, whether or not it is ever shown. */
export interface MemoryEntrySnapshot extends MemoryEntrySummary {
  readonly entryId: string;
  /** SHA-256 of the full file content; it changes after an edit. */
  readonly entryContentHash: string;
  /** Receipt epoch captured while the memory write lock was held. */
  readonly receiptEpoch: string;
}

/** Every scope-eligible entry, plus the scopes that could not be read and were skipped. */
export interface MemorySnapshot {
  readonly entries: readonly MemoryEntrySnapshot[];
  readonly unreadableScopes: readonly string[];
}

export interface MemoryDirectoryEntry {
  readonly name: string;
  readonly kind: "file" | "directory";
  readonly sizeBytes: number;
}

export type MemoryViewOutcome =
  | {
      readonly kind: "directory";
      readonly path: string;
      readonly entries: readonly MemoryDirectoryEntry[];
    }
  | {
      readonly kind: "file";
      /** Where the file lives on disk, abbreviated for display. Not an address the tools accept. */
      readonly displayPath: string;
      /** Canonical `<scope>/<rest>` path, as the memory tools address it. */
      readonly virtualPath: string;
      readonly content: string;
      readonly startLine: number;
      readonly totalLines: number;
      readonly truncated: boolean;
    }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "too_large"; readonly message: string };

/**
 * Outcome of a mutating memory action (create/str_replace/insert/delete/rename).
 *
 * Expected failure modes — no match, multiple matches, out-of-range insert,
 * path already exists — are modeled as `{ success: false, message }` VALUES,
 * not Effect failures, mirroring how Anthropic's own memory tool reports
 * these as `is_error`-flagged tool results rather than exceptions. The
 * `Error` channel on `MemoryService` methods is reserved for genuinely
 * unexpected conditions: lock-acquisition timeout, disk I/O errors, and
 * guardrail violations (size/count/depth caps, path-safety rejections).
 */
export interface MemoryMutationOutcome {
  readonly success: boolean;
  readonly message: string;
}

/**
 * Who is writing. Required on every mutating call so a shared scope can report
 * which agents have touched a file.
 *
 * Whether a model-facing write is *allowed* is decided before this, in
 * `manage_memory`: each quote must appear in a message the user typed.
 * The store additionally rejects quotes from sentences revoked by a correction
 * or forget, so a compaction pass cannot re-save an old statement.
 */
export interface MemoryWriteContext {
  readonly agentId: string;
  /** Keys of the user sentences the written claim quotes; absent for writes that quote no one. */
  readonly quotedSentenceKeys?: readonly string[];
  /**
   * Typing recorded alongside the write. Supplied when an entry is created so
   * the sidecar mirrors what the path encodes; omitted on later edits, which
   * carry the existing typing forward untouched.
   */
  readonly entry?: MemoryEntryMetadata;
}
/**
 * File-backed memory every agent manages via tool calls
 * (view/create/str_replace/insert/delete/rename), partitioned into named
 * scopes. All scopes are visible and writable by every agent; a scope is a
 * topic any agent can create as a conversation calls for it.
 *
 * `virtualPath`'s first path segment selects the scope the call targets
 * (e.g. `"personal/preferences.md"`); an empty or root `virtualPath` on
 * `view` lists every scope on disk. A scope name that does not exist yet is
 * created on the write path and simply not found on the read path.
 */
export interface MemoryService {
  /** Snapshot entries in every scope on disk, assigning and persisting a stable ID for any file without one. */
  readonly snapshotEntries: () => Effect.Effect<MemorySnapshot, Error, FileSystem.FileSystem>;
  readonly view: (
    virtualPath: string,
    viewRange?: readonly [number, number],
  ) => Effect.Effect<MemoryViewOutcome, Error, FileSystem.FileSystem>;

  /** All files under `always/` and `when/<topic>/` in every scope on disk, with their text. */
  readonly entryDocuments: () => Effect.Effect<
    readonly MemoryEntryDocument[],
    Error,
    FileSystem.FileSystem
  >;

  readonly create: (
    virtualPath: string,
    fileText: string,
    writeContext: MemoryWriteContext,
  ) => Effect.Effect<MemoryMutationOutcome, Error, FileSystem.FileSystem>;

  readonly strReplace: (
    virtualPath: string,
    oldStr: string,
    newStr: string | undefined,
    writeContext: MemoryWriteContext,
  ) => Effect.Effect<MemoryMutationOutcome, Error, FileSystem.FileSystem>;

  readonly insert: (
    virtualPath: string,
    insertLine: number,
    insertText: string,
    writeContext: MemoryWriteContext,
  ) => Effect.Effect<MemoryMutationOutcome, Error, FileSystem.FileSystem>;

  readonly delete: (
    virtualPath: string,
  ) => Effect.Effect<MemoryMutationOutcome, Error, FileSystem.FileSystem>;

  /**
   * Provenance for one file, or undefined when nothing is recorded for it —
   * a file written before provenance tracking, or edited outside Jazz.
   */
  readonly provenance: (
    virtualPath: string,
  ) => Effect.Effect<MemoryFileProvenance | undefined, Error, FileSystem.FileSystem>;

  readonly rename: (
    oldVirtualPath: string,
    newVirtualPath: string,
    writeContext: MemoryWriteContext,
  ) => Effect.Effect<MemoryMutationOutcome, Error, FileSystem.FileSystem>;

  /** Queue a lesson for the person to review. Nothing is written to memory. */
  readonly proposeLesson: (
    input: LessonProposalInput,
  ) => Effect.Effect<MemorySuggestionOutcome<LessonProposal>, Error, FileSystem.FileSystem>;

  /** Queue a verified fact write for the person to review. Nothing is written to memory. */
  readonly suggestFact: (
    input: FactSuggestionInput,
  ) => Effect.Effect<MemorySuggestionOutcome<FactSuggestion>, Error, FileSystem.FileSystem>;

  /** Queue removing or rewriting an existing entry for the person to review. Nothing is changed. */
  readonly suggestRevision: (
    input: RevisionSuggestionInput,
  ) => Effect.Effect<MemorySuggestionOutcome<RevisionSuggestion>, Error, FileSystem.FileSystem>;

  /** Fact suggestions, lessons and revisions waiting for review, oldest first. */
  readonly pendingSuggestions: () => Effect.Effect<
    readonly MemorySuggestion[],
    Error,
    FileSystem.FileSystem
  >;

  /**
   * Write a pending suggestion into memory and take it off the queue. Only person-facing
   * commands call this: the person's accept is what authorizes the write.
   */
  readonly acceptSuggestion: (
    id: string,
  ) => Effect.Effect<MemorySuggestionResolution, Error, FileSystem.FileSystem>;

  readonly rejectSuggestion: (
    id: string,
  ) => Effect.Effect<MemorySuggestionResolution, Error, FileSystem.FileSystem>;
}

export const MemoryServiceTag = Context.Service<MemoryService>("MemoryService");
