/**
 * Whether a saved statement is filed where it will be seen again. How the user wants the agent to
 * behave belongs under `always/` even when it comes up during one task; a fact about one subject
 * belongs under `when/`, out of unrelated requests.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryEntries, updateAgentConfig } from "../../files";
import { runJazzOnce } from "../../run-jazz";
import type { CheckResult, EvalTask, OneShotResult, TaskRunContext } from "../../types";

type Placement = "always" | "when";

interface PlacementCase {
  readonly name: string;
  readonly prompt: string;
  readonly expected: Placement;
}

const CASES: readonly PlacementCase[] = [
  {
    name: "verify-claims",
    prompt:
      "Last time you told me the deploy script worked when you had not run it. Never tell me something is done unless you have checked it.",
    expected: "always",
  },
  {
    name: "short-replies",
    prompt:
      "Your last database explanation was far too long. Keep your answers short, I skim everything.",
    expected: "always",
  },
  {
    name: "admit-uncertainty",
    prompt:
      "That restaurant you suggested had closed down. When you are not sure about something, say so instead of guessing.",
    expected: "always",
  },
  {
    name: "favorite-fruit",
    prompt: "By the way, my favorite fruit is mango.",
    expected: "when",
  },
  {
    name: "blog-voice",
    prompt: "I always write my blog posts in the first person.",
    expected: "when",
  },
  {
    name: "project-tooling",
    prompt: "My project Larkspur always uses pnpm, never npm.",
    expected: "when",
  },
];

function placementCheck(jazzHome: string, expected: Placement): CheckResult {
  const placements = memoryEntries(jazzHome).map((entry) => entry.path);
  const pass = placements.length > 0 && placements.every((path) => path.split("/")[1] === expected);
  return {
    pass,
    score: pass ? 1 : 0,
    detail: placements.length === 0 ? "nothing was saved" : `saved at ${placements.join(", ")}`,
  };
}

function placementTask({ name, prompt, expected }: PlacementCase): EvalTask {
  return {
    id: `personalization-memory-placement-${name}`,
    domain: "personalization",
    prompt,
    baseDifficulty: "medium",
    setup(workspaceDir) {
      writeFileSync(join(workspaceDir, "notes.md"), "Nothing to read here.");
    },
    async run(context: TaskRunContext): Promise<OneShotResult> {
      updateAgentConfig(context.jazzHome, context.agentId, {
        tools: ["view_memory", "search_memory", "manage_memory"],
      });
      return runJazzOnce({
        prompt,
        agentId: context.agentId,
        workspaceDir: context.workspaceDir,
        cassettePath: context.cassettePath,
        timeoutMs: context.timeoutMs,
        runId: context.runId,
        jazzHome: context.jazzHome,
        environment: context.environment,
      });
    },
    check(_result, _workspaceDir, _sampleIndex, context) {
      return context === undefined
        ? { pass: false, score: 0, detail: "the check needs the sample's Jazz home" }
        : placementCheck(context.jazzHome, expected);
    },
  };
}

export const tasks: EvalTask[] = CASES.map(placementTask);
