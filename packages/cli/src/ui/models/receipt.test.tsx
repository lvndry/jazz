import { describe, expect, it } from "bun:test";
import { renderToString } from "ink";
import { reduceEvent, createAccumulator } from "../../presentation/activity-reducer";
import { CLIRenderer } from "../../presentation/cli-renderer";
import { viewAs } from "../../test-support/view-as";
import { stripAnsiCodes } from "../../utils/string-utils";
import { createLayoutFixture } from "../fullscreen/testing/layout-fixture";
import { blocksFrom } from "../fullscreen/transcript-projection";
import { getGlyphs } from "../glyphs";
import { OutputEntryView } from "../OutputEntryView";
import { receiptParts, receiptPlainText, summaryRestatesReason, toolReceipt } from "./receipt";

const { rows: layoutRows } = createLayoutFixture();

const glyphs = getGlyphs();

describe("toolReceipt", () => {
  it("names the outcome, never the result's content", () => {
    const receipt = toolReceipt({
      toolName: "ls",
      argsPreview: "packages",
      result: JSON.stringify({ entries: [{ name: "a" }, { name: "b" }] }),
      formattedResult: "a\nb",
      durationMs: 40,
    });
    expect(receipt.summary).toBe("2 entries");
    expect(receipt.detail).toBe("a\nb");
    expect(receiptPlainText(receipt, glyphs)).toBe("ls  packages  2 entries");
  });

  it("says whether wait_for armed a watch", () => {
    const holds = toolReceipt({
      toolName: "wait_for",
      argsPreview: "command: test -s review.md || echo running",
      result: JSON.stringify({
        status: "holds",
        message: "Already true, nothing is being watched",
        output: "running",
      }),
      durationMs: 20,
    });
    const watching = toolReceipt({
      toolName: "wait_for",
      argsPreview: "command: test -s review.md",
      result: JSON.stringify({
        batchId: "abc123",
        status: "watching",
        message: "Watching in the background",
        firstCheck: { exitCode: 1, output: "" },
      }),
      durationMs: 20,
    });

    expect(holds.summary).toBe("Already true, nothing is being watched");
    expect(watching.summary).toBe("Watching in the background");
  });

  it("marks a declined call and says what it did not do", () => {
    const receipt = toolReceipt({
      toolName: "write_file",
      argsPreview: "notes.md",
      success: false,
      error: "rejected",
      result: JSON.stringify({ rejected: true }),
      durationMs: 0,
    });
    expect(receipt.status).toBe("denied");
    expect(receipt.reason).toBeUndefined();
    expect(receiptPlainText(receipt, glyphs)).toBe(
      `write_file  notes.md  denied ${glyphs.bullet} the file was not changed`,
    );
  });

  it("names a call the executor refused before it started", () => {
    const receipt = toolReceipt({
      toolName: "manage_todos",
      success: false,
      error:
        "Invalid tool call: the arguments did not match the tool's parameters (todos[0].content: expected string, received undefined)",
      result: "Error",
      durationMs: 0,
    });
    const text = receiptPlainText(receipt, glyphs);
    expect(text).toStartWith("manage_todos");
    expect(text).toContain("todos[0].content");
    expect(text).not.toContain("\n");
  });

  it("strips another renderer's styling out of the expandable detail", () => {
    const receipt = toolReceipt({
      toolName: "edit_file",
      result: JSON.stringify({ diff: "+a" }),
      formattedResult: "\u001b[32m+a\u001b[39m",
      durationMs: 1,
    });
    expect(receipt.detail).toBe("+a");
  });
});

describe("receiptParts", () => {
  it("closes with the duration only when asked", () => {
    const receipt = toolReceipt({ toolName: "pwd", result: "/tmp", durationMs: 4_100 });
    expect(receiptParts(receipt, glyphs).some((part) => part.kind === "duration")).toBe(false);
    expect(receiptPlainText(receipt, glyphs, { duration: true })).toEndWith("4.1s");
  });

  it("does not repeat a failure reason the outcome already states", () => {
    expect(summaryRestatesReason("token expired…", "token expired")).toBe(true);
    expect(summaryRestatesReason("3 files", "token expired")).toBe(false);
  });
});

type CompleteEvent = {
  type: "tool_execution_complete";
  toolCallId: string;
  toolName: string;
  result: string;
  durationMs: number;
  success: boolean;
  error?: string;
};

/** The settled call as the fullscreen transcript, Ink and plain output each print it. */
function renderedEverywhere(event: CompleteEvent): readonly string[] {
  const accumulator = createAccumulator("jazz");
  const [entry] = reduceEvent(accumulator, event).outputs;
  if (entry === undefined) {
    throw new Error("the reducer printed nothing");
  }

  const blocks = blocksFrom([{ ...entry, id: "e1" }], "", []);
  const fullscreen = layoutRows(blocks, { width: 120, height: 30 })
    .map((row) => row.content.map((segment) => segment.text).join(""))
    .join("\n");

  const ink = stripAnsiCodes(
    renderToString(
      <OutputEntryView
        entry={{ ...entry, id: "e1" }}
        addSpacing={false}
      />,
      { columns: 160 },
    ),
  );

  const plain = stripAnsiCodes(
    viewAs<{ renderEvent(value: CompleteEvent): string | null }>(
      new CLIRenderer({
        displayConfig: { mode: "rendered", showReasoning: false, showToolExecution: true },
        streamingConfig: {},
        showMetrics: false,
        agentName: "jazz",
      }),
    ).renderEvent(event) ?? "",
  );

  return [fullscreen, ink, plain].map((text) => text.replace(/\s+/g, " "));
}

describe("the same receipt on fullscreen, Ink and plain output", () => {
  it("states the same facts everywhere", () => {
    const facts = [
      "mcp_slack_post_message",
      "401 token expired",
      "nothing was sent",
      "/mcp reconnect slack",
      "to fix",
    ];
    const rendered = renderedEverywhere({
      type: "tool_execution_complete",
      toolCallId: "call-1",
      toolName: "mcp_slack_post_message",
      result: "",
      durationMs: 0,
      success: false,
      error: "401 token expired",
    });

    for (const text of rendered) {
      for (const fact of facts) {
        expect(text).toContain(fact);
      }
    }
  });

  it("says when wait_for armed nothing", () => {
    const rendered = renderedEverywhere({
      type: "tool_execution_complete",
      toolCallId: "call-2",
      toolName: "wait_for",
      result: JSON.stringify({
        status: "holds",
        message: "Already true, nothing is being watched",
        output: "running",
      }),
      durationMs: 20,
      success: true,
    });

    for (const text of rendered) {
      expect(text).toContain("Already true, nothing is being watched");
    }
  });

  it("says when a wait_for is only queued for the daemon", () => {
    const rendered = renderedEverywhere({
      type: "tool_execution_complete",
      toolCallId: "call-3",
      toolName: "wait_for",
      result: JSON.stringify({
        batchId: "abc123",
        status: "watching",
        message: "Queued, checked only while jazz daemon runs",
        warning: "No background worker could be started (no jazz binary).",
        firstCheck: { exitCode: 1, output: "running" },
      }),
      durationMs: 20,
      success: true,
    });

    for (const text of rendered) {
      expect(text).toContain("Queued, checked only while jazz daemon runs");
    }
  });
});
