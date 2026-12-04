import { Cause } from "effect";

/**
 * The category of a failure, safe to write to a log: a tagged error's `_tag`, an Error's
 * `name`, or the value's type. Never the message, which can carry paths or user text.
 */
export function errorTypeOf(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const tag = (error as { readonly _tag?: unknown })._tag;
    if (typeof tag === "string" && tag.length > 0) {
      return tag;
    }
  }
  if (error instanceof Error) {
    return error.name;
  }
  return typeof error;
}

/** {@link errorTypeOf} for a whole cause: `interrupted` when it holds only interruptions. */
export function causeTypeOf(cause: Cause.Cause<unknown>): string {
  if (Cause.hasInterruptsOnly(cause)) {
    return "interrupted";
  }
  return errorTypeOf(Cause.squash(cause));
}
