/**
 * Tool-specific execution logging and formatting.
 *
 * Kept with agent tools so logging policy follows tool execution concerns.
 */
import { Effect } from "effect";
import { LoggerServiceTag, type LoggerService } from "@/core/interfaces/logger";

/**
 * Custom replacer for JSON.stringify to handle BigInt values
 */
export function jsonBigIntReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  return value;
}

/**
 * Tool name field for a diagnostic record. Only a name the registry resolved is
 * logged: a model-supplied name that matched no tool can carry arbitrary text.
 */
function toolNameField(registeredToolName: string | undefined): { toolName?: string } {
  return registeredToolName === undefined ? {} : { toolName: registeredToolName };
}

/**
 * Record the start without copying model supplied arguments into a diagnostic
 * message. The separate local audit receipt records their safe shape.
 */
export function logToolExecutionStart(
  registeredToolName: string | undefined,
  _args?: Record<string, unknown>,
): Effect.Effect<void, never, LoggerService> {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    yield* logger.debug("Tool execution started", {
      eventName: "tool.execution.started",
      ...toolNameField(registeredToolName),
    });
  });
}

/**
 * Record a successful tool execution. The summary and full result are
 * deliberately excluded because either can contain arbitrary user content.
 */
export function logToolExecutionSuccess(
  registeredToolName: string | undefined,
  durationMs: number,
  _resultSummary?: string,
  _fullResult?: unknown,
): Effect.Effect<void, never, LoggerService> {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    yield* logger.info("Tool execution completed", {
      eventName: "tool.execution.completed",
      ...toolNameField(registeredToolName),
      durationMs,
      status: "success",
    });
  });
}

/**
 * Log tool execution error
 */
export function logToolExecutionError(
  registeredToolName: string | undefined,
  durationMs: number,
  _error: string,
): Effect.Effect<void, never, LoggerService> {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    yield* logger.error("Tool execution failed", {
      eventName: "tool.execution.failed",
      ...toolNameField(registeredToolName),
      durationMs,
      status: "failure",
    });
  });
}

/**
 * Log tool execution approval required
 */
export function logToolExecutionApproval(
  registeredToolName: string | undefined,
  durationMs: number,
  _approvalMessage: string,
): Effect.Effect<void, never, LoggerService> {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    yield* logger.info("Tool approval required", {
      eventName: "tool.approval.required",
      ...toolNameField(registeredToolName),
      durationMs,
      status: "awaiting_approval",
    });
  });
}
