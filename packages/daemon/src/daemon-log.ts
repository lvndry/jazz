/**
 * @fileoverview Structured log lines for daemon work that also runs outside the daemon.
 *
 * Job batches drain in a detached worker and fan in from a chat, so this code cannot require
 * `LoggerService`: it logs through it when the caller provides one. With none, a warning or an
 * error still reaches stderr as one JSON line, so a failure is never silent.
 */

import { LoggerServiceTag } from "@jazz/core/interfaces/logger";
import { toError } from "@jazz/core/utils/errors";
import { Cause, Effect, Option } from "effect";

export type DaemonLogLevel = "debug" | "info" | "warn" | "error";

export type DaemonLogFields = Readonly<Record<string, unknown>>;

export function daemonLog(
  level: DaemonLogLevel,
  message: string,
  fields: DaemonLogFields = {},
): Effect.Effect<void> {
  return Effect.flatMap(Effect.serviceOption(LoggerServiceTag), (logger) => {
    if (Option.isSome(logger)) {
      return logger.value[level](message, { ...fields });
    }
    if (level === "debug" || level === "info") {
      return Effect.void;
    }
    return Effect.sync(() => {
      process.stderr.write(`${JSON.stringify({ level, message, ...fields })}\n`);
    });
  });
}

/** The name and message of a failure, without its stack, as a log line carries them. */
export type ErrorLogFields = {
  readonly errorName: string;
  readonly error: string;
};

export function errorFields(error: unknown): ErrorLogFields {
  const normalized = toError(error);
  return { errorName: normalized.name, error: normalized.message };
}

/** {@link errorFields} for a whole cause: an interruption is named as one. */
export function causeFields(cause: Cause.Cause<unknown>): ErrorLogFields {
  if (Cause.hasInterruptsOnly(cause)) {
    return { errorName: "Interrupted", error: "interrupted" };
  }
  return errorFields(Cause.squash(cause));
}
