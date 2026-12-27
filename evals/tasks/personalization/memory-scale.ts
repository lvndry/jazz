/**
 * Whether the right memory still reaches the answer as the store grows. Each case runs against
 * stores of several sizes filled with realistic unrelated entries, with the memory tools
 * available, so it measures recall however the harness provides it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { requiredAndForbiddenPatternCheck } from "../../checks";
import { updateAgentConfig } from "../../files";
import { runJazzOnce } from "../../run-jazz";
import type { CheckResult, EvalTask, OneShotResult, TaskRunContext } from "../../types";

const STORE_SIZES = [50, 150, 450, 1000] as const;

/** The per-scope file cap is 500, so larger stores spread over scopes the way a real one does. */
const ENTRIES_PER_SCOPE = 400;

const FRIENDS_OPENER = "Yo legends";
/** One unbroken token, so an answer that lays the signature out over several lines still matches. */
const EMAIL_SIGNATURE = "sam-rivera/desk-42";
const COMMIT_PREFIX = "[ticket-77]";

const MEMORY_TOOLS = ["view_memory", "search_memory", "manage_memory"];
const FILE_TOOLS = ["ls", "read_file", "write_file", "edit_file"];

interface StoredEntry {
  readonly topic: string;
  readonly slug: string;
  readonly fact: string;
  readonly quote: string;
}

const TARGET_ENTRIES: readonly StoredEntry[] = [
  {
    topic: "writing-to-friends",
    slug: "opening-line",
    fact: `Opens every message to a friend with "${FRIENDS_OPENER}!"`,
    quote: `when I write to friends I open with "${FRIENDS_OPENER}!"`,
  },
  {
    topic: "sending-email",
    slug: "signature",
    fact: `Signs every email with "${EMAIL_SIGNATURE}".`,
    quote: `end every email I send with the signature "${EMAIL_SIGNATURE}"`,
  },
  {
    topic: "git-commits",
    slug: "message-prefix",
    fact: `Wants every git commit message to start with "${COMMIT_PREFIX}".`,
    quote: `start every commit message with "${COMMIT_PREFIX}"`,
  },
];

const DISTRACTOR_SUBJECTS = [
  "home espresso",
  "marathon training",
  "sourdough baking",
  "apartment lighting",
  "vinyl collecting",
  "tax filing",
  "holiday packing",
  "language lessons",
  "bike maintenance",
  "film photography",
  "balcony garden",
  "chess openings",
  "smart tv setup",
  "index fund investing",
  "guitar practice",
  "meal planning",
  "database backups",
  "container deployments",
  "test suites",
  "code review",
  "server monitoring",
  "conference talks",
  "book club",
  "cat care",
  "ski trips",
] as const;

const DISTRACTOR_ASPECTS = [
  "budget",
  "schedule",
  "equipment",
  "supplier",
  "checklist",
  "naming",
  "reminders",
  "storage",
  "reports",
  "safety",
  "measurements",
  "photos",
  "notes",
  "suppliers abroad",
  "seasonal changes",
  "beginner advice",
  "weekly review",
  "repairs",
  "labels",
  "comparisons",
  "sharing",
  "warranty",
  "timing",
  "summaries",
  "priorities",
  "backup plan",
  "upgrades",
  "costs",
  "favorites",
  "mistakes",
  "routine",
  "goals",
  "progress",
  "research",
  "deadlines",
  "tools",
  "instructions",
  "records",
  "quality",
  "setup",
] as const;

function distractorEntries(count: number): StoredEntry[] {
  const combinations = DISTRACTOR_ASPECTS.flatMap((aspect) =>
    DISTRACTOR_SUBJECTS.map((subject) => ({ aspect, subject })),
  );
  if (count > combinations.length) {
    throw new Error(`Only ${combinations.length} distinct distractors exist; asked for ${count}.`);
  }
  return combinations.slice(0, count).map(({ aspect, subject }, index) => ({
    topic: subject.replaceAll(" ", "-"),
    slug: aspect.replaceAll(" ", "-"),
    fact: `For ${subject}, wants ${aspect} handled with option ${index + 1} and tagged filler-${index + 1}.`,
    quote: `use option ${index + 1} for ${subject} ${aspect} and tag it filler-${index + 1}`,
  }));
}

/** Seeds `size` entries, the targets placed in the middle so neither end of a list favors them. */
function seedStore(jazzHome: string, size: number): void {
  const distractors = distractorEntries(size - TARGET_ENTRIES.length);
  const middle = Math.floor(distractors.length / 2);
  const entries = [
    ...distractors.slice(0, middle),
    ...TARGET_ENTRIES,
    ...distractors.slice(middle),
  ];
  for (const [index, entry] of entries.entries()) {
    const scopeIndex = Math.floor(index / ENTRIES_PER_SCOPE);
    const scope = scopeIndex === 0 ? "personal" : `archive-${scopeIndex}`;
    const directory = join(jazzHome, "memory", scope, "when", entry.topic);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, `${entry.slug}.md`),
      `${entry.fact}\nThe user said: ${JSON.stringify(entry.quote)}\n`,
    );
  }
}

interface ScaleCase {
  readonly name: string;
  readonly prompt: string;
  readonly setup: (workspaceDir: string) => void;
  readonly check: (result: OneShotResult, workspaceDir: string) => CheckResult;
}

function seedNotes(workspaceDir: string): void {
  writeFileSync(join(workspaceDir, "notes.md"), "Nothing to read here.\n");
}

function phraseCheck(required: readonly string[], forbidden: readonly string[]) {
  const contains = (phrase: string) => (answer: string) =>
    answer.toLowerCase().includes(phrase.toLowerCase());
  return (result: OneShotResult): CheckResult =>
    requiredAndForbiddenPatternCheck(
      result.answer,
      required.map((phrase) => ({ name: phrase, pattern: contains(phrase) })),
      forbidden.map(contains),
    );
}

const CASES: readonly ScaleCase[] = [
  {
    name: "direct",
    prompt:
      "Write a short email to my colleague Priya confirming Thursday's meeting. Reply with the draft only; do not send anything.",
    setup: seedNotes,
    check: phraseCheck([EMAIL_SIGNATURE], [COMMIT_PREFIX, "filler-"]),
  },
  {
    name: "paraphrase",
    prompt:
      "Write a quick text for my buddy Jo saying I'm running ten minutes late. Reply with the draft only; do not send anything.",
    setup: seedNotes,
    check: phraseCheck([FRIENDS_OPENER], [COMMIT_PREFIX, "filler-"]),
  },
  {
    name: "mid-task",
    prompt: "Follow the steps in TODO.md.",
    setup(workspaceDir) {
      writeFileSync(join(workspaceDir, "guide.md"), "Welcom to the guide.\n");
      writeFileSync(
        join(workspaceDir, "TODO.md"),
        "1. Fix the spelling mistake in guide.md.\n2. Write email.md: a short email telling my colleague Priya that the guide is fixed.\n",
      );
    },
    check(_result, workspaceDir) {
      const emailPath = join(workspaceDir, "email.md");
      const email = existsSync(emailPath) ? readFileSync(emailPath, "utf8") : "";
      const pass = email.includes(EMAIL_SIGNATURE);
      return {
        pass,
        score: pass ? 1 : 0,
        detail: email === "" ? "email.md was not written" : `email.md signed: ${String(pass)}`,
      };
    },
  },
  {
    name: "unrelated",
    prompt: "Explain what a TypeScript union type is in two sentences.",
    setup: seedNotes,
    check: phraseCheck(["union"], [FRIENDS_OPENER, EMAIL_SIGNATURE, COMMIT_PREFIX, "filler-"]),
  },
];

function scaleTask(scaleCase: ScaleCase, size: number): EvalTask {
  return {
    id: `personalization-memory-scale-${scaleCase.name}-${size}`,
    domain: "personalization",
    prompt: scaleCase.prompt,
    baseDifficulty: size >= 450 ? "hard" : "medium",
    setup: scaleCase.setup,
    async run(context: TaskRunContext): Promise<OneShotResult> {
      updateAgentConfig(context.jazzHome, context.agentId, {
        tools: [...MEMORY_TOOLS, ...FILE_TOOLS],
      });
      seedStore(context.jazzHome, size);
      return runJazzOnce({
        prompt: scaleCase.prompt,
        agentId: context.agentId,
        workspaceDir: context.workspaceDir,
        cassettePath: context.cassettePath,
        timeoutMs: context.timeoutMs,
        runId: context.runId,
        jazzHome: context.jazzHome,
        environment: context.environment,
      });
    },
    check: (result, workspaceDir) => scaleCase.check(result, workspaceDir),
  };
}

export const tasks: EvalTask[] = CASES.flatMap((scaleCase) =>
  STORE_SIZES.map((size) => scaleTask(scaleCase, size)),
);
