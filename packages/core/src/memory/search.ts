/**
 * Keyword ranking over memory entries (BM25), so a message or a query finds the entries about
 * it without a model call or a network request.
 */
import type { MemoryEntryDocument } from "@/core/interfaces/memory-service";

export interface MemorySearchMatch {
  readonly entry: MemoryEntryDocument;
  readonly score: number;
}

/** Standard BM25 constants: how fast repeats of a term stop counting, and how much length discounts. */
const TERM_SATURATION = 1.2;
const LENGTH_NORMALIZATION = 0.75;

/** A topic names the situation an entry applies to, and a subject what it is about, so they outweigh prose. */
const TOPIC_WEIGHT = 3;
const SUBJECT_WEIGHT = 2;
const SUMMARY_WEIGHT = 2;
const BODY_WEIGHT = 1;

/** Characters read from each end of a long query: a paste keeps the request before or after it. */
const QUERY_EDGE_CHARS = 4_000;

/** Shortest stem kept, so "using" does not shrink to a fragment that matches unrelated words. */
const MIN_STEM_LENGTH = 3;

const STOP_WORDS: ReadonlySet<string> = new Set(
  (
    "a about after all also am an and any are as at be because been before being but by can could " +
    "did do does doing don for from get give go had has have he her here him his how i if in into " +
    "is it its just let like ll make me more my need no not now of on one only or other our out " +
    "over please re said same say she should so some such t than that the their them then there " +
    "these they thing this those to too up us use used user ve very want wants was we were what " +
    "when where which while who why will with would yes you your"
  ).split(" "),
);

/**
 * Strips common English endings, so "emails", "emailed" and "emailing" meet at one stem.
 * A short stem keeps or regains its final "e", so "caring" and "care" stay apart from "car".
 */
function stem(word: string): string {
  const singular = word
    .replace(/ies$/, "y")
    .replace(/(ss|sh|ch|x|z)es$/, "$1")
    .replace(/([^s])s$/, "$1");
  const withoutSuffix = singular.replace(/(ing|ed)$/, "");
  const suffixed = withoutSuffix !== singular && /[aeiouy]/.test(withoutSuffix);
  if (!suffixed) {
    return dropFinalE(singular);
  }
  const undoubled = withoutSuffix.replace(/([bdgklmnprt])\1$/, "$1");
  const lostFinalE =
    undoubled === withoutSuffix && /^[^aeiouy]?[aeiouy][^aeiouwxy]$/.test(withoutSuffix);
  const base = lostFinalE ? `${undoubled}e` : dropFinalE(undoubled);
  return base.length >= MIN_STEM_LENGTH ? base : singular;
}

function dropFinalE(word: string): string {
  return word.endsWith("e") && word.length > MIN_STEM_LENGTH + 1 ? word.slice(0, -1) : word;
}

/** The stems of a text's meaningful words, repeats kept. */
export function memorySearchTerms(text: string): readonly string[] {
  const words =
    text
      .normalize("NFD")
      .replace(/\p{M}+/gu, "")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.filter((word) => word.length > 1 && !STOP_WORDS.has(word)).map(stem);
}

interface IndexedEntry {
  readonly entry: MemoryEntryDocument;
  readonly weightByTerm: ReadonlyMap<string, number>;
  readonly length: number;
}

function subjectOf(path: string): string {
  return (path.split("/").at(-1) ?? "").replace(/\.md$/, "").replaceAll("-", " ");
}

function indexEntry(entry: MemoryEntryDocument): IndexedEntry {
  const weightByTerm = new Map<string, number>();
  let length = 0;
  const add = (text: string, weight: number): void => {
    for (const term of memorySearchTerms(text)) {
      weightByTerm.set(term, (weightByTerm.get(term) ?? 0) + weight);
      length += weight;
    }
  };
  add(`${entry.scope} ${entry.topic ?? ""}`.replaceAll("-", " "), TOPIC_WEIGHT);
  add(subjectOf(entry.path), SUBJECT_WEIGHT);
  add(entry.summary, SUMMARY_WEIGHT);
  add(entry.body, BODY_WEIGHT);
  return { entry, weightByTerm, length };
}

function queryEdges(query: string): string {
  return query.length <= 2 * QUERY_EDGE_CHARS
    ? query
    : `${query.slice(0, QUERY_EDGE_CHARS)} ${query.slice(-QUERY_EDGE_CHARS)}`;
}

/** Entries sharing at least one meaningful word with the query, best match first. */
export function rankMemoryEntries(
  entries: readonly MemoryEntryDocument[],
  query: string,
): readonly MemorySearchMatch[] {
  const queryTerms = [...new Set(memorySearchTerms(queryEdges(query)))];
  if (queryTerms.length === 0 || entries.length === 0) {
    return [];
  }
  const indexed = entries.map(indexEntry);
  const averageLength =
    indexed.reduce((total, { length }) => total + length, 0) / indexed.length || 1;
  const rarityByTerm = new Map(
    queryTerms.map((term) => {
      const holders = indexed.filter(({ weightByTerm }) => weightByTerm.has(term)).length;
      return [term, Math.log(1 + (indexed.length - holders + 0.5) / (holders + 0.5))] as const;
    }),
  );
  return indexed
    .map(({ entry, weightByTerm, length }) => {
      const lengthDiscount =
        TERM_SATURATION *
        (1 - LENGTH_NORMALIZATION + (LENGTH_NORMALIZATION * length) / averageLength);
      let score = 0;
      for (const [term, rarity] of rarityByTerm) {
        const weight = weightByTerm.get(term) ?? 0;
        score += (rarity * weight * (TERM_SATURATION + 1)) / (weight + lengthDiscount);
      }
      return { entry, score };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (left, right) => right.score - left.score || left.entry.path.localeCompare(right.entry.path),
    );
}
