/**
 * Implements `MemoryService`: persistent notes-to-self, stored as files under a
 * memory directory partitioned into scopes. A scope (e.g. "personal",
 * "finance", "github-project-a") is a topic, not an ownership boundary — every
 * agent can read and write every scope, and scopes are discovered from the
 * directory as conversations create them.
 */

import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import * as path from "node:path";
import {
  eraseMemoryOpportunityReceiptsForScope,
  readMemoryReceiptEpoch,
} from "@jazz/core/agent/memory-opportunity-receipts";
import {
  MAX_MEMORY_FILE_BYTES,
  MAX_MEMORY_FILES_PER_SCOPE,
  MAX_MEMORY_PATH_DEPTH,
  MAX_MEMORY_PATH_SEGMENT_LENGTH,
  MAX_MEMORY_TOTAL_BYTES_PER_SCOPE,
  MEMORY_EXISTING_CONTENT_HINT_CHARS,
  MEMORY_VIEW_MAX_LINES,
  MEMORY_VIEW_TRUNCATE_CHARS,
} from "@jazz/core/constants/memory";
import { LoggerServiceTag } from "@jazz/core/interfaces/logger";
import type {
  MemoryEntryCredit,
  MemoryEntryOrigin,
  MemoryFileProvenance,
  MemoryScopeProvenance,
  MemoryFailureSignature,
} from "@jazz/core/interfaces/memory-provenance";
import {
  EMPTY_MEMORY_SCOPE_PROVENANCE,
  MEMORY_PROVENANCE_FILENAME,
} from "@jazz/core/interfaces/memory-provenance";
import type {
  MemoryDirectoryEntry,
  MemoryEntryDocument,
  MemoryEntrySnapshot,
  MemoryMutationOutcome,
  MemoryService,
  MemoryViewOutcome,
  MemoryWriteContext,
} from "@jazz/core/interfaces/memory-service";
import { MemoryServiceTag } from "@jazz/core/interfaces/memory-service";
import type { MemorySuggestion } from "@jazz/core/interfaces/memory-suggestion";
import { ALWAYS_SEGMENT, WHEN_SEGMENT, splitScopeAndRest } from "@jazz/core/memory/entry-path";
import { formatLessonEntry } from "@jazz/core/memory/lesson-entry";
import { suggestionDestinationPath } from "@jazz/core/memory/suggestion-destination";
import { reconcileSuggestion } from "@jazz/core/memory/suggestion-reconcile";
import { toError } from "@jazz/core/utils/errors";
import { sha256Hex } from "@jazz/core/utils/hash";
import { getMemoryDirectory, getMemoryReceiptsDirectory } from "@jazz/core/utils/paths";
import { stateDirectoryMode } from "@jazz/core/utils/private-mode";
import {
  abbreviateHomePath,
  isValidStorageKey,
  requireValidStorageKey,
  writeFileStringAtomic,
} from "@jazz/core/utils/storage";
import { findAllOccurrenceLineNumbers } from "@jazz/core/utils/string";
import { resolveVirtualPath, type VirtualPathViolation } from "@jazz/core/utils/virtual-path";
import { Effect, FileSystem, Layer, Option } from "effect";
import {
  moveClaimSentences,
  readRevokedSentenceKeys,
  recordClaimSentences,
  revokeClaimSentencesUnder,
} from "./memory-source-ledger";
import {
  addFactSuggestion,
  addLessonProposal,
  addRevisionSuggestion,
  type EntryTextLookup,
  findMemorySuggestion,
  reconcileMemorySuggestions,
  removeMemorySuggestion,
  replaceMemorySuggestion,
} from "./memory-suggestions";
import { withMemoryWriteLock } from "./memory-write-lock";

/** Returned when a write quotes a sentence an earlier correction or forget revoked. */
const REVOKED_CLAIM_OUTCOME: MemoryMutationOutcome = {
  success: false,
  message: "This user statement was forgotten or superseded; quote a new user message.",
};

/**
 * Levels listed under a scope root: `when/<topic>/<file>`, so the first
 * discovery call shows topic-scoped entries without a chain of directory requests.
 */
const SCOPE_ROOT_LISTING_DEPTH = 3;

/** Levels listed under any deeper directory: `<topic>/<file>` below `when/`. */
const SUBDIRECTORY_LISTING_DEPTH = 2;

/** Raised for memory quota and scope-validity guardrail violations. */
export class MemoryGuardrailViolation extends Error {}

const MEMORY_PATH_OPTIONS = {
  maxDepth: MAX_MEMORY_PATH_DEPTH,
  maxSegmentLength: MAX_MEMORY_PATH_SEGMENT_LENGTH,
} as const;

/**
 * Whether a path segment belongs to Jazz rather than to saved memory: the
 * provenance sidecar, its quarantined copies, and atomic-write temp files.
 * Reserved segments are neither listed, counted against quota, nor addressable.
 */
function isReservedMemorySegment(name: string): boolean {
  return name.startsWith(".");
}

function resolveMemoryPath(
  memoryRoot: string,
  virtualPath: string,
): Effect.Effect<string, VirtualPathViolation | Error> {
  if (virtualPath.split(/[\\/]/).some(isReservedMemorySegment)) {
    return Effect.fail(new MemoryGuardrailViolation("Hidden memory paths are reserved."));
  }
  return resolveVirtualPath(memoryRoot, virtualPath, MEMORY_PATH_OPTIONS);
}

interface MemoryTreeStats {
  readonly totalBytes: number;
  readonly fileCount: number;
}

function walkMemoryTree(
  fs: FileSystem.FileSystem,
  dir: string,
): Effect.Effect<MemoryTreeStats, Error> {
  return Effect.gen(function* () {
    const names = yield* fs
      .readDirectory(dir)
      .pipe(Effect.catch(() => Effect.succeed<string[]>([])));

    let totalBytes = 0;
    let fileCount = 0;
    for (const name of names) {
      if (isReservedMemorySegment(name)) {
        continue;
      }
      const entryPath = path.join(dir, name);
      const info = yield* Effect.tryPromise({
        try: () => nodeFs.lstat(entryPath),
        catch: toError,
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      if (!info || info.isSymbolicLink()) {
        continue;
      }
      if (info.isDirectory()) {
        const nested = yield* walkMemoryTree(fs, entryPath);
        totalBytes += nested.totalBytes;
        fileCount += nested.fileCount;
      } else if (info.isFile()) {
        totalBytes += Number(info.size);
        fileCount += 1;
      }
    }
    return { totalBytes, fileCount };
  });
}
/**
 * Every scope directory currently on disk, sorted.
 *
 * Memory is shared, so the set of accessible scopes is not configured: it is
 * whatever exists under the memory directory. An agent that has never written
 * a scope contributes none, and a scope any agent creates appears here from
 * the next run of every other agent.
 */
function discoverScopes(
  fs: FileSystem.FileSystem,
  baseDirectory: string,
): Effect.Effect<string[], Error> {
  return Effect.gen(function* () {
    const names = yield* fs
      .readDirectory(baseDirectory)
      .pipe(Effect.catch(() => Effect.succeed<string[]>([])));
    const scopes: string[] = [];
    for (const name of names) {
      if (isReservedMemorySegment(name)) {
        continue;
      }
      const info = yield* Effect.tryPromise({
        try: () => nodeFs.lstat(path.join(baseDirectory, name)),
        catch: toError,
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      if (info?.isDirectory() && !info.isSymbolicLink() && isValidStorageKey(name)) {
        scopes.push(name);
      }
    }
    return scopes.sort();
  });
}
function listDirectoryEntries(
  fs: FileSystem.FileSystem,
  dir: string,
  depthRemaining: number,
): Effect.Effect<MemoryDirectoryEntry[], Error> {
  return Effect.gen(function* () {
    const names = yield* fs
      .readDirectory(dir)
      .pipe(Effect.catch(() => Effect.succeed<string[]>([])));
    const visible = names.filter((name) => !isReservedMemorySegment(name)).sort();

    const entries: MemoryDirectoryEntry[] = [];
    for (const name of visible) {
      const entryPath = path.join(dir, name);
      const info = yield* Effect.tryPromise({
        try: () => nodeFs.lstat(entryPath),
        catch: toError,
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      if (!info) {
        continue;
      }
      if (info.isSymbolicLink()) {
        continue;
      }

      if (info.isDirectory()) {
        entries.push({ name: `${name}/`, kind: "directory", sizeBytes: 0 });
        if (depthRemaining > 1) {
          const nested = yield* listDirectoryEntries(fs, entryPath, depthRemaining - 1);
          for (const child of nested) {
            entries.push({ ...child, name: `${name}/${child.name}` });
          }
        }
      } else if (info.isFile()) {
        entries.push({ name, kind: "file", sizeBytes: Number(info.size) });
      }
    }
    return entries;
  });
}

function asStringArray(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Coerces one record to the shape the rest of the code dereferences.
 *
 * These files are meant to be hand-edited, so a field can be any shape by the
 * time it is read back. Coercing rather than trusting keeps a malformed value
 * from either throwing deep inside a write (`writtenBy.includes` on a
 * non-array) or reaching the model as an `[object Object]` bullet in the system
 * prompt, and it degrades one field instead of discarding the whole record.
 */
function sanitizeFileProvenance(value: unknown, now: string): MemoryFileProvenance {
  const record = (typeof value === "object" && value !== null ? value : {}) as Record<
    string,
    unknown
  >;

  return {
    ...(asOptionalString(record["entryId"]) !== undefined
      ? { entryId: record["entryId"] as string }
      : {}),
    createdAt: asOptionalString(record["createdAt"]) ?? now,
    updatedAt: asOptionalString(record["updatedAt"]) ?? now,
    ...(asOptionalString(record["lastViewedAt"]) !== undefined
      ? { lastViewedAt: record["lastViewedAt"] as string }
      : {}),
    writeCount: typeof record["writeCount"] === "number" ? record["writeCount"] : 0,
    writtenBy: asStringArray(record["writtenBy"]),
    ...(asOptionalString(record["subject"]) !== undefined
      ? { subject: record["subject"] as string }
      : {}),
    ...(asOptionalString(record["summary"]) !== undefined
      ? { summary: record["summary"] as string }
      : {}),
    ...(isMemoryEntryOrigin(record["origin"]) ? { origin: record["origin"] } : {}),
    ...(isMemoryFailureSignature(record["failure"]) ? { failure: record["failure"] } : {}),
    ...(isMemoryEntryCredit(record["credit"]) ? { credit: record["credit"] } : {}),
    ...(asOptionalString(record["compiledInto"]) !== undefined
      ? { compiledInto: record["compiledInto"] as string }
      : {}),
    ...(typeof record["stale"] === "boolean" ? { stale: record["stale"] } : {}),
  };
}

function isMemoryEntryOrigin(value: unknown): value is MemoryEntryOrigin {
  return value === "auto" || value === "user" || value === "lesson";
}

function isMemoryFailureSignature(value: unknown): value is MemoryFailureSignature {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate["kind"] === "misfire") {
    return typeof candidate["toolName"] === "string" && typeof candidate["errorClass"] === "string";
  }
  return candidate["kind"] === "correction" && typeof candidate["correctedBehavior"] === "string";
}

function isMemoryEntryCredit(value: unknown): value is MemoryEntryCredit {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["helped"] === "number" &&
    typeof candidate["failed"] === "number" &&
    typeof candidate["missed"] === "number" &&
    typeof candidate["everFired"] === "boolean"
  );
}

/**
 * Whether the sidecar could be read, as opposed to what it contained.
 *
 * A file that is simply absent is an ordinary empty scope. A file that exists
 * but cannot be read or parsed — permission denied, a directory in its place,
 * malformed JSON — is a fault, and the difference matters on the write path:
 * every writer rewrites the whole map, so treating an unreadable file as "no
 * records" would replace a scope's entire history with one entry.
 */
type ProvenanceReadStatus = "ok" | "absent" | "unreadable";

interface ProvenanceRead {
  readonly status: ProvenanceReadStatus;
  readonly provenance: MemoryScopeProvenance;
}

/**
 * Reads a scope's provenance sidecar, reporting whether it could be read.
 *
 * `JSON.parse` runs inside `Effect.try` rather than `Effect.map` because a
 * throw inside `map` becomes a defect, which `catch` does not catch — a
 * single malformed byte in a hand-editable file would otherwise take down every
 * run that reads it.
 */
function readScopeProvenance(
  fs: FileSystem.FileSystem,
  scopeRoot: string,
): Effect.Effect<ProvenanceRead, never> {
  const sidecarPath = path.join(scopeRoot, MEMORY_PROVENANCE_FILENAME);

  return fs.readFileString(sidecarPath).pipe(
    Effect.flatMap((raw) =>
      Effect.try(() => {
        const parsed: unknown = JSON.parse(raw);
        const files =
          typeof parsed === "object" && parsed !== null
            ? (parsed as { files?: unknown }).files
            : undefined;
        if (typeof files !== "object" || files === null) {
          throw new Error("malformed sidecar");
        }

        const now = new Date().toISOString();
        const sanitized: Record<string, MemoryFileProvenance> = {};
        for (const [key, value] of Object.entries(files as Record<string, unknown>)) {
          sanitized[key] = sanitizeFileProvenance(value, now);
        }
        return { status: "ok" as const, provenance: { files: sanitized } };
      }),
    ),
    Effect.catch((error) => {
      const platformError = error as { _tag?: string; reason?: { _tag?: string } };
      const absent =
        platformError._tag === "PlatformError" && platformError.reason?._tag === "NotFound";
      return Effect.succeed({
        status: absent ? "absent" : "unreadable",
        provenance: EMPTY_MEMORY_SCOPE_PROVENANCE,
      } satisfies ProvenanceRead);
    }),
  );
}

/**
 * Moves an unreadable sidecar aside so a write can proceed without erasing it.
 *
 * Writers rebuild the whole map, so continuing from an unreadable file would
 * silently replace every record in the scope. Keeping the bytes under a
 * `.corrupt-<timestamp>` name means the history is recoverable by hand instead
 * of gone.
 */
function quarantineProvenance(
  fs: FileSystem.FileSystem,
  scopeRoot: string,
): Effect.Effect<void, never> {
  const sidecarPath = path.join(scopeRoot, MEMORY_PROVENANCE_FILENAME);
  const quarantinedPath = `${sidecarPath}.corrupt-${Date.now()}`;
  const scope = path.basename(scopeRoot);
  return fs.rename(sidecarPath, quarantinedPath).pipe(
    Effect.andThen(
      logMemoryEvent("warn", "Memory provenance unreadable; moved aside and rebuilt", {
        scope,
        quarantinedFile: path.basename(quarantinedPath),
      }),
    ),
    Effect.catch((error) =>
      logMemoryEvent("warn", "Memory provenance quarantine failed", {
        scope,
        reason: error.reason._tag,
      }),
    ),
  );
}

const UNREADABLE_ENTRY: EntryTextLookup = { readable: false };
const NO_ENTRY: EntryTextLookup = { readable: true, text: undefined };

/**
 * Write a memory-storage log line through the logger when one is provided; the memory store
 * also runs from commands that have no logger layer.
 */
function logMemoryEvent(
  level: "debug" | "warn",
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
 * Reads the sidecar for a writer, quarantining it first when it is unreadable.
 *
 * Returns the records a write should build on: the existing ones, or an empty
 * map once the unreadable file has been moved aside.
 */
function readProvenanceForWrite(
  fs: FileSystem.FileSystem,
  scopeRoot: string,
): Effect.Effect<MemoryScopeProvenance, never> {
  return readScopeProvenance(fs, scopeRoot).pipe(
    Effect.flatMap((read) =>
      read.status === "unreadable"
        ? quarantineProvenance(fs, scopeRoot).pipe(Effect.as(EMPTY_MEMORY_SCOPE_PROVENANCE))
        : Effect.succeed(read.provenance),
    ),
  );
}

function writeScopeProvenance(
  scopeRoot: string,
  provenance: MemoryScopeProvenance,
): Effect.Effect<void, never> {
  return writeFileStringAtomic(
    path.join(scopeRoot, MEMORY_PROVENANCE_FILENAME),
    `${JSON.stringify(provenance, null, 2)}\n`,
  ).pipe(
    Effect.catch((error) =>
      logMemoryEvent("warn", "Memory provenance write failed", {
        scope: path.basename(scopeRoot),
        recordCount: Object.keys(provenance.files).length,
        errorName: error.name,
      }),
    ),
  );
}

/**
 * Reads back the entry that was just written and takes its first non-empty
 * line as the summary. Deriving it from the file rather than accepting it from
 * the caller is what keeps the index text honest across every mutation —
 * `str_replace` and `insert` change the content too, not just `create`.
 */
/** First non-empty line without a heading marker: entries are one thought each, so this is the point. */
function entrySummary(content: string): string | undefined {
  const firstLine = content
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) {
    return undefined;
  }
  return firstLine.replace(/^#+\s*/, "");
}

function readEntrySummary(
  fs: FileSystem.FileSystem,
  absolutePath: string,
): Effect.Effect<string | undefined, never> {
  return fs.readFileString(absolutePath).pipe(
    Effect.map(entrySummary),
    Effect.catch(() => Effect.succeed(undefined)),
  );
}

/** The text after the summary line. */
function entryBody(content: string): string {
  const trimmed = content.trimStart();
  const firstLineEnd = trimmed.indexOf("\n");
  return firstLineEnd === -1 ? "" : trimmed.slice(firstLineEnd + 1).trim();
}

/** An entry file found by walking a scope, before anything is read from it. */
interface MemoryEntryFile {
  /** Scope-qualified path, as the memory tools address it. */
  readonly path: string;
  readonly scope: string;
  /** `undefined` for an `always/` entry. */
  readonly topic: string | undefined;
  /** Path relative to the scope root, the key the provenance sidecar uses. */
  readonly relativePath: string;
  readonly filePath: string;
}

/** Every non-hidden, non-linked file directly inside `directory` of `scopeRoot`. */
function entryFilesIn(
  fs: FileSystem.FileSystem,
  scope: string,
  scopeRoot: string,
  directory: string,
  topic: string | undefined,
): Effect.Effect<readonly MemoryEntryFile[], never> {
  return Effect.gen(function* () {
    const directoryPath = yield* existingSafeMemoryPath(scopeRoot, directory, "directory");
    if (directoryPath === undefined) {
      return [];
    }
    const names = yield* fs
      .readDirectory(directoryPath)
      .pipe(Effect.catch(() => Effect.succeed<string[]>([])));
    const files: MemoryEntryFile[] = [];
    for (const name of names.sort()) {
      if (isReservedMemorySegment(name)) {
        continue;
      }
      const relativePath = `${directory}/${name}`;
      const filePath = yield* existingSafeMemoryPath(scopeRoot, relativePath, "file");
      if (filePath !== undefined) {
        files.push({ path: `${scope}/${relativePath}`, scope, topic, relativePath, filePath });
      }
    }
    return files;
  });
}

function standingEntryFiles(
  fs: FileSystem.FileSystem,
  scope: string,
  scopeRoot: string,
): Effect.Effect<readonly MemoryEntryFile[], never> {
  return entryFilesIn(fs, scope, scopeRoot, ALWAYS_SEGMENT, undefined);
}

function conditionalEntryFiles(
  fs: FileSystem.FileSystem,
  scope: string,
  scopeRoot: string,
): Effect.Effect<readonly MemoryEntryFile[], never> {
  return Effect.gen(function* () {
    const topicRoot = yield* existingSafeMemoryPath(scopeRoot, WHEN_SEGMENT, "directory");
    if (topicRoot === undefined) {
      return [];
    }
    const topics = yield* fs
      .readDirectory(topicRoot)
      .pipe(Effect.catch(() => Effect.succeed<string[]>([])));
    const files: MemoryEntryFile[] = [];
    for (const topic of topics.sort()) {
      if (!isReservedMemorySegment(topic)) {
        files.push(
          ...(yield* entryFilesIn(fs, scope, scopeRoot, `${WHEN_SEGMENT}/${topic}`, topic)),
        );
      }
    }
    return files;
  });
}

/** The readable, non-empty files as documents. */
function readEntryDocuments(
  fs: FileSystem.FileSystem,
  files: readonly MemoryEntryFile[],
): Effect.Effect<readonly MemoryEntryDocument[], never> {
  return Effect.gen(function* () {
    const documents: MemoryEntryDocument[] = [];
    for (const { path: entryPath, scope, topic, filePath } of files) {
      const content = yield* fs
        .readFileString(filePath)
        .pipe(Effect.catch(() => Effect.succeed("")));
      const summary = entrySummary(content);
      if (summary !== undefined) {
        documents.push({ path: entryPath, scope, topic, summary, body: entryBody(content) });
      }
    }
    return documents;
  });
}

/** Ignore symlinks during recall discovery, including intermediate topic directories. */
function existingSafeMemoryPath(
  scopeRoot: string,
  relativePath: string,
  kind: "file" | "directory",
): Effect.Effect<string | undefined, never> {
  return Effect.gen(function* () {
    const rootInfo = yield* Effect.tryPromise({
      try: () => nodeFs.lstat(scopeRoot),
      catch: toError,
    }).pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) {
      return undefined;
    }
    const target = yield* resolveMemoryPath(scopeRoot, relativePath).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    if (target === undefined) {
      return undefined;
    }
    const info = yield* Effect.tryPromise({
      try: () => nodeFs.lstat(target),
      catch: toError,
    }).pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (info?.isSymbolicLink()) {
      return undefined;
    }
    if (kind === "file") {
      return info?.isFile() ? target : undefined;
    }
    return info?.isDirectory() ? target : undefined;
  });
}

/**
 * Records a write against `relativePath`, creating its entry if it is new.
 *
 * Existing fields are carried forward rather than rebuilt: the record holds
 * typing and credit counters that no single write knows about, and dropping
 * them here would silently reset an entry's learning history on its next edit.
 */
function recordWrite(
  fs: FileSystem.FileSystem,
  scopeRoot: string,
  relativePath: string,
  writeContext: MemoryWriteContext,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const provenance = yield* readProvenanceForWrite(fs, scopeRoot);
    const existing = provenance.files[relativePath];
    const now = new Date().toISOString();
    const writtenBy = existing?.writtenBy.includes(writeContext.agentId)
      ? existing.writtenBy
      : [...(existing?.writtenBy ?? []), writeContext.agentId];

    const entry = writeContext.entry;
    const summary = yield* readEntrySummary(fs, path.join(scopeRoot, relativePath));

    const updated: MemoryFileProvenance = {
      ...(existing ?? {}),
      entryId: existing?.entryId ?? randomUUID(),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      writeCount: (existing?.writeCount ?? 0) + 1,
      writtenBy,
      ...(summary !== undefined ? { summary } : {}),
      ...(entry !== undefined
        ? {
            ...(entry.failure !== undefined ? { failure: entry.failure } : {}),
            ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
          }
        : {}),
    };

    yield* writeScopeProvenance(scopeRoot, {
      files: { ...provenance.files, [relativePath]: updated },
    });
  });
}

/** Every record at `prefix` or beneath it, since a delete or rename may target a directory. */
function keysUnder(
  files: Readonly<Record<string, MemoryFileProvenance>>,
  prefix: string,
): readonly string[] {
  return Object.keys(files).filter((key) => key === prefix || key.startsWith(`${prefix}/`));
}

/**
 * Drops the records for a deleted path.
 *
 * `delete` removes directories recursively, so a record is matched by prefix
 * rather than exact key: keeping a child's record after its directory is gone
 * would leave an entry that recall keeps injecting and that nothing can view or
 * amend, because the file behind it no longer exists.
 */
function forgetProvenance(
  fs: FileSystem.FileSystem,
  scopeRoot: string,
  relativePath: string,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const provenance = yield* readProvenanceForWrite(fs, scopeRoot);
    const removed = keysUnder(provenance.files, relativePath);
    if (removed.length === 0) {
      return;
    }
    const files = { ...provenance.files };
    for (const key of removed) {
      delete files[key];
    }
    yield* writeScopeProvenance(scopeRoot, { files });
  });
}

/**
 * Re-keys the records under a renamed path, carrying their history forward.
 *
 * A rename is how an entry changes when it applies — moving from
 * `when/<topic>/` to `always/`, for instance. Nothing needs re-deriving,
 * because the path is the map key: move the record and the new key already
 * says where the entry now applies. Children are moved with it, since renaming
 * a directory would otherwise leave every record beneath it pointing at a path
 * that no longer exists.
 */
function moveProvenance(
  fs: FileSystem.FileSystem,
  scopeRoot: string,
  fromPath: string,
  toPath: string,
  writeContext: MemoryWriteContext,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const provenance = yield* readProvenanceForWrite(fs, scopeRoot);
    const moved = keysUnder(provenance.files, fromPath);
    const files = { ...provenance.files };
    const now = new Date().toISOString();

    for (const key of moved) {
      delete files[key];
    }

    for (const key of moved) {
      const existing = provenance.files[key];
      const destination = key === fromPath ? toPath : `${toPath}${key.slice(fromPath.length)}`;
      files[destination] = {
        ...(existing ?? {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        writeCount: (existing?.writeCount ?? 0) + 1,
        writtenBy: existing?.writtenBy.includes(writeContext.agentId)
          ? existing.writtenBy
          : [...(existing?.writtenBy ?? []), writeContext.agentId],
      };
    }

    if (moved.length === 0) {
      return;
    }
    yield* writeScopeProvenance(scopeRoot, { files });
  });
}

function touchViewed(
  fs: FileSystem.FileSystem,
  scopeRoot: string,
  relativePath: string,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const provenance = yield* readProvenanceForWrite(fs, scopeRoot);
    const existing = provenance.files[relativePath];
    if (existing === undefined) {
      return;
    }
    yield* writeScopeProvenance(scopeRoot, {
      files: {
        ...provenance.files,
        [relativePath]: { ...existing, lastViewedAt: new Date().toISOString() },
      },
    });
  });
}

export interface MemoryServiceImplOptions {
  /** Override for tests; defaults to ~/.jazz/memory (or $JAZZ_HOME/memory). */
  readonly baseMemoryDirectory?: string;
  /** Override for tests; defaults to ~/.jazz/memory-receipts (or $JAZZ_HOME/memory-receipts). */
  readonly receiptsDirectory?: string;
  /** Override for tests; defaults to {@link MAX_MEMORY_FILE_BYTES}. */
  readonly maxFileBytes?: number;
  /** Override for tests; defaults to {@link MAX_MEMORY_TOTAL_BYTES_PER_SCOPE}. */
  readonly maxTotalBytesPerScope?: number;
  /** Override for tests; defaults to {@link MAX_MEMORY_FILES_PER_SCOPE}. */
  readonly maxFilesPerScope?: number;
}

/** A path names a scope outside the caller's accessible set, or names no scope at all. */
type ScopeResolution =
  | { readonly ok: true; readonly scope: string; readonly rest: string }
  | { readonly ok: false; readonly failure: MemoryMutationOutcome };

export class MemoryServiceImpl implements MemoryService {
  private readonly baseMemoryDirectory: string;
  private readonly receiptsDirectory: string;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytesPerScope: number;
  private readonly maxFilesPerScope: number;

  constructor(options?: MemoryServiceImplOptions) {
    this.baseMemoryDirectory = options?.baseMemoryDirectory ?? getMemoryDirectory();
    this.receiptsDirectory = options?.receiptsDirectory ?? getMemoryReceiptsDirectory();
    this.maxFileBytes = options?.maxFileBytes ?? MAX_MEMORY_FILE_BYTES;
    this.maxTotalBytesPerScope = options?.maxTotalBytesPerScope ?? MAX_MEMORY_TOTAL_BYTES_PER_SCOPE;
    this.maxFilesPerScope = options?.maxFilesPerScope ?? MAX_MEMORY_FILES_PER_SCOPE;
  }

  private ensureScopeRoot(
    scope: string,
  ): Effect.Effect<string, MemoryGuardrailViolation | Error, FileSystem.FileSystem> {
    const baseMemoryDirectory = this.baseMemoryDirectory;
    return Effect.gen(function* () {
      yield* requireValidStorageKey(scope, "memory scope", MemoryGuardrailViolation);
      const fs = yield* FileSystem.FileSystem;
      const rawRoot = path.join(baseMemoryDirectory, scope);
      yield* fs
        .makeDirectory(rawRoot, { recursive: true, mode: stateDirectoryMode() })
        .pipe(Effect.mapError(toError));
      const rootInfo = yield* Effect.tryPromise({
        try: () => nodeFs.lstat(rawRoot),
        catch: toError,
      });
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
        return yield* Effect.fail(
          new MemoryGuardrailViolation("Memory scope roots cannot be symlinks."),
        );
      }
      return yield* Effect.tryPromise({
        try: () => nodeFs.realpath(rawRoot),
        catch: toError,
      });
    });
  }

  /**
   * Resolves a memory-tool path into its scope and remainder, returning the
   * plain failure value `manage_memory` should surface rather than throwing —
   * a missing or malformed scope name is an expected model mistake, not a
   * guardrail violation. Any valid scope name is accepted: writing to a scope
   * that does not exist yet creates it, which is how shared scopes come into
   * being.
   */
  private resolveScope(virtualPath: string): ScopeResolution {
    const { scope, rest } = splitScopeAndRest(virtualPath);
    if (scope === null) {
      return {
        ok: false,
        failure: {
          success: false,
          message: 'Provide a memory scope in the path, e.g. "personal/notes.md".',
        },
      };
    }
    if (!isValidStorageKey(scope)) {
      return {
        ok: false,
        failure: {
          success: false,
          message: `Invalid memory scope name "${scope}".`,
        },
      };
    }
    return { ok: true, scope, rest };
  }

  /**
   * Enforces the scope-wide byte and file-count caps for one write.
   * `addedBytes` is the write's net delta, so an edit is charged only its
   * growth rather than the whole file, and a shrinking edit always fits.
   *
   * Must be called inside the scope lock: it walks the whole tree, and the
   * result is only sound if no other write lands between the walk and the
   * write it authorizes.
   */
  private requireScopeBudget(
    fs: FileSystem.FileSystem,
    root: string,
    options: { readonly addedBytes: number; readonly addsFile: boolean; readonly subject: string },
  ): Effect.Effect<void, MemoryGuardrailViolation | Error> {
    const maxFilesPerScope = this.maxFilesPerScope;
    const maxTotalBytesPerScope = this.maxTotalBytesPerScope;
    return Effect.gen(function* () {
      if (options.addedBytes <= 0 && !options.addsFile) {
        return;
      }

      const stats = yield* walkMemoryTree(fs, root);
      if (options.addsFile && stats.fileCount + 1 > maxFilesPerScope) {
        return yield* Effect.fail(
          new MemoryGuardrailViolation(
            `${options.subject} would exceed the maximum of ${maxFilesPerScope} files in memory.`,
          ),
        );
      }
      if (stats.totalBytes + options.addedBytes > maxTotalBytesPerScope) {
        return yield* Effect.fail(
          new MemoryGuardrailViolation(
            `${options.subject} would exceed the total memory budget of ${maxTotalBytesPerScope} bytes.`,
          ),
        );
      }
    });
  }

  /** Validate a caller's scope, then run `operation` under the memory write lock. */
  private withMemoryWriteLock<A, E, R>(
    scope: string,
    operation: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | MemoryGuardrailViolation | Error, R | FileSystem.FileSystem> {
    return requireValidStorageKey(scope, "memory scope", MemoryGuardrailViolation).pipe(
      Effect.andThen(withMemoryWriteLock(this.baseMemoryDirectory, operation)),
    );
  }

  /** Record the quoted sentences behind a write to `target`; `false` when one was revoked. */
  private recordClaim(
    fs: FileSystem.FileSystem,
    scope: string,
    root: string,
    target: string,
    writeContext: MemoryWriteContext,
  ): Effect.Effect<boolean, Error> {
    return recordClaimSentences(
      fs,
      this.baseMemoryDirectory,
      path.join(scope, path.relative(root, target)),
      writeContext.quotedSentenceKeys,
    );
  }

  /** Snapshot scope-eligible files, assigning and persisting a stable ID for any file without one. */
  readonly snapshotEntries: MemoryService["snapshotEntries"] = () =>
    Effect.gen(
      function* (this: MemoryServiceImpl) {
        const fs = yield* FileSystem.FileSystem;
        const allowedScopes = yield* discoverScopes(fs, this.baseMemoryDirectory);
        if (allowedScopes.length === 0) {
          return { entries: [], unreadableScopes: [] };
        }
        return yield* withMemoryWriteLock(
          this.baseMemoryDirectory,
          Effect.gen(
            function* (this: MemoryServiceImpl) {
              const entries: MemoryEntrySnapshot[] = [];
              const unreadableScopes: string[] = [];
              for (const scope of allowedScopes) {
                const scopeEntries = yield* this.snapshotScope(fs, scope).pipe(
                  Effect.catch((error) =>
                    logMemoryEvent("warn", "Memory scope unreadable; left out of the snapshot", {
                      scope,
                      errorName: error.name,
                    }).pipe(Effect.as(undefined)),
                  ),
                );
                if (scopeEntries === undefined) {
                  unreadableScopes.push(scope);
                } else {
                  entries.push(...scopeEntries);
                }
              }
              return { entries, unreadableScopes };
            }.bind(this),
          ),
        );
      }.bind(this),
    );

  /** One scope's snapshot, read under the memory write lock. Each file is read once. */
  private snapshotScope(
    fs: FileSystem.FileSystem,
    scope: string,
  ): Effect.Effect<readonly MemoryEntrySnapshot[], Error, FileSystem.FileSystem> {
    return Effect.gen(
      function* (this: MemoryServiceImpl) {
        const scopeRoot = yield* existingSafeMemoryPath(
          path.join(this.baseMemoryDirectory, scope),
          "",
          "directory",
        );
        if (scopeRoot === undefined) {
          return [];
        }
        const receiptEpoch = yield* readMemoryReceiptEpoch(scope, this.receiptsDirectory);
        const files = [
          ...(yield* standingEntryFiles(fs, scope, scopeRoot)),
          ...(yield* conditionalEntryFiles(fs, scope, scopeRoot)),
        ];
        const provenance = yield* readProvenanceForWrite(fs, scopeRoot);
        const provenanceByPath = { ...provenance.files };
        let provenanceChanged = false;
        const entries: MemoryEntrySnapshot[] = [];
        for (const file of files) {
          const content = yield* fs
            .readFileString(file.filePath)
            .pipe(Effect.catch(() => Effect.succeed(undefined)));
          const summary = content === undefined ? undefined : entrySummary(content);
          if (content === undefined || summary === undefined) {
            continue;
          }
          const existing = provenanceByPath[file.relativePath];
          const entryId = existing?.entryId ?? randomUUID();
          if (existing?.entryId === undefined) {
            const now = new Date().toISOString();
            provenanceByPath[file.relativePath] = {
              ...(existing ?? {}),
              entryId,
              createdAt: existing?.createdAt ?? now,
              updatedAt: existing?.updatedAt ?? now,
              writeCount: existing?.writeCount ?? 0,
              writtenBy: existing?.writtenBy ?? [],
            };
            provenanceChanged = true;
          }
          entries.push({
            path: file.path,
            scope,
            topic: file.topic,
            summary,
            entryId,
            entryContentHash: sha256Hex(content),
            receiptEpoch,
          });
        }
        if (provenanceChanged) {
          yield* writeFileStringAtomic(
            path.join(scopeRoot, MEMORY_PROVENANCE_FILENAME),
            `${JSON.stringify({ files: provenanceByPath }, null, 2)}\n`,
          );
        }
        return entries;
      }.bind(this),
    );
  }

  readonly view: MemoryService["view"] = (virtualPath, viewRange) =>
    Effect.gen(
      function* (this: MemoryServiceImpl) {
        const fs = yield* FileSystem.FileSystem;
        const { scope, rest } = splitScopeAndRest(virtualPath);

        if (scope === null) {
          const entries: MemoryDirectoryEntry[] = [];
          // A root listing must not create anything, so a scope contributes
          // its directory line plus whatever already exists beneath it.
          for (const name of yield* discoverScopes(fs, this.baseMemoryDirectory)) {
            entries.push({ name: `${name}/`, kind: "directory", sizeBytes: 0 });

            const scopeRoot = yield* existingSafeMemoryPath(
              path.join(this.baseMemoryDirectory, name),
              "",
              "directory",
            );
            if (scopeRoot === undefined) {
              continue;
            }
            const nested = yield* listDirectoryEntries(fs, scopeRoot, SCOPE_ROOT_LISTING_DEPTH);
            for (const child of nested) {
              entries.push({ ...child, name: `${name}/${child.name}` });
            }
          }
          return {
            kind: "directory",
            path: abbreviateHomePath(this.baseMemoryDirectory),
            entries,
          } satisfies MemoryViewOutcome;
        }

        if (!isValidStorageKey(scope)) {
          return {
            kind: "not_found",
            message: `Invalid memory scope name "${scope}".`,
          } satisfies MemoryViewOutcome;
        }

        const root = yield* this.ensureScopeRoot(scope);
        const target = yield* resolveMemoryPath(root, rest);

        const info = yield* fs.stat(target).pipe(Effect.catch(() => Effect.succeed(null)));
        if (!info) {
          return {
            kind: "not_found",
            message: `The path ${abbreviateHomePath(target)} does not exist. Please provide a valid path.`,
          } satisfies MemoryViewOutcome;
        }

        if (info.type === "Directory") {
          const entries = yield* listDirectoryEntries(
            fs,
            target,
            target === root ? SCOPE_ROOT_LISTING_DEPTH : SUBDIRECTORY_LISTING_DEPTH,
          );
          return {
            kind: "directory",
            path: abbreviateHomePath(target),
            entries,
          } satisfies MemoryViewOutcome;
        }

        const content = yield* fs.readFileString(target).pipe(Effect.mapError(toError));
        const lines = content.split("\n");
        const totalLines = lines.length;

        if (totalLines > MEMORY_VIEW_MAX_LINES) {
          return {
            kind: "too_large",
            message: `File ${abbreviateHomePath(target)} exceeds maximum line limit of ${MEMORY_VIEW_MAX_LINES.toLocaleString()} lines.`,
          } satisfies MemoryViewOutcome;
        }

        const requestedStart = viewRange ? viewRange[0] : 1;
        const requestedEnd = viewRange
          ? viewRange[1] === -1
            ? totalLines
            : viewRange[1]
          : totalLines;
        const startLine = Math.max(1, Math.min(requestedStart, totalLines));
        const endLine = Math.max(startLine, Math.min(requestedEnd, totalLines));

        const selected = lines.slice(startLine - 1, endLine).join("\n");
        const truncated = selected.length > MEMORY_VIEW_TRUNCATE_CHARS;
        const displayContent = truncated ? selected.slice(0, MEMORY_VIEW_TRUNCATE_CHARS) : selected;

        yield* withMemoryWriteLock(
          this.baseMemoryDirectory,
          touchViewed(fs, root, path.relative(root, target)),
        ).pipe(Effect.catch(() => Effect.void));

        return {
          kind: "file",
          displayPath: abbreviateHomePath(target),
          virtualPath: `${scope}/${path.relative(root, target).split(path.sep).join("/")}`,
          content: displayContent,
          startLine,
          totalLines,
          truncated,
        } satisfies MemoryViewOutcome;
      }.bind(this),
    );

  readonly entryDocuments: MemoryService["entryDocuments"] = () => {
    const baseMemoryDirectory = this.baseMemoryDirectory;
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const scopes = yield* discoverScopes(fs, baseMemoryDirectory);
      const documents: MemoryEntryDocument[] = [];
      for (const scope of scopes) {
        const scopeRoot = path.join(baseMemoryDirectory, scope);
        const files = [
          ...(yield* standingEntryFiles(fs, scope, scopeRoot)),
          ...(yield* conditionalEntryFiles(fs, scope, scopeRoot)),
        ];
        documents.push(...(yield* readEntryDocuments(fs, files)));
      }
      return documents;
    });
  };

  readonly provenance: MemoryService["provenance"] = (virtualPath) =>
    Effect.gen(
      function* (this: MemoryServiceImpl) {
        const fs = yield* FileSystem.FileSystem;
        const { scope, rest } = splitScopeAndRest(virtualPath);
        if (scope === null || !isValidStorageKey(scope)) {
          return undefined;
        }
        const scopeRoot = path.join(this.baseMemoryDirectory, scope);
        const provenance = (yield* readScopeProvenance(fs, scopeRoot)).provenance;
        return provenance.files[rest];
      }.bind(this),
    );

  readonly create: MemoryService["create"] = (virtualPath, fileText, writeContext) =>
    Effect.gen(
      function* (this: MemoryServiceImpl) {
        const resolved = this.resolveScope(virtualPath);
        if (!resolved.ok) {
          return resolved.failure satisfies MemoryMutationOutcome;
        }
        const { scope, rest } = resolved;

        return yield* this.withMemoryWriteLock(
          scope,
          this.createWhileLocked(scope, rest, fileText, writeContext),
        );
      }.bind(this),
    );

  /** `create`'s write, for callers already holding the memory write lock, which is not reentrant. */
  private createWhileLocked(
    scope: string,
    rest: string,
    fileText: string,
    writeContext: MemoryWriteContext,
  ): Effect.Effect<MemoryMutationOutcome, MemoryGuardrailViolation | Error, FileSystem.FileSystem> {
    return Effect.gen(
      function* (this: MemoryServiceImpl) {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* this.ensureScopeRoot(scope);
        const target = yield* resolveMemoryPath(root, rest);

        const fileTextBytes = Buffer.byteLength(fileText, "utf-8");
        if (fileTextBytes > this.maxFileBytes) {
          return yield* Effect.fail(
            new MemoryGuardrailViolation(
              `File would be ${fileTextBytes} bytes, exceeding the maximum of ${this.maxFileBytes} bytes.`,
            ),
          );
        }

        const alreadyExists = yield* fs
          .exists(target)
          .pipe(Effect.catch(() => Effect.succeed(false)));
        if (alreadyExists) {
          // The filename is the entry's identity, so an existing file is
          // the answer to "is this already recorded?". Returning what it
          // says turns the refusal into something the caller can act on:
          // amend the entry that exists rather than adding a second one
          // beside it, which is how a store fragments into near-duplicates.
          const existingText = yield* fs
            .readFileString(target)
            .pipe(Effect.catch(() => Effect.succeed("")));
          return {
            success: false,
            message: [
              `Error: ${abbreviateHomePath(target)} already exists.`,
              "Amend the existing entry rather than adding a second one.",
              ...(existingText.length > 0
                ? [
                    "",
                    "Current content:",
                    existingText.slice(0, MEMORY_EXISTING_CONTENT_HINT_CHARS),
                  ]
                : []),
            ].join("\n"),
          } satisfies MemoryMutationOutcome;
        }

        yield* this.requireScopeBudget(fs, root, {
          addedBytes: fileTextBytes,
          addsFile: true,
          subject: "Creating this file",
        });
        if (!(yield* this.recordClaim(fs, scope, root, target, writeContext))) {
          return REVOKED_CLAIM_OUTCOME;
        }
        yield* writeFileStringAtomic(target, fileText);
        yield* recordWrite(fs, root, path.relative(root, target), writeContext);

        return {
          success: true,
          message: `File created successfully at: ${abbreviateHomePath(target)}`,
        } satisfies MemoryMutationOutcome;
      }.bind(this),
    );
  }

  readonly strReplace: MemoryService["strReplace"] = (virtualPath, oldStr, newStr, writeContext) =>
    Effect.gen(
      function* (this: MemoryServiceImpl) {
        const resolved = this.resolveScope(virtualPath);
        if (!resolved.ok) {
          return resolved.failure satisfies MemoryMutationOutcome;
        }
        const { scope, rest } = resolved;

        return yield* this.withMemoryWriteLock(
          scope,
          this.strReplaceWhileLocked(scope, rest, oldStr, newStr, writeContext),
        );
      }.bind(this),
    );

  /** `strReplace`'s edit, for callers already holding the memory write lock, which is not reentrant. */
  private strReplaceWhileLocked(
    scope: string,
    rest: string,
    oldStr: string,
    newStr: string | undefined,
    writeContext: MemoryWriteContext,
  ): Effect.Effect<MemoryMutationOutcome, MemoryGuardrailViolation | Error, FileSystem.FileSystem> {
    return Effect.gen(
      function* (this: MemoryServiceImpl) {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* this.ensureScopeRoot(scope);
        const target = yield* resolveMemoryPath(root, rest);

        const info = yield* fs.stat(target).pipe(Effect.catch(() => Effect.succeed(null)));
        if (!info || info.type === "Directory") {
          return {
            success: false,
            message: `The path ${abbreviateHomePath(target)} does not exist. Please provide a valid path.`,
          } satisfies MemoryMutationOutcome;
        }

        const content = yield* fs.readFileString(target).pipe(Effect.mapError(toError));

        const occurrenceLines = findAllOccurrenceLineNumbers(content, oldStr);
        if (occurrenceLines.length === 0) {
          return {
            success: false,
            message: `No replacement was performed, old_str \`${oldStr}\` did not appear verbatim in ${abbreviateHomePath(target)}.`,
          } satisfies MemoryMutationOutcome;
        }
        if (occurrenceLines.length > 1) {
          return {
            success: false,
            message: `No replacement was performed. Multiple occurrences of old_str \`${oldStr}\` in lines: ${occurrenceLines.join(", ")}. Please ensure it is unique`,
          } satisfies MemoryMutationOutcome;
        }

        const replacement = newStr ?? "";
        const index = content.indexOf(oldStr);
        const updatedContent =
          content.slice(0, index) + replacement + content.slice(index + oldStr.length);

        const updatedBytes = Buffer.byteLength(updatedContent, "utf-8");
        if (updatedBytes > this.maxFileBytes) {
          return yield* Effect.fail(
            new MemoryGuardrailViolation(
              `Edit would grow the file to ${updatedBytes} bytes, exceeding the maximum of ${this.maxFileBytes} bytes.`,
            ),
          );
        }

        yield* this.requireScopeBudget(fs, root, {
          addedBytes: updatedBytes - Buffer.byteLength(content, "utf-8"),
          addsFile: false,
          subject: "This edit",
        });

        if (!(yield* this.recordClaim(fs, scope, root, target, writeContext))) {
          return REVOKED_CLAIM_OUTCOME;
        }

        yield* writeFileStringAtomic(target, updatedContent);
        yield* recordWrite(fs, root, path.relative(root, target), writeContext);

        return {
          success: true,
          message: "The memory file has been edited.",
        } satisfies MemoryMutationOutcome;
      }.bind(this),
    );
  }

  readonly insert: MemoryService["insert"] = (virtualPath, insertLine, insertText, writeContext) =>
    Effect.gen(
      function* (this: MemoryServiceImpl) {
        const resolved = this.resolveScope(virtualPath);
        if (!resolved.ok) {
          return resolved.failure satisfies MemoryMutationOutcome;
        }
        const { scope, rest } = resolved;

        return yield* this.withMemoryWriteLock(
          scope,
          Effect.gen(
            function* (this: MemoryServiceImpl) {
              const fs = yield* FileSystem.FileSystem;
              const root = yield* this.ensureScopeRoot(scope);
              const target = yield* resolveMemoryPath(root, rest);

              const info = yield* fs.stat(target).pipe(Effect.catch(() => Effect.succeed(null)));
              if (!info || info.type === "Directory") {
                return {
                  success: false,
                  message: `Error: The path ${abbreviateHomePath(target)} does not exist`,
                } satisfies MemoryMutationOutcome;
              }

              const content = yield* fs.readFileString(target).pipe(Effect.mapError(toError));
              const lines = content.split("\n");

              if (insertLine < 0 || insertLine > lines.length) {
                return {
                  success: false,
                  message: `Error: Invalid \`insert_line\` parameter: ${insertLine}. It should be within the range of lines of the file: [0, ${lines.length}]`,
                } satisfies MemoryMutationOutcome;
              }

              const updatedLines = [
                ...lines.slice(0, insertLine),
                ...insertText.split("\n"),
                ...lines.slice(insertLine),
              ];
              const updatedContent = updatedLines.join("\n");

              const updatedBytes = Buffer.byteLength(updatedContent, "utf-8");
              if (updatedBytes > this.maxFileBytes) {
                return yield* Effect.fail(
                  new MemoryGuardrailViolation(
                    `Edit would grow the file to ${updatedBytes} bytes, exceeding the maximum of ${this.maxFileBytes} bytes.`,
                  ),
                );
              }

              yield* this.requireScopeBudget(fs, root, {
                addedBytes: updatedBytes - Buffer.byteLength(content, "utf-8"),
                addsFile: false,
                subject: "This edit",
              });

              if (!(yield* this.recordClaim(fs, scope, root, target, writeContext))) {
                return REVOKED_CLAIM_OUTCOME;
              }

              yield* writeFileStringAtomic(target, updatedContent);
              yield* recordWrite(fs, root, path.relative(root, target), writeContext);

              return {
                success: true,
                message: `The file ${abbreviateHomePath(target)} has been edited.`,
              } satisfies MemoryMutationOutcome;
            }.bind(this),
          ),
        );
      }.bind(this),
    );

  readonly delete: MemoryService["delete"] = (virtualPath) =>
    Effect.gen(
      function* (this: MemoryServiceImpl) {
        const resolved = this.resolveScope(virtualPath);
        if (!resolved.ok) {
          return resolved.failure satisfies MemoryMutationOutcome;
        }
        const { scope, rest } = resolved;

        return yield* this.withMemoryWriteLock(scope, this.deleteWhileLocked(scope, rest));
      }.bind(this),
    );

  /**
   * `delete`'s removal, for callers already holding the memory write lock, which is not
   * reentrant. With `expectedContent`, a file whose text differs is left in place.
   */
  private deleteWhileLocked(
    scope: string,
    rest: string,
    expectedContent?: string,
  ): Effect.Effect<MemoryMutationOutcome, MemoryGuardrailViolation | Error, FileSystem.FileSystem> {
    return Effect.gen(
      function* (this: MemoryServiceImpl) {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* this.ensureScopeRoot(scope);
        const target = yield* resolveMemoryPath(root, rest);

        if (target === root) {
          return {
            success: false,
            message: "Error: cannot delete a scope's memory root",
          } satisfies MemoryMutationOutcome;
        }

        const exists = yield* fs.exists(target).pipe(Effect.catch(() => Effect.succeed(false)));
        if (!exists) {
          return {
            success: false,
            message: `Error: The path ${abbreviateHomePath(target)} does not exist`,
          } satisfies MemoryMutationOutcome;
        }

        if (expectedContent !== undefined) {
          const read = yield* fs.readFileString(target).pipe(Effect.result);
          if (read._tag === "Failure") {
            return {
              success: false,
              message: `Could not read ${abbreviateHomePath(target)} to check it is unchanged: ${toError(read.failure).message}`,
            } satisfies MemoryMutationOutcome;
          }
          if (read.success !== expectedContent) {
            return {
              success: false,
              message: `${abbreviateHomePath(target)} changed since this was suggested; it was kept.`,
            } satisfies MemoryMutationOutcome;
          }
        }

        yield* eraseMemoryOpportunityReceiptsForScope(scope, this.receiptsDirectory);
        yield* revokeClaimSentencesUnder(
          fs,
          this.baseMemoryDirectory,
          path.join(scope, path.relative(root, target)),
        );
        yield* fs.remove(target, { recursive: true }).pipe(Effect.mapError(toError));

        yield* forgetProvenance(fs, root, path.relative(root, target));

        return {
          success: true,
          message: `Successfully deleted ${abbreviateHomePath(target)}`,
        } satisfies MemoryMutationOutcome;
      }.bind(this),
    );
  }

  readonly rename: MemoryService["rename"] = (oldVirtualPath, newVirtualPath, writeContext) =>
    Effect.gen(
      function* (this: MemoryServiceImpl) {
        const resolvedOld = this.resolveScope(oldVirtualPath);
        if (!resolvedOld.ok) {
          return resolvedOld.failure satisfies MemoryMutationOutcome;
        }
        const resolvedNew = this.resolveScope(newVirtualPath);
        if (!resolvedNew.ok) {
          return resolvedNew.failure satisfies MemoryMutationOutcome;
        }

        if (resolvedOld.scope !== resolvedNew.scope) {
          return {
            success: false,
            message: `Error: cannot rename across memory scopes ("${resolvedOld.scope}" to "${resolvedNew.scope}"). Move the content with view_memory/create instead.`,
          } satisfies MemoryMutationOutcome;
        }
        const scope = resolvedOld.scope;

        return yield* this.withMemoryWriteLock(
          scope,
          Effect.gen(
            function* (this: MemoryServiceImpl) {
              const fs = yield* FileSystem.FileSystem;
              const root = yield* this.ensureScopeRoot(scope);
              const source = yield* resolveMemoryPath(root, resolvedOld.rest);
              const destination = yield* resolveMemoryPath(root, resolvedNew.rest);

              if (source === root || destination === root) {
                return {
                  success: false,
                  message: "Error: cannot rename a scope's memory root",
                } satisfies MemoryMutationOutcome;
              }

              const sourceExists = yield* fs
                .exists(source)
                .pipe(Effect.catch(() => Effect.succeed(false)));
              if (!sourceExists) {
                return {
                  success: false,
                  message: `Error: The path ${abbreviateHomePath(source)} does not exist`,
                } satisfies MemoryMutationOutcome;
              }

              const destinationExists = yield* fs
                .exists(destination)
                .pipe(Effect.catch(() => Effect.succeed(false)));
              if (destinationExists) {
                return {
                  success: false,
                  message: `Error: The destination ${abbreviateHomePath(destination)} already exists`,
                } satisfies MemoryMutationOutcome;
              }

              yield* fs
                .makeDirectory(path.dirname(destination), {
                  recursive: true,
                  mode: stateDirectoryMode(),
                })
                .pipe(Effect.mapError(toError));
              yield* fs.rename(source, destination).pipe(Effect.mapError(toError));
              yield* moveClaimSentences(
                fs,
                this.baseMemoryDirectory,
                path.join(scope, path.relative(root, source)),
                path.join(scope, path.relative(root, destination)),
              );

              yield* moveProvenance(
                fs,
                root,
                path.relative(root, source),
                path.relative(root, destination),
                writeContext,
              );

              return {
                success: true,
                message: `Successfully renamed ${abbreviateHomePath(source)} to ${abbreviateHomePath(destination)}`,
              } satisfies MemoryMutationOutcome;
            }.bind(this),
          ),
        );
      }.bind(this),
    );

  readonly proposeLesson: MemoryService["proposeLesson"] = (input) =>
    Effect.gen(
      function* (this: MemoryServiceImpl) {
        const fs = yield* FileSystem.FileSystem;
        return yield* withMemoryWriteLock(
          this.baseMemoryDirectory,
          addLessonProposal(fs, this.baseMemoryDirectory, input),
        );
      }.bind(this),
    );

  readonly suggestFact: MemoryService["suggestFact"] = (input) =>
    Effect.gen(
      function* (this: MemoryServiceImpl) {
        const fs = yield* FileSystem.FileSystem;
        return yield* withMemoryWriteLock(
          this.baseMemoryDirectory,
          addFactSuggestion(fs, this.baseMemoryDirectory, input),
        );
      }.bind(this),
    );

  readonly suggestRevision: MemoryService["suggestRevision"] = (input) =>
    Effect.gen(
      function* (this: MemoryServiceImpl) {
        const fs = yield* FileSystem.FileSystem;
        return yield* withMemoryWriteLock(
          this.baseMemoryDirectory,
          addRevisionSuggestion(fs, this.baseMemoryDirectory, input),
        );
      }.bind(this),
    );

  /**
   * The entry text a suggestion would change, without creating its scope. Anything that stops
   * the read, including a path the guardrails refuse, reads as unreadable, so the caller leaves
   * the suggestion as it was and the write path reports the reason.
   */
  private readSuggestionEntryText(
    suggestion: MemorySuggestion,
  ): Effect.Effect<EntryTextLookup, never, FileSystem.FileSystem> {
    const targetPath = suggestionDestinationPath(suggestion);
    return Effect.gen(
      function* (this: MemoryServiceImpl) {
        const resolved = this.resolveScope(targetPath);
        if (!resolved.ok) {
          return UNREADABLE_ENTRY;
        }
        const fs = yield* FileSystem.FileSystem;
        const scopeExists = yield* fs.exists(path.join(this.baseMemoryDirectory, resolved.scope));
        if (!scopeExists) {
          return NO_ENTRY;
        }
        const root = yield* this.ensureScopeRoot(resolved.scope);
        const target = yield* resolveMemoryPath(root, resolved.rest);
        const info = yield* fs.stat(target).pipe(
          Effect.map(Option.some),
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed(Option.none()),
          ),
        );
        if (Option.isNone(info)) {
          return NO_ENTRY;
        }
        if (info.value.type !== "File") {
          return UNREADABLE_ENTRY;
        }
        const text = yield* fs.readFileString(target);
        return { readable: true, text } as const;
      }.bind(this),
    ).pipe(Effect.catch(() => Effect.succeed(UNREADABLE_ENTRY)));
  }

  /**
   * Reconciles the queue with memory as it is now before listing it: a suggestion memory already
   * reflects leaves the queue, one whose entry changed is shown against the current text, and a
   * removal or rewrite whose entry changed, or a fact quoting forgotten words, is dropped.
   */
  readonly pendingSuggestions: MemoryService["pendingSuggestions"] = () =>
    withMemoryWriteLock(
      this.baseMemoryDirectory,
      Effect.gen(
        function* (this: MemoryServiceImpl) {
          const fs = yield* FileSystem.FileSystem;
          const reconciled = yield* reconcileMemorySuggestions(
            fs,
            this.baseMemoryDirectory,
            (suggestion) => this.readSuggestionEntryText(suggestion),
            yield* readRevokedSentenceKeys(fs, this.baseMemoryDirectory),
          );
          for (const { suggestion, reason } of reconciled.settled) {
            yield* logMemoryEvent("debug", "memory suggestion settled without review", {
              id: suggestion.id,
              kind: suggestion.kind,
              reason,
            });
          }
          for (const suggestion of reconciled.rebased) {
            yield* logMemoryEvent("debug", "memory suggestion rebased onto the current entry", {
              id: suggestion.id,
              kind: suggestion.kind,
            });
          }
          return reconciled.waiting;
        }.bind(this),
      ),
    );

  /**
   * Looks up, writes and dequeues under one hold of the memory write lock, so a reject racing
   * this accept either removes the suggestion first (and nothing is written) or finds it gone. A
   * failed write leaves the suggestion waiting.
   */
  readonly acceptSuggestion: MemoryService["acceptSuggestion"] = (id) =>
    withMemoryWriteLock(
      this.baseMemoryDirectory,
      Effect.gen(
        function* (this: MemoryServiceImpl) {
          const fs = yield* FileSystem.FileSystem;
          const suggestion = yield* findMemorySuggestion(fs, this.baseMemoryDirectory, id);
          if (suggestion === undefined) {
            return { success: false, message: `No pending suggestion has id ${id}.` } as const;
          }
          const targetPath = suggestionDestinationPath(suggestion);
          const resolved = this.resolveScope(targetPath);
          if (!resolved.ok) {
            return { success: false, message: resolved.failure.message } as const;
          }
          const entry = yield* this.readSuggestionEntryText(suggestion);
          const reconciliation = entry.readable
            ? reconcileSuggestion(
                suggestion,
                entry.text,
                yield* readRevokedSentenceKeys(fs, this.baseMemoryDirectory),
              )
            : ({ status: "current" } as const);
          if (reconciliation.status !== "current") {
            yield* logMemoryEvent("debug", "memory suggestion reconciled at accept", {
              id: suggestion.id,
              kind: suggestion.kind,
              status: reconciliation.status,
              ...(reconciliation.status === "settled" ? { reason: reconciliation.reason } : {}),
            });
          }
          if (reconciliation.status === "rebased") {
            yield* replaceMemorySuggestion(fs, this.baseMemoryDirectory, reconciliation.suggestion);
            return {
              success: false,
              message: `${targetPath} changed since this was suggested. It is waiting again; review it to see the current text.`,
            } as const;
          }
          if (reconciliation.status === "settled") {
            yield* removeMemorySuggestion(fs, this.baseMemoryDirectory, suggestion.id);
            if (reconciliation.reason === "target-changed") {
              return {
                success: false,
                message: `${targetPath} changed since this was suggested, so the suggestion was dropped.`,
              } as const;
            }
            if (reconciliation.reason === "quote-revoked") {
              return {
                success: false,
                message:
                  "The user's words this quotes were forgotten or replaced, so the suggestion was dropped.",
              } as const;
            }
            const removes =
              suggestion.kind === "revision" && suggestion.change.command === "delete";
            return {
              success: true,
              message: removes
                ? `${targetPath} was already removed.`
                : `Already saved in ${targetPath}.`,
              path: targetPath,
            } as const;
          }
          const written =
            suggestion.kind === "revision"
              ? suggestion.change.command === "delete"
                ? yield* this.deleteWhileLocked(
                    resolved.scope,
                    resolved.rest,
                    suggestion.change.previousContent,
                  )
                : yield* this.strReplaceWhileLocked(
                    resolved.scope,
                    resolved.rest,
                    suggestion.change.previousContent,
                    suggestion.change.content,
                    { agentId: suggestion.proposedBy },
                  )
              : suggestion.kind === "lesson"
                ? suggestion.previousContent !== undefined
                  ? yield* this.strReplaceWhileLocked(
                      resolved.scope,
                      resolved.rest,
                      suggestion.previousContent,
                      formatLessonEntry(suggestion.rule, suggestion.mistake),
                      {
                        agentId: suggestion.proposedBy,
                        entry: {
                          origin: "lesson",
                          failure: { kind: "correction", correctedBehavior: suggestion.mistake },
                        },
                      },
                    )
                  : yield* this.createWhileLocked(
                      resolved.scope,
                      resolved.rest,
                      formatLessonEntry(suggestion.rule, suggestion.mistake),
                      {
                        agentId: suggestion.proposedBy,
                        entry: {
                          origin: "lesson",
                          failure: { kind: "correction", correctedBehavior: suggestion.mistake },
                        },
                      },
                    )
                : suggestion.change.command === "create"
                  ? yield* this.createWhileLocked(
                      resolved.scope,
                      resolved.rest,
                      suggestion.change.content,
                      {
                        agentId: suggestion.proposedBy,
                        quotedSentenceKeys: suggestion.quotedSentenceKeys,
                        entry: { origin: "auto" },
                      },
                    )
                  : yield* this.strReplaceWhileLocked(
                      resolved.scope,
                      resolved.rest,
                      suggestion.change.previousContent,
                      suggestion.change.content,
                      {
                        agentId: suggestion.proposedBy,
                        quotedSentenceKeys: suggestion.quotedSentenceKeys,
                      },
                    );
          if (!written.success) {
            return {
              success: false,
              message: `${written.message} It is still waiting.`,
            } as const;
          }
          yield* removeMemorySuggestion(fs, this.baseMemoryDirectory, suggestion.id);
          const removed = suggestion.kind === "revision" && suggestion.change.command === "delete";
          return {
            success: true,
            message: removed ? `Removed ${targetPath}.` : `Saved to ${targetPath}.`,
            path: targetPath,
          } as const;
        }.bind(this),
      ),
    );

  readonly rejectSuggestion: MemoryService["rejectSuggestion"] = (id) =>
    Effect.gen(
      function* (this: MemoryServiceImpl) {
        const fs = yield* FileSystem.FileSystem;
        const removed = yield* withMemoryWriteLock(
          this.baseMemoryDirectory,
          removeMemorySuggestion(fs, this.baseMemoryDirectory, id),
        );
        return removed
          ? ({ success: true, message: `Dropped suggestion ${id}.` } as const)
          : ({ success: false, message: `No pending suggestion has id ${id}.` } as const);
      }.bind(this),
    );
}

export function createMemoryServiceLayer(
  options?: MemoryServiceImplOptions,
): Layer.Layer<MemoryService> {
  return Layer.succeed(MemoryServiceTag, new MemoryServiceImpl(options));
}
