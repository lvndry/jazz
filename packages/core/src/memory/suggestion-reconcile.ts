import type { MemorySuggestion } from "../interfaces/memory-suggestion";
import { formatLessonEntry } from "./lesson-entry";

/**
 * Sentence punctuation that never changes what a statement means: periods, commas, colons,
 * question and exclamation marks, quotes, brackets, ellipses and long dashes. Symbols that can,
 * such as `+` and `#` in "C++" or "C#", or a hyphen in "-5°C", are kept.
 */
const PROSE_PUNCTUATION = /[.,;:!?'"‘’“”«»()[\]{}…–—]+/gu;

/** Text in the form two wordings are compared in: lowercased, prose punctuation and spacing dropped. */
export function comparableWording(text: string): string {
  return text.toLowerCase().replace(PROSE_PUNCTUATION, " ").replace(/\s+/gu, " ").trim();
}

/**
 * Whether two texts say the same thing, differing only in case, spacing or prose punctuation.
 * Deliberately strict: a match drops a suggestion without review.
 */
export function sameWording(left: string, right: string): boolean {
  return comparableWording(left) === comparableWording(right);
}

/**
 * How a waiting suggestion stands against its entry as it is now:
 * - `current`: keeping it writes exactly what was proposed against the text the person sees;
 * - `rebased`: the entry changed or appeared since it was proposed, so it now records that text
 *   as what keeping it replaces, and the person sees it before deciding;
 * - `settled`: it leaves the queue unreviewed, because memory already says what keeping it
 *   would (`already-applied`), because a removal or rewrite was argued against text that is
 *   gone (`target-changed`), or because a fact quotes a sentence the user had forgotten or that
 *   a later save superseded, which keeping could never write (`quote-revoked`).
 */
export type SuggestionReconciliation =
  | { readonly status: "current" }
  | { readonly status: "rebased"; readonly suggestion: MemorySuggestion }
  | {
      readonly status: "settled";
      readonly reason: "already-applied" | "target-changed" | "quote-revoked";
    };

const CURRENT: SuggestionReconciliation = { status: "current" };
const ALREADY_APPLIED: SuggestionReconciliation = { status: "settled", reason: "already-applied" };
const TARGET_CHANGED: SuggestionReconciliation = { status: "settled", reason: "target-changed" };
const QUOTE_REVOKED: SuggestionReconciliation = { status: "settled", reason: "quote-revoked" };
const NO_REVOKED_SENTENCES: ReadonlySet<string> = new Set();

/**
 * Reconcile a waiting suggestion with `entryText`, the full text of its destination entry now,
 * or `undefined` when no entry is there, and with the keys of user sentences that may no longer
 * be quoted. Every queued change records the entry's whole text as `previousContent`, so any
 * difference from it means the entry changed.
 */
export function reconcileSuggestion(
  suggestion: MemorySuggestion,
  entryText: string | undefined,
  revokedSentenceKeys: ReadonlySet<string> = NO_REVOKED_SENTENCES,
): SuggestionReconciliation {
  if (suggestion.kind === "lesson") {
    if (entryText === undefined) {
      if (suggestion.previousContent === undefined) {
        return CURRENT;
      }
      const { previousContent: _gone, ...unanchored } = suggestion;
      return { status: "rebased", suggestion: unanchored };
    }
    if (sameWording(entryText, formatLessonEntry(suggestion.rule, suggestion.mistake))) {
      return ALREADY_APPLIED;
    }
    if (entryText === suggestion.previousContent) {
      return CURRENT;
    }
    return { status: "rebased", suggestion: { ...suggestion, previousContent: entryText } };
  }

  if (suggestion.kind === "revision") {
    const change = suggestion.change;
    if (change.command === "delete") {
      if (entryText === undefined) {
        return ALREADY_APPLIED;
      }
      return entryText === change.previousContent ? CURRENT : TARGET_CHANGED;
    }
    if (entryText === undefined) {
      return TARGET_CHANGED;
    }
    if (sameWording(entryText, change.content)) {
      return ALREADY_APPLIED;
    }
    return entryText === change.previousContent ? CURRENT : TARGET_CHANGED;
  }

  if (suggestion.quotedSentenceKeys.some((key) => revokedSentenceKeys.has(key))) {
    return QUOTE_REVOKED;
  }
  const change = suggestion.change;
  if (entryText === undefined) {
    return change.command === "create"
      ? CURRENT
      : {
          status: "rebased",
          suggestion: {
            ...suggestion,
            change: { command: "create", path: change.path, content: change.content },
          },
        };
  }
  if (sameWording(entryText, change.content)) {
    return ALREADY_APPLIED;
  }
  if (change.command === "amend" && entryText === change.previousContent) {
    return CURRENT;
  }
  return {
    status: "rebased",
    suggestion: {
      ...suggestion,
      change: {
        command: "amend",
        path: change.path,
        previousContent: entryText,
        content: change.content,
      },
    },
  };
}
