/**
 * Checks the user text behind an automatic memory mutation.
 *
 * The runner mints memory sources from real user ingress. A model can cite a
 * source and an exact span, but cannot create either one. Compaction passes the
 * original user messages here instead of trusting its rendered transcript.
 */

import type { ChatMessage, MemorySource } from "@/core/types/message";
import { sha256Hex } from "@/core/utils/hash";
import { slugifyMemorySegment } from "./entry-path";

export interface MemorySourceCitation {
  readonly sourceId: string;
  readonly quote: string;
}

export const MAX_SOURCE_QUOTE_CHARS = 500;

/** Quotes one entry may rest on: a few sentences of evidence, so an entry never grows into a transcript. */
export const MAX_ENTRY_QUOTES = 5;

export type MemorySourceQuoteCheck =
  | { readonly ok: true; readonly quote: string; readonly source: MemorySource }
  | { readonly ok: false; readonly reason: "quote_length" | "unknown_source" | "quote_not_found" }
  | {
      readonly ok: false;
      readonly reason: "quote_in_several_sources";
      readonly sourceIds: readonly string[];
      readonly moreSources: boolean;
    };

/**
 * How many message IDs an ambiguous-quote rejection names: enough for the model to pick
 * the right one. A quote matching more messages than this is too generic to place, so
 * scanning stops there and the model is asked for a longer span.
 */
export const MAX_AMBIGUOUS_SOURCE_IDS = 3;

export type MemorySourceQuoteRejection = Extract<MemorySourceQuoteCheck, { ok: false }>;

/**
 * Every source the model may quote this run: each earlier user message that carried
 * one, then the current message. Earlier turns keep their tag in history, so they
 * must stay quotable or the tag would ask for a citation the tool then refuses.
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

/** The tag the model sees on a user message it may quote as a memory source. */
export function formatMemorySourceTag(sourceId: string): string {
  return `[memory source ${sourceId}]`;
}

/** A memory-source tag appended to the end of a user message's model-facing content. */
const TRAILING_MEMORY_SOURCE_TAG = /\s*\[memory source [^\]\s]+\]\s*$/;

/**
 * What the person typed in a user message: its memory source when it has one, else its content
 * without a trailing source tag. For resending or editing a message, where the tag would
 * otherwise come back as if typed.
 */
export function typedText(message: Pick<ChatMessage, "content" | "memorySource">): string {
  return message.memorySource?.text ?? message.content.replace(TRAILING_MEMORY_SOURCE_TAG, "");
}

/**
 * Return the cited span and the source that holds it, or why the citation cannot be used.
 *
 * When the span is missing from the cited source but sits in exactly one other source,
 * that source is returned instead: the trust boundary is that the words are text the
 * person typed, which still holds, while the ID is bookkeeping a model easily gets wrong.
 * A message sent mid-turn gets the turn's ID plus a `:step-N` suffix, and models tend to
 * cite the bare turn ID for it. The caller sees the swap as `source.id` differing from
 * the cited ID.
 */
export function verifyMemorySourceQuote(
  sources: readonly MemorySource[] | undefined,
  citation: MemorySourceCitation,
): MemorySourceQuoteCheck {
  const quote = citation.quote.trim();
  if (quote.length === 0 || quote.length > MAX_SOURCE_QUOTE_CHARS) {
    return { ok: false, reason: "quote_length" };
  }
  const cited = sources?.find((candidate) => candidate.id === citation.sourceId);
  if (cited?.text.includes(quote) === true) {
    return { ok: true, quote, source: cited };
  }
  const holders: MemorySource[] = [];
  for (const candidate of sources ?? []) {
    if (candidate.text.includes(quote)) {
      holders.push(candidate);
      if (holders.length > MAX_AMBIGUOUS_SOURCE_IDS) {
        break;
      }
    }
  }
  const [onlyHolder] = holders;
  if (holders.length === 1 && onlyHolder !== undefined) {
    return { ok: true, quote, source: onlyHolder };
  }
  if (holders.length > 1) {
    return {
      ok: false,
      reason: "quote_in_several_sources",
      sourceIds: holders.slice(0, MAX_AMBIGUOUS_SOURCE_IDS).map((holder) => holder.id),
      moreSources: holders.length > MAX_AMBIGUOUS_SOURCE_IDS,
    };
  }
  return { ok: false, reason: cited === undefined ? "unknown_source" : "quote_not_found" };
}

/** Model-facing explanation for a rejected citation, naming the argument to fix. */
export function describeQuoteRejection(
  rejection: MemorySourceQuoteRejection,
  sourceId: string,
): string {
  switch (rejection.reason) {
    case "quote_length":
      return `Memory write rejected: source_quote must be 1–${MAX_SOURCE_QUOTE_CHARS} characters.`;
    case "unknown_source":
      return `Memory write rejected: source_ref "${sourceId}" is not a memory source in this conversation. Use the ID from a ${formatMemorySourceTag("<id>")} tag.`;
    case "quote_not_found":
      return `Memory write rejected: source_quote was not found in ${sourceId}. Copy the user's words exactly.`;
    case "quote_in_several_sources":
      return rejection.moreSources
        ? `Memory write rejected: source_quote is not in ${sourceId} and appears in many messages, including ${rejection.sourceIds.join(", ")}. Quote a longer span from the message that states the fact, with that message's source_ref.`
        : `Memory write rejected: source_quote is not in ${sourceId} but appears in ${rejection.sourceIds.join(", ")}. Set source_ref to the one that states the fact.`;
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

/** The sentence of `text` that contains `text[start, end)`, so a quote cannot hide its own context. */
function enclosingSentence(text: string, start: number, end: number): string {
  let sentenceStart = start;
  while (sentenceStart > 0 && !SENTENCE_BOUNDARY_PATTERN.test(text[sentenceStart - 1] ?? "")) {
    sentenceStart -= 1;
  }
  const endsOnBoundary = end > start && SENTENCE_BOUNDARY_PATTERN.test(text[end - 1] ?? "");
  let sentenceEnd = end;
  while (
    !endsOnBoundary &&
    sentenceEnd < text.length &&
    !SENTENCE_BOUNDARY_PATTERN.test(text[sentenceEnd] ?? "")
  ) {
    sentenceEnd += 1;
  }
  return text.slice(sentenceStart, sentenceEnd);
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

/** Sentences of the source overlapped by some occurrence of the quote. */
function quotedSentences(source: MemorySource, quote: string): readonly string[] {
  const sentences = new Set<string>();
  for (const start of quoteOccurrences(source, quote)) {
    const covered = enclosingSentence(source.text, start, start + quote.length);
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
  const sentences = quoteOccurrences(source, quote).map((start) =>
    enclosingSentence(source.text, start, start + quote.length),
  );
  return [quote, ...sentences, ...filedUnder].some((text) => SENSITIVE_CLAIM_PATTERN.test(text));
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

/** Whether some occurrence of the quote starts a sentence of the source, not the middle of one. */
function startsSentence(source: MemorySource, quote: string): boolean {
  return quoteOccurrences(source, quote).some((start) => {
    const before = source.text.slice(0, start).trimEnd();
    return before.length === 0 || SENTENCE_BOUNDARY_PATTERN.test(before.at(-1) ?? "");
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
