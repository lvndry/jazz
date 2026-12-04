import { describe, expect, it } from "bun:test";
import { Cause } from "effect";
import {
  causeLogFields,
  errorLogFields,
  refusedWriteReason,
} from "@/adapters/runs/worker-log-fields";

const PRIVATE_TEXT = "/Users/someone/secret-project: ship the thing";

describe("errorLogFields", () => {
  it("keeps a tagged error's tag and a system error's code, never its message", () => {
    const tagged = Object.assign(new Error(PRIVATE_TEXT), { _tag: "StorageNotFoundError" });
    const system = Object.assign(new Error(PRIVATE_TEXT), { code: "EACCES" });
    expect(errorLogFields(tagged)).toEqual({ errorTag: "StorageNotFoundError" });
    expect(errorLogFields(system)).toEqual({ errorTag: "Error", errorCode: "EACCES" });
    expect(JSON.stringify([errorLogFields(tagged), errorLogFields(system)])).not.toContain(
      "secret-project",
    );
  });

  it("names the type of a thrown value that is not an object", () => {
    expect(errorLogFields(PRIVATE_TEXT)).toEqual({ errorTag: "string" });
  });
});

describe("causeLogFields", () => {
  it("tells a failure from a defect and an interrupt", () => {
    expect(causeLogFields(Cause.fail(new TypeError(PRIVATE_TEXT)))).toEqual({
      causeKind: "failure",
      errorTag: "TypeError",
    });
    expect(causeLogFields(Cause.die(new RangeError(PRIVATE_TEXT))).causeKind).toBe("defect");
    expect(causeLogFields(Cause.interrupt()).causeKind).toBe("interrupt");
  });
});

describe("refusedWriteReason", () => {
  it("tells a write lost to another writer from one the store rejected", () => {
    expect(refusedWriteReason(undefined, 3)).toBe("missing");
    expect(refusedWriteReason({ version: 4 }, 3)).toBe("version-conflict");
    expect(refusedWriteReason({ version: 3 }, 3)).toBe("rejected");
  });
});
