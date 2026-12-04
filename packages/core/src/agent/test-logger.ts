/**
 * Loggers for tests: `silentLogger` for tests that must provide one but assert nothing about
 * what it logs, `recordingLogger` for tests that assert on the records.
 */
import { Effect } from "effect";
import type { LoggerService } from "@/core/interfaces/logger";

export const silentLogger: LoggerService = {
  debug: () => Effect.void,
  info: () => Effect.void,
  warn: () => Effect.void,
  error: () => Effect.void,
  writeToFile: () => Effect.void,
  logToolCall: () => Effect.void,
  setLogGroup: () => Effect.void,
  clearLogGroup: () => Effect.void,
  pushLogGroup: () => Effect.void,
  popLogGroup: () => Effect.void,
};

export type RecordedLogEntry = {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
  readonly meta?: Record<string, unknown>;
};

/** A logger that keeps every debug/info/warn/error record in `entries`, in order. */
export function recordingLogger(): {
  readonly logger: LoggerService;
  readonly entries: RecordedLogEntry[];
} {
  const entries: RecordedLogEntry[] = [];
  const record =
    (level: RecordedLogEntry["level"]) => (message: string, meta?: Record<string, unknown>) =>
      Effect.sync(() => {
        entries.push({ level, message, ...(meta ? { meta } : {}) });
      });
  return {
    entries,
    logger: {
      ...silentLogger,
      debug: record("debug"),
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
    },
  };
}
