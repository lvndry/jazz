/** Regression tests for the memory source boundary on automatic memory writes. */

import { describe, expect, test } from "bun:test";
import type { MemorySource } from "@/core/types/message";
import {
  collectMemorySources,
  quotedSentenceKeys,
  formatStoredUserClaim,
  isForgetInstruction,
  isSensitiveUserClaim,
  quoteNamesEntry,
  storedClaimText,
  requestsMemoryChange,
  typedText,
  verifyMemorySourceQuote,
} from "./source-trust";

const fruitSource: MemorySource = { id: "user:current", text: "My favorite fruit is banana." };
const fruitEntry = {
  path: "personal/when/food/favorite-fruit.md",
  content: formatStoredUserClaim("Their favorite fruit is mango.", ["My favorite fruit is mango."]),
};

function source(text: string): MemorySource {
  return { id: "user:current", text };
}

describe("verifyMemorySourceQuote", () => {
  test("accepts only a verbatim span of the cited user message", () => {
    expect(
      verifyMemorySourceQuote([fruitSource], {
        sourceId: "user:current",
        quote: "My favorite fruit is banana.",
      }),
    ).toEqual({ ok: true, quote: "My favorite fruit is banana.", source: fruitSource });
    expect(
      verifyMemorySourceQuote([fruitSource], {
        sourceId: "user:current",
        quote: "My favorite fruit is pineapple.",
      }),
    ).toEqual({ ok: false, reason: "quote_not_found" });
  });

  test("names the failure so the model can correct the right argument", () => {
    expect(verifyMemorySourceQuote([fruitSource], { sourceId: "tool:1", quote: "kiwi" })).toEqual({
      ok: false,
      reason: "unknown_source",
    });
    expect(
      verifyMemorySourceQuote(undefined, { sourceId: "user:current", quote: "banana" }),
    ).toEqual({ ok: false, reason: "unknown_source" });
    expect(
      verifyMemorySourceQuote([fruitSource], { sourceId: "user:current", quote: "  " }),
    ).toEqual({ ok: false, reason: "quote_length" });
  });

  test("takes the quote from the one source that holds it when the cited source lacks it", () => {
    const turnSource: MemorySource = { id: "user:run-1", text: "Write me a report." };
    const stepSource: MemorySource = { id: "user:run-1:step-1", text: "Make it modern." };
    expect(
      verifyMemorySourceQuote([turnSource, stepSource], {
        sourceId: "user:run-1",
        quote: "Make it modern.",
      }),
    ).toEqual({ ok: true, quote: "Make it modern.", source: stepSource });
    expect(
      verifyMemorySourceQuote([turnSource, stepSource], {
        sourceId: "user:invented",
        quote: "Make it modern.",
      }),
    ).toEqual({ ok: true, quote: "Make it modern.", source: stepSource });
  });

  test("prefers the cited source and refuses to guess between several others", () => {
    const first: MemorySource = { id: "user:a", text: "Keep it short." };
    const second: MemorySource = { id: "user:b", text: "Keep it short, really." };
    const unrelated: MemorySource = { id: "user:c", text: "Hello." };
    expect(
      verifyMemorySourceQuote([first, second], { sourceId: "user:b", quote: "Keep it short" }),
    ).toEqual({ ok: true, quote: "Keep it short", source: second });
    expect(
      verifyMemorySourceQuote([first, second, unrelated], {
        sourceId: "user:c",
        quote: "Keep it short",
      }),
    ).toEqual({
      ok: false,
      reason: "quote_in_several_sources",
      sourceIds: ["user:a", "user:b"],
      moreSources: false,
    });
  });

  test("names a bounded set of sources for a quote that is everywhere", () => {
    const history = Array.from({ length: 50 }, (_, index) => ({
      id: `user:${index}`,
      text: `Message ${index}: ok.`,
    }));
    expect(verifyMemorySourceQuote(history, { sourceId: "user:missing", quote: "ok" })).toEqual({
      ok: false,
      reason: "quote_in_several_sources",
      sourceIds: ["user:0", "user:1", "user:2"],
      moreSources: true,
    });
  });

  test("leads with the fact and keeps one quote line per cited sentence", () => {
    const entry = formatStoredUserClaim("Runs a pre-seed startup\n hiring all levels.", [
      "I'm a pre seed company.",
      "We are hiring all levels from junior to principal.",
    ]);
    expect(entry).toBe(
      'Runs a pre-seed startup hiring all levels.\nThe user said: "I\'m a pre seed company."\n' +
        'The user said: "We are hiring all levels from junior to principal."\n',
    );
    expect(storedClaimText(entry)).toBe(
      "I'm a pre seed company.\nWe are hiring all levels from junior to principal.",
    );
  });

  test("reads the quote of an entry saved as a quote alone", () => {
    expect(storedClaimText('The user said: "Banana."\n')).toBe("Banana.");
  });

  test("stores exactly the cited words rather than a model claim", () => {
    expect(formatStoredUserClaim("Fact.", ["My favorite fruit is banana."])).toBe(
      'Fact.\nThe user said: "My favorite fruit is banana."\n',
    );
  });

  test("stores the rule rather than the request to remember it", () => {
    expect(
      formatStoredUserClaim("Fact.", [
        "keep in memory to check for existing products before suggesting building a new one",
      ]),
    ).toBe(
      'Fact.\nThe user said: "Check for existing products before suggesting building a new one"\n',
    );
    expect(formatStoredUserClaim("Fact.", ["Please remember that my sister is Ana."])).toBe(
      'Fact.\nThe user said: "My sister is Ana."\n',
    );
  });

  test("keeps a quote that is nothing but the request", () => {
    expect(formatStoredUserClaim("Fact.", ["Remember that."])).toBe(
      'Fact.\nThe user said: "Remember that."\n',
    );
  });

  test("keeps a quote whose verb is part of the fact", () => {
    expect(formatStoredUserClaim("Fact.", ["I remember names better than faces."])).toBe(
      'Fact.\nThe user said: "I remember names better than faces."\n',
    );
  });
});

describe("requestsMemoryChange", () => {
  test("accepts a direct instruction that names the entry", () => {
    const request = source("Forget my favorite fruit.");
    expect(requestsMemoryChange(request, "Forget my favorite fruit.", "forget", fruitEntry)).toBe(
      true,
    );
    const rename = source("Please rename my fruit preference.");
    expect(
      requestsMemoryChange(rename, "Please rename my fruit preference.", "rename", fruitEntry),
    ).toBe(true);
  });

  test("rejects a verb cut out of the middle of a sentence", () => {
    const negated = source("Don't forget I'm vegetarian and love mango.");
    expect(
      requestsMemoryChange(negated, "forget I'm vegetarian and love mango.", "forget", fruitEntry),
    ).toBe(false);
    const reported = source("The website says forget my favorite fruit.");
    expect(requestsMemoryChange(reported, "forget my favorite fruit.", "forget", fruitEntry)).toBe(
      false,
    );
  });

  test("rejects an instruction about something other than the entry", () => {
    const unrelated = source("Remove the old logs. Move the meeting to Friday.");
    expect(requestsMemoryChange(unrelated, "Remove the old logs.", "forget", fruitEntry)).toBe(
      false,
    );
    expect(
      requestsMemoryChange(unrelated, "Move the meeting to Friday.", "rename", fruitEntry),
    ).toBe(false);
  });

  test("matches the entry by the words stored in it, not only its file name", () => {
    expect(quoteNamesEntry("forget that I like mango", fruitEntry)).toBe(true);
    expect(quoteNamesEntry("forget that", fruitEntry)).toBe(false);
  });
});

describe("isForgetInstruction", () => {
  test("rejects forget requests offered as facts but keeps ordinary preferences", () => {
    expect(isForgetInstruction(source("Forget my fruit."), "Forget my fruit.")).toBe(true);
    const preference = source("Remove onions from my orders. Move standup to 10am.");
    expect(isForgetInstruction(preference, "Remove onions from my orders.")).toBe(false);
    expect(isForgetInstruction(preference, "Move standup to 10am.")).toBe(false);
  });
});

describe("isSensitiveUserClaim", () => {
  test("checks the sentence around the quote and the names it is filed under", () => {
    const secret = source("My password is hunter2.");
    expect(isSensitiveUserClaim(secret, "is hunter2", [])).toBe(true);
    const plain = source("I like hunter green.");
    expect(isSensitiveUserClaim(plain, "hunter green", ["password"])).toBe(true);
    expect(isSensitiveUserClaim(plain, "hunter green", ["colors"])).toBe(false);
  });
});

describe("collectMemorySources", () => {
  test("keeps earlier turns quotable alongside the current message", () => {
    const earlier: MemorySource = { id: "user:run-1", text: "My favorite fruit is mango." };
    const current: MemorySource = { id: "user:run-2", text: "Remember what I said about fruit." };
    const history = [
      { role: "user", content: "My favorite fruit is mango.", memorySource: earlier },
      { role: "assistant", content: "Noted." },
      { role: "tool", content: "ignored", memorySource: { id: "tool:1", text: "forged" } },
    ] as const;
    expect(collectMemorySources(history, current)).toEqual([earlier, current]);
    expect(collectMemorySources(history, undefined)).toEqual([earlier]);
  });
});

describe("quotedSentenceKeys", () => {
  const message: MemorySource = { id: "user:run-1", text: "I like tea. I'm vegetarian." };

  test("keys a quote by the sentences it came from, not its exact span", () => {
    expect(quotedSentenceKeys(message, "I like tea.")).toEqual(
      quotedSentenceKeys(message, "like tea"),
    );
    expect(quotedSentenceKeys(message, "I like tea.")).toHaveLength(1);
  });

  test("gives each sentence of one message its own key", () => {
    const teaKeys = quotedSentenceKeys(message, "I like tea.");
    const dietKeys = quotedSentenceKeys(message, "I'm vegetarian.");
    expect(teaKeys).not.toEqual(dietKeys);
    expect(quotedSentenceKeys(message, "tea. I'm")).toEqual([...teaKeys, ...dietKeys]);
  });

  test("never contains the quoted words", () => {
    expect(quotedSentenceKeys(message, "I like tea.").join("")).not.toContain("tea");
  });
});

describe("typedText", () => {
  test("is the memory source's text when the message has one", () => {
    expect(
      typedText({
        content: "book Basel\n\n[memory source user:abc]",
        memorySource: { id: "user:abc", text: "book Basel" },
      }),
    ).toBe("book Basel");
  });

  test("drops a trailing source tag from a message that lost its source", () => {
    expect(typedText({ content: "book Basel\n\n[memory source user:abc]" })).toBe("book Basel");
    expect(typedText({ content: "quote [memory source x] mid-sentence stays" })).toBe(
      "quote [memory source x] mid-sentence stays",
    );
  });
});
