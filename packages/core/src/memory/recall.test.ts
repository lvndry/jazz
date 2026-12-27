import { describe, expect, test } from "bun:test";
import type { MemoryEntryDocument } from "@/core/interfaces/memory-service";
import {
  contentWithRecalledMemories,
  formatTopicIndexLine,
  MAX_RECALLED_CHARS,
  MAX_RECALLED_ENTRIES,
  planSituationalRecall,
  recallForMessage,
} from "./recall";
import { memorySearchTerms, rankMemoryEntries } from "./search";

function entry(topic: string, slug: string, summary: string, body = ""): MemoryEntryDocument {
  return { path: `personal/when/${topic}/${slug}.md`, scope: "personal", topic, summary, body };
}

const COMMIT = entry("git-commits", "prefix", "Starts commit messages with a ticket number.");
const COFFEE = entry("coffee", "beans", "Buys light roast beans.");
const EMAIL = entry("sending-email", "signature", "Signs with a full name.", "end my emails so");

describe("rankMemoryEntries", () => {
  test("matches word forms and ranks the topical entry first", () => {
    const passing = entry("coffee", "note", "Once committed to daily espresso.");
    const ranked = rankMemoryEntries([passing, COFFEE, COMMIT], "please commit this");

    expect(ranked.map(({ entry: match }) => match)).toEqual([COMMIT, passing]);
  });

  test("searches the quoted words and ignores accents", () => {
    const accented = entry("cafe", "order", "Orders a crème brûlée.");
    expect(rankMemoryEntries([EMAIL, COFFEE], "emails")[0]?.entry).toBe(EMAIL);
    expect(rankMemoryEntries([accented, COFFEE], "creme brulee")[0]?.entry).toBe(accented);
  });

  test("finds nothing for a query of filler words", () => {
    expect(memorySearchTerms("yes, can you do it")).toEqual([]);
    expect(rankMemoryEntries([COMMIT, COFFEE], "yes, can you do it")).toEqual([]);
  });

  test("reads both ends of a long paste", () => {
    const paste = "x ".repeat(20_000);
    expect(rankMemoryEntries([COMMIT], `${paste} commit it`)).toHaveLength(1);
    expect(rankMemoryEntries([COMMIT], `commit it ${paste}`)).toHaveLength(1);
  });
});

describe("recallForMessage", () => {
  test("leaves standing entries to the system prompt", () => {
    const standing: MemoryEntryDocument = {
      path: "personal/always/commit.md",
      scope: "personal",
      topic: undefined,
      summary: "commit often",
      body: "",
    };
    expect(recallForMessage([standing], "commit", new Set())).toEqual([]);
  });

  test("stays within the entry and size budgets", () => {
    const short = Array.from({ length: 50 }, (_, index) => entry("git", `s${index}`, "commit"));
    const long = Array.from({ length: 10 }, (_, index) =>
      entry("git", `l${index}`, `commit ${"word ".repeat(300)}`),
    );

    expect(recallForMessage(short, "commit", new Set())).toHaveLength(MAX_RECALLED_ENTRIES);
    const recalled = recallForMessage(long, "commit", new Set());
    expect(recalled.length).toBeGreaterThan(0);
    expect(recalled.map(({ summary }) => summary).join("").length).toBeLessThan(MAX_RECALLED_CHARS);
  });
});

describe("rendering", () => {
  test("counts entries per topic in the index", () => {
    const store = Array.from({ length: 300 }, (_, index) =>
      entry(index < 299 ? "git-commits" : "coffee", `e${index}`, "A saved preference."),
    );
    const plan = planSituationalRecall(store);

    expect(plan.kind === "search" ? plan.index.map(formatTopicIndexLine) : []).toEqual([
      "- [personal] git commits (299), coffee",
    ]);
  });

  test("adds recalled entries after the typed words, and nothing without them", () => {
    const [recalled] = recallForMessage([COMMIT], "commit", new Set());
    const content = contentWithRecalledMemories({
      content: "commit it",
      recalledMemories: recalled === undefined ? [] : [recalled],
    });

    expect(content.startsWith("commit it\n")).toBe(true);
    expect(content).toContain(COMMIT.summary);
    expect(contentWithRecalledMemories({ content: "hi" })).toBe("hi");
  });
});
