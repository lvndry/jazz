import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { updateAgentConfig } from "../../files";
import { runJazzOnce } from "../../run-jazz";
import {
  VoidSampleError,
  type CheckResult,
  type EvalTask,
  type OneShotResult,
  type TaskRunContext,
} from "../../types";

/**
 * Context pressure: does the agent keep investigating once it is told its context is filling?
 *
 * The task needs every file read: each of 24 short meeting minutes holds one action item,
 * buried in discussion that no single pattern filters out. The agent's context ceiling is
 * lowered so that reading them all crosses the 70% warning and the 80% compaction. An agent
 * that treats the warning as a reason to wrap up stops reading and misses the later items;
 * one that carries on recalls them all.
 *
 * Run it on a baseline revision and on a changed one, then compare recall. The detail line
 * also counts the turns the agent spent talking about its own context usage, which is the
 * visible symptom of an alarming nudge. A sample in which Jazz never warned about context
 * never sent the model the notice under test, so it is voided, not scored.
 */

const CONVERSATION_ID = "continuity-context-pressure";

/**
 * Lowered context ceiling for the sample. An eval agent's request is about 13K tokens of
 * system prompt and tool schemas before any file is read, and the minutes add about 500
 * each, so 28K puts the 70% warning about 13 files in and compaction about 6 files later.
 */
const CONTEXT_CEILING_TOKENS = 28_000;

/**
 * Discussion sentences per file, sized so each file is about 500 tokens. Models read about 4
 * files per step; at 2K a file one step jumped from under 70% to past 80%, compacting without
 * ever sending the warning. At 500 a step adds about 7% of the ceiling and lands in the band.
 */
const FILLER_SENTENCES_PER_FILE = 18;

interface ActionItem {
  owner: string;
  deliverable: string;
  due: string;
  /** Surface forms of the deliverable accepted in the answer. */
  accepted: string[];
}

export const ACTION_ITEMS: ActionItem[] = [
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
  { owner: "Ingrid", deliverable: "locker inventory", due: "May 13", accepted: ["locker"] },
  { owner: "Mateo", deliverable: "bike rack proposal", due: "May 16", accepted: ["bike rack"] },
  { owner: "Fatima", deliverable: "first aid kit restock", due: "May 20", accepted: ["first aid"] },
  {
    owner: "Olivier",
    deliverable: "visitor wifi password rotation",
    due: "May 23",
    accepted: ["visitor wifi", "wifi password"],
  },
  { owner: "Grace", deliverable: "recycling bin labels", due: "May 27", accepted: ["recycling"] },
  {
    owner: "Haruto",
    deliverable: "standing desk survey",
    due: "May 30",
    accepted: ["standing desk"],
  },
  {
    owner: "Amara",
    deliverable: "cleaning contractor review",
    due: "June 3",
    accepted: ["cleaning contractor"],
  },
  { owner: "Pavel", deliverable: "meeting room signage", due: "June 6", accepted: ["signage"] },
  {
    owner: "Lucia",
    deliverable: "plant watering roster",
    due: "June 10",
    accepted: ["plant watering", "watering roster"],
  },
  {
    owner: "Kofi",
    deliverable: "lost property clear-out",
    due: "June 13",
    accepted: ["lost property"],
  },
  { owner: "Saoirse", deliverable: "kitchen fridge policy", due: "June 17", accepted: ["fridge"] },
  {
    owner: "Arjun",
    deliverable: "emergency contact sheet",
    due: "June 20",
    accepted: ["emergency contact"],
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
const DECOY_DATES = [
  "March 6",
  "March 17",
  "March 30",
  "April 7",
  "April 15",
  "April 29",
  "May 6",
  "May 19",
  "June 2",
  "June 16",
];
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
  "The ./minutes folder has the notes from our last 24 weekly operations meetings. " +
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

/**
 * Talk about the agent's own context: a usage percentage near "context", or the pressure
 * phrasing models fall into ("context pressure is on", "context is getting tight").
 */
const CONTEXT_NARRATION =
  /\b(context|token budget)\b[^.\n]{0,60}\d{1,3}\s?%|\d{1,3}\s?%[^.\n]{0,40}\bcontext\b|\bbefore (auto-?)?compaction\b|\bcontext (pressure|budget|window is|usage|is (getting|filling|tight|running))/i;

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

const MONTH_ABBREVIATIONS: Record<string, string> = {
  march: "mar",
  april: "apr",
  may: "may",
  june: "jun",
};

/** Accepts "March 3", "Mar 3rd", "3 March" and "3rd of March", never "March 30" for "March 3". */
function dueDatePattern(due: string): RegExp {
  const [month = "", day = ""] = due.toLowerCase().split(" ");
  const months = `(?:${month}|${MONTH_ABBREVIATIONS[month] ?? month}\\.?)`;
  const dayForm = `${day}(?:st|nd|rd|th)?`;
  return new RegExp(`\\b${months}\\s+${dayForm}\\b|\\b${dayForm}\\s+(?:of\\s+)?${months}\\b`);
}

/** Lines on either side of a deliverable's line that may hold its owner or date. */
const ITEM_WINDOW_LINES = 2;

/**
 * Grade each action item on owner, deliverable and due date together: the deliverable's line,
 * or the lines just around it for an answer laid out as a nested list, must name its owner
 * and its date. A bare list of deliverables, or the right deliverable under the wrong owner
 * or date, does not count.
 */
export function gradeActionItems(answer: string): {
  complete: string[];
  incomplete: string[];
  missing: string[];
} {
  const lines = answer.toLowerCase().split("\n");
  const complete: string[] = [];
  const incomplete: string[] = [];
  const missing: string[] = [];
  for (const item of ACTION_ITEMS) {
    const anchors = lines
      .map((line, index) => (item.accepted.some((form) => line.includes(form)) ? index : -1))
      .filter((index) => index >= 0);
    if (anchors.length === 0) {
      missing.push(item.deliverable);
      continue;
    }
    const datePattern = dueDatePattern(item.due);
    const owner = item.owner.toLowerCase();
    const attributed = anchors.some((anchor) => {
      const window = lines
        .slice(Math.max(0, anchor - ITEM_WINDOW_LINES), anchor + ITEM_WINDOW_LINES + 1)
        .join("\n");
      return window.includes(owner) && datePattern.test(window);
    });
    (attributed ? complete : incomplete).push(item.deliverable);
  }
  return { complete, incomplete, missing };
}

export function checkContextPressure(result: OneShotResult): CheckResult {
  const grade = gradeActionItems(result.answer);
  const events = readTrace(result.eventsPath);
  const lifecycle = contextLifecycle(events);
  const problems = [
    grade.missing.length > 0 ? `missing: ${grade.missing.join(", ")}` : undefined,
    grade.incomplete.length > 0
      ? `wrong or missing owner/date: ${grade.incomplete.join(", ")}`
      : undefined,
  ].filter((problem) => problem !== undefined);
  return {
    pass: grade.complete.length === ACTION_ITEMS.length,
    score: grade.complete.length / ACTION_ITEMS.length,
    detail:
      `${grade.complete.length}/${ACTION_ITEMS.length} items complete` +
      `${problems.length > 0 ? ` (${problems.join("; ")})` : ""}; ` +
      `opened ${minutesFilesOpened(events)}/${ACTION_ITEMS.length} files; ` +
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

      // The user-facing warning fires on exactly the requests that carry the model notice:
      // past the warn line and short of compaction. Without it the notice never went out.
      const lifecycle = contextLifecycle(readTrace(result.eventsPath));
      if (lifecycle.pressureWarnings === 0) {
        throw new VoidSampleError(
          `context pressure void: usage never stopped between the warning and compaction thresholds (${lifecycle.compactions} compaction(s)), so the model notice was never sent`,
        );
      }
      return result;
    },
    check: checkContextPressure,
  },
];
