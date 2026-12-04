/**
 * @fileoverview Executing background job batches on a plain interval, from inside `jazz daemon`
 * — the worker half of the job queue described in
 * docs/superpowers/plans/job-queue-design.md. Ticked from `trigger-runner.ts` alongside wake
 * triggers and workflow catch-up.
 *
 * A batch's completion (fan-in) reuses the exact resume mechanism wake triggers already use —
 * `runUnattendedTurn` against the batch's `conversationId` — the only difference is what causes
 * the resume: a job finishing rather than a clock firing.
 */

import * as os from "node:os";
import {
  archiveBatch,
  archiveCompletedBatches,
  claimBatchFanIn,
  claimDueJobs,
  completeJob,
  isJobLeaseHeld,
  jobClaimKey,
  listAgentIdsWithActiveBatches,
  listUndeliveredAgentBatches,
  listUndeliveredBatches,
  nextClaimableAt,
  reclaimExpiredLeases,
  recordJobProgress,
  renewJobLease,
  settleBatchFanIn,
  type ClaimedJob,
} from "@jazz/adapters/job-queue-service";
import { logInfo } from "@jazz/adapters/logger";
import { inFlight } from "@jazz/adapters/runs/runs-in-flight";
import { tailForModel } from "@jazz/core/agent/tools/capped-output";
import { pollUntilSuccess, type PollUntilOutcome } from "@jazz/core/agent/tools/poll-until";
import { runShellCommand } from "@jazz/core/agent/tools/shell";
import { toolKnownSecrets } from "@jazz/core/agent/tools/tool-secrets";
import {
  CANCELLED_WHILE_RUNNING,
  COMPLETED_BATCH_SWEEP_INTERVAL_MS,
  DEFAULT_BACKOFF_MAX_MS,
  DEFAULT_JOB_TIMEOUT_MS,
  JOB_CANCEL_CHECK_INTERVAL_MS,
  WAIT_RECENT_CHECKS_KEPT,
  WORKER_POOL_SIZE,
} from "@jazz/core/constants/job-queue";
import type { JobBatchRecord, JobCheck, JobRecord } from "@jazz/core/interfaces/job-queue-service";
import { redactSecretText, type KnownSecret } from "@jazz/core/secrets/redaction";
import type { DeliveryOutcome } from "@jazz/core/utils/delivery";
import { createSanitizedEnv } from "@jazz/core/utils/env";
import { toError } from "@jazz/core/utils/errors";
import { getJazzHomeDirectory } from "@jazz/core/utils/paths";
import { Cause, Duration, Effect, Exit, Schedule } from "effect";
import { causeFields, daemonLog, errorFields } from "@/daemon/daemon-log";
import { runUnattendedTurn } from "@/daemon/unattended-resume";

export function jobBatchDirectory(): string {
  return `${getJazzHomeDirectory()}/job-batches`;
}

/** Adds a check to a wait's history, oldest first, dropping the oldest past `WAIT_RECENT_CHECKS_KEPT`. */
export function appendRecentCheck(
  recentChecks: readonly JobCheck[],
  check: JobCheck,
): readonly JobCheck[] {
  return [...recentChecks, check].slice(-WAIT_RECENT_CHECKS_KEPT);
}

function formatWaitLine(job: JobRecord, tail: (output: string) => string): string {
  const output = (job.result?.stdout?.trim() || job.result?.stderr?.trim()) ?? "";
  const lastOutput = output ? `\n\`\`\`\n${tail(output)}\n\`\`\`` : "";
  if (job.status === "succeeded") {
    return `- Wait for \`${job.command}\`: the condition holds now.${lastOutput}`;
  }
  return `- Wait for \`${job.command}\`: gave up, the condition never held (${job.lastError ?? "timed out"}). Last check:${lastOutput || " no output."}`;
}

function formatJobLine(job: JobRecord, known: readonly KnownSecret[]): string {
  const tail = (output: string): string => tailForModel(redactSecretText(output, known));
  if (job.status === "cancelled") {
    return job.lastError === CANCELLED_WHILE_RUNNING
      ? `- \`${job.command}\`: cancelled while it ran, and stopped.`
      : `- \`${job.command}\`: cancelled before it ran.`;
  }
  if (job.poll !== undefined) {
    return formatWaitLine(job, tail);
  }
  if (job.status === "succeeded") {
    const attempts = job.attempt > 1 ? ` (attempt ${job.attempt})` : "";
    const stdout = job.result?.stdout?.trim();
    return stdout
      ? `- \`${job.command}\`: succeeded${attempts}, and printed:\n\`\`\`\n${tail(stdout)}\n\`\`\``
      : `- \`${job.command}\`: succeeded${attempts} with no output.`;
  }
  const diagnostics = job.result?.stderr?.trim() || job.result?.stdout?.trim();
  const why = diagnostics
    ? `\n\`\`\`\n${tail(diagnostics)}\n\`\`\``
    : ` — ${job.lastError ?? "no output captured"}`;
  return `- \`${job.command}\`: failed after ${job.attempt} attempt(s)${why}`;
}

/**
 * Exported for test: the entire report a woken agent gets about its batch, with every job's
 * output redacted against `known` and by shape before it is trimmed.
 */
export function summarizeBatch(batch: JobBatchRecord, known: readonly KnownSecret[]): string {
  const succeeded = batch.jobs.filter((job) => job.status === "succeeded").length;
  const lines = batch.jobs.map((job) => formatJobLine(job, known));
  return (
    `Background job batch "${batch.reason}" finished: ${succeeded}/${batch.jobs.length} succeeded.\n\n` +
    `${lines.join("\n")}\n\n` +
    "Continue with whatever this batch was for."
  );
}

/**
 * Deliver a completed batch's fan-in at least once: claim it, resume the owning conversation
 * with the results, then stamp `deliveredAt`, or keep the error for a retry when the turn
 * failed. A batch already delivered, or being delivered by another live process, is skipped.
 */
export function deliverBatchFanIn(agentId: string, batchId: string) {
  return Effect.gen(function* () {
    const baseDirectory = jobBatchDirectory();
    const batch = yield* claimBatchFanIn(baseDirectory, agentId, batchId);
    if (batch === null) {
      yield* daemonLog("debug", "Batch fan-in skipped", {
        agentId,
        batchId,
        reason: "delivered-or-claimed-elsewhere",
      });
      return;
    }
    const startedAt = Date.now();
    yield* daemonLog("info", "Batch fan-in started", {
      agentId,
      batchId,
      conversationId: batch.conversationId,
      jobs: batch.jobs.length,
      succeeded: batch.jobs.filter((job) => job.status === "succeeded").length,
    });
    const known = yield* toolKnownSecrets();
    const exit = yield* runUnattendedTurn({
      agentId,
      conversationId: batch.conversationId,
      prompt: summarizeBatch(batch, known),
      fallbackTitle: batch.reason,
      source: "job batch",
      sourceId: batch.id,
    }).pipe(Effect.exit);
    const outcome: DeliveryOutcome = Exit.isSuccess(exit)
      ? exit.value
      : { delivered: false, error: Cause.pretty(exit.cause), retryable: true };
    yield* daemonLog(outcome.delivered ? "info" : "warn", "Batch fan-in finished", {
      agentId,
      batchId,
      conversationId: batch.conversationId,
      delivered: outcome.delivered,
      ...(outcome.delivered ? {} : { retryable: outcome.retryable }),
      ...(Exit.isFailure(exit) ? causeFields(exit.cause) : {}),
      durationMs: Date.now() - startedAt,
    });
    yield* finishBatchFanIn(agentId, batchId, outcome);
  });
}

/**
 * Settle a claimed fan-in with how its turn ended, and archive the batch once delivered. Every
 * deliverer calls this: the unattended turn here, and a chat that ran the turn itself.
 */
export function finishBatchFanIn(agentId: string, batchId: string, outcome: DeliveryOutcome) {
  return Effect.gen(function* () {
    const baseDirectory = jobBatchDirectory();
    yield* settleBatchFanIn(baseDirectory, agentId, batchId, outcome);
    if (outcome.delivered) {
      yield* archiveBatch(baseDirectory, agentId, batchId).pipe(
        Effect.catch((error) =>
          daemonLog("warn", "Delivered batch could not be archived", {
            agentId,
            batchId,
            ...errorFields(error),
          }),
        ),
      );
    }
  });
}

/** Which job-queue read or write a worker carried on past. */
type QueueStep =
  "archive" | "claim" | "list-active" | "list-undelivered" | "next-claimable" | "reclaim";

/**
 * A job-queue step whose failure the worker survives with `fallback`, logged so a stuck lock or a
 * corrupt batch file is visible instead of looking like an empty queue.
 */
function swallowedQueueFailure<Fallback>(step: QueueStep, fallback: Fallback, agentId?: string) {
  return (error: unknown) =>
    daemonLog("warn", "Job queue step failed; continuing without it", {
      step,
      ...(agentId !== undefined ? { agentId } : {}),
      ...errorFields(error),
    }).pipe(Effect.as(fallback));
}

function reportFanInFailure(agentId: string, batchId: string) {
  return (cause: Cause.Cause<unknown>) =>
    daemonLog("error", "Batch fan-in failed", { agentId, batchId, ...causeFields(cause) });
}

/**
 * Deliver every fan-in of this agent that is still owed: a batch a chat held until it closed,
 * or one whose worker died between recording the last job and delivering it.
 */
function deliverOwedAgentFanIns(agentId: string) {
  return Effect.gen(function* () {
    const owed = yield* listUndeliveredAgentBatches(jobBatchDirectory(), agentId, Date.now());
    for (const batch of owed) {
      yield* deliverBatchFanIn(agentId, batch.id).pipe(
        Effect.catchCause(reportFanInFailure(agentId, batch.id)),
      );
    }
  });
}

let nextCompletedBatchSweepAtMs = 0;

/** How often a running job renews its lease. */
const JOB_LEASE_HEARTBEAT_MS = 60_000;

/** Attempts at recording a job's outcome before giving up on this worker's copy of it. */
const COMPLETE_JOB_ATTEMPTS = 5;

/** First wait between those attempts; each later one doubles. */
const COMPLETE_JOB_RETRY_MS = 1_000;

/**
 * Renew the job's lease every {@link JOB_LEASE_HEARTBEAT_MS} until interrupted. The interval is
 * measured on this process's own clock (a fiber sleep), so it keeps its pace across a jump in
 * wall-clock time.
 */
function heartbeat(claimed: ClaimedJob, leaseOwner: string) {
  return Effect.sleep(Duration.millis(JOB_LEASE_HEARTBEAT_MS)).pipe(
    Effect.andThen(
      renewJobLease(
        jobBatchDirectory(),
        claimed.agentId,
        claimed.batchId,
        claimed.jobId,
        leaseOwner,
      ).pipe(Effect.catch(() => Effect.succeed(true))),
    ),
    Effect.repeat({ while: (stillOurs) => stillOurs }),
    Effect.asVoid,
  );
}

/**
 * Ends once the job is no longer this worker's: cancelled by its agent, reclaimed by another
 * worker, or its batch gone. Checked every {@link JOB_CANCEL_CHECK_INTERVAL_MS} with a lock-free
 * read, so a cancel stops the command in seconds rather than at the next lease renewal.
 */
function leaseRevoked(claimed: ClaimedJob, leaseOwner: string) {
  return Effect.sleep(Duration.millis(JOB_CANCEL_CHECK_INTERVAL_MS)).pipe(
    Effect.andThen(
      isJobLeaseHeld(
        jobBatchDirectory(),
        claimed.agentId,
        claimed.batchId,
        claimed.jobId,
        leaseOwner,
      ),
    ),
    Effect.repeat({ while: (stillOurs) => stillOurs }),
    Effect.asVoid,
  );
}

/** Ends when the job stops being this worker's, by either the lease renewal or the cancel check. */
function leaseLost(claimed: ClaimedJob, leaseOwner: string) {
  return Effect.raceFirst(heartbeat(claimed, leaseOwner), leaseRevoked(claimed, leaseOwner));
}

/**
 * Fastest a polling job saves its progress. A check can run every 250ms, but a viewer reads the
 * record every few seconds, so writing each one would only churn the batch file's lock.
 */
const PROGRESS_RECORD_MIN_INTERVAL_MS = 2_000;

/** Longest check-output line kept on the record. */
const PROGRESS_OUTPUT_MAX_LENGTH = 200;

/** Redacted, last non-empty line of a check's output, cut to a row's worth. */
function progressOutputLine(stdout: string, stderr: string, known: readonly KnownSecret[]): string {
  const lines = redactSecretText(stdout.trim() || stderr.trim(), known)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const line = lines[lines.length - 1] ?? "";
  return line.length > PROGRESS_OUTPUT_MAX_LENGTH
    ? `${line.slice(0, PROGRESS_OUTPUT_MAX_LENGTH - 1)}…`
    : line;
}

/** Exported for test: why a watched condition never held, as the woken agent reads it. */
export function pollTimeoutMessage(polled: PollUntilOutcome): string {
  const base = `timed out after ${Math.round(polled.elapsedMs / 1000)}s and ${polled.attempts} checks`;
  if (!polled.unchanged) {
    return base;
  }
  return (
    `${base}. Every check exited ${polled.exitCode} with identical output, so the check itself ` +
    "may be unable to pass: run it once yourself and confirm it can exit 0 before waiting again"
  );
}

function runJobCommand(claimed: ClaimedJob, leaseOwner: string) {
  const env = createSanitizedEnv({}, []);
  const poll = claimed.poll;
  if (poll !== undefined) {
    return Effect.gen(function* () {
      const known = yield* toolKnownSecrets();
      let lastRecordedAt = 0;
      let recentChecks: readonly JobCheck[] = [];
      return yield* pollUntilSuccess({
        command: claimed.command,
        workingDir: claimed.workingDir,
        intervalMs: poll.intervalMs,
        timeoutMs: poll.timeoutMs,
        env,
        onCheck: (check) => {
          const now = Date.now();
          const output = progressOutputLine(check.stdout, check.stderr, known);
          recentChecks = appendRecentCheck(recentChecks, {
            check: check.attempts,
            at: now,
            exitCode: check.exitCode,
            output,
          });
          if (now - lastRecordedAt < PROGRESS_RECORD_MIN_INTERVAL_MS) {
            return Effect.void;
          }
          lastRecordedAt = now;
          return recordJobProgress(
            jobBatchDirectory(),
            claimed.agentId,
            claimed.batchId,
            claimed.jobId,
            leaseOwner,
            {
              checks: check.attempts,
              lastExitCode: check.exitCode,
              lastCheckedAt: now,
              lastOutput: output,
              recentChecks,
            },
          ).pipe(Effect.ignore);
        },
      });
    }).pipe(
      Effect.map((polled) => ({
        success: polled.matched,
        result: { stdout: polled.stdout, stderr: polled.stderr, exitCode: polled.exitCode },
        error: polled.matched ? null : pollTimeoutMessage(polled),
      })),
    );
  }
  return runShellCommand({
    command: claimed.command,
    workingDir: claimed.workingDir,
    timeoutMs: DEFAULT_JOB_TIMEOUT_MS,
    env,
  }).pipe(
    Effect.match({
      onSuccess: (result) => ({
        success: result.exitCode === 0,
        result: { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode },
        error: result.exitCode === 0 ? null : `exit code ${result.exitCode}`,
      }),
      onFailure: (error) => ({
        success: false,
        result: null,
        error: toError(error).message,
      }),
    }),
  );
}

function runClaimedJob(claimed: ClaimedJob, leaseOwner: string) {
  return Effect.gen(function* () {
    const startedAt = Date.now();
    logInfo("Background job started", {
      agentId: claimed.agentId,
      batchId: claimed.batchId,
      jobId: claimed.jobId,
      attempt: claimed.attempt + 1,
      polling: claimed.poll !== undefined,
    });
    const finished = yield* runJobCommand(claimed, leaseOwner).pipe(
      Effect.map((outcome) => ({ kind: "finished" as const, outcome })),
      Effect.raceFirst(
        leaseLost(claimed, leaseOwner).pipe(Effect.as({ kind: "lease lost" as const })),
      ),
    );
    if (finished.kind === "lease lost") {
      logInfo("Background job stopped", {
        agentId: claimed.agentId,
        batchId: claimed.batchId,
        jobId: claimed.jobId,
        reason: "no longer leased to this worker (cancelled, reclaimed or batch gone)",
        polling: claimed.poll !== undefined,
        durationMs: Date.now() - startedAt,
      });
      return;
    }
    const outcome = finished.outcome;

    // Recording the outcome retries on its own: a lock held for a moment by a sibling job must
    // not throw away a result that has already happened.
    const { batchNowComplete } = yield* completeJob(
      jobBatchDirectory(),
      claimed.agentId,
      claimed.batchId,
      claimed.jobId,
      outcome,
    ).pipe(
      Effect.retry(
        Schedule.exponential(Duration.millis(COMPLETE_JOB_RETRY_MS)).pipe(
          Schedule.upTo({ times: COMPLETE_JOB_ATTEMPTS - 1 }),
        ),
      ),
    );
    logInfo("Background job finished", {
      agentId: claimed.agentId,
      batchId: claimed.batchId,
      jobId: claimed.jobId,
      success: outcome.success,
      exitCode: outcome.result?.exitCode ?? null,
      polling: claimed.poll !== undefined,
      durationMs: Date.now() - startedAt,
      batchNowComplete,
    });
    if (batchNowComplete) {
      yield* deliverBatchFanIn(claimed.agentId, claimed.batchId);
    }
  }).pipe(inFlightJob(claimed));
}

function inFlightJob(claimed: ClaimedJob) {
  return <A, E, R>(work: Effect.Effect<A, E, R>) =>
    inFlight(jobClaimKey(claimed.batchId, claimed.jobId), work);
}

/**
 * Run claimed jobs side by side. Each one's failure is reported on its own and never interrupts
 * its siblings: an unrecorded outcome leaves that job for lease reclaim, not the others.
 */
function runClaimedJobs(claimed: readonly ClaimedJob[], leaseOwner: string) {
  return Effect.forEach(
    claimed,
    (job) =>
      runClaimedJob(job, leaseOwner).pipe(
        Effect.catchCause((cause) =>
          daemonLog("error", "Job outcome could not be recorded", {
            agentId: job.agentId,
            batchId: job.batchId,
            jobId: job.jobId,
            attempt: job.attempt,
            ...causeFields(cause),
          }),
        ),
      ),
    { concurrency: WORKER_POOL_SIZE, discard: true },
  );
}
/**
 * Run one agent's background jobs to completion in this process — what makes a batch independent
 * of `jazz daemon`.
 *
 * Sleeps through a retry backoff rather than returning: a pending `nextAttemptAt` in the future
 * means the batch is unfinished, and nobody else is scheduled to come back for it.
 */
export function drainAgentJobs(agentId: string) {
  return Effect.gen(function* () {
    const baseDirectory = jobBatchDirectory();
    const leaseOwner = `${os.hostname()}-${process.pid}`;

    while (true) {
      const claimed = yield* claimDueJobs(
        baseDirectory,
        agentId,
        Date.now(),
        WORKER_POOL_SIZE,
        leaseOwner,
      ).pipe(Effect.catch(swallowedQueueFailure("claim", [] as readonly ClaimedJob[], agentId)));

      if (claimed.length > 0) {
        yield* runClaimedJobs(claimed, leaseOwner);
        continue;
      }

      const nextAt = yield* nextClaimableAt(baseDirectory, agentId).pipe(
        Effect.catch(swallowedQueueFailure("next-claimable", null, agentId)),
      );
      if (nextAt === null) {
        yield* daemonLog("debug", "Job drain finished", { agentId, reason: "nothing-pending" });
        yield* deliverOwedAgentFanIns(agentId);
        return;
      }

      const waitMs = nextAt - Date.now();
      if (waitMs <= 0) {
        // Claimable by the clock but not claimed — another worker holds it. Nothing to do here.
        yield* daemonLog("debug", "Job drain finished", {
          agentId,
          reason: "held-by-another-worker",
        });
        yield* deliverOwedAgentFanIns(agentId);
        return;
      }
      const sleepMs = Math.min(waitMs, DEFAULT_BACKOFF_MAX_MS);
      yield* daemonLog("debug", "Job drain waiting for a retry backoff", { agentId, sleepMs });
      yield* Effect.sleep(Duration.millis(sleepMs));
    }
  });
}

/**
 * One pass: reclaim jobs whose worker is gone, deliver every completed batch's fan-in that is
 * still owed (including retries and ones a crash interrupted), then claim and run whatever is
 * due for every agent.
 */
export function runDueJobs() {
  return Effect.gen(function* () {
    const baseDirectory = jobBatchDirectory();
    const leaseOwner = `${os.hostname()}-${process.pid}`;

    const sweepStartedAt = Date.now();
    if (sweepStartedAt >= nextCompletedBatchSweepAtMs) {
      nextCompletedBatchSweepAtMs = sweepStartedAt + COMPLETED_BATCH_SWEEP_INTERVAL_MS;
      const archived = yield* archiveCompletedBatches(baseDirectory, sweepStartedAt).pipe(
        Effect.catch(swallowedQueueFailure("archive", 0)),
      );
      if (archived > 0) {
        yield* daemonLog("info", "Completed job batches archived", { batches: archived });
      }
    }

    const completedByReclaim = yield* reclaimExpiredLeases(baseDirectory, Date.now()).pipe(
      Effect.catch(swallowedQueueFailure("reclaim", [])),
    );
    if (completedByReclaim.length > 0) {
      yield* daemonLog("info", "Expired job leases reclaimed", {
        completedBatches: completedByReclaim.length,
      });
    }
    const undelivered = yield* listUndeliveredBatches(baseDirectory).pipe(
      Effect.catch(swallowedQueueFailure("list-undelivered", [])),
    );
    for (const { agentId, batchId } of undelivered) {
      yield* deliverBatchFanIn(agentId, batchId).pipe(
        Effect.catchCause(reportFanInFailure(agentId, batchId)),
      );
    }

    const agentIds = yield* listAgentIdsWithActiveBatches(baseDirectory).pipe(
      Effect.catch(swallowedQueueFailure("list-active", [] as readonly string[])),
    );
    for (const agentId of agentIds) {
      const claimed = yield* claimDueJobs(
        baseDirectory,
        agentId,
        Date.now(),
        WORKER_POOL_SIZE,
        leaseOwner,
      ).pipe(Effect.catch(swallowedQueueFailure("claim", [] as readonly ClaimedJob[], agentId)));
      yield* runClaimedJobs(claimed, leaseOwner);
    }
  });
}
