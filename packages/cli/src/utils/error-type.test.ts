import { describe, expect, test } from "bun:test";
import { Cause, Data } from "effect";
import { causeTypeOf, errorTypeOf } from "./error-type";

class StorageFailure extends Data.TaggedError("StorageFailure")<{ readonly path: string }> {}

describe("errorTypeOf", () => {
  test("names a tagged error by its tag, never its fields or message", () => {
    const type = errorTypeOf(new StorageFailure({ path: "/Users/someone/notes.md" }));
    expect(type).toBe("StorageFailure");
  });

  test("names a plain Error by its name, never its message", () => {
    expect(errorTypeOf(new TypeError("secret text the user typed"))).toBe("TypeError");
  });

  test("names a thrown non-error by its type", () => {
    expect(errorTypeOf("secret text the user typed")).toBe("string");
  });
});

describe("causeTypeOf", () => {
  test("reports an interruption-only cause as interrupted", () => {
    expect(causeTypeOf(Cause.interrupt())).toBe("interrupted");
  });

  test("names a failure by its error's type", () => {
    expect(causeTypeOf(Cause.fail(new StorageFailure({ path: "/tmp/x" })))).toBe("StorageFailure");
  });
});
