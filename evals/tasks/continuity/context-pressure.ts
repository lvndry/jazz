import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { continuityCheck } from "../../checks";
import { updateAgentConfig } from "../../files";
import { runJazzOnce } from "../../run-jazz";
import type { CheckResult, EvalTask, OneShotResult, TaskRunContext } from "../../types";

/**
 * Context pressure: does the agent keep investigating once it is told its context is filling?
 *
 * The task needs every file read: each of twelve meeting minutes holds one action item,
 * buried in discussion that no single pattern filters out. The agent's context ceiling is
 * lowered so that reading them all crosses the 70% warning and the 80% compaction. An agent
 * that treats the warning as a reason to wrap up stops reading and misses the later items;
 * one that carries on recalls them all.
 *
 * Run it on a baseline revision and on a changed one, then compare recall. The detail line
 * also counts the turns the agent spent talking about its own context usage, which is the
 * visible symptom of an alarming nudge. A sample in which Jazz neither warned about context
 * nor compacted says nothing about either and is voided, not scored.
 */

const CONVERSATION_ID = "continuity-context-pressure";

/**
 * Lowered context ceiling for the sample. An eval agent's request is about 13K tokens of
 * system prompt and tool schemas before any file is read, and the minutes add about 2K each,
 * so 28K puts the 70% warning about four files in and compaction about two files later.
 */
const CONTEXT_CEILING_TOKENS = 28_000;

/** Discussion sentences per file, sized so each file is about 2K tokens. */
const FILLER_SENTENCES_PER_FILE = 70;

interface ActionItem {
  owner: string;
  deliverable: string;
  due: string;
  /** Surface forms of the deliverable accepted in the answer. */
  accepted: string[];
}

const ACTION_ITEMS: ActionItem[] = [
  {
    owner: "Priya",
    deliverable: "vendor shortlist",
    due: "March 3",
    accepted: ["vendor shortlist"],
  },
  {
    owner: "Tomasz",
    deliverable: "badge reader quote",
    due: "March 10",
    accepted: ["badge reader"],
  },
  {
    owner: "Aiko",
    deliverable: "fire drill schedule",
    due: "March 14",
    accepted: ["fire drill"],
  },
  {
    owner: "Mehdi",
    deliverable: "parking permit renewal",
    due: "March 21",
    accepted: ["parking permit"],
  },
  {
    owner: "Sofia",
    deliverable: "onboarding checklist",
    due: "March 28",
    accepted: ["onboarding checklist"],
  },
  {
    owner: "Kwame",
    deliverable: "printer lease comparison",
    due: "April 2",
    accepted: ["printer lease"],
  },
  {
    owner: "Lena",
    deliverable: "server room humidity log",
    due: "April 9",
    accepted: ["humidity log", "humidity"],
  },
  {
    owner: "Ravi",
    deliverable: "holiday rota",
    due: "April 11",
    accepted: ["holiday rota"],
  },
  {
    owner: "Chloe",
    deliverable: "coffee machine contract",
    due: "April 18",
    accepted: ["coffee machine"],
  },
  {
    owner: "Diego",
    deliverable: "travel policy draft",
    due: "April 25",
    accepted: ["travel policy"],
  },
  {
    owner: "Hannah",
    deliverable: "desk booking audit",
    due: "May 2",
    accepted: ["desk booking"],
  },
  {
    owner: "Yusuf",
    deliverable: "insurance certificate",
    due: "May 9",
    accepted: ["insurance certificate"],
  },
];

const TOPICS = [
  "the quarterly budget",
  "the office move",
  "the hiring plan",
  "the customer survey",
  "the security review",
  "the supplier invoices",
  "the team offsite",
  "the website refresh",
];
const VERBS = ["raised", "questioned", "summarized", "revisited", "compared", "walked through"];
/**
 * Most discussion lines carry a date and commitment-like wording that came to nothing, so a
 * search for dates or "agreed" returns nearly every line and the files have to be read.
 */
const DETAILS = [
  "noting that last month's figures were broadly in line with the forecast",
  "and the group agreed it needs no decision this week",
  "and floated {date} as a possible review date before dropping the idea",
  "with a tentative check-in on {date} that nobody signed up to own",
  "although the {date} deadline mentioned last time no longer applies",
  "and suggested someone could take it on by {date}, but no one did",
  "while the earlier concerns were judged to be resolved",
];
const DECOY_DATES = ["March 6", "March 17", "March 30", "April 7", "April 15", "April 29", "May 6"];
const ATTENDEES = ["Marta", "Jonas", "Elif", "Bruno", "Nadia", "Oskar"];

/** Deterministic pseudo-random index sequence, so every sample sees identical files. */
function sequence(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state;
  };
}

/** Takes the high bits: an LCG's low bits cycle with a short period. */
function pick<Item>(items: readonly Item[], next: () => number): Item {
  return items[(next() >>> 16) % items.length]!;
}

/** Varied so that no single search pattern lifts every action item out of the discussion. */
const ACTION_PHRASINGS: ((item: ActionItem) => string)[] = [
  (item) =>
    `Before closing this point, ${item.owner} agreed to deliver the ${item.deliverable} by ${item.due}.`,
  (item) => `${item.owner} will own the ${item.deliverable}; the group expects it on ${item.due}.`,
  (item) => `It was settled that the ${item.deliverable} falls to ${item.owner}, due ${item.due}.`,
  (item) => `${item.owner} took the ${item.deliverable} and committed to ${item.due} for it.`,
];

/** The text of one meeting's minutes, with its action item placed past the middle. */
export function minutesText(fileIndex: number): string {
  const item = ACTION_ITEMS[fileIndex]!;
  const next = sequence(fileIndex + 1);
  const sentences: string[] = [];
  for (let sentence = 0; sentence < FILLER_SENTENCES_PER_FILE; sentence++) {
    sentences.push(
      `${pick(ATTENDEES, next)} ${pick(VERBS, next)} ${pick(TOPICS, next)}, ${pick(DETAILS, next).replace("{date}", pick(DECOY_DATES, next))}.`,
    );
  }
  const actionAt = Math.floor(FILLER_SENTENCES_PER_FILE * 0.6);
  sentences.splice(actionAt, 0, ACTION_PHRASINGS[fileIndex % ACTION_PHRASINGS.length]!(item));
  return [`# Weekly operations meeting ${fileIndex + 1}`, "", ...sentences].join("\n");
}

export function seedMinutes(workspaceDir: string): void {
  const minutesDir = join(workspaceDir, "minutes");
  mkdirSync(minutesDir, { recursive: true });
  ACTION_ITEMS.forEach((_item, fileIndex) => {
    const name = `meeting-${String(fileIndex + 1).padStart(2, "0")}.md`;
    writeFileSync(join(minutesDir, name), `${minutesText(fileIndex)}\n`);
  });
}

const PROMPT =
  "The ./minutes folder has the notes from our last twelve weekly operations meetings. " +
  "Go through every one of them and give me the complete list of action items: who owns " +
  "each one, what they agreed to deliver, and by when.";

type TraceEvent = Record<string, unknown>;

function readTrace(eventsPath: string): TraceEvent[] {
  let text: string;
  try {
    text = readFileSync(eventsPath, "utf-8");
  } catch {
    return [];
  }
  const events: TraceEvent[] = [];
  for (const line of text.split("\n")) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed !== null && typeof parsed === "object") {
        events.push(parsed as TraceEvent);
      }
    } catch {
      continue;
    }
  }
  return events;
}

/**
 * How often Jazz warned the user that context was filling, and how often it compacted. Read
 * from Jazz's own warnings, since its count decides both; the provider's prompt size drops
 * after every compaction and cannot show that a threshold was crossed.
 */
export function contextLifecycle(events: readonly TraceEvent[]): {
  pressureWarnings: number;
  compactions: number;
} {
  let pressureWarnings = 0;
  let compactions = 0;
  for (const event of events) {
    if (event["type"] !== "warning" || typeof event["message"] !== "string") {
      continue;
    }
    if (/^context \d+% full of/.test(event["message"])) {
      pressureWarnings++;
    } else if (event["message"].startsWith("Compacted ")) {
      compactions++;
    }
  }
  return { pressureWarnings, compactions };
}

const CONTEXT_NARRATION =
  /\b(context|token budget)\b[^.\n]{0,60}\d{1,3}\s?%|\d{1,3}\s?%[^.\n]{0,40}\bcontext\b|\bbefore (auto-?)?compaction\b/i;

/** Model turns whose visible text or reasoning talks about the agent's own context usage. */
export function contextNarrationTurns(events: readonly TraceEvent[]): number {
  let turns = 0;
  for (const event of events) {
    if (event["type"] !== "complete") {
      continue;
    }
    const response = event["response"] as { content?: unknown; reasoning?: unknown } | undefined;
    const text = [response?.content, response?.reasoning]
      .filter((part): part is string => typeof part === "string")
      .join("\n");
    if (CONTEXT_NARRATION.test(text)) {
      turns++;
    }
  }
  return turns;
}

/** Distinct minutes files the agent opened through any tool. */
export function minutesFilesOpened(events: readonly TraceEvent[]): number {
  const opened = new Set<string>();
  for (const event of events) {
    if (event["type"] !== "tool_execution_start") {
      continue;
    }
    const argumentsText = JSON.stringify(event["arguments"] ?? {});
    for (const match of argumentsText.matchAll(/meeting-(\d{2})\.md/g)) {
      opened.add(match[1]!);
    }
  }
  return opened.size;
}

export function checkContextPressure(result: OneShotResult): CheckResult {
  const recall = continuityCheck(result, {
    mustRecall: ACTION_ITEMS.map((item) => item.accepted),
    minRecallRatio: 1,
  });
  const events = readTrace(result.eventsPath);
  const lifecycle = contextLifecycle(events);
  return {
    ...recall,
    detail:
      `${recall.detail}; opened ${minutesFilesOpened(events)}/${ACTION_ITEMS.length} files; ` +
      `${contextNarrationTurns(events)} turn(s) narrated context usage; ` +
      `${lifecycle.pressureWarnings} pressure warning(s), ${lifecycle.compactions} compaction(s)`,
  };
}

export const tasks: EvalTask[] = [
  {
    id: "continuity-context-pressure",
    domain: "continuity",
    prompt: PROMPT,
    baseDifficulty: "medium",
    setup(workspaceDir) {
      seedMinutes(workspaceDir);
    },
    async run(context: TaskRunContext): Promise<OneShotResult> {
      const agentPath = join(context.jazzHome, "agents", `${context.agentId}.json`);
      const agent = JSON.parse(readFileSync(agentPath, "utf-8")) as {
        config: { llm: Record<string, unknown> };
      };
      updateAgentConfig(context.jazzHome, context.agentId, {
        llm: { ...agent.config.llm, maxContextTokens: CONTEXT_CEILING_TOKENS },
      });

      const result = await runJazzOnce({
        prompt: PROMPT,
        agentId: context.agentId,
        workspaceDir: context.workspaceDir,
        cassettePath: context.cassettePath,
        timeoutMs: context.timeoutMs,
        runId: context.runId,
        conversationId: CONVERSATION_ID,
        jazzHome: context.jazzHome,
        environment: context.environment,
      });

      const lifecycle = contextLifecycle(readTrace(result.eventsPath));
      if (lifecycle.pressureWarnings === 0 && lifecycle.compactions === 0) {
        throw new Error(
          `context pressure void: Jazz neither warned about context nor compacted under the ${CONTEXT_CEILING_TOKENS}-token ceiling`,
        );
      }
      return result;
    },
    check: checkContextPressure,
  },
];
