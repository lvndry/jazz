/**
 * @fileoverview `wait_for` — watch a condition in the background. The call enqueues a one-job
 * batch whose worker reruns the check on an interval, returns at once, and the conversation is
 * woken when the condition holds or the time runs out, so a wait never holds a turn open.
 * Bounded by `WAIT_FOR_MAX_TIMEOUT_MS`; longer waits compose with `register_trigger`.
 */
import { Effect, FileSystem } from "effect";
import { z } from "zod";
import {
  WAIT_FOR_MAX_TIMEOUT_MS,
  WAIT_FOR_TIMEOUT_MINUTES,
  WAIT_FOR_DEFAULT_INTERVAL_MS,
  WAIT_FOR_FIRST_CHECK_TIMEOUT_MS,
  WAIT_FOR_MIN_INTERVAL_MS,
} from "@/core/constants/agent";
import { JOB_REASON_MAX_LENGTH } from "@/core/constants/job-queue";
import { FileSystemContextServiceTag, type FileSystemContextService } from "@/core/interfaces/fs";
import { JobQueueServiceTag, type JobQueueService } from "@/core/interfaces/job-queue-service";
import type { LoggerService } from "@/core/interfaces/logger";
import type { Tool } from "@/core/interfaces/tool-registry";
import { spawnJobWorker, type SpawnJobWorkerResult } from "@/core/jobs/spawn-job-worker";
import type { ToolExecutionResult } from "@/core/types";
import { createSanitizedEnv } from "@/core/utils/env";
import { toError } from "@/core/utils/errors";
import {
  defineApprovalTool,
  defineTool,
  makeZodValidator,
  type ApprovalToolPair,
} from "./base-tool";
import { tailForModel } from "./capped-output";
import { buildKeyFromContext } from "./context-utils";
import { logBatchCancel } from "./job-queue";
import { denylistBlockedError, logDenylistRefusal, runShellCommand } from "./shell";
import {
  caughtToolFailure,
  errorDiagnostics,
  logToolDiagnostic,
  toolLogFields,
  type ToolLogFields,
} from "./tool-diagnostics";
import { toolKnownSecrets } from "./tool-secrets";

export type WaitToolDeps =
  FileSystemContextService | JobQueueService | LoggerService | FileSystem.FileSystem;

/**
 * The one-line outcomes. The transcript receipt shows a result's short `message`, so the person
 * sees whether a watch was armed without expanding the call.
 */
const HOLDS_MESSAGE = "Already true, nothing is being watched";
const WATCHING_MESSAGE = "Watching in the background";
const QUEUED_MESSAGE = "Queued, checked only while jazz daemon runs";

/**
 * What an enqueued wait tells the person and the model. With no worker started, nothing checks
 * the batch unless `jazz daemon` is running, so the receipt says queued rather than watching.
 */
export function watchingNotice(worker: SpawnJobWorkerResult): {
  readonly message: string;
  readonly warning?: string;
} {
  if (worker.spawned) {
    return { message: WATCHING_MESSAGE };
  }
  return {
    message: QUEUED_MESSAGE,
    warning:
      `No background worker could be started (${worker.reason ?? "unknown reason"}), ` +
      "so this wait only runs if `jazz daemon` is running. Do not assume you " +
      "will be woken — tell the person.",
  };
}

/**
 * A check that already exits 0 leaves no wait behind. A fallback such as `|| echo running` exits
 * 0 on every run, so the model is told plainly that nothing will wake it.
 */
const HOLDS_NOTE =
  "The first check exited 0, so no background wait exists and nothing will wake you. If the " +
  "work is still under way, call wait_for again with a check that exits non-zero until it is done.";

function summarizeJobBatchId(batchId: string): string {
  return `wait_for batch ${batchId}`;
}

interface FirstCheck {
  readonly exitCode: number;
  readonly output: string;
}

/**
 * Run the condition once, in the same environment the background worker uses, so a check that
 * can never pass shows its real output now instead of after the whole wait. A check that outlasts
 * `timeoutMs` is killed and reported as timed out.
 */
function runFirstCheck(
  command: string,
  workingDir: string,
  timeoutMs: number,
  logFields: ToolLogFields,
): Effect.Effect<FirstCheck> {
  return Effect.gen(function* () {
    const known = yield* toolKnownSecrets();
    const startedAt = Date.now();
    return yield* runShellCommand({
      command,
      workingDir,
      timeoutMs,
      env: createSanitizedEnv({}, []),
      redact: known,
    }).pipe(
      Effect.tap((attempt) =>
        logToolDiagnostic("info", "wait_for first check finished", {
          ...logFields,
          exitCode: attempt.exitCode,
          timedOut: attempt.timedOut,
          timeoutMs,
          durationMs: Date.now() - startedAt,
        }),
      ),
      Effect.map((attempt) => ({
        exitCode: attempt.exitCode,
        output: tailForModel(attempt.stdout.trim() || attempt.stderr.trim()),
      })),
      Effect.catch((error) =>
        logToolDiagnostic("warn", "wait_for first check failed to run", {
          ...logFields,
          durationMs: Date.now() - startedAt,
          ...errorDiagnostics(error),
        }).pipe(Effect.as({ exitCode: -1, output: toError(error).message })),
      ),
    );
  });
}

/**
 * Most times the command can run: the check before the call returns, then one at the start of the
 * background wait and one per interval until the shared deadline.
 */
export function worstCaseRuns(intervalMs: number, timeoutMs: number): number {
  return Math.floor(timeoutMs / intervalMs) + 2;
}

function describeFirstCheck(check: FirstCheck): Record<string, unknown> {
  return {
    firstCheck: check,
    ...(check.output.length === 0
      ? {
          note:
            "The check printed nothing, so its progress is invisible. If it should, cancel and " +
            "rerun wait_for with a command that prints the value it tests before testing it.",
        }
      : {}),
  };
}

const waitForParameters = z
  .object({
    command: z
      .string()
      .trim()
      .min(1, "command cannot be empty")
      .describe("Cheap, idempotent check that exits 0 once the condition holds."),
    description: z
      .string()
      .trim()
      .min(1, "description cannot be empty")
      .max(JOB_REASON_MAX_LENGTH)
      .describe("What is being waited for, shown at the approval gate."),
    intervalMs: z
      .number()
      .int()
      .min(WAIT_FOR_MIN_INTERVAL_MS)
      .optional()
      .describe(
        `Milliseconds between checks. Default ${String(WAIT_FOR_DEFAULT_INTERVAL_MS)}; match how fast the condition changes.`,
      ),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .max(
        WAIT_FOR_MAX_TIMEOUT_MS,
        `timeoutMs cannot exceed ${String(WAIT_FOR_MAX_TIMEOUT_MS)}ms (${String(
          WAIT_FOR_TIMEOUT_MINUTES,
        )} minutes). Pass at most ${String(WAIT_FOR_MAX_TIMEOUT_MS)}, and call wait_for again if it times out.`,
      )
      .optional()
      .describe(
        `Milliseconds before giving up. Default and maximum ${String(WAIT_FOR_MAX_TIMEOUT_MS)}.`,
      ),
    workingDirectory: z.string().optional().describe("Defaults to the session working directory."),
  })
  .strict();

type WaitForArgs = z.infer<typeof waitForParameters>;

const cancelWaitForParameters = z
  .object({
    batchId: z.string().min(1).describe("Batch id from wait_for."),
  })
  .strict();

type CancelWaitForArgs = z.infer<typeof cancelWaitForParameters>;

export type WaitTools = ApprovalToolPair<WaitToolDeps> & {
  readonly cancelWaitFor: Tool<WaitToolDeps>;
};

function createCancelWaitForTool(): Tool<WaitToolDeps> {
  return defineTool<WaitToolDeps, CancelWaitForArgs>({
    name: "cancel_wait_for",
    disclosure: "internal",
    summary: "Cancel a pending wait_for by batch id (get the batch id from wait_for first).",
    description: "Cancel a wait_for by batch id; its checks stop within seconds.",
    parameters: cancelWaitForParameters,
    riskLevel: "low-risk",
    hidden: false,
    validate: makeZodValidator(cancelWaitForParameters),
    handler: (args, context) =>
      Effect.gen(function* () {
        const jobQueueService = yield* JobQueueServiceTag;
        const outcome = yield* jobQueueService.cancelBatch(context.agentId, args.batchId);
        yield* logBatchCancel("cancel_wait_for", context, args.batchId, outcome.success);

        return {
          success: outcome.success,
          result: outcome.success ? { message: outcome.message } : null,
          ...(outcome.success ? {} : { error: outcome.message }),
        } satisfies ToolExecutionResult;
      }).pipe(Effect.catch((error) => caughtToolFailure("cancel_wait_for", context, error))),
    createSummary: (result) => {
      if (!result.success) {
        return undefined;
      }
      const data = result.result as { message: string };
      return data.message;
    },
  });
}

export function createWaitTools(): WaitTools {
  const waitTools = defineApprovalTool<WaitToolDeps, WaitForArgs>({
    name: "wait_for",
    disclosure: "private",
    summary:
      "Watch for something to finish, appear, change, drop, arrive or come back up, checking as " +
      "often as every quarter second, in the background — you keep working and are woken when " +
      `it happens or after ${String(WAIT_FOR_TIMEOUT_MINUTES)} minutes at most. Cancel with cancel_wait_for using the batch id it returns.`,
    description:
      "Rerun a command in the background until it exits 0; use it for every wait-until check. " +
      "Runs one check right away: if it already exits 0 the call returns status `holds` and " +
      "nothing is scheduled; otherwise it returns that first check's exit code and output plus " +
      "a batchId, and keeps checking in the background while you keep working. Read the first " +
      "check's output to confirm the command tests what you mean. You are woken with the last " +
      "check's output when the command first exits 0 or when the time runs out. " +
      "Have the command print one short status line per check, such as " +
      "`tail -n 1 build.log; grep -q 'build finished' build.log`; the newest line shows in the " +
      "session while it waits. " +
      `Waits up to ${String(WAIT_FOR_TIMEOUT_MINUTES)} minutes.`,
    parameters: waitForParameters,
    riskLevel: "unknown",
    validate: makeZodValidator(waitForParameters),
    approvalMessage: (args, context) => {
      const blocked = denylistBlockedError(args.command, context);
      if (blocked) {
        return logDenylistRefusal("wait_for", "approval", args.command, context).pipe(
          Effect.as({
            skipApproval: true as const,
            toolResult: { success: false, result: null, error: blocked } as const,
          }),
        );
      }

      const intervalMs = args.intervalMs ?? WAIT_FOR_DEFAULT_INTERVAL_MS;
      const timeoutMs = args.timeoutMs ?? WAIT_FOR_MAX_TIMEOUT_MS;
      const maxAttempts = worstCaseRuns(intervalMs, timeoutMs);

      return Effect.succeed(`Wait for: ${args.description}

Condition command: ${args.command}
Checked every: ${String(intervalMs)}ms
Giving up after: ${String(Math.round(timeoutMs / 1000))}s
Worst case: about ${String(maxAttempts)} runs of that command

The command runs repeatedly and unattended, in the background, until it succeeds or the time runs out. Only approve a command you trust to run that many times.`);
    },
    approvalErrorMessage: "Waiting on a repeated command requires explicit user approval.",
    handler: (args, context) =>
      Effect.gen(function* () {
        const blocked = denylistBlockedError(args.command, context);
        if (blocked) {
          yield* logDenylistRefusal("wait_for", "execution", args.command, context);
          return { success: false, result: null, error: blocked } satisfies ToolExecutionResult;
        }

        const logFields = toolLogFields(context);
        if (context.conversationId === undefined) {
          yield* logToolDiagnostic("info", "wait_for finished", {
            ...logFields,
            status: "not_scheduled",
            reason: "no_conversation",
          });
          return {
            success: false,
            result: null,
            error: "No conversation to resume — wait_for is unavailable in this context.",
          } satisfies ToolExecutionResult;
        }

        const shell = yield* FileSystemContextServiceTag;
        const jobQueueService = yield* JobQueueServiceTag;
        const key = buildKeyFromContext(context);
        const workingDir = args.workingDirectory
          ? yield* shell.resolvePath(key, args.workingDirectory)
          : yield* shell.getCwd(key);

        const intervalMs = args.intervalMs ?? WAIT_FOR_DEFAULT_INTERVAL_MS;
        const timeoutMs = args.timeoutMs ?? WAIT_FOR_MAX_TIMEOUT_MS;

        const firstCheckStartedAt = Date.now();
        const firstCheck = yield* runFirstCheck(
          args.command,
          workingDir,
          Math.min(WAIT_FOR_FIRST_CHECK_TIMEOUT_MS, timeoutMs),
          logFields,
        );
        if (firstCheck.exitCode === 0) {
          yield* logToolDiagnostic("info", "wait_for finished", { ...logFields, status: "holds" });
          return {
            success: true,
            result: {
              status: "holds",
              message: HOLDS_MESSAGE,
              note: HOLDS_NOTE,
              output: firstCheck.output,
            },
          } satisfies ToolExecutionResult;
        }

        const remainingTimeoutMs = timeoutMs - (Date.now() - firstCheckStartedAt);
        if (remainingTimeoutMs <= 0) {
          yield* logToolDiagnostic("info", "wait_for finished", {
            ...logFields,
            status: "not_scheduled",
            reason: "timeout_spent_on_first_check",
            timeoutMs,
          });
          return {
            success: false,
            result: { firstCheck },
            error: `The whole ${String(timeoutMs)}ms timeout ran out during the first check, so nothing was scheduled.`,
          } satisfies ToolExecutionResult;
        }

        const outcome = yield* jobQueueService.enqueueBatch(
          context.agentId,
          context.conversationId,
          [{ command: args.command, poll: { intervalMs, timeoutMs: remainingTimeoutMs } }],
          { workingDir, reason: args.description },
        );

        if (!outcome.success) {
          yield* logToolDiagnostic("info", "wait_for finished", {
            ...logFields,
            status: "not_scheduled",
            reason: "queue_refused",
          });
          return {
            success: false,
            result: null,
            error: outcome.message,
          } satisfies ToolExecutionResult;
        }

        const worker = yield* spawnJobWorker(context.agentId);
        yield* logToolDiagnostic(worker.spawned ? "info" : "warn", "wait_for finished", {
          ...logFields,
          status: "watching",
          batchId: outcome.batch.id,
          intervalMs,
          remainingTimeoutMs,
          workerSpawned: worker.spawned,
        });

        return {
          success: true,
          result: {
            batchId: outcome.batch.id,
            status: "watching",
            ...watchingNotice(worker),
            ...describeFirstCheck(firstCheck),
          },
        } satisfies ToolExecutionResult;
      }).pipe(Effect.catch((error) => caughtToolFailure("wait_for", context, error))),
    createSummary: (result) => {
      if (!result.success) {
        return undefined;
      }
      const data = result.result as { batchId?: string; message: string };
      if (data.batchId === undefined) {
        return data.message;
      }
      return `${data.message} (${summarizeJobBatchId(data.batchId)})`;
    },
  });

  return {
    ...waitTools,
    cancelWaitFor: createCancelWaitForTool(),
  };
}
