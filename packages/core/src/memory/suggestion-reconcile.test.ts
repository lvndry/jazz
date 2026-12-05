import { describe, expect, test } from "bun:test";
import type {
  FactSuggestion,
  LessonProposal,
  RevisionSuggestion,
} from "../interfaces/memory-suggestion";
import { formatLessonEntry } from "./lesson-entry";
import { reconcileSuggestion, sameWording } from "./suggestion-reconcile";

const entryPath = "personal/when/food/favorite-fruit.md";
const proposedText = 'The user said: "My favorite fruit is mango."\n';
const olderText = 'The user said: "Banana."\n';
const newerText = 'The user said: "Kiwi."\n';

const queued = { id: "abc123", proposedAt: "2026-12-01T00:00:00.000Z", proposedBy: "agent-1" };

function fact(change: FactSuggestion["change"]): FactSuggestion {
  return { ...queued, kind: "fact", change, quote: "mango", quotedSentenceKeys: [] };
}

function revision(change: RevisionSuggestion["change"]): RevisionSuggestion {
  return { ...queued, kind: "revision", change, reason: "Superseded." };
}

const lesson: LessonProposal = {
  ...queued,
  kind: "lesson",
  subject: "prior art",
  rule: "Search for existing products first.",
  mistake: "Built a duplicate.",
  topic: "planning",
  scope: "personal",
};

describe("reconcileSuggestion: facts", () => {
  const create = fact({ command: "create", path: entryPath, content: proposedText });
  const amend = fact({
    command: "amend",
    path: entryPath,
    previousContent: olderText,
    content: proposedText,
  });

  test("a create onto an empty path is current", () => {
    expect(reconcileSuggestion(create, undefined)).toEqual({ status: "current" });
  });

  test("a create memory already words the same way is already applied", () => {
    expect(reconcileSuggestion(create, "the user said: my favorite fruit is MANGO")).toEqual({
      status: "settled",
      reason: "already-applied",
    });
  });

  test("a create whose words differ only by a meaningful symbol is not taken as applied", () => {
    const cplusplus = fact({
      command: "create",
      path: entryPath,
      content: 'The user said: "I use C++."\n',
    });
    expect(reconcileSuggestion(cplusplus, 'The user said: "I use C."\n')).toMatchObject({
      status: "rebased",
    });
    expect(reconcileSuggestion(cplusplus, "the user said: I use c++\n")).toEqual({
      status: "settled",
      reason: "already-applied",
    });
  });

  test("a create onto a different entry becomes an amendment of that entry", () => {
    expect(reconcileSuggestion(create, newerText)).toEqual({
      status: "rebased",
      suggestion: fact({
        command: "amend",
        path: entryPath,
        previousContent: newerText,
        content: proposedText,
      }),
    });
  });

  test("an amendment against the unchanged entry is current", () => {
    expect(reconcileSuggestion(amend, olderText)).toEqual({ status: "current" });
  });

  test("an amendment against a changed entry is rebased onto the new text", () => {
    expect(reconcileSuggestion(amend, newerText)).toMatchObject({
      status: "rebased",
      suggestion: { change: { command: "amend", previousContent: newerText } },
    });
  });

  test("a fact quoting a revoked sentence is dropped whatever the entry says", () => {
    const quoting = { ...create, quotedSentenceKeys: ["sentence-1"] };
    expect(reconcileSuggestion(quoting, undefined, new Set(["sentence-1"]))).toEqual({
      status: "settled",
      reason: "quote-revoked",
    });
    expect(reconcileSuggestion(quoting, undefined, new Set(["sentence-2"]))).toEqual({
      status: "current",
    });
  });

  test("an amendment whose entry is gone becomes a create", () => {
    expect(reconcileSuggestion(amend, undefined)).toEqual({
      status: "rebased",
      suggestion: create,
    });
  });
});

describe("reconcileSuggestion: lessons", () => {
  test("a lesson onto an empty path is current", () => {
    expect(reconcileSuggestion(lesson, undefined)).toEqual({ status: "current" });
  });

  test("a lesson memory already holds is already applied", () => {
    expect(reconcileSuggestion(lesson, formatLessonEntry(lesson.rule, lesson.mistake))).toEqual({
      status: "settled",
      reason: "already-applied",
    });
  });

  test("a lesson onto a taken path records the entry it replaces", () => {
    expect(reconcileSuggestion(lesson, newerText)).toEqual({
      status: "rebased",
      suggestion: { ...lesson, previousContent: newerText },
    });
  });

  test("a lesson anchored to an unchanged entry is current", () => {
    expect(reconcileSuggestion({ ...lesson, previousContent: newerText }, newerText)).toEqual({
      status: "current",
    });
  });

  test("a lesson anchored to an entry that is gone drops the anchor", () => {
    expect(reconcileSuggestion({ ...lesson, previousContent: newerText }, undefined)).toEqual({
      status: "rebased",
      suggestion: lesson,
    });
  });
});

describe("reconcileSuggestion: revisions", () => {
  const removal = revision({ command: "delete", path: entryPath, previousContent: olderText });
  const rewrite = revision({
    command: "rewrite",
    path: entryPath,
    previousContent: olderText,
    content: proposedText,
  });

  test("a removal of the unchanged entry is current", () => {
    expect(reconcileSuggestion(removal, olderText)).toEqual({ status: "current" });
  });

  test("a removal of an entry already gone is already applied", () => {
    expect(reconcileSuggestion(removal, undefined)).toEqual({
      status: "settled",
      reason: "already-applied",
    });
  });

  test("a removal of a changed entry is dropped", () => {
    expect(reconcileSuggestion(removal, newerText)).toEqual({
      status: "settled",
      reason: "target-changed",
    });
  });

  test("a rewrite memory already holds is already applied", () => {
    expect(reconcileSuggestion(rewrite, proposedText)).toEqual({
      status: "settled",
      reason: "already-applied",
    });
  });

  test("a rewrite of a changed or missing entry is dropped", () => {
    expect(reconcileSuggestion(rewrite, newerText)).toEqual({
      status: "settled",
      reason: "target-changed",
    });
    expect(reconcileSuggestion(rewrite, undefined)).toEqual({
      status: "settled",
      reason: "target-changed",
    });
  });
});

describe("sameWording", () => {
  test("ignores case, spacing and prose punctuation", () => {
    expect(
      sameWording(
        "Search for existing products before proposing to build a new one.",
        "search for existing products,  before proposing to build a new one",
      ),
    ).toBe(true);
  });

  test("keeps symbols that change meaning", () => {
    expect(sameWording("I use C++", "I use C")).toBe(false);
    expect(sameWording("I use C#", "I use C")).toBe(false);
    expect(sameWording("It was -5°C", "It was 5°C")).toBe(false);
  });
});
