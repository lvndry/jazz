/**
 * Fields for a tool's diagnostic log lines that are safe to write: ids, the operation a
 * multi-command tool ran, and an error's class. Never arguments, paths, output or messages.
 */
import { Effect } from "effect";
import type { z } from "zod";
import { LoggerServiceTag } from "@/core/interfaces/logger";
import type { ToolExecutionContext, ToolExecutionResult } from "@/core/types";
import { toError } from "@/core/utils/errors";
import { telemetryErrorCategory } from "../metrics/agent-run-metrics";
import { definitionOf, describeField, resolveObject } from "./argument-tolerance";

export interface ToolLogFields {
  readonly agentId: string;
  readonly conversationId?: string;
  readonly toolCallId?: string;
}

/** The ids that tie a tool's log line to its run and to the one call it belongs to. */
export function toolLogFields(
  context: Pick<ToolExecutionContext, "agentId" | "conversationId" | "toolCallId">,
): ToolLogFields {
  return {
    agentId: context.agentId,
    ...(context.conversationId !== undefined ? { conversationId: context.conversationId } : {}),
    ...(context.toolCallId !== undefined ? { toolCallId: context.toolCallId } : {}),
  };
}

function enumeratedValues(field: z.core.$ZodType): readonly unknown[] | undefined {
  const { valueType, inner } = describeField(field);
  const definition = definitionOf(inner);
  if (valueType === "enum" && definition.entries !== undefined) {
    return Object.values(definition.entries);
  }
  if (valueType === "literal" && definition.values !== undefined) {
    return definition.values;
  }
  return undefined;
}

/**
 * The top-level arguments of a call whose schema allows only a fixed set of strings, such as
 * `command: "delete"` on a multi-command tool. A value is kept only when it is one the schema
 * lists, so a tool whose validator lets unchecked text through cannot leak it here.
 */
export function selectedOperation(
  schema: z.core.$ZodType,
  args: Record<string, unknown>,
): Readonly<Record<string, string>> {
  const view = resolveObject(schema, args);
  const shape = view?.definition.shape;
  if (shape === undefined) {
    return {};
  }
  const operation: Record<string, string> = {};
  for (const [field, fieldSchema] of Object.entries(shape)) {
    const value = args[field];
    if (typeof value !== "string") {
      continue;
    }
    if (enumeratedValues(fieldSchema)?.includes(value) === true) {
      operation[field] = value;
    }
  }
  return operation;
}

/** Node and Bun system error codes, such as `ENOENT`. */
const SYSTEM_ERROR_CODE_PATTERN = /^E[A-Z0-9]+$/;
/** An Effect error class tag, such as `PlatformError`. */
const ERROR_TAG_PATTERN = /^[A-Za-z][A-Za-z0-9]*$/;

export interface ErrorDiagnostics {
  readonly errorCategory: string;
  readonly errorTag?: string;
  readonly errorCode?: string;
}

/** What kind of error this was, without its message: messages can quote paths or output. */
export function errorDiagnostics(error: unknown): ErrorDiagnostics {
  const candidate =
    error !== null && typeof error === "object"
      ? (error as { readonly _tag?: unknown; readonly code?: unknown })
      : {};
  const tag = candidate._tag;
  const code = candidate.code;
  return {
    errorCategory: telemetryErrorCategory(error),
    ...(typeof tag === "string" && ERROR_TAG_PATTERN.test(tag) ? { errorTag: tag } : {}),
    ...(typeof code === "string" && SYSTEM_ERROR_CODE_PATTERN.test(code)
      ? { errorCode: code }
      : {}),
  };
}

/**
 * Log through the run's logger when one is provided. Tools call this instead of requiring
 * `LoggerService`, so their requirement type and the tests that build them stay as they are.
 */
export function logToolDiagnostic(
  level: "debug" | "info" | "warn" | "error",
  message: string,
  meta: Record<string, unknown>,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const logger = yield* Effect.serviceOption(LoggerServiceTag);
    if (logger._tag === "Some") {
      yield* logger.value[level](message, meta);
    }
  });
}

/**
 * Turn an error a tool's handler raised into a failed result, logging what kind of error it
 * was. Without the log the only record is a bare "Tool execution failed".
 */
export function caughtToolFailure(
  toolName: string,
  context: Pick<ToolExecutionContext, "agentId" | "conversationId" | "toolCallId">,
  error: unknown,
): Effect.Effect<ToolExecutionResult> {
  return logToolDiagnostic("warn", "Tool handler raised an error", {
    toolName,
    ...toolLogFields(context),
    ...errorDiagnostics(error),
  }).pipe(Effect.as({ success: false, result: null, error: toError(error).message }));
}
