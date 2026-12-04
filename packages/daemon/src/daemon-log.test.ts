import { afterEach, describe, expect, it } from "bun:test";
import { Cause, Effect } from "effect";
import { causeFields, daemonLog } from "@/daemon/daemon-log";

const originalWrite = process.stderr.write.bind(process.stderr);

function captureStderr(): string[] {
  const written: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  return written;
}

afterEach(() => {
  process.stderr.write = originalWrite;
});

describe("daemonLog without a logger", () => {
  it("writes a warning to stderr as one JSON line", async () => {
    const written = captureStderr();
    await Effect.runPromise(daemonLog("warn", "Job lease lost", { jobId: "job-1" }));
    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0] ?? "")).toEqual({
      level: "warn",
      message: "Job lease lost",
      jobId: "job-1",
    });
  });

  it("drops info and debug lines", async () => {
    const written = captureStderr();
    await Effect.runPromise(daemonLog("info", "Job started"));
    await Effect.runPromise(daemonLog("debug", "Daemon tick claimed work"));
    expect(written).toEqual([]);
  });
});

describe("causeFields", () => {
  it("keeps the failure's name and message and leaves its stack out", () => {
    const failure = new TypeError("lock held");
    const fields = causeFields(Cause.fail(failure));
    expect(fields).toEqual({ errorName: "TypeError", error: "lock held" });
  });

  it("names an interruption as one", () => {
    expect(causeFields(Cause.interrupt())).toEqual({
      errorName: "Interrupted",
      error: "interrupted",
    });
  });
});
