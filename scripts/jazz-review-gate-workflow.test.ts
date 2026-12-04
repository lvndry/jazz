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
  readonly permissions?: unknown;
  readonly steps: readonly WorkflowStep[];
}

interface GateWorkflow {
  readonly on: Readonly<Record<string, { readonly types: readonly string[] }>>;
  readonly permissions: Readonly<Record<string, string>>;
  readonly jobs: { readonly gate: WorkflowJob; readonly close: WorkflowJob };
}

const workflow = Bun.YAML.parse(
  readFileSync(new URL("../.github/workflows/jazz-review-gate.yml", import.meta.url), "utf8"),
) as GateWorkflow;

const sameRepositoryGuard = "github.event.pull_request.head.repo.full_name == github.repository";

/**
 * Full job conditions, compared exactly after collapsing whitespace: a substring check would still
 * pass if an `||` branch let fork or bot events through.
 */
const expectedJobConditions = {
  gate: [
    "github.event.action != 'closed'",
    "github.event.pull_request.draft == false",
    sameRepositoryGuard,
    "github.event.sender.type != 'Bot'",
  ].join(" && "),
  close: `github.event.action == 'closed' && ${sameRepositoryGuard}`,
} as const;

function canonicalExpression(expression: string): string {
  return expression.trim().replace(/\s+/g, " ");
}

describe("jazz-review-gate.yml", () => {
  test("triggers on pull_request only, for every activity the gate and close jobs handle", () => {
    expect(Object.keys(workflow.on)).toEqual(["pull_request"]);
    expect(Object.keys(workflow.on["pull_request"] ?? {})).toEqual(["types"]);
    expect([...(workflow.on["pull_request"]?.types ?? [])].sort()).toEqual([
      "closed",
      "opened",
      "ready_for_review",
      "reopened",
      "synchronize",
    ]);
  });

  test("has only the gate and close jobs", () => {
    expect(Object.keys(workflow.jobs).sort()).toEqual(["close", "gate"]);
  });

  test("grants the token only what dispatching and cancelling reviews needs", () => {
    expect(workflow.permissions).toEqual({
      contents: "read",
      actions: "write",
      "pull-requests": "write",
      issues: "write",
    });
    expect(workflow.jobs.gate.permissions).toBeUndefined();
    expect(workflow.jobs.close.permissions).toBeUndefined();
  });

  test.each(["gate", "close"] as const)(
    "%s job checks out the default branch without credentials",
    (jobName) => {
      const job = workflow.jobs[jobName];
      const checkouts = job.steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
      expect(checkouts).toHaveLength(1);
      expect(checkouts[0]?.with).toEqual({
        ref: "${{ github.event.repository.default_branch }}",
        "persist-credentials": false,
      });
    },
  );

  test.each(["gate", "close"] as const)(
    "%s job runs only for same-repository pull requests",
    (jobName) => {
      expect(canonicalExpression(workflow.jobs[jobName].if)).toBe(expectedJobConditions[jobName]);
    },
  );
});
