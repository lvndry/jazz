/**
 * Implements `JobQueueService`: fan-out/fan-in background job batches persisted as one
 * lock-guarded JSON file per batch, under `<agentId>/<batchId>.json`, using the same
 * directory-mutex (`withLock`) and atomic-write (`writeFileStringAtomic`) primitives as
 * `WakeTriggerServiceImpl`. A batch's completion is fanned in and resumed the same way a wake
 * trigger fires — see `packages/daemon/src/job-worker.ts` and `trigger-runner.ts`.
 *
 * Two families of exports live here:
 * - the `JobQueueService` methods (`enqueueBatch`, `getBatch`, `listActiveBatches`,
 *   `cancelBatch`), called from tools inside a live agent run
 * - free functions used only by the daemon's worker loop (`claimDueJobs`, `completeJob`,
 *   `reclaimExpiredLeases`, `listAgentIdsWithActiveBatches`, `archiveBatch`,
 *   `archiveCompletedBatches`). These never run inside a tool call, so they aren't part of
 *   the service interface
 *
 * Only active batches stay in `<agentId>/`. Once a batch's fan-in delivery is acknowledged, the
 * worker moves it to `.archive/<agentId>/`, where `getBatch` still finds it for
 * `ARCHIVED_BATCH_RETENTION_MS` before it is deleted. That keeps the daemon's 5-second tick,
 * which reads every batch file in the active directories, proportional to the work in
 * flight rather than to every batch ever run.
 */

import * as nodeFs from "node:fs/promises";
import * as path from "node:path";
import {
  ARCHIVED_BATCH_RETENTION_MS,
  CANCELLED_WHILE_RUNNING,
  COMPLETED_BATCH_ARCHIVE_GRACE_MS,
  DEFAULT_BACKOFF_INITIAL_MS,
  DEFAULT_BACKOFF_MAX_MS,
  DEFAULT_CONCURRENCY_CAP,
  DEFAULT_MAX_ATTEMPTS,
  JOB_COMMAND_MAX_LENGTH,
  JOB_LEASE_TIMEOUT_MS,
  JOB_REASON_MAX_LENGTH,
  MAX_ACTIVE_BATCHES_PER_AGENT,
  MAX_CONCURRENCY_CAP,
  MAX_JOBS_PER_BATCH,
  MAX_MAX_ATTEMPTS,
} from "@jazz/core/constants/job-queue";
import type {
  CancelBatchOutcome,
  EnqueueBatchJobInput,
  EnqueueBatchOptions,
  EnqueueBatchOutcome,
  JobBatchRecord,
  JobPollSpec,
  JobProgress,
  JobQueueService,
  JobRecord,
} from "@jazz/core/interfaces/job-queue-service";
import { JobBatchRecordSchema, JobQueueServiceTag } from "@jazz/core/interfaces/job-queue-service";
import {
  claimDelivery,
  type DeliveryOutcome,
  type DeliveryState,
  isClaimable,
  settleDelivery,
} from "@jazz/core/utils/delivery";
import { toError } from "@jazz/core/utils/errors";
import { getJazzHomeDirectory } from "@jazz/core/utils/paths";
import { stateDirectoryMode } from "@jazz/core/utils/private-mode";
import { currentProcessOwner } from "@jazz/core/utils/process";
import {
  CorruptStateFileError,
  readStateFile,
  type StateFileKind,
  writeStateFile,
} from "@jazz/core/utils/state-file";
import {
  isValidStorageKey,
  requireValidAgentId,
  requireValidStorageKey,
  withLock,
} from "@jazz/core/utils/storage";
import { Effect, FileSystem, Layer, Option } from "effect";
import { chatAttachmentDirectory, heldByChatElsewhere } from "@/adapters/chat-attachments";
import { logInfo } from "@/adapters/logger";
import { claimOwnerStatus, clearInFlight, markInFlight } from "@/adapters/runs/runs-in-flight";

/** Raised for guardrail violations — genuinely unexpected conditions, not tool-result-shaped errors. */
export class JobQueueGuardrailViolation extends Error {}

function newId(): string {
  return Math.random().toString(36).slice(2, 10);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Exponential backoff with jitter, computed synchronously from persisted state rather than
 * driven by Effect's `Schedule` — a `Schedule` is built to drive a *live* retry loop, and there
 * is no in-process loop here: the delay just needs to become the `nextAttemptAt` a future daemon
 * tick (possibly after a restart) compares against `Date.now()`.
 */
export function computeBackoffDelayMs(
  backoff: { readonly initialMs: number; readonly maxMs: number },
  attempt: number,
): number {
  const exponential = backoff.initialMs * 2 ** Math.max(0, attempt - 1);
  const capped = Math.min(exponential, backoff.maxMs);
  const jitterFactor = 0.5 + Math.random(); // spread retries across [0.5x, 1.5x) of the target delay
  return Math.round(capped * jitterFactor);
}

function agentDirectory(baseDirectory: string, agentId: string): string {
  return path.join(baseDirectory, agentId);
}

function batchFilePath(baseDirectory: string, agentId: string, batchId: string): string {
  return path.join(agentDirectory(baseDirectory, agentId), `${batchId}.json`);
}

/** Settled batches live apart from active ones. The leading dot keeps it out of agent ids. */
const ARCHIVE_DIRECTORY_NAME = ".archive";

function archivedAgentDirectory(baseDirectory: string, agentId: string): string {
  return path.join(baseDirectory, ARCHIVE_DIRECTORY_NAME, agentId);
}

function archivedBatchFilePath(baseDirectory: string, agentId: string, batchId: string): string {
  return path.join(archivedAgentDirectory(baseDirectory, agentId), `${batchId}.json`);
}

function batchLockPath(baseDirectory: string, agentId: string, batchId: string): string {
  return path.join(agentDirectory(baseDirectory, agentId), `${batchId}.lock`);
}

/** Guards the "count active batches, then create a new one" sequence against concurrent enqueues. */
function agentEnqueueLockPath(baseDirectory: string, agentId: string): string {
  return path.join(baseDirectory, `${agentId}.enqueue.lock`);
}

/**
 * Version 2 added fan-in delivery (`deliveredAt`, `fanIn`) and lease holders. A batch written
 * before then that had completed already had its fan-in fired (at most once), so it reads as
 * delivered rather than resuming its conversation again.
 */
const JOB_BATCH_SCHEMA_VERSION = 2;

function migrateBatch(document: unknown, schemaVersion: number | undefined): unknown {
  if (
    (schemaVersion ?? 0) >= JOB_BATCH_SCHEMA_VERSION ||
    typeof document !== "object" ||
    document === null
  ) {
    return document;
  }
  const legacy = document as { readonly completedAt?: unknown };
  return {
    ...document,
    deliveredAt: typeof legacy.completedAt === "number" ? legacy.completedAt : null,
  };
}

const JOB_BATCH_FILE_KIND: StateFileKind<JobBatchRecord> = {
  noun: "job batch",
  schemaVersion: JOB_BATCH_SCHEMA_VERSION,
  parse: (document, schemaVersion) => {
    const parsed = JobBatchRecordSchema.safeParse(migrateBatch(document, schemaVersion));
    return parsed.success
      ? { ok: true, content: parsed.data }
      : { ok: false, error: parsed.error.message };
  },
  serialize: (batch) => ({ ...batch }),
};

/**
 * Read one batch under its lock. A corrupt file is quarantined and reads as absent, so it no
 * longer counts as active or blocks the agent's other batches.
 */
function readBatchFile(filePath: string): Effect.Effect<JobBatchRecord | null, Error> {
  return readStateFile(filePath, JOB_BATCH_FILE_KIND, { onCorrupt: "quarantine" }).pipe(
    Effect.map((batch) => batch ?? null),
  );
}

/**
 * Read one batch without its lock, for looks that are re-made under the lock. A corrupt file
 * is reported as `"corrupt"` so the caller takes the locked path that quarantines it.
 */
function peekBatchFile(filePath: string): Effect.Effect<JobBatchRecord | null | "corrupt"> {
  return readStateFile(filePath, JOB_BATCH_FILE_KIND, { onCorrupt: "fail" }).pipe(
    Effect.map((batch) => batch ?? null),
    Effect.catch((error) =>
      Effect.succeed(error instanceof CorruptStateFileError ? ("corrupt" as const) : null),
    ),
  );
}

function writeBatchFile(filePath: string, batch: JobBatchRecord): Effect.Effect<void, Error> {
  return writeStateFile(filePath, JOB_BATCH_FILE_KIND, batch);
}

function isTerminalStatus(status: JobRecord["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

export interface JobQueueServiceImplOptions {
  /** Override for tests; defaults to ~/.jazz/job-batches (or $JAZZ_HOME/job-batches). */
  readonly baseJobBatchDirectory?: string;
}

export class JobQueueServiceImpl implements JobQueueService {
  readonly baseJobBatchDirectory: string;

  constructor(options?: JobQueueServiceImplOptions) {
    this.baseJobBatchDirectory =
      options?.baseJobBatchDirectory ?? path.join(getJazzHomeDirectory(), "job-batches");
  }

  readonly enqueueBatch: JobQueueService["enqueueBatch"] = (
    agentId: string,
    conversationId: string,
    jobs: readonly EnqueueBatchJobInput[],
    options: EnqueueBatchOptions,
  ) => {
    const baseJobBatchDirectory = this.baseJobBatchDirectory;
    return Effect.gen(function* () {
      yield* requireValidAgentId(agentId, JobQueueGuardrailViolation);

      if (jobs.length === 0) {
        return {
          success: false,
          message: "A batch needs at least one job.",
        } satisfies EnqueueBatchOutcome;
      }
      if (jobs.length > MAX_JOBS_PER_BATCH) {
        return {
          success: false,
          message: `Batch has ${jobs.length} jobs, exceeding the maximum of ${MAX_JOBS_PER_BATCH}.`,
        } satisfies EnqueueBatchOutcome;
      }
      for (const job of jobs) {
        const command = job.command.trim();
        if (command.length === 0) {
          return {
            success: false,
            message: "Every job needs a non-empty command.",
          } satisfies EnqueueBatchOutcome;
        }
        if (command.length > JOB_COMMAND_MAX_LENGTH) {
          return {
            success: false,
            message: `A job command is ${command.length} characters, exceeding the maximum of ${JOB_COMMAND_MAX_LENGTH}.`,
          } satisfies EnqueueBatchOutcome;
        }
      }
      if (options.reason.length > JOB_REASON_MAX_LENGTH) {
        return {
          success: false,
          message: `Batch reason is ${options.reason.length} characters, exceeding the maximum of ${JOB_REASON_MAX_LENGTH}.`,
        } satisfies EnqueueBatchOutcome;
      }

      const fs = yield* FileSystem.FileSystem;
      yield* fs
        .makeDirectory(agentDirectory(baseJobBatchDirectory, agentId), {
          recursive: true,
          mode: stateDirectoryMode(),
        })
        .pipe(Effect.mapError(toError));

      const outcome = yield* withLock(
        agentEnqueueLockPath(baseJobBatchDirectory, agentId),
        Effect.gen(function* () {
          const agentDir = agentDirectory(baseJobBatchDirectory, agentId);
          const names = yield* fs
            .readDirectory(agentDir)
            .pipe(Effect.catch(() => Effect.succeed<string[]>([])));
          const existingBatchIds = names
            .filter((name) => name.endsWith(".json"))
            .map((name) => name.slice(0, -".json".length));

          let activeCount = 0;
          for (const existingBatchId of existingBatchIds) {
            const existing = yield* peekBatchFile(
              batchFilePath(baseJobBatchDirectory, agentId, existingBatchId),
            );
            if (existing !== null && existing !== "corrupt" && existing.completedAt === null) {
              activeCount++;
            }
          }
          if (activeCount >= MAX_ACTIVE_BATCHES_PER_AGENT) {
            return {
              success: false,
              message:
                `You already have ${activeCount} active job batches, the maximum of ` +
                `${MAX_ACTIVE_BATCHES_PER_AGENT}. Wait for one to finish or cancel_background_jobs one before enqueueing another. To wait on something open-ended, use register_trigger instead of stacking sleep jobs.`,
            } satisfies EnqueueBatchOutcome;
          }

          const now = Date.now();
          const concurrencyCap = clamp(
            options.concurrencyCap ?? DEFAULT_CONCURRENCY_CAP,
            1,
            MAX_CONCURRENCY_CAP,
          );
          const maxAttempts = clamp(
            options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
            1,
            MAX_MAX_ATTEMPTS,
          );
          const batchId = newId();

          const batch: JobBatchRecord = {
            id: batchId,
            agentId,
            conversationId,
            workingDir: options.workingDir,
            concurrencyCap,
            backoff: { initialMs: DEFAULT_BACKOFF_INITIAL_MS, maxMs: DEFAULT_BACKOFF_MAX_MS },
            reason: options.reason,
            createdAt: now,
            completedAt: null,
            deliveredAt: null,
            jobs: jobs.map((job) => ({
              id: newId(),
              command: job.command.trim(),
              ...(job.poll !== undefined ? { poll: job.poll } : {}),
              status: "pending",
              attempt: 0,
              maxAttempts,
              nextAttemptAt: now,
              leaseOwner: null,
              leaseExpiresAt: null,
              result: null,
              lastError: null,
              createdAt: now,
              updatedAt: now,
            })),
          };

          yield* writeBatchFile(batchFilePath(baseJobBatchDirectory, agentId, batchId), batch);
          return { success: true, batch } satisfies EnqueueBatchOutcome;
        }),
      );

      return outcome;
    });
  };

  readonly getBatch: JobQueueService["getBatch"] = (agentId: string, batchId: string) => {
    const baseJobBatchDirectory = this.baseJobBatchDirectory;
    return Effect.gen(function* () {
      yield* requireValidAgentId(agentId, JobQueueGuardrailViolation);
      yield* requireValidStorageKey(batchId, "batch id", JobQueueGuardrailViolation);
      const active = yield* readStateFile(
        batchFilePath(baseJobBatchDirectory, agentId, batchId),
        JOB_BATCH_FILE_KIND,
        { onCorrupt: "fail" },
      );
      if (active !== undefined) {
        return active;
      }
      return (
        (yield* readStateFile(
          archivedBatchFilePath(baseJobBatchDirectory, agentId, batchId),
          JOB_BATCH_FILE_KIND,
          { onCorrupt: "fail" },
        )) ?? null
      );
    });
  };

  readonly listActiveBatches: JobQueueService["listActiveBatches"] = (agentId: string) => {
    const baseJobBatchDirectory = this.baseJobBatchDirectory;
    return Effect.gen(function* () {
      yield* requireValidAgentId(agentId, JobQueueGuardrailViolation);
      const fs = yield* FileSystem.FileSystem;
      const agentDir = agentDirectory(baseJobBatchDirectory, agentId);
      const exists = yield* fs.exists(agentDir).pipe(Effect.catch(() => Effect.succeed(false)));
      if (!exists) {
        return [];
      }

      const names = yield* fs
        .readDirectory(agentDir)
        .pipe(Effect.catch(() => Effect.succeed<string[]>([])));
      const batchIds = names
        .filter((name) => name.endsWith(".json"))
        .map((name) => name.slice(0, -".json".length));

      const batches: JobBatchRecord[] = [];
      for (const batchId of batchIds) {
        const batch = yield* peekBatchFile(batchFilePath(baseJobBatchDirectory, agentId, batchId));
        if (batch !== null && batch !== "corrupt") {
          batches.push(batch);
        }
      }
      return batches.sort((left, right) => right.createdAt - left.createdAt);
    });
  };

  readonly cancelBatch: JobQueueService["cancelBatch"] = (agentId: string, batchId: string) => {
    const baseJobBatchDirectory = this.baseJobBatchDirectory;
    return Effect.gen(function* () {
      yield* requireValidAgentId(agentId, JobQueueGuardrailViolation);
      yield* requireValidStorageKey(batchId, "batch id", JobQueueGuardrailViolation);

      return yield* withLock(
        batchLockPath(baseJobBatchDirectory, agentId, batchId),
        Effect.gen(function* () {
          const filePath = batchFilePath(baseJobBatchDirectory, agentId, batchId);
          const batch = yield* readBatchFile(filePath);
          if (batch === null) {
            const archived = yield* readStateFile(
              archivedBatchFilePath(baseJobBatchDirectory, agentId, batchId),
              JOB_BATCH_FILE_KIND,
              { onCorrupt: "fail" },
            );
            return {
              success: false,
              message:
                archived === undefined
                  ? `No job batch found with id "${batchId}".`
                  : "That batch has already finished.",
            } satisfies CancelBatchOutcome;
          }
          if (batch.completedAt !== null) {
            return {
              success: false,
              message: "That batch has already finished.",
            } satisfies CancelBatchOutcome;
          }

          const now = Date.now();
          const stoppedRunning = batch.jobs.filter((job) => job.status === "running").length;
          const jobs = batch.jobs.map((job): JobRecord => {
            if (job.status === "pending") {
              return { ...job, status: "cancelled", updatedAt: now };
            }
            if (job.status === "running") {
              const { leaseHolder: _leaseHolder, ...released } = job;
              return {
                ...released,
                status: "cancelled",
                lastError: CANCELLED_WHILE_RUNNING,
                leaseOwner: null,
                leaseExpiresAt: null,
                updatedAt: now,
              };
            }
            return job;
          });
          const allTerminal = jobs.every((job) => isTerminalStatus(job.status));
          // The agent cancelled this batch itself, so there is nobody to fan the results in to.
          const updated: JobBatchRecord = {
            ...batch,
            jobs,
            completedAt: allTerminal ? now : batch.completedAt,
            deliveredAt: allTerminal ? now : batch.deliveredAt,
          };
          yield* writeBatchFile(filePath, updated);

          logInfo("Job batch cancelled", {
            agentId,
            batchId,
            jobCount: batch.jobs.length,
            stoppedRunning,
          });
          return {
            success: true,
            message:
              stoppedRunning > 0
                ? "Batch cancelled. Its running jobs are stopped within a few seconds."
                : "Batch cancelled.",
          } satisfies CancelBatchOutcome;
        }),
      );
    });
  };
}

export function createJobQueueServiceLayer(
  options?: JobQueueServiceImplOptions,
): Layer.Layer<JobQueueService> {
  return Layer.succeed(JobQueueServiceTag, new JobQueueServiceImpl(options));
}

// ---------------------------------------------------------------------------------------------
// Daemon-only worker functions — never called from a tool handler.
// ---------------------------------------------------------------------------------------------

/** Every agentId with a job-batches directory — the daemon checks each for claimable work. */
export function listAgentIdsWithActiveBatches(
  baseJobBatchDirectory: string,
): Effect.Effect<readonly string[], Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const exists = yield* fs
      .exists(baseJobBatchDirectory)
      .pipe(Effect.catch(() => Effect.succeed(false)));
    if (!exists) {
      return [];
    }

    const names = yield* fs
      .readDirectory(baseJobBatchDirectory)
      .pipe(Effect.catch(() => Effect.succeed<string[]>([])));
    // Per-agent enqueue locks (`<agentId>.enqueue.lock`, and the `.guard` a lock takes while it
    // is reclaimed or released) live alongside the per-agent subdirectories; only a
    // storage-safe name is an agent id.
    return names.filter((name) => isValidStorageKey(name));
  });
}

export interface ClaimedJob {
  readonly agentId: string;
  readonly batchId: string;
  readonly jobId: string;
  readonly command: string;
  readonly poll?: JobPollSpec;
  readonly workingDir: string;
  readonly attempt: number;
}

/**
 * Claim up to `count` pending, due, unleased jobs across one agent's active batches. Each batch
 * file's read-modify-write happens inside that batch's own lock, so two daemon ticks (or two
 * workers within one tick) can never claim the same job twice.
 */
/**
 * The soonest instant at which this agent has a job worth claiming, or `null` if it has none.
 *
 * A worker draining an agent's batches needs to distinguish "nothing left to do" from "nothing
 * due *yet*" — a job waiting out its retry backoff is the second, and treating it as the first
 * abandons the batch half-finished with nobody scheduled to come back for it.
 */
export function nextClaimableAt(
  baseJobBatchDirectory: string,
  agentId: string,
): Effect.Effect<number | null, Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const agentDir = agentDirectory(baseJobBatchDirectory, agentId);
    const names = yield* fs
      .readDirectory(agentDir)
      .pipe(Effect.catch(() => Effect.succeed<string[]>([])));

    let soonest: number | null = null;
    for (const name of names) {
      if (!name.endsWith(".json")) {
        continue;
      }
      const batchId = name.slice(0, -".json".length);
      const batch = yield* peekBatchFile(batchFilePath(baseJobBatchDirectory, agentId, batchId));
      if (batch === null || batch === "corrupt" || batch.completedAt !== null) {
        continue;
      }

      for (const job of batch.jobs) {
        if (job.status !== "pending") {
          continue;
        }
        if (soonest === null || job.nextAttemptAt < soonest) {
          soonest = job.nextAttemptAt;
        }
      }
    }

    return soonest;
  });
}

export function claimDueJobs(
  baseJobBatchDirectory: string,
  agentId: string,
  now: number,
  count: number,
  leaseOwner: string,
): Effect.Effect<readonly ClaimedJob[], Error, FileSystem.FileSystem> {
  const leaseHolder = currentProcessOwner();
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const agentDir = agentDirectory(baseJobBatchDirectory, agentId);
    const exists = yield* fs.exists(agentDir).pipe(Effect.catch(() => Effect.succeed(false)));
    if (!exists) {
      return [];
    }

    const names = yield* fs
      .readDirectory(agentDir)
      .pipe(Effect.catch(() => Effect.succeed<string[]>([])));
    const batchIds = names
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length));

    const claimed: ClaimedJob[] = [];
    for (const batchId of batchIds) {
      if (claimed.length >= count) {
        break;
      }
      const remaining = count - claimed.length;

      const claimedInBatch = yield* withLock(
        batchLockPath(baseJobBatchDirectory, agentId, batchId),
        Effect.gen(function* () {
          const filePath = batchFilePath(baseJobBatchDirectory, agentId, batchId);
          const batch = yield* readBatchFile(filePath);
          if (batch === null || batch.completedAt !== null) {
            return [] as ClaimedJob[];
          }

          const currentlyRunning = batch.jobs.filter((job) => job.status === "running").length;
          const batchBudget = Math.max(0, batch.concurrencyCap - currentlyRunning);
          const claimBudget = Math.min(remaining, batchBudget);

          const claimedHere: ClaimedJob[] = [];
          const jobs = batch.jobs.map((job) => {
            if (
              claimedHere.length < claimBudget &&
              job.status === "pending" &&
              job.nextAttemptAt <= now
            ) {
              claimedHere.push({
                agentId,
                batchId,
                jobId: job.id,
                command: job.command,
                ...(job.poll !== undefined ? { poll: job.poll } : {}),
                workingDir: batch.workingDir,
                attempt: job.attempt,
              });
              return {
                ...job,
                status: "running" as const,
                leaseOwner,
                leaseExpiresAt: now + JOB_LEASE_TIMEOUT_MS,
                leaseHolder,
                updatedAt: now,
              };
            }
            return job;
          });

          if (claimedHere.length > 0) {
            yield* writeBatchFile(filePath, { ...batch, jobs });
          }
          return claimedHere;
        }),
      ).pipe(Effect.catch(() => Effect.succeed([] as ClaimedJob[])));

      claimed.push(...claimedInBatch);
    }

    return claimed;
  });
}

export interface JobRunOutcome {
  readonly success: boolean;
  readonly result: {
    readonly stdout: string;
    readonly stderr: string;
    readonly exitCode: number;
  } | null;
  readonly error: string | null;
}

export interface CompleteJobResult {
  readonly batchNowComplete: boolean;
  readonly batch: JobBatchRecord | null;
}

function applyOutcomeToJob(
  claimedJob: JobRecord,
  batch: JobBatchRecord,
  outcome: JobRunOutcome,
  now: number,
): JobRecord {
  const { leaseHolder: _leaseHolder, ...job } = claimedJob;
  const attempt = job.attempt + 1;
  if (outcome.success) {
    return {
      ...job,
      status: "succeeded",
      attempt,
      result: outcome.result,
      lastError: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: now,
    };
  }

  if (attempt < job.maxAttempts) {
    return {
      ...job,
      status: "pending",
      attempt,
      nextAttemptAt: now + computeBackoffDelayMs(batch.backoff, attempt),
      result: outcome.result,
      lastError: outcome.error,
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: now,
    };
  }

  return {
    ...job,
    status: "failed",
    attempt,
    result: outcome.result,
    lastError: outcome.error,
    leaseOwner: null,
    leaseExpiresAt: null,
    updatedAt: now,
  };
}

/**
 * Record the outcome of a claimed job's execution, retrying with backoff if attempts remain, and
 * report whether this was the batch's last non-terminal job (i.e. fan-in should fire).
 */
export function completeJob(
  baseJobBatchDirectory: string,
  agentId: string,
  batchId: string,
  jobId: string,
  outcome: JobRunOutcome,
): Effect.Effect<CompleteJobResult, Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    return yield* withLock(
      batchLockPath(baseJobBatchDirectory, agentId, batchId),
      Effect.gen(function* () {
        const filePath = batchFilePath(baseJobBatchDirectory, agentId, batchId);
        const batch = yield* readBatchFile(filePath);
        if (batch === null) {
          return { batchNowComplete: false, batch: null } satisfies CompleteJobResult;
        }

        const now = Date.now();
        const wasAlreadyComplete = batch.completedAt !== null;
        const jobs = batch.jobs.map((job) =>
          job.id === jobId && !isTerminalStatus(job.status)
            ? applyOutcomeToJob(job, batch, outcome, now)
            : job,
        );
        const allTerminal = jobs.every((job) => isTerminalStatus(job.status));
        const updated: JobBatchRecord = {
          ...batch,
          jobs,
          completedAt: allTerminal ? (batch.completedAt ?? now) : batch.completedAt,
        };
        yield* writeBatchFile(filePath, updated);

        return {
          batchNowComplete: allTerminal && !wasAlreadyComplete,
          batch: updated,
        } satisfies CompleteJobResult;
      }),
    );
  });
}

/** Names a running job in this process's in-flight set (see `runs-in-flight.ts`). */
export function jobClaimKey(batchId: string, jobId: string): string {
  return `job:${batchId}:${jobId}`;
}

/**
 * Whether a running job's worker is gone. A holder on this machine is judged by its process
 * (pid and start time, and this process's own in-flight set), never by the wall clock, which
 * jumps forward across a laptop sleep; only a holder that cannot be checked from here falls
 * back to its lease expiry, which its heartbeat keeps renewing while it runs.
 */
function isLeaseAbandoned(batchId: string, job: JobRecord, now: number): boolean {
  if (job.status !== "running") {
    return false;
  }
  if (job.leaseHolder !== undefined) {
    const status = claimOwnerStatus(job.leaseHolder, jobClaimKey(batchId, job.id));
    if (status !== "unverifiable") {
      return status === "gone";
    }
  }
  return job.leaseExpiresAt !== null && job.leaseExpiresAt <= now;
}

/**
 * Extend a running job's lease: the heartbeat a worker sends while the job runs. False when the
 * job is no longer this worker's (reclaimed, cancelled, finished).
 */
export function renewJobLease(
  baseJobBatchDirectory: string,
  agentId: string,
  batchId: string,
  jobId: string,
  leaseOwner: string,
  now: number = Date.now(),
): Effect.Effect<boolean, Error> {
  return withLock(
    batchLockPath(baseJobBatchDirectory, agentId, batchId),
    Effect.gen(function* () {
      const filePath = batchFilePath(baseJobBatchDirectory, agentId, batchId);
      const batch = yield* readBatchFile(filePath);
      const job = batch?.jobs.find((candidate) => candidate.id === jobId);
      if (
        batch === null ||
        job === undefined ||
        job.status !== "running" ||
        job.leaseOwner !== leaseOwner
      ) {
        return false;
      }
      yield* writeBatchFile(filePath, {
        ...batch,
        jobs: batch.jobs.map((candidate) =>
          candidate.id === jobId
            ? { ...candidate, leaseExpiresAt: now + JOB_LEASE_TIMEOUT_MS, updatedAt: now }
            : candidate,
        ),
      });
      return true;
    }),
  );
}

/**
 * Whether a running job is still this worker's, read without taking the batch lock: the cheap
 * check a worker repeats between lease renewals so a cancel stops its command within seconds.
 * A batch file that cannot be read right now counts as still held; only a job that is gone,
 * finished, cancelled or leased to another worker does not.
 */
export function isJobLeaseHeld(
  baseJobBatchDirectory: string,
  agentId: string,
  batchId: string,
  jobId: string,
  leaseOwner: string,
): Effect.Effect<boolean> {
  return peekBatchFile(batchFilePath(baseJobBatchDirectory, agentId, batchId)).pipe(
    Effect.map((batch) => {
      if (batch === "corrupt") {
        return true;
      }
      const job = batch?.jobs.find((candidate) => candidate.id === jobId);
      return job !== undefined && job.status === "running" && job.leaseOwner === leaseOwner;
    }),
  );
}

/**
 * Save a running polling job's latest check onto its record. False when the job is no longer
 * this worker's (reclaimed, cancelled, finished), exactly as for {@link renewJobLease}.
 */
export function recordJobProgress(
  baseJobBatchDirectory: string,
  agentId: string,
  batchId: string,
  jobId: string,
  leaseOwner: string,
  progress: JobProgress,
): Effect.Effect<boolean, Error> {
  return withLock(
    batchLockPath(baseJobBatchDirectory, agentId, batchId),
    Effect.gen(function* () {
      const filePath = batchFilePath(baseJobBatchDirectory, agentId, batchId);
      const batch = yield* readBatchFile(filePath);
      const job = batch?.jobs.find((candidate) => candidate.id === jobId);
      if (
        batch === null ||
        job === undefined ||
        job.status !== "running" ||
        job.leaseOwner !== leaseOwner
      ) {
        return false;
      }
      yield* writeBatchFile(filePath, {
        ...batch,
        jobs: batch.jobs.map((candidate) =>
          candidate.id === jobId
            ? { ...candidate, progress, updatedAt: progress.lastCheckedAt }
            : candidate,
        ),
      });
      return true;
    }),
  );
}

/** Names a batch's fan-in delivery in this process's in-flight set. */
function fanInClaimKey(batchId: string): string {
  return `fan-in:${batchId}`;
}

/**
 * Whether this process may claim the batch's fan-in now. A batch whose conversation is open in
 * another process's chat is that chat's to deliver, in front of the user.
 */
export function fanInClaimable(
  batch: JobBatchRecord,
  now: number,
  chatAttachments: string = chatAttachmentDirectory(),
): boolean {
  return (
    batch.completedAt !== null &&
    batch.deliveredAt === null &&
    isClaimable(batch.fanIn, now, (owner) => claimOwnerStatus(owner, fanInClaimKey(batch.id))) &&
    !heldByChatElsewhere(batch.agentId, batch.conversationId, chatAttachments)
  );
}

/**
 * Claim a completed batch's fan-in delivery (the resume turn), or null when it is delivered,
 * not complete, waiting out a retry, being delivered by another live process, or held by a chat
 * open on its conversation in another process.
 */
export function claimBatchFanIn(
  baseJobBatchDirectory: string,
  agentId: string,
  batchId: string,
  now: number = Date.now(),
  chatAttachments: string = chatAttachmentDirectory(),
): Effect.Effect<JobBatchRecord | null, Error> {
  return withLock(
    batchLockPath(baseJobBatchDirectory, agentId, batchId),
    Effect.gen(function* () {
      const filePath = batchFilePath(baseJobBatchDirectory, agentId, batchId);
      const batch = yield* readBatchFile(filePath);
      if (batch === null || !fanInClaimable(batch, now, chatAttachments)) {
        return null;
      }
      const claimed: JobBatchRecord = {
        ...batch,
        fanIn: claimDelivery(batch.fanIn, currentProcessOwner(), now),
      };
      yield* writeBatchFile(filePath, claimed);
      markInFlight(fanInClaimKey(batchId));
      return claimed;
    }),
  );
}

/**
 * Record how a claimed fan-in ended and release the claim: `deliveredAt` once the turn finished
 * or parked; otherwise the error and attempts, retried with backoff while attempts remain.
 */
export function settleBatchFanIn(
  baseJobBatchDirectory: string,
  agentId: string,
  batchId: string,
  outcome: DeliveryOutcome,
  now: number = Date.now(),
): Effect.Effect<void, Error> {
  return withLock(
    batchLockPath(baseJobBatchDirectory, agentId, batchId),
    Effect.gen(function* () {
      const filePath = batchFilePath(baseJobBatchDirectory, agentId, batchId);
      const batch = yield* readBatchFile(filePath);
      if (batch === null) {
        return;
      }
      const fanIn = settleDelivery(batch.fanIn, outcome, now);
      const { fanIn: _previous, ...rest } = batch;
      yield* writeBatchFile(
        filePath,
        fanIn === undefined ? { ...rest, deliveredAt: now } : { ...rest, fanIn },
      );
    }),
  ).pipe(Effect.ensuring(Effect.sync(() => clearInFlight(fanInClaimKey(batchId)))));
}

/**
 * Completed batches whose fan-in is due (never delivered, or waiting on a retry that is now
 * due, or claimed by a process that died), from an unlocked look. Each is re-checked when
 * claimed.
 */
export function listUndeliveredBatches(
  baseJobBatchDirectory: string,
  now: number = Date.now(),
): Effect.Effect<
  ReadonlyArray<{ readonly agentId: string; readonly batchId: string }>,
  Error,
  FileSystem.FileSystem
> {
  return Effect.gen(function* () {
    const agentIds = yield* listAgentIdsWithActiveBatches(baseJobBatchDirectory);
    const due: Array<{ readonly agentId: string; readonly batchId: string }> = [];
    for (const agentId of agentIds) {
      const batches = yield* listUndeliveredAgentBatches(baseJobBatchDirectory, agentId, now);
      for (const batch of batches) {
        due.push({ agentId, batchId: batch.id });
      }
    }
    return due;
  });
}

/** The batches of one agent whose fan-in this process may deliver now. */
export function listUndeliveredAgentBatches(
  baseJobBatchDirectory: string,
  agentId: string,
  now: number,
  chatAttachments: string = chatAttachmentDirectory(),
): Effect.Effect<JobBatchRecord[]> {
  return Effect.gen(function* () {
    const names = yield* Effect.tryPromise({
      try: () => nodeFs.readdir(agentDirectory(baseJobBatchDirectory, agentId)),
      catch: toError,
    }).pipe(Effect.catch(() => Effect.succeed<string[]>([])));
    const due: JobBatchRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) {
        continue;
      }
      const batchId = name.slice(0, -".json".length);
      const batch = yield* peekBatchFile(batchFilePath(baseJobBatchDirectory, agentId, batchId));
      if (batch !== null && batch !== "corrupt" && fanInClaimable(batch, now, chatAttachments)) {
        due.push(batch);
      }
    }
    return due;
  });
}

/** The batches of one conversation whose fan-in this process may deliver now, oldest first. */
export function listUndeliveredConversationBatches(
  baseJobBatchDirectory: string,
  agentId: string,
  conversationId: string,
  now: number = Date.now(),
  chatAttachments: string = chatAttachmentDirectory(),
): Effect.Effect<readonly JobBatchRecord[]> {
  return listUndeliveredAgentBatches(baseJobBatchDirectory, agentId, now, chatAttachments).pipe(
    Effect.map((batches) =>
      batches
        .filter((batch) => batch.conversationId === conversationId)
        .sort((left, right) => (left.completedAt ?? 0) - (right.completedAt ?? 0)),
    ),
  );
}

/**
 * Whether a batch can follow its conversation to another agent: every job is done, its report
 * has not been delivered, and no live process is delivering it right now. Running jobs and an
 * in-progress delivery stay with the agent that owns them.
 */
export function isCarriableBatch(batch: JobBatchRecord, now: number = Date.now()): boolean {
  return (
    batch.completedAt !== null &&
    batch.deliveredAt === null &&
    (batch.fanIn?.status !== "firing" ||
      isClaimable(batch.fanIn, now, (owner) => claimOwnerStatus(owner, fanInClaimKey(batch.id))))
  );
}

/** A batch carried to another agent, with the delivery state to give back once the move commits. */
export interface CarriedBatch {
  readonly batchId: string;
  readonly fanIn: DeliveryState | undefined;
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function batchIdsIn(directory: string): Effect.Effect<readonly string[], Error> {
  return Effect.tryPromise({
    try: async () => {
      try {
        return await nodeFs.readdir(directory);
      } catch (error) {
        if (isMissingFile(error)) {
          return [];
        }
        throw error;
      }
    },
    catch: toError,
  }).pipe(
    Effect.map((names) =>
      names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length)),
    ),
  );
}

/**
 * Move one batch file between agents under both batch locks, rewriting its owner and delivery
 * state. The destination is written before the source is removed; when the removal fails the
 * destination copy is removed again, so the batch is never left under both agents.
 */
function transferBatch(
  baseJobBatchDirectory: string,
  fromAgentId: string,
  toAgentId: string,
  batchId: string,
  accept: (batch: JobBatchRecord) => boolean,
  fanIn: (batch: JobBatchRecord) => DeliveryState | undefined,
): Effect.Effect<JobBatchRecord | null, Error, FileSystem.FileSystem> {
  return withLock(
    batchLockPath(baseJobBatchDirectory, fromAgentId, batchId),
    withLock(
      batchLockPath(baseJobBatchDirectory, toAgentId, batchId),
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sourcePath = batchFilePath(baseJobBatchDirectory, fromAgentId, batchId);
        const destinationPath = batchFilePath(baseJobBatchDirectory, toAgentId, batchId);
        const batch = yield* readBatchFile(sourcePath);
        if (batch === null || !accept(batch)) {
          return null;
        }
        const { fanIn: _previous, ...rest } = batch;
        const nextFanIn = fanIn(batch);
        yield* fs
          .makeDirectory(agentDirectory(baseJobBatchDirectory, toAgentId), {
            recursive: true,
            mode: stateDirectoryMode(),
          })
          .pipe(Effect.mapError(toError));
        yield* writeBatchFile(destinationPath, {
          ...rest,
          agentId: toAgentId,
          ...(nextFanIn !== undefined ? { fanIn: nextFanIn } : {}),
        });
        yield* fs.remove(sourcePath).pipe(
          Effect.mapError(toError),
          Effect.tapError(() => fs.remove(destinationPath).pipe(Effect.ignore)),
        );
        return batch;
      }),
    ),
  );
}

/**
 * The first half of carrying a conversation's finished, unreported batches to another agent:
 * each moves under the new agent marked as being delivered by this process, so no other process
 * (and no chat in this one) delivers it into a conversation that has not moved yet. Finish with
 * {@link releaseCarriedBatches} once the conversation moved, or {@link returnCarriedBatches} when
 * it did not. Fails without leaving anything carried: a batch that cannot move undoes the ones
 * before it.
 */
export function carryConversationBatches(
  baseJobBatchDirectory: string,
  fromAgentId: string,
  toAgentId: string,
  conversationId: string,
): Effect.Effect<readonly CarriedBatch[], Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const batchIds = yield* batchIdsIn(agentDirectory(baseJobBatchDirectory, fromAgentId));
    const carried: CarriedBatch[] = [];
    const holder = currentProcessOwner();
    for (const batchId of batchIds) {
      const moved = yield* transferBatch(
        baseJobBatchDirectory,
        fromAgentId,
        toAgentId,
        batchId,
        (batch) => batch.conversationId === conversationId && isCarriableBatch(batch),
        (batch) => ({
          status: "firing",
          attempts: Math.max(1, batch.fanIn?.attempts ?? 0),
          owner: holder,
          claimedAt: Date.now(),
        }),
      ).pipe(
        Effect.tap((batch) =>
          Effect.sync(() => {
            if (batch !== null) {
              markInFlight(fanInClaimKey(batchId));
            }
          }),
        ),
        Effect.catch((error) =>
          returnCarriedBatches(baseJobBatchDirectory, toAgentId, fromAgentId, carried).pipe(
            Effect.mapError(
              (rollbackError) =>
                new Error(
                  `${error.message} Batches already carried could not all go back: ${rollbackError.message}`,
                ),
            ),
            Effect.andThen(Effect.fail(error)),
          ),
        ),
      );
      if (moved !== null) {
        carried.push({ batchId, fanIn: moved.fanIn });
      }
    }
    return carried;
  });
}

/**
 * Make carried batches deliverable under their new agent, with the delivery state they had
 * before the move. A batch this cannot rewrite stays marked as this process's; once this process
 * stops tracking it that mark reads as abandoned, so it is delivered later rather than lost.
 */
export function releaseCarriedBatches(
  baseJobBatchDirectory: string,
  agentId: string,
  carried: readonly CarriedBatch[],
): Effect.Effect<void, Error> {
  return Effect.forEach(
    carried,
    ({ batchId, fanIn }) =>
      withLock(
        batchLockPath(baseJobBatchDirectory, agentId, batchId),
        Effect.gen(function* () {
          const filePath = batchFilePath(baseJobBatchDirectory, agentId, batchId);
          const batch = yield* readBatchFile(filePath);
          if (batch === null) {
            return;
          }
          const { fanIn: _held, ...rest } = batch;
          yield* writeBatchFile(filePath, fanIn !== undefined ? { ...rest, fanIn } : rest);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => clearInFlight(fanInClaimKey(batchId))))),
    { discard: true },
  );
}

/** Undo {@link carryConversationBatches}: each carried batch goes back as it was. */
export function returnCarriedBatches(
  baseJobBatchDirectory: string,
  carriedToAgentId: string,
  originalAgentId: string,
  carried: readonly CarriedBatch[],
): Effect.Effect<void, Error, FileSystem.FileSystem> {
  return Effect.forEach(
    carried,
    ({ batchId, fanIn }) =>
      transferBatch(
        baseJobBatchDirectory,
        carriedToAgentId,
        originalAgentId,
        batchId,
        () => true,
        () => fanIn,
      ).pipe(Effect.ensuring(Effect.sync(() => clearInFlight(fanInClaimKey(batchId))))),
    { discard: true },
  );
}

export interface ReclaimedBatchCompletion {
  readonly agentId: string;
  readonly batch: JobBatchRecord;
}

/**
 * Reclaim jobs whose lease expired without completing (the worker holding them crashed or was
 * killed). Reclaiming consumes an attempt, same as any other failure, so a job that reliably
 * kills its worker still terminates instead of looping forever. Returns every batch that became
 * complete as a result, so the caller can fire fan-in for it exactly as `completeJob` does.
 */
export function reclaimExpiredLeases(
  baseJobBatchDirectory: string,
  now: number,
): Effect.Effect<readonly ReclaimedBatchCompletion[], Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const agentIds = yield* listAgentIdsWithActiveBatches(baseJobBatchDirectory);
    const fs = yield* FileSystem.FileSystem;
    const newlyCompleted: ReclaimedBatchCompletion[] = [];

    for (const agentId of agentIds) {
      const agentDir = agentDirectory(baseJobBatchDirectory, agentId);
      const names = yield* fs
        .readDirectory(agentDir)
        .pipe(Effect.catch(() => Effect.succeed<string[]>([])));
      const batchIds = names
        .filter((name) => name.endsWith(".json"))
        .map((name) => name.slice(0, -".json".length));

      for (const batchId of batchIds) {
        // Look before locking. An expired lease means a worker died mid-job, which is rare, while
        // this runs on every tick over every active batch — so locking first spent a lock cycle
        // per batch per tick to discover, almost always, that there was nothing to reclaim. The
        // decision is re-made under the lock below, so a lease that expires between the two reads
        // is caught on the next tick rather than lost.
        const unlockedPeek = yield* peekBatchFile(
          batchFilePath(baseJobBatchDirectory, agentId, batchId),
        );
        const peekHasExpiredLease =
          unlockedPeek !== null &&
          unlockedPeek !== "corrupt" &&
          unlockedPeek.completedAt === null &&
          unlockedPeek.jobs.some((job) => isLeaseAbandoned(batchId, job, now));
        if (!peekHasExpiredLease) {
          continue;
        }

        const completion = yield* withLock(
          batchLockPath(baseJobBatchDirectory, agentId, batchId),
          Effect.gen(function* () {
            const filePath = batchFilePath(baseJobBatchDirectory, agentId, batchId);
            const batch = yield* readBatchFile(filePath);
            if (batch === null || batch.completedAt !== null) {
              return null;
            }

            const expired = batch.jobs.filter((job) => isLeaseAbandoned(batchId, job, now));
            if (expired.length === 0) {
              return null;
            }

            const jobs = batch.jobs.map((job) =>
              isLeaseAbandoned(batchId, job, now)
                ? applyOutcomeToJob(
                    job,
                    batch,
                    {
                      success: false,
                      result: null,
                      error:
                        "The job's worker stopped (its process exited or its lease expired) before it completed.",
                    },
                    now,
                  )
                : job,
            );
            const allTerminal = jobs.every((job) => isTerminalStatus(job.status));
            const updated: JobBatchRecord = {
              ...batch,
              jobs,
              completedAt: allTerminal ? now : batch.completedAt,
            };
            yield* writeBatchFile(filePath, updated);
            return allTerminal
              ? ({ agentId, batch: updated } satisfies ReclaimedBatchCompletion)
              : null;
          }),
        ).pipe(Effect.catch(() => Effect.succeed(null)));

        if (completion !== null) {
          newlyCompleted.push(completion);
        }
      }
    }

    return newlyCompleted;
  });
}

/**
 * Moves a batch whose fan-in resume has fired out of the active directory into the archive,
 * then deletes archived batches for the same agent older than `ARCHIVED_BATCH_RETENTION_MS`.
 * A batch whose fan-in has not been delivered stays where it is.
 */
export function archiveBatch(
  baseJobBatchDirectory: string,
  agentId: string,
  batchId: string,
  now: number = Date.now(),
): Effect.Effect<boolean, Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const archived = yield* withLock(
      batchLockPath(baseJobBatchDirectory, agentId, batchId),
      Effect.gen(function* () {
        const filePath = batchFilePath(baseJobBatchDirectory, agentId, batchId);
        const batch = yield* readBatchFile(filePath);
        if (batch === null || batch.deliveredAt === null) {
          return false;
        }
        yield* fs
          .makeDirectory(archivedAgentDirectory(baseJobBatchDirectory, agentId), {
            recursive: true,
            mode: stateDirectoryMode(),
          })
          .pipe(Effect.mapError(toError));
        const archivePath = archivedBatchFilePath(baseJobBatchDirectory, agentId, batchId);
        yield* fs.rename(filePath, archivePath).pipe(Effect.mapError(toError));
        const archivedAt = new Date(now);
        yield* fs.utimes(archivePath, archivedAt, archivedAt).pipe(Effect.mapError(toError));
        return true;
      }),
    );
    yield* pruneArchivedBatches(baseJobBatchDirectory, agentId, now);
    return archived;
  });
}

function pruneArchivedBatches(
  baseJobBatchDirectory: string,
  agentId: string,
  now: number,
): Effect.Effect<void, never, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = archivedAgentDirectory(baseJobBatchDirectory, agentId);
    const names = yield* fs.readDirectory(directory);
    for (const name of names) {
      const filePath = path.join(directory, name);
      const info = yield* fs.stat(filePath);
      const modifiedAt = Option.match(info.mtime, {
        onNone: () => now,
        onSome: (date) => date.getTime(),
      });
      if (now - modifiedAt > ARCHIVED_BATCH_RETENTION_MS) {
        yield* fs.remove(filePath);
      }
    }
  }).pipe(Effect.catch(() => Effect.void));
}

/**
 * Archives every batch delivered more than `COMPLETED_BATCH_ARCHIVE_GRACE_MS` ago that is
 * still in an active directory: one whose worker was interrupted after delivery but before it archived the
 * batch, or one completed before batches were archived at all. Returns how many it moved.
 */
export function archiveCompletedBatches(
  baseJobBatchDirectory: string,
  now: number = Date.now(),
): Effect.Effect<number, Error, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const agentIds = yield* listAgentIdsWithActiveBatches(baseJobBatchDirectory);
    let archivedCount = 0;
    for (const agentId of agentIds) {
      const names = yield* fs
        .readDirectory(agentDirectory(baseJobBatchDirectory, agentId))
        .pipe(Effect.catch(() => Effect.succeed<string[]>([])));
      for (const name of names) {
        if (!name.endsWith(".json")) {
          continue;
        }
        const batchId = name.slice(0, -".json".length);
        const batch = yield* readBatchFile(
          batchFilePath(baseJobBatchDirectory, agentId, batchId),
        ).pipe(Effect.catch(() => Effect.succeed(null)));
        if (
          batch === null ||
          batch.deliveredAt === null ||
          now - batch.deliveredAt <= COMPLETED_BATCH_ARCHIVE_GRACE_MS
        ) {
          continue;
        }
        const archived = yield* archiveBatch(baseJobBatchDirectory, agentId, batchId, now).pipe(
          Effect.catch(() => Effect.succeed(false)),
        );
        if (archived) {
          archivedCount++;
        }
      }
    }
    return archivedCount;
  });
}
