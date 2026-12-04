/**
 * Checks that tool diagnostics contain useful lifecycle data without copying
 * tool arguments, results, summaries, or errors into the default log stream.
 */
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { LoggerServiceTag } from "@/core/interfaces/logger";
import { recordingLogger } from "../test-logger";
import {
  logToolExecutionApproval,
  logToolExecutionError,
  logToolExecutionStart,
  logToolExecutionSuccess,
} from "./tool-logging";

describe("tool execution diagnostics", () => {
  it("uses operational severity and excludes content-bearing inputs", async () => {
    const { logger, entries } = recordingLogger();
    const secret = "secret-value-in-content";
    const program = Effect.gen(function* () {
      yield* logToolExecutionStart("execute_command", { command: `echo ${secret}` });
      yield* logToolExecutionSuccess("execute_command", 42, secret, { output: secret });
      yield* logToolExecutionApproval("execute_command", 5, `approve ${secret}`);
      yield* logToolExecutionError("execute_command", 7, `failed: ${secret}`);
    });

    await Effect.runPromise(program.pipe(Effect.provideService(LoggerServiceTag, logger)));

    expect(entries.map((entry) => entry.level)).toEqual(["debug", "info", "info", "error"]);
    expect(entries.map((entry) => entry.meta?.["eventName"])).toEqual([
      "tool.execution.started",
      "tool.execution.completed",
      "tool.approval.required",
      "tool.execution.failed",
    ]);
    expect(entries[1]?.meta).toMatchObject({ durationMs: 42 });
    expect(entries.map((entry) => entry.meta?.["toolName"])).toEqual([
      "execute_command",
      "execute_command",
      "execute_command",
      "execute_command",
    ]);
    expect(JSON.stringify(entries)).not.toContain(secret);
  });

  it("records no tool name when the registry resolved none", async () => {
    const { logger, entries } = recordingLogger();
    await Effect.runPromise(
      logToolExecutionError(undefined, 1, "failed").pipe(
        Effect.provideService(LoggerServiceTag, logger),
      ),
    );
    expect(entries[0]?.meta).not.toHaveProperty("toolName");
  });
});
