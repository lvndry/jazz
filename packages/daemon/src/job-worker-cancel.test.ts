import { NodeFileSystem } from "@effect/platform-node";
import { JobQueueServiceImpl } from "@jazz/adapters/job-queue-service";
import { JOB_CANCEL_CHECK_INTERVAL_MS } from "@jazz/core/constants/job-queue";
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { drainAgentJobs, jobBatchDirectory } from "./job-worker";

const NEVER_HOLDS_TIMEOUT_MS = 120_000;
const CHECK_INTERVAL_MS = 200;
const CANCEL_AFTER_MS = 600;
const STOP_SLACK_MS = 3_000;

describe("cancelling a running background job", () => {
  it(
    "stops a wait whose condition never holds within the cancel check, not at its timeout",
    async () => {
      const agentId = `agent-cancel-${String(process.pid)}`;
      const service = new JobQueueServiceImpl({ baseJobBatchDirectory: jobBatchDirectory() });
      const enqueued = await Effect.runPromise(
        service
          .enqueueBatch(
            agentId,
            "conv-1",
            [
              {
                command: "exit 1",
                poll: { intervalMs: CHECK_INTERVAL_MS, timeoutMs: NEVER_HOLDS_TIMEOUT_MS },
              },
            ],
            { workingDir: "/tmp", reason: "cancel while running" },
          )
          .pipe(Effect.provide(NodeFileSystem.layer)),
      );
      if (!enqueued.success) {
        throw new Error("enqueue failed");
      }

      const startedAt = Date.now();
      // The agent-cancelled batch is marked delivered, so the fan-in resume path, the only user
      // of drainAgentJobs' other services, is never reached here.
      const drained = Effect.runPromise(
        drainAgentJobs(agentId).pipe(
          Effect.provide(NodeFileSystem.layer),
        ) as unknown as Effect.Effect<void, unknown, never>,
      );
      await Bun.sleep(CANCEL_AFTER_MS);
      const cancelled = await Effect.runPromise(
        service.cancelBatch(agentId, enqueued.batch.id).pipe(Effect.provide(NodeFileSystem.layer)),
      );
      expect(cancelled.message).toContain("running jobs are stopped");

      await drained;
      expect(Date.now() - startedAt).toBeLessThan(
        CANCEL_AFTER_MS + JOB_CANCEL_CHECK_INTERVAL_MS + STOP_SLACK_MS,
      );
      const batch = await Effect.runPromise(
        service.getBatch(agentId, enqueued.batch.id).pipe(Effect.provide(NodeFileSystem.layer)),
      );
      expect(batch?.jobs[0]?.status).toBe("cancelled");
    },
    CANCEL_AFTER_MS + JOB_CANCEL_CHECK_INTERVAL_MS + STOP_SLACK_MS * 2,
  );
});
