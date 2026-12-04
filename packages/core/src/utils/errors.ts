/** A caught value as an `Error`, wrapping anything that was thrown without being one. */
export function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * The parts of a caught error that are safe to log: its tag (`_tag`, else `name`) and, for a
 * Node system error, its `code` (`ENOENT`, `EACCES`). Never the message, which can carry file
 * paths, provider responses or user content.
 */
export function errorLogFields(error: unknown): {
  readonly errorTag: string;
  readonly errorCode?: string;
} {
  if (error === null || typeof error !== "object") {
    return { errorTag: typeof error };
  }
  const candidate = error as {
    readonly _tag?: unknown;
    readonly name?: unknown;
    readonly code?: unknown;
  };
  const tag =
    typeof candidate._tag === "string"
      ? candidate._tag
      : typeof candidate.name === "string"
        ? candidate.name
        : "unknown";
  return typeof candidate.code === "string"
    ? { errorTag: tag, errorCode: candidate.code }
    : { errorTag: tag };
}
