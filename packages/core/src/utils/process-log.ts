/**
 * Logging for core code that runs outside an Effect, such as the cross-process file lock or the
 * models.dev catalog loader. Core cannot depend on the logger implementation, so the host
 * registers a writer when its logger module loads; until then, and in unit tests, lines are
 * dropped. Effect code logs through `LoggerServiceTag` instead, which also routes a line to the
 * conversation's session log.
 */

export type ProcessLogLevel = "debug" | "info" | "warn" | "error";

export type ProcessLogWriter = (
  level: ProcessLogLevel,
  message: string,
  meta?: Record<string, unknown>,
) => void;

let processLogWriter: ProcessLogWriter | undefined;

/** Install the writer every {@link processLog} line goes to; `undefined` drops lines again. */
export function setProcessLogWriter(writer: ProcessLogWriter | undefined): void {
  processLogWriter = writer;
}

/** Write one line to the process log (`jazz.log`), if a host registered a writer. */
export function processLog(
  level: ProcessLogLevel,
  message: string,
  meta?: Record<string, unknown>,
): void {
  processLogWriter?.(level, message, meta);
}
