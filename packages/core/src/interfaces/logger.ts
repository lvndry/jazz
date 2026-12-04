import { Context, Effect } from "effect";

export interface LoggerService {
  /** Logs a debug message with optional metadata. */
  readonly debug: (message: string, meta?: Record<string, unknown>) => Effect.Effect<void, never>;
  /** Logs an info message with optional metadata. */
  readonly info: (message: string, meta?: Record<string, unknown>) => Effect.Effect<void, never>;
  /** Logs a warning message with optional metadata. */
  readonly warn: (message: string, meta?: Record<string, unknown>) => Effect.Effect<void, never>;
  /** Logs an error message with optional metadata. */
  readonly error: (message: string, meta?: Record<string, unknown>) => Effect.Effect<void, never>;
  /**
   * Write a log entry to file
   * Automatically routes to session-specific file if conversationId is set.
   * Uses a write queue to ensure sequential writes without interleaving.
   */
  readonly writeToFile: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => Effect.Effect<void, never>;
  /**
   * Log a tool call's redacted argument shape to the session log file (if conversationId is set).
   * `registeredToolName` is the name the tool registry resolved, undefined when the model named
   * no known tool; an unresolved name is never logged because it can carry arbitrary text.
   */
  readonly logToolCall: (
    registeredToolName: string | undefined,
    args: Record<string, unknown>,
  ) => Effect.Effect<void, never>;
  /**
   * Set the session ID for this logger instance
   * Replaces the current scope so switching conversations cannot revive an old file.
   */
  readonly setLogGroup: (conversationId: string) => Effect.Effect<void, never>;
  /**
   * Clear every active scope and return logging to the general file.
   */
  readonly clearLogGroup: () => Effect.Effect<void, never>;
  /** Push a child run's scope while retaining its parent's destination. */
  readonly pushLogGroup: (conversationId: string) => Effect.Effect<void, never>;
  /** Restore the parent run's scope after a nested run completes. */
  readonly popLogGroup: () => Effect.Effect<void, never>;
}

export const LoggerServiceTag = Context.Service<LoggerService>("LoggerService");

/**
 * Log through the `LoggerService` when the context provides one, and do nothing otherwise: for
 * core helpers whose callers (tests, bridges, one-shot commands) do not all provide a logger.
 */
export function logWhenProvided(
  level: "debug" | "info" | "warn" | "error",
  message: string,
  meta?: Record<string, unknown>,
): Effect.Effect<void> {
  return Effect.flatMap(Effect.serviceOption(LoggerServiceTag), (logger) =>
    logger._tag === "Some" ? logger.value[level](message, meta) : Effect.void,
  );
}
