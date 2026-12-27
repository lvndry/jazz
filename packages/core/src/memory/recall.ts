/**
 * How situational entries reach the model. A store small enough is listed whole in the system
 * prompt. A larger one is replaced there by an index of its topics, and the entries that match
 * each user message are attached to that message, so prompt size stops growing with the store
 * and a new match never rewrites the cached system prompt.
 */
import type { MemoryEntryDocument } from "@/core/interfaces/memory-service";
import type { ChatMessage, RecalledMemory } from "@/core/types/message";
import {
  describeTopicSituation,
  formatSituationalPreferenceLine,
  type SituationalPreference,
} from "./preference-line";
import { rankMemoryEntries } from "./search";

/** Rendered size up to which every situational entry is listed: about 2,000 tokens. */
export const MAX_INLINE_SITUATIONAL_CHARS = 8_000;

/** Entries attached to one user message, and their rendered size: about 1,000 tokens. */
export const MAX_RECALLED_ENTRIES = 12;
export const MAX_RECALLED_CHARS = 4_000;

/** Longest summary shown for one entry; the path leads to the rest. */
const MAX_SHOWN_SUMMARY_CHARS = 600;

/** Rendered size the topic index may take: about 2,000 tokens, like the inline list it replaces. */
export const MAX_TOPIC_INDEX_CHARS = 8_000;

/** An entry scoring below this share of the best match only shares an incidental word with the message. */
const MIN_SHARE_OF_BEST_SCORE = 0.35;

/** Topics of one scope and how many entries each holds. */
export interface MemoryTopicIndexScope {
  readonly scope: string;
  readonly topics: readonly { readonly topic: string; readonly entryCount: number }[];
}

export type SituationalRecallPlan =
  | { readonly kind: "inline"; readonly entries: readonly SituationalPreference[] }
  | {
      readonly kind: "search";
      readonly index: readonly MemoryTopicIndexScope[];
      /** Topics left out of `index` to keep it within `MAX_TOPIC_INDEX_CHARS`. */
      readonly omittedTopicCount: number;
    };

/** An entry as the prompt lines need it, or nothing for one in force on every task. */
function toSituational(entry: MemoryEntryDocument): SituationalPreference | undefined {
  return entry.topic === undefined
    ? undefined
    : { scope: entry.scope, topic: entry.topic, summary: entry.summary, path: entry.path };
}

/** The most used topics that fit the index budget, grouped by scope in store order. */
function buildTopicIndex(
  entries: readonly SituationalPreference[],
): Extract<SituationalRecallPlan, { kind: "search" }> {
  const counts = new Map<string, { scope: string; topic: string; entryCount: number }>();
  for (const { scope, topic } of entries) {
    const key = `${scope}/${topic}`;
    const count = counts.get(key) ?? { scope, topic, entryCount: 0 };
    count.entryCount += 1;
    counts.set(key, count);
  }
  const topics = [...counts.values()];
  const kept = new Set<(typeof topics)[number]>();
  const openedScopes = new Set<string>();
  let usedChars = 0;
  for (const topic of [...topics].sort((left, right) => right.entryCount - left.entryCount)) {
    const scopeChars = openedScopes.has(topic.scope) ? 0 : `- [${topic.scope}] \n`.length;
    const chars = `${formatIndexedTopic(topic)}, `.length + scopeChars;
    if (usedChars + chars > MAX_TOPIC_INDEX_CHARS) {
      break;
    }
    usedChars += chars;
    openedScopes.add(topic.scope);
    kept.add(topic);
  }
  return {
    kind: "search",
    index: [...openedScopes].sort().map((scope) => ({
      scope,
      topics: topics
        .filter((topic) => topic.scope === scope && kept.has(topic))
        .map(({ topic, entryCount }) => ({ topic, entryCount })),
    })),
    omittedTopicCount: topics.length - kept.size,
  };
}

/** Decide whether the store is listed whole or searched per message. */
export function planSituationalRecall(
  documents: readonly MemoryEntryDocument[],
): SituationalRecallPlan {
  const entries = documents
    .map(toSituational)
    .filter((entry): entry is SituationalPreference => entry !== undefined);
  const renderedChars = entries.reduce(
    (total, entry) => total + formatSituationalPreferenceLine(entry).length + 1,
    0,
  );
  return renderedChars <= MAX_INLINE_SITUATIONAL_CHARS
    ? { kind: "inline", entries }
    : buildTopicIndex(entries);
}

function formatIndexedTopic(topic: {
  readonly topic: string;
  readonly entryCount: number;
}): string {
  const situation = describeTopicSituation(topic.topic);
  return topic.entryCount === 1 ? situation : `${situation} (${topic.entryCount})`;
}

/** One line per scope: `- [personal] food (3), sending email`. */
export function formatTopicIndexLine({ scope, topics }: MemoryTopicIndexScope): string {
  return `- [${scope}] ${topics.map(formatIndexedTopic).join(", ")}`;
}

/** A summary cut to what recall and search show of one entry. */
export function shortenSummary(summary: string): string {
  return summary.length <= MAX_SHOWN_SUMMARY_CHARS
    ? summary
    : `${summary.slice(0, MAX_SHOWN_SUMMARY_CHARS)}… (view_memory the path for the rest)`;
}

/**
 * Entry lines already attached to a message still in the conversation, which need no second copy.
 * Whole lines rather than paths, so an entry edited since then is attached again.
 */
export function recalledEntryLines(messages: readonly ChatMessage[]): ReadonlySet<string> {
  return new Set(messages.flatMap(recalledMemoryLines));
}

/** The situational entries that match a user message, best first, within the per-message budget. */
export function recallForMessage(
  documents: readonly MemoryEntryDocument[],
  text: string,
  alreadyRecalled: ReadonlySet<string>,
): readonly RecalledMemory[] {
  const matches = rankMemoryEntries(
    documents.filter(({ topic }) => topic !== undefined),
    text,
  );
  const minimumScore = (matches[0]?.score ?? 0) * MIN_SHARE_OF_BEST_SCORE;
  const recalled: RecalledMemory[] = [];
  let usedChars = 0;
  for (const { entry, score } of matches) {
    if (score < minimumScore || recalled.length >= MAX_RECALLED_ENTRIES) {
      break;
    }
    if (entry.topic === undefined) {
      continue;
    }
    const situational = {
      scope: entry.scope,
      topic: entry.topic,
      summary: shortenSummary(entry.summary),
      path: entry.path,
    };
    const line = formatSituationalPreferenceLine(situational);
    if (alreadyRecalled.has(line)) {
      continue;
    }
    const lineChars = line.length + 1;
    if (usedChars + lineChars > MAX_RECALLED_CHARS) {
      continue;
    }
    usedChars += lineChars;
    recalled.push(situational);
  }
  return recalled;
}

/** The lines a message's recalled entries occupy in the request; receipts match these exact lines. */
export function recalledMemoryLines(
  message: Pick<ChatMessage, "recalledMemories">,
): readonly string[] {
  return (message.recalledMemories ?? []).map(formatSituationalPreferenceLine);
}

/** A message's text as the model reads it: its content, then the memory entries recalled for it. */
export function contentWithRecalledMemories(
  message: Pick<ChatMessage, "content" | "recalledMemories">,
): string {
  const lines = recalledMemoryLines(message);
  if (lines.length === 0) {
    return message.content;
  }
  return [
    message.content,
    "",
    "<recalled_memory>",
    "Saved notes about this user that matched the message above, attached by Jazz. Apply each one whose situation fits the task and leave the others unmentioned.",
    ...lines,
    "</recalled_memory>",
  ].join("\n");
}
