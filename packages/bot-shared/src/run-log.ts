/**
 * @fileoverview Per-turn NDJSON record of what a bridge run did.
 *
 * The conversation transcript is only written once a run completes, so a run that
 * hangs or times out leaves no other trace. The event stream is already decoded to
 * drive the progress message; recording its safe lifecycle fields costs one
 * append per event and makes a stuck run diagnosable without private content.
 *
 * Appends are fire-and-forget: a logging failure must never interrupt a run, so
 * every error is swallowed after the first, which is reported once.
 */

import { closeSync, writeSync } from "node:fs";
import { join } from "node:path";
import { bridgeLog, errorFields } from "./bridge-log";
import { openNestedDirectory, type PinnedDirectory } from "./sandbox-fs";

/** Diagnostic fields that are safe to retain from an untrusted stream event. */
const NUMBER_FIELDS = ["durationMs", "rounds", "iteration", "count"] as const;
const BOOLEAN_FIELDS = ["approved", "success", "ok", "cancelled"] as const;
const RUN_EVENT_TYPES = new Set([
  "approval_required",
  "approval_resolved",
  "command_risk_classified",
  "command_risk_classifying",
  "complete",
  "error",
  "stream_start",
  "subagent_complete",
  "subagent_result",
  "subagent_start",
  "text_chunk",
  "text_start",
  "thinking_chunk",
  "thinking_complete",
  "thinking_start",
  "tool_call",
  "tool_execution_complete",
  "tool_execution_start",
  "tools_detected",
  "usage_update",
  "user_input_required",
  "user_secret_required",
]);

/**
 * Project a bridge event onto bounded operational fields. Approval text,
 * questions, reasoning, answers, tool arguments, results, and raw errors may
 * contain private content, so this log records only their occurrence.
 */
export function safeRunLogFields(
  event: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const key of NUMBER_FIELDS) {
    const value = event[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      fields[key] = value;
    }
  }
  for (const key of BOOLEAN_FIELDS) {
    const value = event[key];
    if (typeof value === "boolean") {
      fields[key] = value;
    }
  }
  if (Array.isArray(event["toolNames"])) {
    fields["toolCount"] = event["toolNames"].length;
  }
  if (typeof event["error"] === "string") {
    fields["hasError"] = true;
  }
  return fields;
}

/**
 * Deltas arrive one per token-ish chunk, thousands to a long generation. Written
 * individually they dominate the file for no diagnostic gain: a reader needs when
 * the stream started, how much came out and how long it took. Counted and flushed
 * as one line.
 */
const COALESCED_TYPES = new Set(["thinking_chunk", "text_chunk"]);

/** Run logs to keep per bridge; older ones are removed as new runs start. */
const RUNS_RETAINED = 200;

/**
 * How long a run of deltas may stay buffered before it is written anyway.
 *
 * The next event would otherwise be the only thing that flushes them, which loses
 * the tail of any run that stalls mid-stream — the case this log exists for. Two
 * seconds keeps a healthy run to a handful of lines while making a stall visible
 * within one.
 */
const FLUSH_INTERVAL_MS = 2_000;

export interface RunLog {
  /** Record the safe operational fields of one Jazz stream event. */
  event: (event: object) => void;
  /**
   * Record the run's outcome, including a timeout or crash, and release the
   * flush timer and file. Only the first call records anything.
   */
  finish: (outcome: object) => void;
  /** Path written to, for a bridge that wants to mention it. */
  readonly path: string;
}

/** A no-op log, so callers never branch on whether logging is enabled. */
export function nullRunLog(): RunLog {
  return { event: () => {}, finish: () => {}, path: "" };
}

/** Run logs are the bridge's own, readable by nobody else even inside a conversation home. */
const RUN_LOG_DIRECTORY_MODE = 0o700;
const RUN_LOG_FILE_MODE = 0o600;

/**
 * Drop the oldest logs beyond the retention count. Names are timestamped, so a
 * lexical sort is chronological and no file needs to be stat-ed.
 */
function pruneOldRuns(directory: PinnedDirectory): void {
  try {
    const files = directory
      .list()
      .filter((name) => name.endsWith(".ndjson"))
      .sort();
    for (const name of files.slice(0, Math.max(0, files.length - RUNS_RETAINED))) {
      directory.remove(name);
    }
  } catch (error) {
    // Retention is housekeeping; failing to prune must not fail a run.
    bridgeLog.warn("run log prune failed", errorFields(error));
  }
}

/**
 * Open a run log under `<dataDir>/logs/runs/`. The name carries the
 * conversation and the start time so a chat's turns sort chronologically and
 * two concurrent runs in the same chat cannot collide.
 *
 * `dataDir` can be a conversation home, where `logs` and `runs` are names the
 * conversation controls, so both are opened without following a link and the
 * file is created fresh rather than appended to by path.
 */
export function createRunLog(
  dataDir: string,
  conversationKey: string,
  startedAt: Date = new Date(),
  runId?: string,
): RunLog {
  // Colons are legal on the filesystems this runs on but awkward to type in a
  // shell, and this path exists to be opened by a human in a hurry.
  const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
  const safeKey = conversationKey.replace(/[^A-Za-z0-9_-]/g, "_");
  const fileName = `${safeKey}-${stamp}.ndjson`;
  const path = join(dataDir, "logs", "runs", fileName);

  let descriptor: number;
  try {
    const directory = openNestedDirectory(dataDir, ["logs", "runs"], {
      create: { mode: RUN_LOG_DIRECTORY_MODE },
    });
    try {
      pruneOldRuns(directory);
      descriptor = directory.createAppendOnly(fileName, RUN_LOG_FILE_MODE);
    } finally {
      directory.close();
    }
  } catch (error) {
    bridgeLog.warn("run log directory unavailable", { runId, ...errorFields(error) });
    return nullRunLog();
  }

  let broken = false;
  let closed = false;
  const append = (record: Record<string, unknown>): void => {
    if (broken || closed) {
      return;
    }
    try {
      writeSync(descriptor, `${JSON.stringify(record)}\n`);
    } catch (error) {
      broken = true;
      bridgeLog.warn("run log disabled after write failure", { runId, ...errorFields(error) });
    }
  };

  const startedMs = startedAt.getTime();
  append({
    at: startedAt.toISOString(),
    elapsedMs: 0,
    type: "run_start",
    conversationKey,
    ...(runId === undefined ? {} : { runId }),
  });

  // The run of deltas currently being counted, flushed when anything else
  // happens so the file keeps the order the events arrived in.
  let pending: { type: string; chunks: number; characters: number; firstMs: number } | undefined;

  const now = (): Record<string, unknown> => ({
    at: new Date().toISOString(),
    elapsedMs: Date.now() - startedMs,
  });

  const flush = (): void => {
    if (pending === undefined) {
      return;
    }
    const { type, chunks, characters, firstMs } = pending;
    pending = undefined;
    append({
      ...now(),
      type,
      chunks,
      characters,
      // How long the model spent streaming this run of deltas, which is the
      // number that tells a slow round apart from a long one.
      streamedMs: Date.now() - firstMs,
    });
  };

  // Unref'd so a bridge process is never held open by a log, and cleared in
  // finish() so a long-lived bridge does not accumulate one timer per turn.
  const flushTimer = setInterval(flush, FLUSH_INTERVAL_MS);
  flushTimer.unref?.();

  return {
    path,
    event: (rawEvent) => {
      const event = rawEvent as Record<string, unknown>;
      const rawType = event["type"];
      const type =
        typeof rawType === "string" && RUN_EVENT_TYPES.has(rawType) ? rawType : "unknown";
      if (COALESCED_TYPES.has(type)) {
        const delta = event["content"] ?? event["delta"];
        const length = typeof delta === "string" ? delta.length : 0;
        if (pending?.type === type) {
          pending.chunks += 1;
          pending.characters += length;
        } else {
          flush();
          pending = { type, chunks: 1, characters: length, firstMs: Date.now() };
        }
        return;
      }
      flush();
      append({ ...now(), type, ...safeRunLogFields(event) });
    },
    finish: (outcome) => {
      clearInterval(flushTimer);
      if (closed) {
        return;
      }
      flush();
      append({
        ...now(),
        type: "run_finish",
        ...safeRunLogFields(outcome as Record<string, unknown>),
      });
      closed = true;
      closeSync(descriptor);
    },
  };
}
