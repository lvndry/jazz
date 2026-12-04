import { describe, expect, it } from "bun:test";
import { errorLogFields } from "./errors";

describe("errorLogFields", () => {
  it("keeps a Node error's name and code and drops its message", () => {
    const error = Object.assign(new Error("open '/Users/someone/private.txt' failed"), {
      code: "EACCES",
    });

    const fields = errorLogFields(error);

    expect(fields).toEqual({ errorTag: "Error", errorCode: "EACCES" });
    expect(JSON.stringify(fields)).not.toContain("private.txt");
  });

  it("prefers an Effect-style _tag over the name", () => {
    expect(errorLogFields({ _tag: "LLMRateLimitError", name: "Error", message: "secret" })).toEqual(
      { errorTag: "LLMRateLimitError" },
    );
  });

  it("reports a thrown non-object by its type", () => {
    expect(errorLogFields("the user's text")).toEqual({ errorTag: "string" });
  });
});
