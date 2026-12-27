/**
 * `view_memory` and `manage_memory`: read and edit the shared persistent memory
 * files, presented with the line-numbered, view-a-range ergonomics of the
 * filesystem tools rather than raw content blobs. `propose_lesson` and
 * `revise_memory` queue changes for the person to review instead of making them.
 */

import { Effect, FileSystem } from "effect";
import { z } from "zod";
import { DEFAULT_MEMORY_SCOPE, SUGGEST_ONLY_MEMORY_AGENT_IDS } from "@/core/constants/memory";
import { LoggerServiceTag, type LoggerService } from "@/core/interfaces/logger";
import type {
  MemoryEntryDocument,
  MemoryService,
  MemoryViewOutcome,
  MemoryWriteContext,
} from "@/core/interfaces/memory-service";
import { MemoryServiceTag } from "@/core/interfaces/memory-service";
import type { Tool } from "@/core/interfaces/tool-registry";
import {
  ALWAYS_SEGMENT,
  buildMemoryEntryPath,
  describeUnusableSubject,
  describeUnusableTopic,
} from "@/core/memory/entry-path";
import { formatLessonEntry } from "@/core/memory/lesson-entry";
import {
  formatPreferenceLine,
  formatSituationalPreferenceLine,
} from "@/core/memory/preference-line";
import { rankMemoryEntries } from "@/core/memory/search";
import {
  MAX_ENTRY_QUOTES,
  MAX_SOURCE_QUOTE_CHARS,
  describeQuoteRejection,
  formatStoredUserClaim,
  isStoredClaimLine,
  isForgetInstruction,
  isSensitiveUserClaim,
  quoteNamesEntry,
  quotedSentenceKeys,
  requestsMemoryChange,
  verifyMemorySourceQuote,
  type MemoryEntryIdentity,
} from "@/core/memory/source-trust";
import type { MemorySource } from "@/core/types/message";
import type { ToolExecutionResult } from "@/core/types/tools";
import { generateDiff, generateDiffWithMetadata } from "@/core/utils/diff";
import { sha256Hex } from "@/core/utils/hash";
import { formatByteSize } from "@/core/utils/string";
import { diffExceedsPreview } from "@/core/utils/tool-formatter";
import {
  MANAGE_MEMORY_TOOL_NAME,
  PROPOSE_LESSON_TOOL_NAME,
  REVISE_MEMORY_TOOL_NAME,
  SEARCH_MEMORY_TOOL_NAME,
} from "../memory-recall-log";
import { defineTool, makeZodValidator } from "./base-tool";
import { caughtToolFailure, toolLogFields } from "./tool-diagnostics";

type MemoryToolDeps = MemoryService | FileSystem.FileSystem | LoggerService;

/**
 * What a direct save reports once the run has read outside content. A page or command output
 * can steer the agent into writing a summary the quotes do not support, so the change waits in
 * `/memory review` for the user to keep or drop instead of being written.
 */
const OUTSIDE_CONTENT_REVIEW_NOTICE =
  "Queued for the user to keep or drop in /memory review, because this conversation has read outside content.";

function joinDisplayPath(base: string, name: string): string {
  return base === "/" ? `/${name}` : `${base}/${name}`;
}

function formatDirectoryOutcome(
  outcome: Extract<MemoryViewOutcome, { kind: "directory" }>,
): string {
  const header = `Here're the files and directories in ${outcome.path}, excluding hidden items:`;
  if (outcome.entries.length === 0) {
    return `${header}\n(empty — nothing saved yet)`;
  }
  const lines = outcome.entries.map((entry) =>
    entry.kind === "directory"
      ? joinDisplayPath(outcome.path, entry.name)
      : `${joinDisplayPath(outcome.path, entry.name)}\t(${formatByteSize(entry.sizeBytes)})`,
  );
  return [header, ...lines].join("\n");
}

function formatFileOutcome(outcome: Extract<MemoryViewOutcome, { kind: "file" }>): string {
  const lines = outcome.content.length > 0 ? outcome.content.split("\n") : [""];
  const numbered = lines.map((line, index) => {
    const lineNumber = outcome.startLine + index;
    return `${String(lineNumber).padStart(6)}\t${line}`;
  });
  const truncationNote = outcome.truncated
    ? `\n[Content truncated. Re-view with a narrower view_range to see more.]`
    : "";
  return `Here's the content of ${outcome.displayPath} with line numbers:\n${numbered.join("\n")}${truncationNote}`;
}

const viewMemoryParameters = z
  .object({
    path: z
      .string()
      .default("")
      .describe(
        'Scope-prefixed path, e.g. "personal/notes.md". Empty or "/" lists every scope and its files.',
      ),
    view_range: z
      .tuple([z.number().int(), z.number().int()])
      .optional()
      .describe("[start_line, end_line], 1-based; -1 as end_line reads to the end."),
  })
  .strict();

type ViewMemoryArgs = z.infer<typeof viewMemoryParameters>;

export function createViewMemoryTool(): Tool<MemoryToolDeps> {
  return defineTool<MemoryToolDeps, ViewMemoryArgs>({
    name: "view_memory",
    disclosure: "private",
    description:
      "Read the user's saved memory. Call with no path to list every scope and its files, then read only scopes relevant to the conversation. An empty scope means nothing is saved yet.",
    parameters: viewMemoryParameters,
    riskLevel: "read-only",
    hidden: false,
    companionTools: [SEARCH_MEMORY_TOOL_NAME],
    validate: makeZodValidator(viewMemoryParameters),
    handler: (args, context) =>
      Effect.gen(function* () {
        const memoryService = yield* MemoryServiceTag;
        const outcome = yield* memoryService.view(args.path, args.view_range);

        if (outcome.kind === "not_found" || outcome.kind === "too_large") {
          return {
            success: false,
            result: null,
            error: outcome.message,
          } satisfies ToolExecutionResult;
        }

        const formatted =
          outcome.kind === "directory"
            ? formatDirectoryOutcome(outcome)
            : formatFileOutcome(outcome);

        return {
          success: true,
          result: { formatted, outcome },
          ...(outcome.kind === "file"
            ? {
                memoryExposures: [
                  {
                    path: outcome.virtualPath,
                    shownContentHash: sha256Hex(outcome.content),
                    complete: !outcome.truncated && outcome.startLine === 1,
                  },
                ],
              }
            : {}),
        } satisfies ToolExecutionResult;
      }).pipe(Effect.catch((error) => caughtToolFailure("view_memory", context, error))),
    createSummary: (result) => {
      if (!result.success) {
        return undefined;
      }
      const data = result.result as { outcome: MemoryViewOutcome };
      if (data.outcome.kind === "directory") {
        return `Listed memory (${data.outcome.entries.length} item(s))`;
      }
      if (data.outcome.kind === "file") {
        return `Read memory file (${data.outcome.totalLines} line(s))`;
      }
      return undefined;
    },
  });
}

/** Entries one search returns: enough for a broad topic, few enough to read. */
const MAX_SEARCH_RESULTS = 15;

const searchMemoryParameters = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .describe(
        'Words naming the situation or subject, with synonyms, e.g. "git commit message format" or "text friend buddy message tone".',
      ),
  })
  .strict();

type SearchMemoryArgs = z.infer<typeof searchMemoryParameters>;

function formatSearchLine(entry: MemoryEntryDocument): string {
  return entry.topic === undefined
    ? `${formatPreferenceLine(entry)} [${entry.path}]`
    : formatSituationalPreferenceLine({ ...entry, topic: entry.topic });
}

export function createSearchMemoryTool(): Tool<MemoryToolDeps> {
  return defineTool<MemoryToolDeps, SearchMemoryArgs>({
    name: SEARCH_MEMORY_TOOL_NAME,
    disclosure: "private",
    description:
      "Search the user's saved memory by keyword, best match first. Each result gives the scope, the situation it applies to, the saved fact, and its path for view_memory and manage_memory.",
    parameters: searchMemoryParameters,
    riskLevel: "read-only",
    hidden: false,
    validate: makeZodValidator(searchMemoryParameters),
    handler: (args, context) =>
      Effect.gen(function* () {
        const memoryService = yield* MemoryServiceTag;
        const logger = yield* LoggerServiceTag;
        const documents = yield* memoryService.entryDocuments();
        const matches = rankMemoryEntries(documents, args.query);
        const shown = matches.slice(0, MAX_SEARCH_RESULTS).map(({ entry }) => entry);
        yield* logger.debug("search_memory ranked entries", {
          ...toolLogFields(context),
          entryCount: documents.length,
          matchCount: matches.length,
          shownCount: shown.length,
        });
        const heading =
          shown.length === 0
            ? "No saved memory matches these words. Other wording may match."
            : `${shown.length} of ${matches.length} matching entries, best first:`;
        return {
          success: true,
          result: {
            formatted: [heading, ...shown.map(formatSearchLine)].join("\n"),
            matchCount: matches.length,
          },
          memoryExposures: shown.map((entry) => ({
            path: entry.path,
            shownContentHash: sha256Hex(entry.summary),
            complete: false,
          })),
        } satisfies ToolExecutionResult;
      }).pipe(Effect.catch((error) => caughtToolFailure(SEARCH_MEMORY_TOOL_NAME, context, error))),
    createSummary: (result) =>
      result.success
        ? `Found ${(result.result as { matchCount: number }).matchCount} saved note(s)`
        : undefined,
  });
}

const userQuote = z.string().min(1).max(MAX_SOURCE_QUOTE_CHARS);

const changeRequestParameters = {
  quote: userQuote.describe("The user's exact words asking for this change."),
};

const entryClaimParameters = {
  quotes: z
    .array(userQuote)
    .min(1)
    .max(MAX_ENTRY_QUOTES)
    .describe(
      "The user's sentences that establish the fact, one item per sentence, each copied exactly from a message the user typed in this conversation.",
    ),
  fact: z
    .string()
    .trim()
    .min(1)
    .refine((fact) => !isStoredClaimLine(fact), {
      message: "Write fact as your own summary; put the user's words in quotes.",
    })
    .describe(
      'One sentence summarizing what the conversation established, readable on its own: name who it is about and the situation, e.g. "Runs a pre-seed startup hiring engineers from junior to principal; the bar is raw intelligence."',
    ),
};

/**
 * When an entry applies, asked as its own question. Only `every_task` entries are always in the
 * prompt, so a general rule filed under a situation is missed whenever the wording differs.
 */
const entryPlacementParameters = {
  applies_to: z
    .enum(["every_task", "situation"])
    .describe(
      "When this should be in front of you. every_task: how to behave whatever the subject, such as reply length, tone, language, honesty, backing claims with evidence, when to ask or act. situation: facts, tastes, projects, tools and habits that matter when their subject comes up.",
    ),
  topic: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Required for situation: the situation in a few words, e.g. "writing-to-friends", "sending-email", "food" for favorite fruit. Reuse a listed topic when one fits. The entry is found by these words, so use the ones a future request would contain.',
    ),
};

type EntryPlacement =
  | { readonly ok: true; readonly topic: string | undefined }
  | { readonly ok: false; readonly error: string };

/** The topic an entry is filed under, `undefined` for every task, or why it cannot be filed. */
function resolveEntryPlacement(args: {
  readonly applies_to: "every_task" | "situation";
  readonly topic?: string | undefined;
}): EntryPlacement {
  if (args.applies_to === "every_task") {
    return { ok: true, topic: undefined };
  }
  if (args.topic === undefined) {
    return { ok: false, error: "Pass topic: the situation this entry applies to." };
  }
  const unusable = describeUnusableTopic(args.topic);
  return unusable === undefined ? { ok: true, topic: args.topic } : { ok: false, error: unusable };
}

const createMemoryParameters = z.object({
  command: z.literal("create"),
  ...entryClaimParameters,
  subject: z
    .string()
    .min(1)
    .describe(
      'A few words, e.g. "rendered output opening". Reusing a subject is refused and shows the entry to amend.',
    ),
  ...entryPlacementParameters,
  scope: z
    .string()
    .optional()
    .describe(
      'Defaults to the shared "personal" scope. Pass a project, domain or situation scope when the fact clearly belongs to only that.',
    ),
});

const manageMemoryParameters = z.discriminatedUnion("command", [
  createMemoryParameters,
  z.object({
    command: z.literal("amend"),
    ...entryClaimParameters,
    path: z.string().min(1).describe('Scope-prefixed entry path, e.g. "personal/notes.md".'),
  }),
  z.object({
    command: z.literal("delete"),
    ...changeRequestParameters,
    path: z.string().min(1).describe('Scope-prefixed entry path, e.g. "personal/old.md".'),
  }),
  z.object({
    command: z.literal("rename"),
    ...changeRequestParameters,
    old_path: z.string().min(1).describe("Scope-prefixed current path."),
    new_path: z.string().min(1).describe("New path in the same scope as old_path."),
  }),
]);

type ManageMemoryArgs = z.infer<typeof manageMemoryParameters>;

interface MemoryChangeOutcome {
  readonly success: boolean;
  readonly message: string;
  readonly diff?: string;
  readonly wasTruncated?: boolean;
  readonly fullDiff?: string;
}

function rejected(message: string): Effect.Effect<MemoryChangeOutcome> {
  return Effect.succeed({ success: false, message });
}

/**
 * The patch an entry change renders under its receipt, so the call shows the
 * old claim and the new one rather than a bare status message. Mirrors the
 * `write_file` result: a capped colored diff, with an untruncated full patch
 * only when the preview has to hide rows (Ctrl+O expansion).
 */
function memoryChangeDiff(
  oldContent: string,
  newContent: string,
  path: string,
): Pick<MemoryChangeOutcome, "diff" | "wasTruncated" | "fullDiff"> {
  const isNew = oldContent === "";
  const { diff, wasTruncated } = generateDiffWithMetadata(oldContent, newContent, path, {
    isNewFile: isNew,
    fullPatch: isNew,
  });
  const needsExpansion = wasTruncated || diffExceedsPreview(diff);
  const fullDiff = needsExpansion
    ? generateDiff(oldContent, newContent, path, {
        isNewFile: isNew,
        maxLines: Number.POSITIVE_INFINITY,
        fullPatch: true,
      })
    : "";
  return { diff, wasTruncated, fullDiff };
}

/** A successful mutation gains the patch of what it wrote; a rejection keeps its message. */
function withDiff(
  outcome: MemoryChangeOutcome,
  oldContent: string,
  newContent: string,
  path: string,
): MemoryChangeOutcome {
  return outcome.success
    ? { ...outcome, ...memoryChangeDiff(oldContent, newContent, path) }
    : outcome;
}

/** The complete current entry at `path`, or why it cannot be changed through the tool. */
function readEntryForChange(
  memoryService: MemoryService,
  path: string,
): Effect.Effect<MemoryEntryIdentity | string, Error, FileSystem.FileSystem> {
  return memoryService
    .view(path)
    .pipe(
      Effect.map((current) =>
        current.kind === "file" && !current.truncated && current.startLine === 1
          ? { path, content: current.content }
          : `Memory change requires a complete existing entry at ${path}.`,
      ),
    );
}

/**
 * Called by the memory extractor or the `/learn` pass, a create or amend passes every check a
 * direct write would and is then queued as a suggestion instead of written: the pass chose what to
 * save on its own, so the person keeps or ignores its picks together with `/memory review`.
 */
export function createManageMemoryTool(): Tool<MemoryToolDeps> {
  return defineTool<MemoryToolDeps, ManageMemoryArgs>({
    name: MANAGE_MEMORY_TOOL_NAME,
    disclosure: "private",
    summary: "Remember durable user preferences, facts and corrections across conversations.",
    description:
      "Save what the user states about themselves: write fact as a self-contained summary carrying the context it was said in, and back it with quotes, each copied exactly from a message the user typed, from its Original user text when shown. Save only facts a user message states. Leave out secrets and sensitive facts. " +
      "Consolidate: state each fact as the highest-level durable lesson, and amend an existing entry when it sharpens or extends it, so the store stays a small set of long-term lessons rather than one entry per data point. To update a subject, amend its entry; " +
      "a quote must name what the entry is about. Delete or rename only when the quoted sentence " +
      "asks for it and names the entry.",
    parameters: manageMemoryParameters,
    riskLevel: "low-risk",
    hidden: false,
    validate: makeZodValidator(manageMemoryParameters),
    handler: (args, context) =>
      Effect.gen(function* () {
        const memoryService = yield* MemoryServiceTag;
        const logger = yield* LoggerServiceTag;
        const rawQuotes =
          args.command === "create" || args.command === "amend" ? args.quotes : [args.quote];
        const verified: { readonly quote: string; readonly sources: readonly MemorySource[] }[] =
          [];
        for (const rawQuote of rawQuotes) {
          const check = verifyMemorySourceQuote(context.memorySources, rawQuote);
          if (!check.ok) {
            yield* logger.info("manage_memory rejected a quote", {
              ...toolLogFields(context),
              command: args.command,
              reason: check.reason,
              quoteCount: rawQuotes.length,
              availableSourceCount: context.memorySources?.length ?? 0,
            });
            return {
              success: false,
              result: null,
              error: describeQuoteRejection(check, rawQuote),
            } satisfies ToolExecutionResult;
          }
          yield* logger.debug("manage_memory matched a quote to the user's messages", {
            ...toolLogFields(context),
            command: args.command,
            sourceRefs: check.sources.map((source) => source.id),
          });
          verified.push({ quote: check.quote, sources: check.sources });
        }
        const quotes = verified.map((citation) => citation.quote);
        const [request] = verified;
        const writeContext: MemoryWriteContext = {
          agentId: context.agentId,
          quotedSentenceKeys: [
            ...new Set(
              verified.flatMap((citation) =>
                citation.sources.flatMap((source) => quotedSentenceKeys(source, citation.quote)),
              ),
            ),
          ],
        };
        const addsClaim = args.command === "create" || args.command === "amend";
        const suggestsOnly = SUGGEST_ONLY_MEMORY_AGENT_IDS.includes(context.agentId);
        const readOutsideContent = addsClaim && context.egressTaint?.isTainted() === true;
        const queuesForReview = suggestsOnly || readOutsideContent;
        if (suggestsOnly && !addsClaim) {
          return {
            success: false,
            result: null,
            error: "Only create and amend can be suggested; the user deletes and renames entries.",
          } satisfies ToolExecutionResult;
        }
        const suggestionFields = {
          quote: quotes.join("\n"),
          quotedSentenceKeys: writeContext.quotedSentenceKeys ?? [],
          proposedBy: context.agentId,
          ...(context.conversationId !== undefined
            ? { conversationId: context.conversationId }
            : {}),
        };
        const filedUnder =
          args.command === "create"
            ? [args.fact, args.subject, args.topic ?? ""]
            : args.command === "amend"
              ? [args.fact, args.path]
              : [];
        if (
          addsClaim &&
          verified.some((citation) =>
            citation.sources.some((source) =>
              isSensitiveUserClaim(source, citation.quote, filedUnder),
            ),
          )
        ) {
          return {
            success: false,
            result: null,
            error: "Memory write rejected: do not store secrets or sensitive personal claims.",
          } satisfies ToolExecutionResult;
        }
        if (
          addsClaim &&
          verified.some((citation) =>
            citation.sources.some((source) => isForgetInstruction(source, citation.quote)),
          )
        ) {
          return {
            success: false,
            result: null,
            error: "Memory write rejected: a request to forget is not a durable user fact.",
          } satisfies ToolExecutionResult;
        }

        const withReviewNotice = (suggested: MemoryChangeOutcome): MemoryChangeOutcome =>
          suggested.success && readOutsideContent && !suggestsOnly
            ? { ...suggested, message: OUTSIDE_CONTENT_REVIEW_NOTICE }
            : suggested;

        const outcome: MemoryChangeOutcome = yield* Effect.gen(function* () {
          switch (args.command) {
            case "create": {
              const unusable = describeUnusableSubject(args.subject);
              if (unusable !== undefined) {
                return yield* rejected(unusable);
              }
              const placement = resolveEntryPlacement(args);
              if (!placement.ok) {
                return yield* rejected(placement.error);
              }
              const scope = args.scope ?? DEFAULT_MEMORY_SCOPE;
              const targetPath = buildMemoryEntryPath({
                scope,
                subject: args.subject,
                ...(placement.topic !== undefined ? { topic: placement.topic } : {}),
              });
              const claim = formatStoredUserClaim(args.fact, quotes);
              if (queuesForReview) {
                const existing = yield* memoryService.view(targetPath);
                if (existing.kind === "file") {
                  return yield* rejected(
                    `${targetPath} already exists. Amend it rather than adding a second entry.\n\nCurrent content:\n${existing.content}`,
                  );
                }
                const suggested = yield* memoryService.suggestFact({
                  change: { command: "create", path: targetPath, content: claim },
                  ...suggestionFields,
                });
                return withDiff(withReviewNotice(suggested), "", claim, targetPath);
              }
              const created = yield* memoryService.create(targetPath, claim, {
                ...writeContext,
                entry: { origin: "user" },
              });
              return withDiff(created, "", claim, targetPath);
            }
            case "amend": {
              const currentEntry = yield* readEntryForChange(memoryService, args.path);
              if (typeof currentEntry === "string") {
                return yield* rejected(currentEntry);
              }
              if (!quotes.some((quote) => quoteNamesEntry(quote, currentEntry))) {
                return yield* rejected(
                  `Memory amendment rejected: the quote must name what ${args.path} is about.`,
                );
              }
              const claim = formatStoredUserClaim(args.fact, quotes);
              if (queuesForReview) {
                const suggested = yield* memoryService.suggestFact({
                  change: {
                    command: "amend",
                    path: args.path,
                    previousContent: currentEntry.content,
                    content: claim,
                  },
                  ...suggestionFields,
                });
                return withDiff(
                  withReviewNotice(suggested),
                  currentEntry.content,
                  claim,
                  args.path,
                );
              }
              const amended = yield* memoryService.strReplace(
                args.path,
                currentEntry.content,
                claim,
                writeContext,
              );
              return withDiff(amended, currentEntry.content, claim, args.path);
            }
            case "delete": {
              const currentEntry = yield* readEntryForChange(memoryService, args.path);
              if (typeof currentEntry === "string") {
                return yield* rejected(currentEntry);
              }
              if (
                request === undefined ||
                !request.sources.some((source) =>
                  requestsMemoryChange(source, request.quote, "forget", currentEntry),
                )
              ) {
                return yield* rejected(
                  "Deleting memory requires a quoted sentence that asks to forget this entry by name.",
                );
              }
              const deleted = yield* memoryService.delete(args.path);
              return withDiff(deleted, currentEntry.content, "", args.path);
            }
            case "rename": {
              const currentEntry = yield* readEntryForChange(memoryService, args.old_path);
              if (typeof currentEntry === "string") {
                return yield* rejected(currentEntry);
              }
              if (
                request === undefined ||
                !request.sources.some((source) =>
                  requestsMemoryChange(source, request.quote, "rename", currentEntry),
                )
              ) {
                return yield* rejected(
                  "Renaming memory requires a quoted sentence that asks to rename this entry by name.",
                );
              }
              return yield* memoryService.rename(args.old_path, args.new_path, writeContext);
            }
          }
        });
        yield* logger.info("manage_memory finished", {
          ...toolLogFields(context),
          command: args.command,
          success: outcome.success,
          queuedForReview: addsClaim && queuesForReview,
          readOutsideContent,
          quoteCount: verified.length,
        });

        return {
          success: outcome.success,
          result: outcome.success
            ? {
                message: outcome.message,
                ...(outcome.diff !== undefined ? { diff: outcome.diff } : {}),
                ...(outcome.wasTruncated !== undefined
                  ? { wasTruncated: outcome.wasTruncated }
                  : {}),
                ...(outcome.fullDiff !== undefined ? { fullDiff: outcome.fullDiff } : {}),
              }
            : null,
          ...(outcome.success ? {} : { error: outcome.message }),
        } satisfies ToolExecutionResult;
      }).pipe(Effect.catch((error) => caughtToolFailure(MANAGE_MEMORY_TOOL_NAME, context, error))),
    createSummary: (result) => {
      if (!result.success) {
        return undefined;
      }
      const data = result.result as { message: string };
      return data.message;
    },
  });
}

const proposeLessonParameters = z
  .object({
    subject: z
      .string()
      .min(1)
      .describe('A few words naming the lesson, e.g. "prior art before building".'),
    rule: z
      .string()
      .min(1)
      .describe(
        'What to do from now on, as a general rule a future conversation can act on, e.g. "Search for existing products before proposing to build a new one."',
      ),
    mistake: z
      .string()
      .min(1)
      .describe("What went wrong in this conversation that the rule prevents, in one sentence."),
    ...entryPlacementParameters,
    scope: z.string().optional().describe('Defaults to the shared "personal" scope.'),
  })
  .strict();

type ProposeLessonArgs = z.infer<typeof proposeLessonParameters>;

/**
 * Lets an agent turn its own mistake into a rule without the user having to say "remember".
 * The lesson is queued, not saved: the user accepts or rejects it with `/memory review` or
 * `jazz memory review`, because the rule is the agent's wording rather than quoted user words.
 */
export function createProposeLessonTool(): Tool<MemoryToolDeps> {
  return defineTool<MemoryToolDeps, ProposeLessonArgs>({
    name: PROPOSE_LESSON_TOOL_NAME,
    disclosure: "private",
    summary: "Propose a rule learned from your own mistake, for the user to review.",
    description:
      "Propose a lesson from a mistake you made, for the user to review. " +
      "State the general rule that would have prevented it and the mistake it prevents. " +
      "Propose only rules worth keeping for months, one per mistake.",
    parameters: proposeLessonParameters,
    riskLevel: "low-risk",
    hidden: false,
    validate: makeZodValidator(proposeLessonParameters),
    handler: (args, context) =>
      Effect.gen(function* () {
        const unusableSubject = describeUnusableSubject(args.subject);
        if (unusableSubject !== undefined) {
          return {
            success: false,
            result: null,
            error: unusableSubject,
          } satisfies ToolExecutionResult;
        }
        const placement = resolveEntryPlacement(args);
        if (!placement.ok) {
          return {
            success: false,
            result: null,
            error: placement.error,
          } satisfies ToolExecutionResult;
        }
        const memoryService = yield* MemoryServiceTag;
        const outcome = yield* memoryService.proposeLesson({
          subject: args.subject,
          rule: args.rule,
          mistake: args.mistake,
          topic: placement.topic ?? ALWAYS_SEGMENT,
          scope: args.scope ?? DEFAULT_MEMORY_SCOPE,
          proposedBy: context.agentId,
          ...(context.conversationId !== undefined
            ? { conversationId: context.conversationId }
            : {}),
        });
        return outcome.success
          ? ({
              success: true,
              result: { message: outcome.message, id: outcome.suggestion.id },
            } satisfies ToolExecutionResult)
          : ({
              success: false,
              result: null,
              error: outcome.message,
            } satisfies ToolExecutionResult);
      }).pipe(Effect.catch((error) => caughtToolFailure(PROPOSE_LESSON_TOOL_NAME, context, error))),
    createSummary: (result) => {
      if (!result.success) {
        return undefined;
      }
      const data = result.result as { id: string };
      return `Proposed lesson ${data.id}: the user reviews it with /memory review`;
    },
  });
}

const reviseMemoryParameters = z.discriminatedUnion("command", [
  z.object({
    command: z.literal("delete"),
    path: z.string().min(1).describe('Scope-prefixed entry path, e.g. "personal/old.md".'),
    reason: z
      .string()
      .min(1)
      .describe(
        "One sentence naming the entry that duplicates or contradicts this one, or what made it stale.",
      ),
  }),
  z.object({
    command: z.literal("rewrite_lesson"),
    path: z.string().min(1).describe("Scope-prefixed path of a lesson entry."),
    rule: z
      .string()
      .min(1)
      .describe("The improved rule, general enough to act on in a different task."),
    mistake: z.string().min(1).describe("The mistake the rule prevents, in one sentence."),
    reason: z.string().min(1).describe("One sentence on what the rewrite improves."),
  }),
]);

type ReviseMemoryArgs = z.infer<typeof reviseMemoryParameters>;

/**
 * Lets the `/learn` pass tidy the store: remove an entry that is duplicated, contradicted or
 * stale, or sharpen a lesson's wording. Each call is queued against the entry's current text and
 * applied only when the person keeps it in `/memory review`. Only lessons can be rewritten, since
 * every other entry holds the user's own quoted words.
 */
export function createReviseMemoryTool(): Tool<MemoryToolDeps> {
  return defineTool<MemoryToolDeps, ReviseMemoryArgs>({
    name: REVISE_MEMORY_TOOL_NAME,
    disclosure: "private",
    summary: "Suggest removing a duplicate or stale memory entry, or rewriting a lesson.",
    description:
      "Suggest a cleanup for the user to review: delete an entry another entry already covers, one the user later contradicted, or one that no longer holds; " +
      "or rewrite_lesson to sharpen a lesson's rule, or to fold a second lesson into it and delete the second. " +
      "Read the entry with view_memory first.",
    parameters: reviseMemoryParameters,
    riskLevel: "low-risk",
    hidden: false,
    validate: makeZodValidator(reviseMemoryParameters),
    handler: (args, context) =>
      Effect.gen(function* () {
        const memoryService = yield* MemoryServiceTag;
        const currentEntry = yield* readEntryForChange(memoryService, args.path);
        if (typeof currentEntry === "string") {
          return {
            success: false,
            result: null,
            error: currentEntry,
          } satisfies ToolExecutionResult;
        }
        const queuedFields = {
          reason: args.reason,
          proposedBy: context.agentId,
          ...(context.conversationId !== undefined
            ? { conversationId: context.conversationId }
            : {}),
        };
        if (args.command === "delete") {
          const outcome = yield* memoryService.suggestRevision({
            change: { command: "delete", path: args.path, previousContent: currentEntry.content },
            ...queuedFields,
          });
          return revisionResult(outcome, currentEntry.content, "", args.path);
        }
        const provenance = yield* memoryService.provenance(args.path);
        if (provenance?.origin !== "lesson") {
          return {
            success: false,
            result: null,
            error: `${args.path} holds the user's own words; only lessons can be rewritten.`,
          } satisfies ToolExecutionResult;
        }
        const content = formatLessonEntry(args.rule.trim(), args.mistake.trim());
        const outcome = yield* memoryService.suggestRevision({
          change: {
            command: "rewrite",
            path: args.path,
            previousContent: currentEntry.content,
            content,
          },
          ...queuedFields,
        });
        return revisionResult(outcome, currentEntry.content, content, args.path);
      }).pipe(Effect.catch((error) => caughtToolFailure(REVISE_MEMORY_TOOL_NAME, context, error))),
    createSummary: (result) => {
      if (!result.success) {
        return undefined;
      }
      const data = result.result as { message: string };
      return data.message;
    },
  });
}

function revisionResult(
  outcome: { readonly success: boolean; readonly message: string },
  oldContent: string,
  newContent: string,
  path: string,
): ToolExecutionResult {
  if (!outcome.success) {
    return { success: false, result: null, error: outcome.message };
  }
  const { diff, wasTruncated, fullDiff } = memoryChangeDiff(oldContent, newContent, path);
  return { success: true, result: { message: outcome.message, diff, wasTruncated, fullDiff } };
}
