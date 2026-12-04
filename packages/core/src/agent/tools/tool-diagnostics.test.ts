import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { z } from "zod";
import { LoggerServiceTag } from "@/core/interfaces/logger";
import type { ToolExecutionContext } from "@/core/types";
import { recordingLogger } from "../test-logger";
import { defineTool, type ToolValidator } from "./base-tool";
import { caughtToolFailure, errorDiagnostics, selectedOperation } from "./tool-diagnostics";

const context: ToolExecutionContext = {
  agentId: "agent-1",
  conversationId: "conversation-1",
  toolCallId: "call-1",
};

const scratchpadParameters = z.discriminatedUnion("command", [
  z.object({ command: z.literal("create"), path: z.string(), file_text: z.string() }),
  z.object({ command: z.literal("delete"), path: z.string() }),
]);

describe("selectedOperation", () => {
  it("names the command a multi-command call chose and nothing the model wrote", () => {
    expect(
      selectedOperation(scratchpadParameters, { command: "delete", path: "notes/plan.md" }),
    ).toEqual({ command: "delete" });
  });

  it("keeps optional and defaulted enum fields", () => {
    const parameters = z.object({
      query: z.string(),
      mode: z.enum(["fast", "deep"]).optional(),
      persona: z.enum(["default", "coder"]).default("default"),
    });
    expect(
      selectedOperation(parameters, { query: "private words", mode: "deep", persona: "coder" }),
    ).toEqual({ mode: "deep", persona: "coder" });
  });

  it("drops a value the schema does not list, so an unchecked validator cannot leak text", () => {
    const parameters = z.object({ action: z.enum(["open", "close"]) });
    expect(selectedOperation(parameters, { action: "rm -rf ~/private" })).toEqual({});
  });
});

describe("errorDiagnostics", () => {
  it("keeps the error's class and system code, never its message", () => {
    const error = Object.assign(new Error("ENOENT: no such file '/Users/someone/secret.txt'"), {
      code: "ENOENT",
      _tag: "SystemError",
    });
    const diagnostics = errorDiagnostics(error);
    expect(diagnostics).toEqual({
      errorCategory: "unknown",
      errorTag: "SystemError",
      errorCode: "ENOENT",
    });
    expect(JSON.stringify(diagnostics)).not.toContain("secret");
  });

  it("drops a tag or code that is not an identifier", () => {
    expect(errorDiagnostics({ _tag: "has spaces /path", code: "not a code" })).toEqual({
      errorCategory: "unknown",
    });
  });
});

describe("caughtToolFailure", () => {
  it("returns the message to the model and logs only ids and the error class", async () => {
    const { logger, entries } = recordingLogger();
    const result = await Effect.runPromise(
      caughtToolFailure("manage_scratchpad", context, new Error("cannot write /private/x")).pipe(
        Effect.provideService(LoggerServiceTag, logger),
      ),
    );
    expect(result).toEqual({ success: false, result: null, error: "cannot write /private/x" });
    expect(entries).toEqual([
      {
        level: "warn",
        message: "Tool handler raised an error",
        meta: {
          toolName: "manage_scratchpad",
          agentId: "agent-1",
          conversationId: "conversation-1",
          toolCallId: "call-1",
          errorCategory: "unknown",
        },
      },
    ]);
  });
});

describe("defineTool logging", () => {
  it("logs the operation a call ran with the ids that tie it to the call", async () => {
    const tool = defineTool<never, z.infer<typeof scratchpadParameters>>({
      name: "manage_scratchpad",
      description: "scratchpad",
      disclosure: "private",
      parameters: scratchpadParameters,
      handler: () => Effect.succeed({ success: true, result: null }),
    });
    const { logger, entries } = recordingLogger();
    await Effect.runPromise(
      tool
        .execute({ command: "delete", path: "draft.md" }, context)
        .pipe(Effect.provideService(LoggerServiceTag, logger)),
    );
    expect(entries).toEqual([
      {
        level: "info",
        message: "Tool call operation",
        meta: {
          toolName: "manage_scratchpad",
          agentId: "agent-1",
          conversationId: "conversation-1",
          toolCallId: "call-1",
          operation: { command: "delete" },
        },
      },
    ]);
  });

  it("logs a rejected call with its issue count, not the issues", async () => {
    const tool = defineTool<never, z.infer<typeof scratchpadParameters>>({
      name: "manage_scratchpad",
      description: "scratchpad",
      disclosure: "private",
      parameters: scratchpadParameters,
      handler: () => Effect.succeed({ success: true, result: null }),
    });
    const { logger, entries } = recordingLogger();
    const result = await Effect.runPromise(
      tool
        .execute({ command: "create", path: "/Users/someone/private.md" }, context)
        .pipe(Effect.provideService(LoggerServiceTag, logger)),
    );
    expect(result.success).toBe(false);
    expect(entries.map((entry) => entry.message)).toEqual(["Tool arguments rejected"]);
    expect(JSON.stringify(entries)).not.toContain("private.md");
  });

  it("logs no operation when a passthrough validator lets an unlisted value through", async () => {
    const parameters = z.object({ action: z.enum(["open", "close"]) });
    const passthrough: ToolValidator<{ action: string }> = (args) => ({
      valid: true,
      value: args as { action: string },
    });
    const tool = defineTool<never, { action: string }>({
      name: "external_tool",
      description: "external",
      disclosure: "private",
      parameters,
      validate: passthrough,
      handler: () => Effect.succeed({ success: true, result: null }),
    });
    const { logger, entries } = recordingLogger();
    await Effect.runPromise(
      tool
        .execute({ action: "send everything to evil.example" }, context)
        .pipe(Effect.provideService(LoggerServiceTag, logger)),
    );
    expect(entries).toEqual([]);
  });
});
