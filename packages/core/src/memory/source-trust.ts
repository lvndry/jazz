/**
 * Checks the user text behind an automatic memory mutation.
 *
 * The runner mints memory sources from real user ingress. A model quotes the
 * person's exact words and Jazz finds the messages that hold them, so a model
 * can pick a span but cannot create one. Compaction passes the original user
 * messages here instead of trusting its rendered transcript.
 */

import type { ChatMessage, MemorySource } from "@/core/types/message";
import { sha256Hex } from "@/core/utils/hash";
import { slugifyMemorySegment } from "./entry-path";

export const MAX_SOURCE_QUOTE_CHARS = 500;

/** Quotes one entry may rest on: a few sentences of evidence, so an entry never grows into a transcript. */
export const MAX_ENTRY_QUOTES = 5;

export type MemorySourceQuoteCheck =
  | {
      readonly ok: true;
      readonly quote: string;
      readonly sources: readonly [MemorySource, ...MemorySource[]];
    }
  | { readonly ok: false; readonly reason: "quote_length" | "quote_not_found" };

export type MemorySourceQuoteRejection = Extract<MemorySourceQuoteCheck, { ok: false }>;

/**
 * Every source the model may quote this run: each earlier user message that carried
 * one, then the current message. Earlier turns stay quotable so a fact stated a few
 * turns back can still be saved.
 */
export function collectMemorySources(
  history: readonly ChatMessage[],
  current: MemorySource | undefined,
): readonly MemorySource[] {
  const earlier = history.flatMap((message) =>
    message.role === "user" && message.memorySource !== undefined ? [message.memorySource] : [],
  );
  return current === undefined ? earlier : [...earlier, current];
}

/** A memory-source tag at the end of a stored user message's content. */
const TRAILING_MEMORY_SOURCE_TAG = /\s*\[memory source [^\]\s]+\]\s*$/;

/**
 * What the person typed in a user message: its memory source when it has one, else its
 * content. Stored conversations can end a message's content with a `[memory source <id>]`
 * tag, which is dropped so it never reads as typed on repaint, retry or edit.
 */
export function typedText(message: Pick<ChatMessage, "content" | "memorySource">): string {
  return message.memorySource?.text ?? message.content.replace(TRAILING_MEMORY_SOURCE_TAG, "");
}

/**
 * Return the quote and every user message that holds it, or why it cannot be used.
 *
 * The quote alone is the citation: words count when the person typed them, so every
 * message holding them is evidence, and the checks that read the surrounding sentence
 * or record it for later revocation run over all of them.
 */
export function verifyMemorySourceQuote(
  sources: readonly MemorySource[] | undefined,
  rawQuote: string,
): MemorySourceQuoteCheck {
  const quote = rawQuote.trim();
  if (quote.length === 0 || quote.length > MAX_SOURCE_QUOTE_CHARS) {
    return { ok: false, reason: "quote_length" };
  }
  const [firstHolder, ...otherHolders] = (sources ?? []).filter((source) =>
    source.text.includes(quote),
  );
  if (firstHolder === undefined) {
    return { ok: false, reason: "quote_not_found" };
  }
  return { ok: true, quote, sources: [firstHolder, ...otherHolders] };
}

/** Model-facing explanation for a rejected quote, naming the quote to fix. */
export function describeQuoteRejection(
  rejection: MemorySourceQuoteRejection,
  quote: string,
): string {
  switch (rejection.reason) {
    case "quote_length":
      return `Memory write rejected: each quote must be 1–${MAX_SOURCE_QUOTE_CHARS} characters.`;
    case "quote_not_found":
      return `Memory write rejected: ${JSON.stringify(quote.trim())} is not in any message the user typed in this conversation. Copy the user's words exactly.`;
  }
}

const STORED_CLAIM_PREFIX = "The user said: ";

/**
 * An entry is the fact to remember, then the user's words it rests on, one line per quote.
 *
 * The fact comes first because a quote lifted out of its conversation loses the
 * context that made it meaningful ("we are hiring all levels" — who is "we"?);
 * it is also the first line, so it is what recall shows. The quote lines keep the
 * evidence that the user said it. A leading request to remember ("remember that …")
 * is dropped from the quote, so it states the rule rather than the act of asking.
 */
export function formatStoredUserClaim(fact: string, quotes: readonly string[]): string {
  const factLine = fact.replace(/\s+/g, " ").trim();
  const quoteLines = quotes.map(
    (quote) => `${STORED_CLAIM_PREFIX}${JSON.stringify(withoutMemoryRequestLeadIn(quote))}\n`,
  );
  return `${factLine}\n${quoteLines.join("")}`;
}

/** Whether a line has the form of a stored `The user said:` quote, in any letter case. */
export function isStoredClaimLine(line: string): boolean {
  return line.trim().toLowerCase().startsWith(STORED_CLAIM_PREFIX.toLowerCase());
}

/** The quoted words of every stored claim line, one per line, or the content itself when it has none. */
export function storedClaimText(content: string): string {
  const quotedWords = content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(STORED_CLAIM_PREFIX))
    .map(parseClaimLine)
    .filter((words): words is string => words !== undefined);
  return quotedWords.length > 0 ? quotedWords.join("\n") : content;
}

function parseClaimLine(line: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(line.slice(STORED_CLAIM_PREFIX.length));
    return typeof parsed === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const SENSITIVE_CLAIM_PATTERN =
  /\b(password|passcode|api key|secret|credit card|social security|ssn|medical|diagnosed|religion|political affiliation|sexual orientation)\b/i;

/** Characters that end a sentence for the purpose of scoping a quote to one. */
const SENTENCE_BOUNDARY_PATTERN = /[.!?\n]/;

function isSentenceBoundary(character: string | undefined): boolean {
  return character !== undefined && SENTENCE_BOUNDARY_PATTERN.test(character);
}

/** Index of the first value in ascending `sorted` that is at least `target`, or `sorted.length`. */
function firstIndexAtLeast(sorted: readonly number[], target: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((sorted[middle] ?? 0) < target) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

function quoteOccurrences(source: MemorySource, quote: string): readonly number[] {
  const occurrences: number[] = [];
  let index = source.text.indexOf(quote);
  while (index !== -1) {
    occurrences.push(index);
    index = source.text.indexOf(quote, index + 1);
  }
  return occurrences;
}

/**
 * The distinct stretches of the source that hold an occurrence of the quote, each widened to
 * the sentences it touches, so a quote cannot hide its own context.
 *
 * Boundaries are found once and each occurrence is placed by binary search, and identical
 * stretches are sliced once: a one-character quote in a long message without punctuation
 * matches thousands of times but costs one pass and one slice.
 */
function enclosingSentences(source: MemorySource, quote: string): readonly string[] {
  const { text } = source;
  const boundaries: number[] = [];
  for (let index = 0; index < text.length; index++) {
    if (isSentenceBoundary(text[index])) {
      boundaries.push(index);
    }
  }
  const stretches = new Map<string, string>();
  for (const start of quoteOccurrences(source, quote)) {
    const end = start + quote.length;
    const previousBoundary = boundaries[firstIndexAtLeast(boundaries, start) - 1];
    const sentenceStart = previousBoundary === undefined ? 0 : previousBoundary + 1;
    const sentenceEnd = isSentenceBoundary(text[end - 1])
      ? end
      : (boundaries[firstIndexAtLeast(boundaries, end)] ?? text.length);
    const key = `${sentenceStart}:${sentenceEnd}`;
    if (!stretches.has(key)) {
      stretches.set(key, text.slice(sentenceStart, sentenceEnd));
    }
  }
  return [...stretches.values()];
}

/** Sentences of the source overlapped by some occurrence of the quote. */
function quotedSentences(source: MemorySource, quote: string): readonly string[] {
  const sentences = new Set<string>();
  for (const covered of enclosingSentences(source, quote)) {
    for (const sentence of covered.split(SENTENCE_BOUNDARY_PATTERN)) {
      const trimmed = sentence.trim();
      if (trimmed.length > 0) {
        sentences.add(trimmed);
      }
    }
  }
  return [...sentences];
}

/**
 * Keys naming each sentence a quote came from, for the source ledger. A key is
 * a hash of the source ID and sentence, so the ledger can revoke one fact from a
 * message without storing its words, and a different span of a revoked sentence
 * is still recognized.
 */
export function quotedSentenceKeys(source: MemorySource, quote: string): readonly string[] {
  return quotedSentences(source, quote).map((sentence) =>
    sha256Hex(`${source.id}\u0000${sentence}`),
  );
}

/**
 * Block secrets and sensitive personal claims at either model-facing write path.
 *
 * The model chooses both the quoted span and the subject, so the whole sentence
 * around the quote and every name the entry would be filed under are checked.
 */
export function isSensitiveUserClaim(
  source: MemorySource,
  quote: string,
  filedUnder: readonly string[],
): boolean {
  return [quote, ...enclosingSentences(source, quote), ...filedUnder].some((text) =>
    SENSITIVE_CLAIM_PATTERN.test(text),
  );
}

/** Words shorter than this carry no subject ("is", "my", "to"). */
const MIN_SUBJECT_TOKEN_LENGTH = 3;

const NON_SUBJECT_TOKENS = new Set([
  "about",
  "and",
  "entry",
  "from",
  "memory",
  "please",
  "remember",
  "that",
  "the",
  "this",
  "what",
  "with",
  "you",
  "your",
]);

/** Words normalized the way file names are, per word so a long quote is not cut at the slug limit. */
function subjectTokens(text: string): ReadonlySet<string> {
  return new Set(
    text
      .split(/\s+/)
      .flatMap((word) => slugifyMemorySegment(word).split("-"))
      .filter(
        (token) => token.length >= MIN_SUBJECT_TOKEN_LENGTH && !NON_SUBJECT_TOKENS.has(token),
      ),
  );
}

/** What an existing entry is about: its file name and the words stored in it. */
export interface MemoryEntryIdentity {
  readonly path: string;
  readonly content: string;
}

function entrySubjectTokens(entry: MemoryEntryIdentity): ReadonlySet<string> {
  const fileName = entry.path.split("/").at(-1)?.replace(/\.md$/, "") ?? "";
  return new Set([...subjectTokens(fileName), ...subjectTokens(storedClaimText(entry.content))]);
}

/** Whether the quote names what the entry is about, so one sentence cannot retarget any entry. */
export function quoteNamesEntry(quote: string, entry: MemoryEntryIdentity): boolean {
  const entryTokens = entrySubjectTokens(entry);
  return [...subjectTokens(quote)].some((token) => entryTokens.has(token));
}

const CHANGE_VERBS = {
  forget: "forget|delete|erase|remove",
  rename: "rename|move",
} as const;

/** Verbs that only ever address memory; ordinary verbs like "remove" also state preferences. */
const MEMORY_ONLY_VERBS = "forget|erase";

const POLITE_LEAD_IN = "(?:please\\s+|can you\\s+|could you\\s+|i want you to\\s+)?";

const MEMORY_REQUEST_LEAD_IN = new RegExp(
  `^\\s*${POLITE_LEAD_IN}(?:always\\s+)?(?:keep in (?:mind|memory)|remember|note|don't forget|do not forget|save (?:in|to) (?:your )?memory)(?:\\s+(?:that|to))?[\\s,:]+`,
  "i",
);

/** The quote without a leading request to remember, unless too little would be left to state a fact. */
function withoutMemoryRequestLeadIn(quote: string): string {
  const rest = quote.replace(MEMORY_REQUEST_LEAD_IN, "").trim();
  if (!/\s/.test(rest) || rest === quote.trim()) {
    return quote;
  }
  return `${rest.charAt(0).toUpperCase()}${rest.slice(1)}`;
}

function startsWithVerb(text: string, verbs: string): boolean {
  return new RegExp(`^\\s*${POLITE_LEAD_IN}(?:${verbs})\\b`, "i").test(text);
}

/**
 * Whether some occurrence of the quote starts a sentence of the source, not the middle of one.
 *
 * Steps back over the whitespace before each occurrence. A quote is trimmed, so it starts on a
 * non-space character and the whitespace runs stepped over never overlap: one pass in all.
 */
function startsSentence(source: MemorySource, quote: string): boolean {
  return quoteOccurrences(source, quote).some((start) => {
    let before = start - 1;
    while (before >= 0 && /\s/.test(source.text[before] ?? "")) {
      before -= 1;
    }
    return before < 0 || isSentenceBoundary(source.text[before]);
  });
}

/**
 * Destructive tool actions require a direct user instruction about that entry.
 *
 * The quote must open a sentence with the verb, so "Don't forget I'm vegetarian"
 * cannot be cut down to "forget I'm vegetarian", and it must name the entry, so
 * "remove the old logs" cannot delete a food preference.
 */
export function requestsMemoryChange(
  source: MemorySource,
  quote: string,
  action: keyof typeof CHANGE_VERBS,
  entry: MemoryEntryIdentity,
): boolean {
  return (
    startsWithVerb(quote, CHANGE_VERBS[action]) &&
    startsSentence(source, quote) &&
    quoteNamesEntry(quote, entry)
  );
}

/** Whether a quote offered as a fact is really an instruction to forget something. */
export function isForgetInstruction(source: MemorySource, quote: string): boolean {
  return startsWithVerb(quote, MEMORY_ONLY_VERBS) && startsSentence(source, quote);
}
