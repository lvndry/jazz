/**
 * Guards the review gate workflow's trigger and checkout boundaries. GitHub blocks
 * `pull_request_target` on public repositories by default, so the gate runs on `pull_request`;
 * each job checks out the default branch so a pull request cannot change its own review limits.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";

interface WorkflowStep {
  readonly name: string;
  readonly uses?: string;
  readonly with?: Readonly<Record<string, unknown>>;
}

interface WorkflowJob {
  readonly if: string;
  readonly steps: readonly WorkflowStep[];
}

interface GateWorkflow {
  readonly on: Readonly<Record<string, unknown>>;
  readonly jobs: { readonly gate: WorkflowJob; readonly close: WorkflowJob };
}

const workflow = Bun.YAML.parse(
  readFileSync(new URL("../.github/workflows/jazz-review-gate.yml", import.meta.url), "utf8"),
) as GateWorkflow;

const sameRepositoryGuard = "github.event.pull_request.head.repo.full_name == github.repository";

describe("jazz-review-gate.yml", () => {
  test("triggers on pull_request only", () => {
    expect(Object.keys(workflow.on)).toEqual(["pull_request"]);
  });

  test.each(["gate", "close"] as const)(
    "%s job checks out the default branch without credentials",
    (jobName) => {
      const job = workflow.jobs[jobName];
      const checkouts = job.steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
      expect(checkouts).toHaveLength(1);
      expect(checkouts[0]?.with).toMatchObject({
        ref: "${{ github.event.repository.default_branch }}",
        "persist-credentials": false,
      });
    },
  );

  test.each(["gate", "close"] as const)("%s job skips fork pull requests", (jobName) => {
    expect(workflow.jobs[jobName].if).toContain(sameRepositoryGuard);
  });
});
