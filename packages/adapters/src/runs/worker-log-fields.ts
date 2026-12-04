/**
 * Log fields for the goal and loop workers. They say what kind of error was caught and why a
 * compare-and-set was refused, never an error's message, which can carry file paths, goal or
 * loop text, and provider responses.
 */
import { Cause } from "effect";

/** A caught error's tag (`_tag`, else `name`) and, for a Node system error, its `code`. */
export function errorLogFields(error: unknown): {
  readonly errorTag: string;
  readonly errorCode?: string;
} {
  if (error === null || typeof error !== "object") {
    return { errorTag: typeof error };
  }
  const tag =
    "_tag" in error && typeof error._tag === "string"
      ? error._tag
      : "name" in error && typeof error.name === "string"
        ? error.name
        : "unknown";
  return "code" in error && typeof error.code === "string"
    ? { errorTag: tag, errorCode: error.code }
    : { errorTag: tag };
}

/** A fiber's end cause: whether it was interrupted, died on a defect, or failed, and with what. */
export function causeLogFields(cause: Cause.Cause<unknown>) {
  const causeKind = Cause.hasInterruptsOnly(cause)
    ? "interrupt"
    : Cause.hasDies(cause)
      ? "defect"
      : "failure";
  return { causeKind, ...errorLogFields(Cause.squash(cause)) };
}

/**
 * Why a compare-and-set was refused, judged from the record as it is stored after the refusal:
 * gone, moved on by another writer, or still at the expected version, so the store rejected the
 * write itself (an invariant or I/O failure).
 */
export function refusedWriteReason(
  stored: { readonly version: number } | undefined,
  expectedVersion: number,
): "missing" | "version-conflict" | "rejected" {
  if (stored === undefined) {
    return "missing";
  }
  return stored.version === expectedVersion ? "rejected" : "version-conflict";
}
