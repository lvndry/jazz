import { Effect, FileSystem } from "effect";
import { z } from "zod";
import {
  DEFAULT_MAX_ATTEMPTS,
  JOB_COMMAND_MAX_LENGTH,
  JOB_REASON_MAX_LENGTH,
  JOB_TIMEOUT_MINUTES,
  MAX_CONCURRENCY_CAP,
  MAX_JOBS_PER_BATCH,
  MAX_MAX_ATTEMPTS,
} from "@/core/constants/job-queue";
import { FileSystemContextServiceTag, type FileSystemContextService } from "@/core/interfaces/fs";
import type { JobBatchRecord, JobQueueService } from "@/core/interfaces/job-queue-service";
import { JobQueueServiceTag } from "@/core/interfaces/job-queue-service";
import type { Tool } from "@/core/interfaces/tool-registry";
import { spawnJobWorker } from "@/core/jobs/spawn-job-worker";
import { redactSecretText, type KnownSecret } from "@/core/secrets/redaction";
import type { ToolExecutionContext, ToolExecutionResult } from "@/core/types/tools";
import { defineApprovalTool, defineTool, makeZodValidator } from "./base-tool";
import { tailForModel } from "./capped-output";
import { buildKeyFromContext } from "./context-utils";
import { denylistBlockedError, logDenylistRefusal } from "./shell";
import { caughtToolFailure, logToolDiagnostic, toolLogFields } from "./tool-diagnostics";
import { toolKnownSecrets } from "./tool-secrets";

type JobQueueToolDeps = JobQueueService | FileSystemContextService | FileSystem.FileSystem;

function summarizeJobStatuses(batch: JobBatchRecord): {
  succeeded: number;
  failed: number;
  pending: number;
  running: number;
  cancelled: number;
} {
  const counts = { succeeded: 0, failed: 0, pending: 0, running: 0, cancelled: 0 };
  for (const job of batch.jobs) {
    counts[job.status]++;
  }
  return counts;
}

/** The end of a job's output, redacted whole before it is cut so no secret is split. */
function tailOutput(output: string | undefined, known: readonly KnownSecret[]): string | null {
  const trimmed = output?.trim();
  if (!trimmed) {
    return null;
  }
  return tailForModel(redactSecretText(trimmed, known));
}

function formatBatchSummary(batch: JobBatchRecord, known: readonly KnownSecret[]) {
  const counts = summarizeJobStatuses(batch);
  return {
    batchId: batch.id,
    reason: batch.reason,
    concurrencyCap: batch.concurrencyCap,
    createdAt: new Date(batch.createdAt).toISOString(),
    completedAt: batch.completedAt !== null ? new Date(batch.completedAt).toISOString() : null,
    jobCount: batch.jobs.length,
    counts,
    jobs: batch.jobs.map((job) => ({
      id: job.id,
      command: job.command,
      status: job.status,
      attempt: job.attempt,
      maxAttempts: job.maxAttempts,
      exitCode: job.result?.exitCode ?? null,
      lastError: job.lastError,
      stdout: tailOutput(job.result?.stdout, known),
      stderr: tailOutput(job.result?.stderr, known),
    })),
  };
}

/**
 * Record a cancel request. The batch id is model-supplied, so it is logged only once the queue
 * has matched it to a real batch.
 */
export function logBatchCancel(
  toolName: string,
  context: Pick<ToolExecutionContext, "agentId" | "conversationId" | "toolCallId">,
  batchId: string,
  cancelled: boolean,
): Effect.Effect<void> {
  return logToolDiagnostic("info", "Background job batch cancel", {
    toolName,
    ...toolLogFields(context),
    cancelled,
    ...(cancelled ? { batchId } : { reason: "not_cancellable" }),
  });
}

const enqueueBatchParameters = z
  .object({
    jobs: z
      .array(
        z.object({
          command: z.string().min(1).max(JOB_COMMAND_MAX_LENGTH).describe("Shell command to run."),
        }),
      )
      .min(1)
      .max(MAX_JOBS_PER_BATCH)
      .describe("Independent commands; each becomes its own retried job."),
    concurrencyCap: z
      .number()
      .int()
      .min(1)
      .max(MAX_CONCURRENCY_CAP)
      .optional()
      .describe(`Jobs running at once across the batch (default 3, max ${MAX_CONCURRENCY_CAP}).`),
    maxAttempts: z
      .number()
      .int()
      .min(1)
      .max(MAX_MAX_ATTEMPTS)
      .optional()
      .describe(`Attempts per job, with exponential backoff (default 1, max ${MAX_MAX_ATTEMPTS}).`),
    reason: z
      .string()
      .min(1)
      .max(JOB_REASON_MAX_LENGTH)
      .describe("What this batch is for; shown to the person in list_background_jobs."),
  })
  .strict();

type EnqueueBatchArgs = z.infer<typeof enqueueBatchParameters>;

export function createJobQueueTools(): {
  readonly enqueueBatch: ReturnType<typeof defineApprovalTool<JobQueueToolDeps, EnqueueBatchArgs>>;
  readonly listJobs: Tool<JobQueueToolDeps>;
  readonly cancelBatch: Tool<JobQueueToolDeps>;
} {
  const enqueueBatch = defineApprovalTool<JobQueueToolDeps, EnqueueBatchArgs>({
    name: "run_background_jobs",
    disclosure: "private",
    summary:
      "Run shell commands in the background and get woken with what they printed — monitor or " +
      "watch something until it finishes, poll a log, a page, a price or a repo for changes, " +
      "run the same check across several targets. Each job is capped at " +
      `${JOB_TIMEOUT_MINUTES} minutes.`,

    description:
      "Run independent shell commands in the background while you keep working. Returns a batchId at once; you are woken with each job's status and output when every job finishes or exhausts its retries. Call list_background_jobs only when the user asks for progress. Put commands that depend on each other's output in one job.\n\n" +
      `Each job is killed at ${JOB_TIMEOUT_MINUTES} minutes: bound long-running commands ` +
      "(`timeout 60 tail -f app.log`).",
    parameters: enqueueBatchParameters,
    riskLevel: "unknown",
    validate: makeZodValidator(enqueueBatchParameters),
    approvalMessage: (args, context) => {
      for (const job of args.jobs) {
        const blocked = denylistBlockedError(job.command, context);
        if (blocked) {
          return logDenylistRefusal("run_background_jobs", "approval", job.command, context).pipe(
            Effect.as({
              skipApproval: true as const,
              toolResult: { success: false, result: null, error: blocked } as const,
            }),
          );
        }
      }

      const commandList = args.jobs.map((job, index) => `${index + 1}. ${job.command}`).join("\n");
      return Effect.succeed(`Background job batch: ${args.reason}

${commandList}

Concurrency cap: ${args.concurrencyCap ?? 3}
Max attempts per job: ${args.maxAttempts ?? 1}

These commands will run unattended, without further approval, until every job finishes. Only approve commands you trust.`);
    },
    approvalErrorMessage:
      "Running a background job batch requires explicit user approval for security reasons.",
    handler: (args, context) =>
      Effect.gen(function* () {
        if (context.conversationId === undefined) {
          yield* logToolDiagnostic("info", "Background job batch not enqueued", {
            ...toolLogFields(context),
            reason: "no_conversation",
          });
          return {
            success: false,
            result: null,
            error:
              "No conversation to resume — run_background_jobs is unavailable in this context.",
          } satisfies ToolExecutionResult;
        }

        for (const job of args.jobs) {
          const blocked = denylistBlockedError(job.command, context);
          if (blocked) {
            return { success: false, result: null, error: blocked } satisfies ToolExecutionResult;
          }
        }

        const jobQueueService = yield* JobQueueServiceTag;
        const shell = yield* FileSystemContextServiceTag;
        const workingDir = yield* shell.getCwd(buildKeyFromContext(context));

        const outcome = yield* jobQueueService.enqueueBatch(
          context.agentId,
          context.conversationId,
          args.jobs,
          {
            workingDir,
            reason: args.reason,
            ...(args.concurrencyCap !== undefined ? { concurrencyCap: args.concurrencyCap } : {}),
            ...(args.maxAttempts !== undefined ? { maxAttempts: args.maxAttempts } : {}),
          },
        );

        if (!outcome.success) {
          yield* logToolDiagnostic("info", "Background job batch not enqueued", {
            ...toolLogFields(context),
            reason: "queue_refused",
            jobCount: args.jobs.length,
          });
          return {
            success: false,
            result: null,
            error: outcome.message,
          } satisfies ToolExecutionResult;
        }

        // Start the worker here rather than leaving the batch for a daemon that may not be
        // running. Without this the tool returned a batch id, the person approved unattended
        // execution, and then nothing ran and nothing woke them.
        const worker = yield* spawnJobWorker(context.agentId);
        yield* logToolDiagnostic(
          worker.spawned ? "info" : "warn",
          "Background job batch enqueued",
          {
            ...toolLogFields(context),
            batchId: outcome.batch.id,
            jobCount: outcome.batch.jobs.length,
            concurrencyCap: outcome.batch.concurrencyCap,
            maxAttempts: args.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
            workerSpawned: worker.spawned,
          },
        );

        return {
          success: true,
          result: {
            batchId: outcome.batch.id,
            jobCount: outcome.batch.jobs.length,
            // Said out loud when it fails, because the failure is invisible otherwise: the batch
            // is enqueued either way, but without a worker it only runs if `jazz daemon` happens
            // to be running, and waiting silently for a wake-up that never comes is the worst
            // available outcome.
            ...(worker.spawned
              ? {}
              : {
                  warning:
                    `No background worker could be started (${worker.reason ?? "unknown reason"}), ` +
                    "so these jobs will only run if `jazz daemon` is running. Do not assume you " +
                    "will be woken with the results — tell the person, and consider running the " +
                    "commands directly instead.",
                }),
          },
        } satisfies ToolExecutionResult;
      }).pipe(Effect.catch((error) => caughtToolFailure("run_background_jobs", context, error))),
    createSummary: (result) => {
      if (!result.success) {
        return undefined;
      }
      const data = result.result as { batchId: string; jobCount: number };
      return `Enqueued batch ${data.batchId} (${data.jobCount} jobs)`;
    },
  });

  const listJobsParameters = z
    .object({
      batchId: z
        .string()
        .min(1)
        .optional()
        .describe("Batch id from run_background_jobs; omit for all active batches."),
    })
    .strict();

  const listJobs = defineTool<JobQueueToolDeps, z.infer<typeof listJobsParameters>>({
    name: "list_background_jobs",
    disclosure: "internal",
    summary:
      "Check on background jobs already started: each batch's progress, every job's status, and " +
      "the output it printed.",
    description: "List this agent's job batches with each job's status and output.",
    parameters: listJobsParameters,
    riskLevel: "read-only",
    validate: makeZodValidator(listJobsParameters),
    handler: (args, context) =>
      Effect.gen(function* () {
        const jobQueueService = yield* JobQueueServiceTag;
        const known = yield* toolKnownSecrets();

        if (args.batchId !== undefined) {
          const batch = yield* jobQueueService.getBatch(context.agentId, args.batchId);
          if (batch === null) {
            yield* logToolDiagnostic("info", "Background job batch not found", {
              ...toolLogFields(context),
            });
            return {
              success: false,
              result: null,
              error: `No job batch found with id "${args.batchId}".`,
            } satisfies ToolExecutionResult;
          }
          return {
            success: true,
            result: { batches: [formatBatchSummary(batch, known)] },
          } satisfies ToolExecutionResult;
        }

        const batches = yield* jobQueueService.listActiveBatches(context.agentId);
        return {
          success: true,
          result: { batches: batches.map((batch) => formatBatchSummary(batch, known)) },
        } satisfies ToolExecutionResult;
      }).pipe(Effect.catch((error) => caughtToolFailure("list_background_jobs", context, error))),
    createSummary: (result) => {
      if (!result.success) {
        return undefined;
      }
      const data = result.result as { batches: readonly unknown[] };
      return `Listed job batches (${data.batches.length})`;
    },
  });

  const cancelBatchParameters = z
    .object({
      batchId: z.string().min(1).describe("Batch id from list_background_jobs."),
    })
    .strict();

  const cancelBatch = defineTool<JobQueueToolDeps, z.infer<typeof cancelBatchParameters>>({
    name: "cancel_background_jobs",
    disclosure: "internal",
    summary:
      "Cancel a job batch's pending jobs by id (get the id from list_background_jobs first).",
    description: "Cancel a job batch by id: pending jobs never start and running jobs are stopped.",
    parameters: cancelBatchParameters,
    riskLevel: "low-risk",
    validate: makeZodValidator(cancelBatchParameters),
    handler: (args, context) =>
      Effect.gen(function* () {
        const jobQueueService = yield* JobQueueServiceTag;
        const outcome = yield* jobQueueService.cancelBatch(context.agentId, args.batchId);
        yield* logBatchCancel("cancel_background_jobs", context, args.batchId, outcome.success);
        return {
          success: outcome.success,
          result: outcome.success ? { message: outcome.message } : null,
          ...(outcome.success ? {} : { error: outcome.message }),
        } satisfies ToolExecutionResult;
      }).pipe(Effect.catch((error) => caughtToolFailure("cancel_background_jobs", context, error))),
    createSummary: (result) => {
      if (!result.success) {
        return undefined;
      }
      const data = result.result as { message: string };
      return data.message;
    },
  });

  return { enqueueBatch, listJobs, cancelBatch };
}
